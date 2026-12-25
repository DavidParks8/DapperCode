#![forbid(unsafe_code)]

#[cfg(test)]
#[cfg_attr(coverage_nightly, coverage(off))]
#[path = "lfm3_strategy_tests.rs"]
pub(in crate::phone_call) mod tests;

#[path = "lfm3_reply.rs"]
mod reply;
#[path = "lfm3_response.rs"]
mod response;

use super::lfm3_audio::{
    build_lfm3_instructions, derive_realtime_ws_url, encode_wav_16k_mono, parse_raw_tool_calls,
    probe_lfm3_server_readiness, realtime_error, synthesize_lfm3_filler_frames,
    transcribe_lfm3_chat_wav, upsample_8k_to_16k, Lfm3OutputEncoder,
};
use super::strategy::{
    BoxFuture, OnPcmuFrame, ReactionKind, RealtimeConnectConfig, RealtimeModelSession,
    RealtimeModelStrategy, RealtimeReaction, RealtimeToolInvocation, RealtimeTurnOutput,
};
use crate::phone_call::audio::RTP_FRAME_SAMPLES;
use crate::phone_call::voice::{is_loopback_base_url, VoiceError, VoicePipelineClient};
use base64::engine::general_purpose::STANDARD as BASE64_STANDARD;
use base64::Engine as _;
use futures_util::{SinkExt, StreamExt};
use reqwest::Url;
use serde_json::{json, Value};
use std::time::Duration;
use tokio::net::TcpStream;
use tokio_tungstenite::tungstenite::Message;
use tokio_tungstenite::{connect_async, MaybeTlsStream, WebSocketStream};
use tokio_util::sync::CancellationToken;

pub const DEFAULT_LFM3_AUDIO_MODEL: &str = "LiquidAI/LFM3-Audio-2B-GGUF:Q8_0";
const REALTIME_CONNECT_TIMEOUT_SECS: u64 = 15;
const REALTIME_EVENT_TIMEOUT: Duration = Duration::from_secs(15);
const REALTIME_AUDIO_APPEND_SAMPLES: usize = 3_200; // 200 ms @ 16 kHz

type RealtimeWs = WebSocketStream<MaybeTlsStream<TcpStream>>;

/// Strategy implementation for LiquidAI LFM3-Audio over `llama.cpp`'s `/v1/realtime` WebSocket.
pub struct Lfm3AudioStrategy;

impl RealtimeModelStrategy for Lfm3AudioStrategy {
    fn id(&self) -> &'static str {
        "lfm3-audio-realtime"
    }

    fn matches_model(&self, model: &str) -> bool {
        let lower = model.trim().to_ascii_lowercase();
        lower.contains("lfm3-audio") || lower.contains("lfm3_audio")
    }

    fn matches_endpoints(&self, model: &str, llm_base: &Url, tts_base: &Url) -> bool {
        self.matches_model(model) && llm_base == tts_base
    }

    fn check_readiness<'a>(
        &'a self,
        voice_client: &'a VoicePipelineClient,
        cancel: &'a CancellationToken,
    ) -> BoxFuture<'a, Result<(), VoiceError>> {
        Box::pin(probe_lfm3_server_readiness(voice_client, cancel))
    }

    fn connect<'a>(
        &'a self,
        config: &'a RealtimeConnectConfig,
        cancel: &'a CancellationToken,
    ) -> BoxFuture<'a, Result<Box<dyn RealtimeModelSession>, VoiceError>> {
        Box::pin(async move {
            let instructions = build_lfm3_instructions(
                &config.prompt_params,
                &config.initial_steers,
                &config.tools,
            );
            let tools = Value::Array(
                config
                    .tools
                    .iter()
                    .map(super::strategy::RealtimeToolSpec::to_openai_tool_json)
                    .collect(),
            );
            let session =
                Lfm3RealtimeSession::connect(&config.voice_client, &instructions, tools, cancel)
                    .await?;
            Ok(Box::new(session) as Box<dyn RealtimeModelSession>)
        })
    }

    fn transcribe_pcm_8k<'a>(
        &'a self,
        http: &'a reqwest::Client,
        base_url: &'a Url,
        model: &'a str,
        samples_8k: &'a [i16],
        timeout: Duration,
        cancel: &'a CancellationToken,
    ) -> BoxFuture<'a, Result<Option<String>, VoiceError>> {
        Box::pin(async move {
            let wav = encode_wav_16k_mono(&upsample_8k_to_16k(samples_8k));
            transcribe_lfm3_chat_wav(http, base_url, model, &wav, timeout, cancel).await
        })
    }

    fn synthesize_filler_frames<'a>(
        &'a self,
        voice_client: &'a VoicePipelineClient,
        phrase: &'a str,
        cancel: &'a CancellationToken,
    ) -> BoxFuture<'a, Option<Vec<[u8; RTP_FRAME_SAMPLES]>>> {
        Box::pin(synthesize_lfm3_filler_frames(voice_client, phrase, cancel))
    }
}

/// Active WebSocket session speaking the `llama.cpp` `/v1/realtime` protocol for LFM3-Audio.
pub struct Lfm3RealtimeSession {
    endpoint: String,
    ws: RealtimeWs,
    voice: VoicePipelineClient,
    call_cancel: CancellationToken,
}

impl Lfm3RealtimeSession {
    pub async fn connect(
        voice: &VoicePipelineClient,
        instructions: &str,
        tools: Value,
        cancel: &CancellationToken,
    ) -> Result<Self, VoiceError> {
        let base_url = voice.llm_base_url();
        if !is_loopback_base_url(base_url) {
            return Err(VoiceError::InvalidEndpointUrl {
                field: "llm_base_url",
                reason: "realtime voice WebSocket requires a loopback host".to_string(),
            });
        }
        let ws_url = derive_realtime_ws_url(base_url);
        let endpoint = ws_url.to_string();
        let (ws, _) = connect_ws_bounded(&ws_url, &endpoint, cancel).await?;
        let mut session = Self {
            endpoint,
            ws,
            voice: voice.clone(),
            call_cancel: cancel.clone(),
        };
        session.wait_for_event_type("session.created").await?;
        session
            .send_initial_session_update(instructions, tools, cancel)
            .await?;
        Ok(session)
    }

    async fn send_initial_session_update(
        &mut self,
        instructions: &str,
        tools: Value,
        cancel: &CancellationToken,
    ) -> Result<(), VoiceError> {
        // Omit `output_modalities` so LFM3 stays in auto mode (emitting streaming text+audio on
        // chat turns AND native `function_call` items on tool turns). llama.cpp also rejects
        // mid-call `session.update` mutations after turn 1, so this is sent once at connect.
        self.send_json(
            &json!({
                "type": "session.update",
                "session": {
                    "type": "realtime",
                    "instructions": instructions,
                    "tools": tools,
                },
            }),
            cancel,
        )
        .await?;
        self.wait_for_event_type("session.updated").await?;
        Ok(())
    }

    async fn send_json(
        &mut self,
        payload: &Value,
        cancel: &CancellationToken,
    ) -> Result<(), VoiceError> {
        if cancel.is_cancelled() {
            return Err(VoiceError::Cancelled);
        }
        // A turn may stop before a send, but not halfway through a response.create:
        // the provider could already be generating a response we would never drain.
        let text = payload.to_string();
        tokio::select! {
            biased;
            () = self.call_cancel.cancelled() => Err(VoiceError::Cancelled),
            () = tokio::time::sleep(REALTIME_EVENT_TIMEOUT) => Err(VoiceError::InvalidResponse {
                endpoint: self.endpoint.clone(),
                reason: "realtime WebSocket send timed out".to_string(),
            }),
            res = self.ws.send(Message::Text(text.into())) => res.map_err(|err| VoiceError::InvalidResponse {
                endpoint: self.endpoint.clone(),
                reason: format!("realtime WebSocket send failed: {err}"),
            }),
        }
    }

    async fn recv_event(&mut self, cancel: &CancellationToken) -> Result<Value, VoiceError> {
        loop {
            let next = tokio::select! {
                biased;
                () = cancel.cancelled() => return Err(VoiceError::Cancelled),
                msg = self.ws.next() => msg,
            };
            let Some(frame) = next else {
                return Err(VoiceError::InvalidResponse {
                    endpoint: self.endpoint.clone(),
                    reason: "realtime WebSocket closed unexpectedly".to_string(),
                });
            };
            match frame.map_err(|err| VoiceError::InvalidResponse {
                endpoint: self.endpoint.clone(),
                reason: format!("realtime WebSocket receive failed: {err}"),
            })? {
                Message::Text(text) => {
                    return serde_json::from_str::<Value>(&text).map_err(|err| {
                        VoiceError::InvalidResponse {
                            endpoint: self.endpoint.clone(),
                            reason: format!("invalid realtime JSON event: {err}"),
                        }
                    });
                }
                Message::Ping(payload) => {
                    let _ = self.ws.send(Message::Pong(payload)).await;
                }
                Message::Close(_) => {
                    return Err(VoiceError::InvalidResponse {
                        endpoint: self.endpoint.clone(),
                        reason: "realtime WebSocket closed by server".to_string(),
                    });
                }
                Message::Binary(_) | Message::Pong(_) | Message::Frame(_) => {}
            }
        }
    }

    async fn wait_for_event_type(&mut self, expected: &str) -> Result<Value, VoiceError> {
        let deadline = tokio::time::Instant::now() + REALTIME_EVENT_TIMEOUT;
        let cancel = self.call_cancel.clone();
        loop {
            let event = tokio::select! {
                biased;
                () = cancel.cancelled() => return Err(VoiceError::Cancelled),
                () = tokio::time::sleep_until(deadline) => {
                    return Err(VoiceError::InvalidResponse {
                        endpoint: self.endpoint.clone(),
                        reason: format!("timed out waiting for realtime event {expected}"),
                    });
                }
                res = self.recv_event(&cancel) => res?,
            };
            let event_type = event.get("type").and_then(Value::as_str).unwrap_or("");
            if event_type == expected {
                return Ok(event);
            }
            if event_type == "error" {
                return Err(realtime_error(self.endpoint.clone(), &event));
            }
        }
    }

    async fn start_text_turn(
        &mut self,
        text: &str,
        force_audio: bool,
        cancel: &CancellationToken,
    ) -> Result<(), VoiceError> {
        self.send_json(
            &json!({
                "type": "conversation.item.create",
                "item": {
                    "type": "message",
                    "role": "user",
                    "content": [{ "type": "input_text", "text": text }],
                },
            }),
            cancel,
        )
        .await?;
        self.send_json(&response_create_payload(force_audio), cancel)
            .await
    }

    async fn cancel_and_drain(&mut self) -> Result<Vec<RealtimeToolInvocation>, VoiceError> {
        // Even response.created can still be in flight. Don't hand this socket to
        // the next turn until the old response has reached its terminal event.
        self.send_json(
            &json!({ "type": "response.cancel" }),
            &self.call_cancel.clone(),
        )
        .await?;
        let done = self.wait_for_event_type("response.done").await?;
        match done["response"]["status"].as_str() {
            Some("completed") => Ok(parse_raw_tool_calls(&done)),
            Some("cancelled" | "incomplete") => Ok(Vec::new()),
            _ => Err(realtime_error(self.endpoint.clone(), &done)),
        }
    }
}

impl RealtimeModelSession for Lfm3RealtimeSession {
    fn run_audio_turn<'a>(
        &'a mut self,
        pcm_8k: &'a [i16],
        cancel: &'a CancellationToken,
        on_pcmu_frame: OnPcmuFrame<'a>,
    ) -> BoxFuture<'a, Result<RealtimeTurnOutput, VoiceError>> {
        Box::pin(async move {
            let pcm_16k = upsample_8k_to_16k(pcm_8k);
            if pcm_16k.is_empty() {
                return Ok(RealtimeTurnOutput::default());
            }
            self.send_json(&json!({ "type": "input_audio_buffer.clear" }), cancel)
                .await?;
            for chunk in pcm_16k.chunks(REALTIME_AUDIO_APPEND_SAMPLES) {
                let mut bytes = Vec::with_capacity(chunk.len().saturating_mul(2));
                for &sample in chunk {
                    bytes.extend_from_slice(&sample.to_le_bytes());
                }
                self.send_json(
                    &json!({
                        "type": "input_audio_buffer.append",
                        "audio": BASE64_STANDARD.encode(&bytes),
                    }),
                    cancel,
                )
                .await?;
            }
            self.send_json(&json!({ "type": "input_audio_buffer.commit" }), cancel)
                .await?;
            self.send_json(&json!({ "type": "response.create" }), cancel)
                .await?;
            self.collect_response(cancel, on_pcmu_frame, None).await
        })
    }

    fn run_text_turn<'a>(
        &'a mut self,
        user_text: &'a str,
        force_audio: bool,
        cancel: &'a CancellationToken,
        on_pcmu_frame: OnPcmuFrame<'a>,
    ) -> BoxFuture<'a, Result<RealtimeTurnOutput, VoiceError>> {
        Box::pin(async move {
            self.start_text_turn(user_text, force_audio, cancel).await?;
            self.collect_response(cancel, on_pcmu_frame, None).await
        })
    }

    fn run_reaction_turn<'a>(
        &'a mut self,
        reaction: &'a RealtimeReaction,
        cancel: &'a CancellationToken,
        on_pcmu_frame: OnPcmuFrame<'a>,
    ) -> BoxFuture<'a, Result<RealtimeTurnOutput, VoiceError>> {
        Box::pin(async move {
            let lookup = reaction.kind == ReactionKind::Lookup;
            self.start_text_turn(&reaction.prompt, !lookup, cancel)
                .await?;
            if lookup || matches!(reaction.kind, ReactionKind::Reply { .. }) {
                return self.answer_or_retry(reaction, cancel, on_pcmu_frame).await;
            }
            self.collect_reaction(reaction, cancel, on_pcmu_frame).await
        })
    }

    fn submit_tool_output<'a>(
        &'a mut self,
        call_id: &'a str,
        output: &'a str,
        request_spoken_reply: bool,
        cancel: &'a CancellationToken,
        on_pcmu_frame: OnPcmuFrame<'a>,
    ) -> BoxFuture<'a, Result<RealtimeTurnOutput, VoiceError>> {
        Box::pin(async move {
            self.send_json(
                &json!({
                    "type": "conversation.item.create",
                    "item": {
                        "type": "function_call_output",
                        "call_id": call_id,
                        "output": output,
                    },
                }),
                cancel,
            )
            .await?;
            if !request_spoken_reply {
                return Ok(RealtimeTurnOutput::default());
            }
            self.send_json(&response_create_payload(true), cancel)
                .await?;
            self.collect_response(cancel, on_pcmu_frame, None).await
        })
    }
}

async fn connect_ws_bounded(
    ws_url: &Url,
    endpoint: &str,
    cancel: &CancellationToken,
) -> Result<
    (
        RealtimeWs,
        tokio_tungstenite::tungstenite::http::Response<Option<Vec<u8>>>,
    ),
    VoiceError,
> {
    let connect_fut = connect_async(ws_url.as_str());
    tokio::select! {
        biased;
        () = cancel.cancelled() => Err(VoiceError::Cancelled),
        res = tokio::time::timeout(
            Duration::from_secs(REALTIME_CONNECT_TIMEOUT_SECS),
            connect_fut,
        ) => match res {
            Ok(Ok(pair)) => Ok(pair),
            Ok(Err(err)) => Err(VoiceError::InvalidResponse {
                endpoint: endpoint.to_string(),
                reason: format!("realtime WebSocket connect failed: {err}"),
            }),
            Err(_) => Err(VoiceError::InvalidResponse {
                endpoint: endpoint.to_string(),
                reason: "realtime WebSocket connect timed out".to_string(),
            }),
        },
    }
}

fn response_create_payload(force_audio: bool) -> Value {
    if force_audio {
        json!({
            "type": "response.create",
            "response": { "output_modalities": ["text", "audio"] },
        })
    } else {
        json!({ "type": "response.create" })
    }
}

fn finish_done_event(
    event: &Value,
    mut spoken_text: String,
    encoder: &mut Lfm3OutputEncoder,
    on_pcmu_frame: OnPcmuFrame<'_>,
) -> RealtimeTurnOutput {
    let completed = event.pointer("/response/status").and_then(Value::as_str) == Some("completed");
    let tool_calls = if completed {
        encoder.flush_tail(&mut |frame| on_pcmu_frame(frame));
        parse_raw_tool_calls(event)
    } else {
        Vec::new()
    };
    // Text can lead the voice by entire sentences even at a "completed" event.
    let cancelled = !completed || (tool_calls.is_empty() && encoder.ends_in_speech());
    if encoder.frames_emitted() == 0 && !spoken_text.is_empty() {
        eprintln!("Realtime model produced text without audio; not recording it as speech");
        spoken_text.clear();
    }
    RealtimeTurnOutput {
        spoken_text: spoken_text.trim().to_string(),
        tool_calls,
        audio_frames_emitted: encoder.frames_emitted(),
        cancelled,
    }
}
