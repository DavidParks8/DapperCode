use super::{Lfm3AudioStrategy, Lfm3RealtimeSession};
use crate::phone_call::audio::tests::{generate_sine_pcm, mulaw_frame_mean_abs};
use crate::phone_call::audio::{decode_mulaw, RTP_FRAME_SAMPLES};
use crate::phone_call::realtime::lfm3_audio::{
    build_lfm3_instructions, derive_realtime_ws_url, encode_lfm3_mulaw_frame, encode_wav_16k_mono,
    transcribe_lfm3_chat_wav, upsample_8k_to_16k,
};
use crate::phone_call::realtime::strategy::{
    RealtimeModelSession, RealtimeModelStrategy, RealtimeToolInvocation, RealtimeToolSpec,
};
use crate::phone_call::realtime::tools::end_call::EndCallTool;
use crate::phone_call::realtime::tools::send_dtmf::SendDtmfTool;
use crate::phone_call::realtime::tools::RealtimeTool;
use crate::phone_call::voice::{VoiceCallPromptParams, VoicePipelineClient, VoicePipelineConfig};
use axum::extract::ws::{Message as AxumWsMsg, WebSocket, WebSocketUpgrade};
use axum::extract::State;
use axum::response::IntoResponse;
use axum::routing::{get, post};
use axum::{Json, Router};
use base64::engine::general_purpose::STANDARD as BASE64_STANDARD;
use base64::Engine as _;
use reqwest::Url;
use serde_json::{json, Value};
use std::collections::VecDeque;
use std::sync::Arc;
use std::time::Duration;
use tokio::net::TcpListener;
use tokio::sync::Mutex;
use tokio_util::sync::CancellationToken;

#[derive(Default)]
pub(crate) struct MockRealtimeState {
    pub(crate) received_events: Mutex<Vec<Value>>,
    pub(crate) scripted_turns: Mutex<Vec<MockTurnScript>>,
    pub(crate) asr_replies: Mutex<VecDeque<&'static str>>,
    pub(crate) asr_requests: Mutex<Vec<Value>>,
    pub(crate) speech_clips: Mutex<Vec<(&'static str, Vec<u8>)>>,
    pub(crate) speech_requests: Mutex<Vec<Value>>,
}

#[derive(Default)]
pub(crate) struct MockTurnScript {
    pub(crate) text_deltas: Vec<String>,
    pub(crate) audio_samples_24k: Vec<i16>,
    pub(crate) pause_after_samples: Option<(usize, Duration)>,
    pub(crate) final_text_delta: Option<&'static str>,
    pub(crate) tool_calls: Vec<Value>,
    pub(crate) wait_for_cancel: Option<Duration>,
}

pub(crate) async fn spawn_mock_realtime_server(state: Arc<MockRealtimeState>) -> Url {
    let app = Router::new()
        .route("/v1/models", get(|| async { Json(json!({ "data": [] })) }))
        .route("/v1/realtime", get(handle_ws_upgrade))
        .route("/v1/chat/completions", post(handle_chat_asr))
        .route("/v1/audio/speech", post(handle_speech))
        .with_state(state);
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    tokio::spawn(async move {
        axum::serve(listener, app).await.unwrap();
    });
    Url::parse(&format!("http://{addr}/v1")).unwrap()
}

async fn handle_speech(
    State(state): State<Arc<MockRealtimeState>>,
    Json(body): Json<Value>,
) -> Result<Vec<u8>, axum::http::StatusCode> {
    let pcm = state
        .speech_clips
        .lock()
        .await
        .iter()
        .find(|(line, _)| body["input"] == *line)
        .map(|(_, pcm)| pcm.clone())
        .ok_or(axum::http::StatusCode::NOT_FOUND)?;
    state.speech_requests.lock().await.push(body);
    Ok(pcm)
}

async fn handle_chat_asr(
    State(state): State<Arc<MockRealtimeState>>,
    Json(body): Json<Value>,
) -> Json<Value> {
    state.asr_requests.lock().await.push(body);
    let text = state
        .asr_replies
        .lock()
        .await
        .pop_front()
        .expect("scripted ASR");
    Json(json!({
        "choices": [{ "message": { "content": text } }]
    }))
}

async fn handle_ws_upgrade(
    ws: WebSocketUpgrade,
    State(state): State<Arc<MockRealtimeState>>,
) -> impl IntoResponse {
    ws.on_upgrade(move |socket| handle_ws_session(socket, state))
}

async fn send_audio_delta(socket: &mut WebSocket, samples: &[i16]) {
    let bytes: Vec<_> = samples.iter().flat_map(|s| s.to_le_bytes()).collect();
    let _ = socket
        .send(AxumWsMsg::Text(
            json!({
                "type": "response.output_audio.delta",
                "delta": BASE64_STANDARD.encode(bytes),
            })
            .to_string()
            .into(),
        ))
        .await;
}

async fn handle_ws_session(mut socket: WebSocket, state: Arc<MockRealtimeState>) {
    let _ = socket
        .send(AxumWsMsg::Text(
            json!({ "type": "session.created", "session": { "id": "sess_test" } })
                .to_string()
                .into(),
        ))
        .await;

    let mut text_input = false;
    while let Some(Ok(msg)) = socket.recv().await {
        let AxumWsMsg::Text(text) = msg else { continue };
        let Ok(ev) = serde_json::from_str::<Value>(&text) else {
            continue;
        };
        state.received_events.lock().await.push(ev.clone());
        match ev.get("type").and_then(Value::as_str) {
            Some("session.update") => {
                let _ = socket
                    .send(AxumWsMsg::Text(
                        json!({ "type": "session.updated", "session": ev["session"] })
                            .to_string()
                            .into(),
                    ))
                    .await;
            }
            Some("conversation.item.create") => {
                text_input = ev["item"]["content"][0]["type"] == "input_text";
            }
            Some("response.create") => {
                // In auto mode llama.cpp can answer text input with text alone.
                let with_audio = !std::mem::take(&mut text_input)
                    || ev["response"]["output_modalities"]
                        .as_array()
                        .is_some_and(|modes| modes.contains(&json!("audio")));
                let script = {
                    let mut guard = state.scripted_turns.lock().await;
                    if guard.is_empty() {
                        MockTurnScript {
                            text_deltas: vec!["Default reply.".to_string()],
                            audio_samples_24k: vec![1_000; 480],
                            ..MockTurnScript::default()
                        }
                    } else {
                        guard.remove(0)
                    }
                };
                for delta in script.text_deltas {
                    let _ = socket
                        .send(AxumWsMsg::Text(
                            json!({ "type": "response.output_text.delta", "delta": delta })
                                .to_string()
                                .into(),
                        ))
                        .await;
                }
                if with_audio && !script.audio_samples_24k.is_empty() {
                    let mut samples = script.audio_samples_24k.as_slice();
                    if let Some((cut, delay)) = script.pause_after_samples {
                        let (first, rest) = samples.split_at(cut);
                        send_audio_delta(&mut socket, first).await;
                        tokio::time::sleep(delay).await;
                        samples = rest;
                    }
                    send_audio_delta(&mut socket, samples).await;
                }
                if let Some(delta) = script.final_text_delta {
                    socket
                        .send(AxumWsMsg::Text(
                            json!({ "type": "response.output_text.delta", "delta": delta })
                                .to_string()
                                .into(),
                        ))
                        .await
                        .unwrap();
                }
                if let Some(delay) = script.wait_for_cancel {
                    if let Some(Ok(AxumWsMsg::Text(cancel_raw))) = socket.recv().await {
                        if let Ok(cancel_ev) = serde_json::from_str::<Value>(&cancel_raw) {
                            state.received_events.lock().await.push(cancel_ev);
                        }
                    }
                    tokio::time::sleep(delay).await;
                    let _ = socket
                        .send(AxumWsMsg::Text(
                            json!({
                                "type": "response.done",
                                "response": { "status": "cancelled", "output": [] },
                            })
                            .to_string()
                            .into(),
                        ))
                        .await;
                    continue;
                }
                let _ = socket
                    .send(AxumWsMsg::Text(
                        json!({
                            "type": "response.done",
                            "response": { "status": "completed", "output": script.tool_calls },
                        })
                        .to_string()
                        .into(),
                    ))
                    .await;
            }
            _ => {}
        }
    }
}

#[test]
fn lfm3_input_preserves_consonants_at_the_telephone_band_edge() {
    let input = generate_sine_pcm(3_400, 8_000, 16_000, RTP_FRAME_SAMPLES);
    let expected = generate_sine_pcm(3_400, 16_000, 16_000, 2 * RTP_FRAME_SAMPLES);
    let output = upsample_8k_to_16k(&input);
    assert_eq!(output.len(), expected.len());
    assert!(output.iter().step_by(2).eq(&input));
    let peak_error = output[16..output.len() - 16]
        .iter()
        .zip(&expected[16..])
        .map(|(&actual, &wanted)| actual.abs_diff(wanted))
        .max()
        .unwrap();
    assert!(peak_error < 1_600, "3.4 kHz waveform error: {peak_error}");

    // Overshoot at a full-scale transition must saturate, not flip polarity.
    let step = upsample_8k_to_16k(&[[i16::MAX; 32], [i16::MIN; 32]].concat());
    assert_eq!(step[61], i16::MAX);
    assert_eq!(step[65], i16::MIN);
}

#[test]
fn lfm3_helpers_match_models_derive_ws_url_upsample_encode_and_build_instructions() {
    let strategy = Lfm3AudioStrategy;
    assert_eq!(strategy.id(), "lfm3-audio-realtime");
    assert!(strategy.matches_model("LiquidAI/LFM3-Audio-2B-GGUF:Q8_0"));
    assert!(strategy.matches_model("LiquidAI/LFM3-Audio-2B-MLX-8bit"));
    assert!(!strategy.matches_model("gemma4:e4b"));
    assert!(!strategy.matches_model("gpt-oss:20b"));

    let http_url = Url::parse("http://127.0.0.1:8000/v1").unwrap();
    assert_eq!(
        derive_realtime_ws_url(&http_url).as_str(),
        "ws://127.0.0.1:8000/v1/realtime",
    );
    let https_url = Url::parse("https://localhost:8443/v1/").unwrap();
    assert_eq!(
        derive_realtime_ws_url(&https_url).as_str(),
        "wss://localhost:8443/v1/realtime",
    );

    assert_eq!(upsample_8k_to_16k(&[]), Vec::<i16>::new());
    assert_eq!(upsample_8k_to_16k(&[100, 300]), vec![100, 200, 300, 300]);

    let wav_16k = encode_wav_16k_mono(&[100, -100, 200, -200]);
    assert_eq!(&wav_16k[0..4], b"RIFF");
    assert_eq!(
        u32::from_le_bytes(wav_16k[24..28].try_into().unwrap()),
        16_000,
    );
    assert_eq!(wav_16k.len(), 44 + 8);

    let loud = [10_000_i16; RTP_FRAME_SAMPLES];
    let encoded = encode_lfm3_mulaw_frame(&loud);
    let decoded = decode_mulaw(encoded[0]);
    assert!((4_500..=5_500).contains(&decoded), "decoded={decoded}");

    let prompt_params = VoiceCallPromptParams {
        user_display_name: "David Parks".to_string(),
        callee_name: Some("User".to_string()),
        objective: "Open conversation".to_string(),
        first_message: Some("Hi! What's on your mind?".to_string()),
        context: None,
    };
    let default_specs = vec![SendDtmfTool.spec(), EndCallTool.spec()];
    let instructions = build_lfm3_instructions(
        &prompt_params,
        &["Keep it upbeat".to_string()],
        &default_specs,
    );
    assert!(
        instructions.starts_with("Respond with function calls, and interleaved text and audio."),
    );
    assert!(instructions.contains("Your own name is Lily"));
    assert!(
        !instructions.contains("What's on your mind?"),
        "the greeting must not keep prompting every reply",
    );
    assert!(instructions.contains("instead of over-simplifying"));
    assert!(instructions.contains("Call send_dtmf only for automated phone menus."));
    assert!(instructions.contains("Call end_call immediately when the other person says goodbye"));
    assert!(!instructions.contains("Use web_search ONLY"));
    assert!(instructions.contains("Private live instruction: Keep it upbeat"));

    // Custom/non-default tool registry only injects guidance for registered tools.
    let custom_specs = vec![RealtimeToolSpec {
        name: "lookup_calendar",
        description: "Check today's calendar events.",
        prompt_guidance: Some("Call lookup_calendar when asked about today's schedule."),
        parameters: json!({ "type": "object", "properties": {} }),
    }];
    let custom_instructions = build_lfm3_instructions(&prompt_params, &[], &custom_specs);
    assert!(custom_instructions.contains("Call lookup_calendar when asked about today's schedule."));
    assert!(!custom_instructions.contains("send_dtmf"));
    assert!(!custom_instructions.contains("web_search"));
    assert!(!custom_instructions.contains("end_call"));

    // Empty tool list omits the Tools section altogether.
    let no_tools_instructions = build_lfm3_instructions(&prompt_params, &[], &[]);
    assert!(!no_tools_instructions.contains("\nTools:"));
}

#[test]
fn incomplete_model_audio_is_not_an_accepted_turn_or_tool_invocation() {
    let mut encoder = super::Lfm3OutputEncoder::new();
    encoder.push_pcm24k(&[700; 480], &mut |_| {});
    let event = json!({
        "response": {"status": "incomplete", "output": [
            {"type":"function_call", "name":"end_call", "call_id":"partial", "arguments":"{}"}
        ]}
    });
    let out = super::finish_done_event(
        &event,
        "A sentence that never finished.".to_string(),
        &mut encoder,
        &mut |_| {},
    );
    assert!(out.cancelled);
    assert!(out.tool_calls.is_empty());
    assert_eq!(out.audio_frames_emitted, 1);
}

#[test]
fn realtime_output_skips_model_lead_in_but_keeps_the_onset_and_internal_pause() {
    let mut encoder = super::Lfm3OutputEncoder::new();
    let mut levels = Vec::new();
    for _ in 0..4 {
        encoder.push_pcm24k(&[55; 4_800], &mut |frame| {
            levels.push(mulaw_frame_mean_abs(&frame));
        });
    }
    assert!(
        levels.is_empty(),
        "leading room tone must not delay playback",
    );
    for level in [500, 2_000, 0, 0, 0, 0, 1_600, 0] {
        encoder.push_pcm24k(&[level; 480], &mut |frame| {
            levels.push(mulaw_frame_mean_abs(&frame));
        });
    }
    let start = levels.iter().position(|level| *level > 100).unwrap();
    assert!(start <= 3, "over 60 ms of lead-in: {levels:?}");
    assert!((150..=300).contains(&levels[start]), "soft onset lost");
    assert_eq!(levels.len() - start, 8);
    assert!(levels[start + 1] > 800 && levels[start + 6] > 600);
    assert_eq!(encoder.frames_emitted(), levels.len());
}

#[test]
fn only_an_abrupt_speech_envelope_marks_a_completed_response_interrupted() {
    let done = json!({"response":{"status":"completed","output":[]}});
    let interrupted = |levels: &[i16], tail: &[i16]| {
        let mut encoder = super::Lfm3OutputEncoder::new();
        for &level in levels {
            encoder.push_pcm24k(&[level; 480], &mut |_| {});
        }
        encoder.push_pcm24k(tail, &mut |_| {});
        super::finish_done_event(
            &done,
            "A complete sentence.".to_string(),
            &mut encoder,
            &mut |_| {},
        )
        .cancelled
    };
    let speech = [2046, 1896, 1752, 1724, 1514, 1570, 1640, 1720, 1352, 1058];
    assert!(interrupted(&speech, &[]));
    assert!(interrupted(&speech, &[1_500; 120]), "ignore RTP padding");
    assert!(!interrupted(&speech, &[0; 360]), "quiet partial frame");
    assert!(!interrupted(&speech, &[0; 480]), "natural ending");
    assert!(!interrupted(&[1_500, 1_540].repeat(18), &[]), "steady tone");
}

#[test]
fn unvoiced_text_cannot_count_as_a_spoken_farewell_or_prevent_a_tool_reply() {
    let mut encoder = super::Lfm3OutputEncoder::new();
    let event = json!({
        "response": {"status": "completed", "output": [
            {"type":"function_call", "name":"end_call", "call_id":"bye", "arguments":"{}"}
        ]}
    });
    let out = super::finish_done_event(&event, "Goodbye!".to_string(), &mut encoder, &mut |_| {});
    assert!(out.spoken_text.is_empty());
    assert_eq!(out.tool_calls.len(), 1);
    assert!(!out.cancelled);
}

#[tokio::test]
async fn lfm3_realtime_session_streams_pcmu_handles_tools_cancel_and_chat_asr() {
    let state = Arc::new(MockRealtimeState::default());
    state
        .asr_replies
        .lock()
        .await
        .push_back("Hello from LFM3 ASR.");
    *state.scripted_turns.lock().await = vec![
        MockTurnScript {
            text_deltas: vec!["Hi! ".to_string(), "What's on your mind?".to_string()],
            audio_samples_24k: vec![2_000; 480],
            ..MockTurnScript::default()
        },
        MockTurnScript {
            tool_calls: vec![json!({
                "type": "function_call",
                "name": "end_call",
                "call_id": "call_end_1",
                "arguments": r#"{"reason":"Recipient said goodbye"}"#,
            })],
            ..MockTurnScript::default()
        },
        MockTurnScript {
            text_deltas: vec!["Bye, have a great day!".to_string()],
            audio_samples_24k: vec![2_000; 480],
            ..MockTurnScript::default()
        },
        MockTurnScript {
            text_deltas: vec!["Partial".to_string()],
            audio_samples_24k: vec![2_000; 480],
            wait_for_cancel: Some(Duration::from_millis(1_900)),
            ..MockTurnScript::default()
        },
        MockTurnScript {
            text_deltas: vec!["I'm still here.".to_string()],
            audio_samples_24k: vec![2_000; 960],
            ..MockTurnScript::default()
        },
    ];

    let base = spawn_mock_realtime_server(Arc::clone(&state)).await;
    let cancel = CancellationToken::new();
    let voice = VoicePipelineClient::new(VoicePipelineConfig {
        llm_base_url: base.to_string(),
        tts_base_url: base.to_string(),
        ..VoicePipelineConfig::default()
    })
    .unwrap();
    let mut session = Lfm3RealtimeSession::connect(
        &voice,
        "Respond with function calls, and interleaved text and audio.",
        json!([]),
        &cancel,
    )
    .await
    .unwrap();

    // Turn 1: audio turn streams 8 kHz PCMU frames and text.
    let mut received_frames = Vec::new();
    let out1 = session
        .run_audio_turn(&[100_i16; 160], &cancel, &mut |frame| {
            received_frames.push(frame);
        })
        .await
        .unwrap();
    assert_eq!(out1.spoken_text, "Hi! What's on your mind?");
    assert_eq!(out1.audio_frames_emitted, 1);
    assert_eq!(received_frames.len(), 1);
    assert!(out1.tool_calls.is_empty());

    // Turn 2: spoken hangup yields generic RawToolCall, then submit_tool_output yields goodbye.
    let out2 = session
        .run_audio_turn(&[200_i16; 160], &cancel, &mut |_| {})
        .await
        .unwrap();
    assert_eq!(
        out2.tool_calls,
        vec![RealtimeToolInvocation {
            call_id: "call_end_1".to_string(),
            name: "end_call".to_string(),
            arguments: json!({ "reason": "Recipient said goodbye" }),
        }],
    );
    let mut bye_frames = 0usize;
    let out3 = session
        .submit_tool_output("call_end_1", r#"{"ok":true}"#, true, &cancel, &mut |_| {
            bye_frames += 1;
        })
        .await
        .unwrap();
    assert_eq!(out3.spoken_text, "Bye, have a great day!");
    assert_eq!(bye_frames, 1);

    // Turn 4: cancellation sends response.cancel and drains cleanly.
    let barge_cancel = CancellationToken::new();
    let trigger = barge_cancel.clone();
    let out4 = session
        .run_audio_turn(&[300_i16; 160], &barge_cancel, &mut move |_| {
            trigger.cancel();
        })
        .await
        .unwrap();
    assert!(out4.cancelled);
    assert_eq!(out4.spoken_text, "Partial");

    // A delayed cancellation must not be consumed as the next turn's response.done.
    let mut resumed = Vec::new();
    let out5 = session
        .run_text_turn("Can you hear me?", true, &cancel, &mut |frame| {
            resumed.push(frame);
        })
        .await
        .unwrap();
    assert!(!out5.cancelled);
    assert_eq!(out5.spoken_text, "I'm still here.");
    assert_eq!(resumed.len(), 2);

    // Same loopback server handles HTTP chat ASR.
    let http = crate::tls::http_client();
    let asr = transcribe_lfm3_chat_wav(
        &http,
        &base,
        "LiquidAI/LFM3-Audio-2B-GGUF:Q8_0",
        b"RIFF_FAKE_WAV",
        std::time::Duration::from_secs(6),
        &cancel,
    )
    .await
    .unwrap();
    assert_eq!(asr.as_deref(), Some("Hello from LFM3 ASR."));

    let asr_reqs = state.asr_requests.lock().await;
    assert_eq!(asr_reqs.len(), 1);
    assert_eq!(asr_reqs[0]["max_tokens"], 64);
    assert_eq!(asr_reqs[0]["repeat_penalty"], 1.15);

    let events = state.received_events.lock().await;
    let update_count = events
        .iter()
        .filter(|ev| ev["type"] == "session.update")
        .count();
    assert_eq!(
        update_count, 1,
        "session.update must only be sent once before the first turn",
    );
    let first_clear = events
        .iter()
        .position(|ev| ev["type"] == "input_audio_buffer.clear")
        .expect("input_audio_buffer.clear sent");
    let first_append = events
        .iter()
        .position(|ev| ev["type"] == "input_audio_buffer.append")
        .expect("input_audio_buffer.append sent");
    assert!(first_clear < first_append);
    assert!(events.iter().any(|ev| ev["type"] == "response.cancel"));
    let tool_output = events
        .iter()
        .find(|ev| {
            ev["type"] == "conversation.item.create" && ev["item"]["type"] == "function_call_output"
        })
        .expect("function_call_output event sent");
    assert_eq!(tool_output["item"]["call_id"], "call_end_1");
    assert_eq!(tool_output["item"]["output"], r#"{"ok":true}"#);
}
