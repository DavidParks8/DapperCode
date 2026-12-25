#![forbid(unsafe_code)]

use super::intent::{
    is_assistant_farewell, is_explicit_farewell, is_social_closing, is_thanks,
    normalize_farewell_text, recipient_intent, returns_farewell, RecipientIntent,
};
use super::state::RealtimeLoopState;
use super::turn_runner::cancel_active_turn;
use crate::phone_call::room_attention::RoomAttentionTracker;
use crate::phone_call::sip::SipCallHandle;
use crate::phone_call::voice::{is_substantive_reply, AssistantTurnOutput};
use crate::phone_call::{
    normalize_echo_tokens, publish_in_call_card_update, sync_shared_transcript, CallLoopExit,
    ConnectedCallContext, EndTrigger, PendingCallEnd, END_CALL_QUIET_GRACE, PARTIAL_SPEECH,
};
use std::time::Instant;

pub(super) async fn finish_cancelled_call(
    ctx: &ConnectedCallContext,
    sip_handle: &SipCallHandle,
    state: &mut RealtimeLoopState,
) -> CallLoopExit {
    cancel_active_turn(state, sip_handle);
    let _ = sip_handle.hangup().await;
    let end_reason = match ctx.slot.end_trigger.get().copied() {
        Some(EndTrigger::MobileHangup) => "mobile_hangup",
        Some(EndTrigger::AgentHangup) => "agent_hangup",
        Some(EndTrigger::ThreadRetired) => "thread_retired",
        Some(EndTrigger::Shutdown) | None => "bridge_shutdown",
    };
    CallLoopExit::Completed {
        end_reason: end_reason.to_string(),
        outcome_summary: None,
    }
}

pub(super) async fn finish_deadline_call(
    sip_handle: &SipCallHandle,
    state: &mut RealtimeLoopState,
) -> CallLoopExit {
    cancel_active_turn(state, sip_handle);
    let _ = sip_handle.hangup().await;
    CallLoopExit::Completed {
        end_reason: "max_duration_reached".to_string(),
        outcome_summary: Some("Maximum call duration reached.".to_string()),
    }
}

pub(super) async fn finish_pending_end(
    sip_handle: &SipCallHandle,
    state: &mut RealtimeLoopState,
) -> CallLoopExit {
    let end = state.pending_end.take().expect("guarded by is_some");
    let _ = sip_handle.hangup().await;
    CallLoopExit::Completed {
        end_reason: end.reason,
        outcome_summary: Some(end.summary),
    }
}

pub(super) async fn record_user_text(
    ctx: &ConnectedCallContext,
    state: &mut RealtimeLoopState,
    text: &str,
) {
    state.dialog.conversation.push_callee_utterance(text);
    sync_shared_transcript(&ctx.slot, state.dialog.conversation.transcript());
    publish_in_call_card_update(ctx, state.dialog.conversation.transcript()).await;
}

pub(super) async fn record_cancelled_speech(
    ctx: &ConnectedCallContext,
    state: &mut RealtimeLoopState,
    spoken_text: &str,
) {
    if spoken_text.is_empty() {
        return;
    }
    let now = Instant::now();
    state
        .audio
        .echo_tracker
        .record_assistant_speech(spoken_text, now);
    // Realtime text can run several sentences ahead of RTP. There are no word timestamps.
    state
        .dialog
        .attention
        .note_assistant_turn_finished(PARTIAL_SPEECH, now);
    state
        .dialog
        .conversation
        .record_active_assistant_interrupted(PARTIAL_SPEECH);
    sync_shared_transcript(&ctx.slot, state.dialog.conversation.transcript());
    publish_in_call_card_update(ctx, state.dialog.conversation.transcript()).await;
}

pub(super) async fn record_completed_speech(
    ctx: &ConnectedCallContext,
    state: &mut RealtimeLoopState,
    spoken_text: &str,
) {
    if spoken_text.is_empty() {
        return;
    }
    let now = Instant::now();
    state
        .audio
        .echo_tracker
        .note_completed_speech(spoken_text, now);
    state
        .dialog
        .attention
        .note_assistant_turn_finished(spoken_text, now);
    state
        .dialog
        .conversation
        .record_assistant_turn(&AssistantTurnOutput {
            full_text: spoken_text.to_string(),
            clauses: vec![spoken_text.to_string()],
            tool_calls: Vec::new(),
            raw_tool_calls: Vec::new(),
        });
    sync_shared_transcript(&ctx.slot, state.dialog.conversation.transcript());
    publish_in_call_card_update(ctx, state.dialog.conversation.transcript()).await;
    if let Some(end) = &mut state.pending_end {
        end.deadline = tokio::time::Instant::now() + END_CALL_QUIET_GRACE;
    }
}

pub(super) fn maybe_arm_mutual_farewell(
    state: &mut RealtimeLoopState,
    had_tools: bool,
    spoken_text: &str,
) {
    if had_tools || state.pending_end.is_some() {
        return;
    }
    if is_mutual_farewell(state.dialog.directed_callee_text(), spoken_text) {
        state.pending_end = Some(goodbye_end());
    }
}

#[must_use]
pub fn is_mutual_farewell(callee_text: Option<&str>, assistant_text: &str) -> bool {
    let Some(callee) = callee_text else {
        return false;
    };
    !RoomAttentionTracker::new("").is_other_person_address(callee)
        && is_explicit_farewell(callee)
        && is_assistant_farewell(assistant_text)
}

pub(super) fn stop_reply(state: &mut RealtimeLoopState, sip_handle: &SipCallHandle) {
    cancel_active_turn(state, sip_handle);
    state.discard_pending_reply();
    state.audio.deferred = None;
}

fn end_after_request(
    state: &mut RealtimeLoopState,
    sip_handle: &SipCallHandle,
    request: String,
    end: PendingCallEnd,
) {
    stop_reply(state, sip_handle);
    state.dialog.callee_has_spoken = true;
    state.dialog.last_callee_text = Some(request);
    state.pending_end = Some(end);
}

fn goodbye_end() -> PendingCallEnd {
    PendingCallEnd {
        reason: "callee_goodbye".to_string(),
        summary: "Recipient said goodbye and the call wrapped up.".to_string(),
        deadline: tokio::time::Instant::now() + END_CALL_QUIET_GRACE,
    }
}

pub(super) fn handle_control(
    state: &mut RealtimeLoopState,
    sip_handle: &SipCallHandle,
    text: &str,
    intent: RecipientIntent,
) -> bool {
    // We already said goodbye. Once they say it back, there is nothing left to add.
    if intent != RecipientIntent::HangUp
        && is_assistant_farewell(&state.audio.echo_tracker.recent_text)
        && returns_farewell(text)
    {
        end_after_request(state, sip_handle, text.to_string(), goodbye_end());
        return true;
    }
    match intent {
        RecipientIntent::HangUp => {
            let end = PendingCallEnd {
                reason: "callee_requested_hangup".to_string(),
                summary: "Recipient asked to end the call.".to_string(),
                deadline: tokio::time::Instant::now() + END_CALL_QUIET_GRACE,
            };
            end_after_request(state, sip_handle, text.to_string(), end);
            true
        }
        RecipientIntent::Quiet => {
            stop_reply(state, sip_handle);
            state.dialog.callee_has_spoken = true;
            state.dialog.last_callee_text = Some(text.to_string());
            true
        }
        RecipientIntent::Acknowledgement | RecipientIntent::Goodbye => {
            if let Some(end) = &mut state.pending_end {
                end.deadline = tokio::time::Instant::now() + END_CALL_QUIET_GRACE;
                return true;
            }
            intent == RecipientIntent::Acknowledgement
                && (is_social_closing(&state.audio.echo_tracker.recent_text)
                    || state
                        .previous_request()
                        .is_some_and(|last| is_thanks(&normalize_farewell_text(last))))
        }
        RecipientIntent::Other => false,
    }
}

pub(super) fn reopens_closing(state: &RealtimeLoopState, text: &str) -> bool {
    let words = normalize_echo_tokens(text).join(" ");
    let request = words.strip_prefix("please ").unwrap_or(&words);
    if text.trim_end().ends_with('?')
        || [
            "wait",
            "no",
            "actually",
            "hold on",
            "dont",
            "do not",
            "keep talking",
            "stay on",
            "continue",
            "i meant",
            "i changed my mind",
            "one more",
            "i forgot",
            "lily",
        ]
        .iter()
        .any(|prefix| {
            request
                .strip_prefix(prefix)
                .is_some_and(|rest| rest.is_empty() || rest.starts_with(' '))
        })
    {
        return true;
    }
    // An explicit disconnect is stronger than a conversational goodbye. Unrelated room
    // speech is not a change of mind just because the recognizer found two words.
    let requested_hangup = state
        .dialog
        .directed_callee_text()
        .is_some_and(|last| recipient_intent(last) == RecipientIntent::HangUp);
    !requested_hangup && is_substantive_reply(text)
}
