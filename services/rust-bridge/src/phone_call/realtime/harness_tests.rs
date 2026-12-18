use crate::phone_call::audio::RTP_FRAME_SAMPLES;
use crate::phone_call::realtime::farewell::{
    is_mutual_farewell, is_social_closing, recipient_intent, RecipientIntent,
};
use crate::phone_call::realtime::registry::RealtimeStrategyRegistry;
use crate::phone_call::realtime::strategy::{
    BoxFuture, OnPcmuFrame, RealtimeConnectConfig, RealtimeModelSession, RealtimeModelStrategy,
    RealtimeTurnOutput,
};
use crate::phone_call::realtime::turn_runner::should_precheck_utterance;
use crate::phone_call::voice::{VoiceError, VoicePipelineClient, VoicePipelineConfig};
use reqwest::Url;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::Arc;
use std::time::Duration;
use tokio_util::sync::CancellationToken;

struct FakeCustomRealtimeSession;

impl RealtimeModelSession for FakeCustomRealtimeSession {
    fn run_audio_turn<'a>(
        &'a mut self,
        _pcm_8k: &'a [i16],
        _cancel: &'a CancellationToken,
        _on_pcmu_frame: OnPcmuFrame<'a>,
    ) -> BoxFuture<'a, Result<RealtimeTurnOutput, VoiceError>> {
        Box::pin(async {
            Ok(RealtimeTurnOutput {
                spoken_text: "Hello from fake strategy.".to_string(),
                tool_calls: Vec::new(),
                audio_frames_emitted: 0,
                cancelled: false,
            })
        })
    }

    fn run_text_turn<'a>(
        &'a mut self,
        _user_text: &'a str,
        _force_audio: bool,
        _cancel: &'a CancellationToken,
        _on_pcmu_frame: OnPcmuFrame<'a>,
    ) -> BoxFuture<'a, Result<RealtimeTurnOutput, VoiceError>> {
        Box::pin(async {
            Ok(RealtimeTurnOutput {
                spoken_text: "Fake greeting.".to_string(),
                tool_calls: Vec::new(),
                audio_frames_emitted: 0,
                cancelled: false,
            })
        })
    }

    fn submit_tool_output<'a>(
        &'a mut self,
        _call_id: &'a str,
        _output: &'a str,
        _request_spoken_reply: bool,
        _cancel: &'a CancellationToken,
        _on_pcmu_frame: OnPcmuFrame<'a>,
    ) -> BoxFuture<'a, Result<RealtimeTurnOutput, VoiceError>> {
        Box::pin(async {
            Ok(RealtimeTurnOutput {
                spoken_text: String::new(),
                tool_calls: Vec::new(),
                audio_frames_emitted: 0,
                cancelled: false,
            })
        })
    }
}

#[derive(Default)]
struct FakeCustomRealtimeStrategy {
    readiness_checks: AtomicUsize,
}

impl RealtimeModelStrategy for FakeCustomRealtimeStrategy {
    fn id(&self) -> &'static str {
        "fake-custom-realtime"
    }

    fn matches_model(&self, model: &str) -> bool {
        model.starts_with("custom-realtime/")
    }

    fn check_readiness<'a>(
        &'a self,
        _voice_client: &'a VoicePipelineClient,
        _cancel: &'a CancellationToken,
    ) -> BoxFuture<'a, Result<(), VoiceError>> {
        self.readiness_checks.fetch_add(1, Ordering::SeqCst);
        Box::pin(async { Ok(()) })
    }

    fn connect<'a>(
        &'a self,
        _config: &'a RealtimeConnectConfig,
        _cancel: &'a CancellationToken,
    ) -> BoxFuture<'a, Result<Box<dyn RealtimeModelSession>, VoiceError>> {
        Box::pin(async { Ok(Box::new(FakeCustomRealtimeSession) as Box<dyn RealtimeModelSession>) })
    }

    fn transcribe_pcm_8k<'a>(
        &'a self,
        _http: &'a reqwest::Client,
        _base_url: &'a Url,
        _model: &'a str,
        _samples_8k: &'a [i16],
        _timeout: Duration,
        _cancel: &'a CancellationToken,
    ) -> BoxFuture<'a, Result<Option<String>, VoiceError>> {
        Box::pin(async { Ok(Some("fake transcript".to_string())) })
    }

    fn synthesize_filler_frames<'a>(
        &'a self,
        _voice_client: &'a VoicePipelineClient,
        _phrase: &'a str,
        _cancel: &'a CancellationToken,
    ) -> BoxFuture<'a, Option<Vec<[u8; RTP_FRAME_SAMPLES]>>> {
        Box::pin(async { None })
    }
}

#[tokio::test]
async fn strategy_registry_swaps_models_routing_and_readiness_without_touching_voice_client() {
    let default_registry = RealtimeStrategyRegistry::default();
    assert!(default_registry.supports_model("LiquidAI/LFM3-Audio-2B-GGUF:Q8_0"));
    assert!(!default_registry.supports_model("custom-realtime/v1"));

    // LFM3 requires llm_base == tts_base, whereas custom strategies can use distinct endpoints
    // and custom readiness probes (e.g. without a `/models` HTTP route).
    let split_lfm3 = VoicePipelineClient::new(VoicePipelineConfig {
        llm_base_url: "http://127.0.0.1:8000/v1".to_string(),
        tts_base_url: "http://127.0.0.1:9000/v1".to_string(),
        ..VoicePipelineConfig::default()
    })
    .unwrap();
    assert!(!split_lfm3.is_realtime_s2s_in(&default_registry));

    let custom_strategy = Arc::new(FakeCustomRealtimeStrategy::default());
    let strategy_arc: Arc<dyn RealtimeModelStrategy> = custom_strategy.clone();
    let custom_registry = RealtimeStrategyRegistry::new(vec![strategy_arc]);
    let split_custom = VoicePipelineClient::new(VoicePipelineConfig {
        llm_base_url: "http://127.0.0.1:19991/v1".to_string(),
        llm_model: "custom-realtime/v1".to_string(),
        tts_base_url: "http://127.0.0.1:19992/v1".to_string(),
        tts_model: "separate-tts".to_string(),
        ..VoicePipelineConfig::default()
    })
    .unwrap();
    assert!(split_custom.is_realtime_s2s_in(&custom_registry));
    let resolved = custom_registry
        .resolve_for_client(&split_custom)
        .expect("custom strategy resolved");
    assert_eq!(resolved.id(), "fake-custom-realtime");
    assert!(!custom_registry.supports_model("LiquidAI/LFM3-Audio-2B-GGUF:Q8_0"));

    // Production preload path delegates to the registered strategy instead of probing `/models`.
    split_custom
        .preload_models_with_registry(&custom_registry, &CancellationToken::new())
        .await
        .expect("custom strategy readiness succeeds without /models server");
    assert_eq!(custom_strategy.readiness_checks.load(Ordering::SeqCst), 1);
}

#[test]
fn only_a_direct_refusal_of_more_explanation_requests_quiet() {
    for text in [
        "I really don't feel like we need to hear more.",
        "We don't need to hear any more.",
        "I do not want to hear more, thanks.",
    ] {
        assert!(recipient_intent(text) == RecipientIntent::Quiet, "{text}");
    }
    for text in [
        "I feel like we need to hear more.",
        "Don't we need to hear more?",
        "I don't need to hear more, but what about the TV?",
        "I don't want to hear more about that. Tell me something else.",
    ] {
        assert!(recipient_intent(text) == RecipientIntent::Other, "{text}");
    }
}

#[test]
fn a_parting_phrase_can_follow_a_direct_hangup_but_not_turn_feedback_into_one() {
    for text in [
        "Okay, please end the call, goodbye.",
        "Okay, please end the call. Goodbye.",
        "Could you hang up? Take care.",
        "Can you hang up, bye?",
        "End this call, take care!",
    ] {
        assert!(recipient_intent(text) == RecipientIntent::HangUp, "{text}");
    }
    for text in [
        "Please don't end the call, goodbye.",
        "Did you say hang up, bye?",
        "End the call, goodbye, actually wait.",
        "End the call, goodbye is the title.",
        "End the call? Thanks.",
        "End the call. Goodbye. Actually, wait!",
    ] {
        assert!(recipient_intent(text) == RecipientIntent::Other, "{text}");
    }
    for text in [
        "Okay, goodbye.",
        "End the call? Goodbye.",
        "I didn't say end the call. Goodbye.",
        "Please hang up. Actually never mind. Goodbye.",
    ] {
        assert!(recipient_intent(text) == RecipientIntent::Goodbye, "{text}");
    }
}

#[test]
fn acknowledging_a_correction_before_continuing_is_not_a_farewell() {
    assert!(!is_social_closing(
        "No problem! You're starting on Thursday."
    ));
    assert!(is_social_closing("No problem!"));
    assert!(is_social_closing("No problem! Have a great day!"));
}

#[test]
fn harness_farewell_and_precheck_helpers_handle_edge_cases() {
    assert!(is_mutual_farewell(
        Some("Goodbye."),
        "Goodbye! Have a great day!",
    ));
    assert!(is_mutual_farewell(
        Some("Okay, bye!"),
        "Take care, talk to you later!",
    ));
    assert!(!is_mutual_farewell(
        Some("Bye, daddy!"),
        "Goodbye! Have a great day!",
    ));
    assert!(!is_mutual_farewell(
        Some("Can you play Goodbye Yellow Brick Road for me please?"),
        "Sure, I can talk about that song!",
    ));
    assert!(!is_mutual_farewell(
        Some("How is white chocolate made?"),
        "Have a great day!",
    ));
    for feedback in [
        "Why did you hang up?",
        "Please don't hang up.",
        "Did you say goodbye?",
    ] {
        assert!(
            !is_mutual_farewell(Some(feedback), "Goodbye!"),
            "{feedback}",
        );
    }

    assert!(should_precheck_utterance(24_000, true));
    assert!(!should_precheck_utterance(48_000, true));
    assert!(should_precheck_utterance(4_000, false));
    assert!(!should_precheck_utterance(24_000, false));
}
