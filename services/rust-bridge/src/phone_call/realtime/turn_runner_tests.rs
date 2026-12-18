use super::super::lfm3_strategy::Lfm3AudioStrategy;
use super::super::state::{
    DeferredUtterance, PendingShortCheck, PrecheckKind, RealtimeAudioState, RealtimeDialogState,
    RealtimeLoopState, RealtimeTurnRequest,
};
use super::super::tools::RealtimeToolRegistry;
use super::{
    append_bounded_samples, combine_with_deferred, poll_active_realtime_turn, poll_short_check,
    queue_opening_greeting,
};
use crate::phone_call::audio::{RTP_FRAME_SAMPLES, VAD_MAX_UTTERANCE_SAMPLES};
use crate::phone_call::room_attention::{RoomAttentionTracker, UtteranceAcoustics};
use crate::phone_call::voice::{VoiceCallPromptParams, VoiceConversation, VoiceError};
use std::sync::Arc;
use std::time::Instant;

#[test]
fn deferred_audio_is_combined_in_order_and_stays_within_the_utterance_limit() {
    let mut deferred = Vec::new();
    assert_eq!(combine_with_deferred(&mut deferred, vec![1, 2]), [1, 2]);

    deferred = vec![3; VAD_MAX_UTTERANCE_SAMPLES - 1];
    let combined = combine_with_deferred(&mut deferred, vec![4, 5]);
    assert_eq!(combined.len(), VAD_MAX_UTTERANCE_SAMPLES);
    assert_eq!(combined[0], 3);
    assert_eq!(combined.last(), Some(&4));
    assert!(deferred.is_empty());

    let mut full = vec![6; VAD_MAX_UTTERANCE_SAMPLES];
    append_bounded_samples(&mut full, &[7]);
    assert_eq!(full.len(), VAD_MAX_UTTERANCE_SAMPLES);
    assert_eq!(full.last(), Some(&6));
}

#[tokio::test]
async fn polling_empty_slots_remains_pending() {
    let mut short_check = None;
    tokio::select! {
        biased;
        _ = poll_short_check(&mut short_check) => panic!("empty short-check slot completed"),
        () = tokio::task::yield_now() => {}
    }

    let mut active_turn = None;
    tokio::select! {
        biased;
        _ = poll_active_realtime_turn(&mut active_turn) => panic!("empty active-turn slot completed"),
        () = tokio::task::yield_now() => {}
    }
}

fn opening_state(first_message: Option<&str>) -> RealtimeLoopState {
    let prompt_params = VoiceCallPromptParams {
        user_display_name: "Caller".to_string(),
        callee_name: Some("Recipient".to_string()),
        objective: "Check in".to_string(),
        first_message: first_message.map(str::to_string),
        context: None,
    };
    RealtimeLoopState {
        dialog: RealtimeDialogState {
            strategy: Arc::new(Lfm3AudioStrategy),
            tools: RealtimeToolRegistry::default(),
            conversation: VoiceConversation::new(prompt_params.clone()),
            prompt_params,
            callee_has_spoken: false,
            last_callee_text: None,
            delivery_topic: None,
            pending_tools: None,
            cancelled_tool_outputs: Vec::new(),
            attention: RoomAttentionTracker::new("Caller"),
        },
        audio: RealtimeAudioState::new(),
        transport_on_hold: false,
        opening_greeting_pending: true,
        opening_window_elapsed: false,
        pending_turn: None,
        pending_end: None,
        session: None,
        active_turn: None,
    }
}

#[tokio::test]
async fn opening_greeting_waits_for_available_audio_and_uses_configured_text() {
    let mut on_hold = opening_state(Some("Hello."));
    on_hold.transport_on_hold = true;
    queue_opening_greeting(&mut on_hold);
    assert!(on_hold.pending_turn.is_none());
    assert!(on_hold.opening_greeting_pending);

    let mut pending_speech = opening_state(Some("Hello."));
    pending_speech
        .audio
        .vad
        .process_frame(&[2_400; RTP_FRAME_SAMPLES], false, 0);
    assert!(pending_speech.audio.vad.has_pending_speech());
    queue_opening_greeting(&mut pending_speech);
    assert!(pending_speech.pending_turn.is_none());
    assert!(pending_speech.opening_greeting_pending);

    let mut pending_check = opening_state(Some("Hello."));
    pending_check.audio.start_precheck(PendingShortCheck {
        samples_8k: Vec::new(),
        acoustics: UtteranceAcoustics {
            active_p50_mean: 0,
            active_p90_mean: 0,
            peak_abs: 0,
            active_frames: 0,
        },
        captured_at: Instant::now(),
        near_assistant_audio: false,
        kind: PrecheckKind::Short,
        handle: tokio::spawn(async { Ok::<Option<String>, VoiceError>(None) }),
    });
    queue_opening_greeting(&mut pending_check);
    assert!(pending_check.pending_turn.is_none());
    assert!(pending_check.opening_greeting_pending);

    let mut incomplete = opening_state(Some("Hello."));
    incomplete.audio.deferred = Some(DeferredUtterance {
        samples_8k: vec![900],
        text: "I need to".to_string(),
        deadline: tokio::time::Instant::now(),
    });
    queue_opening_greeting(&mut incomplete);
    assert!(incomplete.pending_turn.is_none());
    assert!(incomplete.opening_greeting_pending);

    let mut configured = opening_state(Some("  Good morning.  "));
    queue_opening_greeting(&mut configured);
    assert!(!configured.opening_greeting_pending);
    let Some(RealtimeTurnRequest::Text {
        prompt,
        force_audio,
    }) = configured.pending_turn
    else {
        panic!("configured greeting queues a text turn");
    };
    assert_eq!(
        prompt,
        "The call just connected. Give one warm, brief greeting, then listen. Ask at most one question. Guidance: Good morning.",
    );
    assert!(force_audio);

    let mut default_greeting = opening_state(Some(" \t "));
    queue_opening_greeting(&mut default_greeting);
    let Some(RealtimeTurnRequest::Text {
        prompt,
        force_audio,
    }) = default_greeting.pending_turn
    else {
        panic!("blank greeting queues the default text turn");
    };
    assert_eq!(
        prompt,
        "The call just connected. Greet the other person warmly and briefly.",
    );
    assert!(force_audio);
}
