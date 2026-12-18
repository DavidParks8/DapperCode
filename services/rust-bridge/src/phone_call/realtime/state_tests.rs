use super::RealtimeAudioState;
use std::time::{Duration, Instant};

#[test]
fn echo_window_and_pending_speech_state_track_recent_outbound_audio() {
    let mut audio = RealtimeAudioState::new();
    let now = Instant::now();

    assert!(!audio.within_realtime_echo_window(now));
    audio.echo_tracker.note_outbound_audio(now);
    assert!(audio.within_realtime_echo_window(now + Duration::from_secs(1)));
    assert!(!audio.within_realtime_echo_window(now + Duration::from_secs(2)));

    audio.note_pending_speech(true, now + Duration::from_secs(1));
    assert!(audio.utterance_near_outbound);
    audio.note_pending_speech(false, now + Duration::from_secs(1));
    assert!(!audio.utterance_near_outbound);

    audio.note_pending_speech(true, now + Duration::from_secs(2));
    assert!(!audio.utterance_near_outbound);
    audio.utterance_near_outbound = true;
    assert!(audio.take_utterance_near_outbound(now + Duration::from_secs(2)));
    assert!(!audio.take_utterance_near_outbound(now + Duration::from_secs(2)));
}
