#![forbid(unsafe_code)]

use super::state::RealtimeLoopState;
use super::strategy::{OnPcmuFrame, RealtimeModelSession, RealtimeTurnOutput};
use super::turn_runner::cancel_active_turn;
use crate::phone_call::room_attention::RoomAttentionTracker;
use crate::phone_call::sip::SipCallHandle;
use crate::phone_call::voice::{is_substantive_reply, AssistantTurnOutput, VoiceError};
use crate::phone_call::{
    normalize_echo_tokens, publish_in_call_card_update, sync_shared_transcript, CallLoopExit,
    ConnectedCallContext, EndTrigger, PendingCallEnd, END_CALL_QUIET_GRACE, PARTIAL_SPEECH,
};
use std::time::Instant;
use tokio_util::sync::CancellationToken;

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
        state.pending_end = Some(PendingCallEnd {
            reason: "callee_goodbye".to_string(),
            summary: "Recipient said goodbye and the call wrapped up.".to_string(),
            deadline: tokio::time::Instant::now() + END_CALL_QUIET_GRACE,
        });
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

#[derive(Clone, Copy, PartialEq, Eq)]
pub(super) enum RecipientIntent {
    HangUp,
    Goodbye,
    Quiet,
    Acknowledgement,
    Other,
}

pub(super) fn is_explicit_farewell(text: &str) -> bool {
    matches!(
        recipient_intent(text),
        RecipientIntent::HangUp | RecipientIntent::Goodbye,
    )
}

pub(super) fn recipient_intent(text: &str) -> RecipientIntent {
    const COURTESIES: &[&str] = &["", "please", "thanks", "thank you"];
    let mut clauses = text
        .split_inclusive(['.', '!', '?', ';'])
        .rev()
        .filter_map(|part| {
            let words = normalize_farewell_text(part);
            (!COURTESIES.contains(&words.as_str()))
                .then(|| clause_intent(&words, part.ends_with('?')))
        });
    let last = clauses.next().unwrap_or(RecipientIntent::Acknowledgement);
    // ASR can put a period or a comma between "end the call" and "goodbye".
    if last == RecipientIntent::Goodbye && clauses.next() == Some(RecipientIntent::HangUp) {
        return RecipientIntent::HangUp;
    }
    last
}

fn clause_intent(mut request: &str, question: bool) -> RecipientIntent {
    for prefix in ["well ", "okay ", "ok ", "lily "] {
        request = request.strip_prefix(prefix).unwrap_or(request);
    }
    for suffix in [" lily", " thanks", " thank you", " please", " now"] {
        request = request.strip_suffix(suffix).unwrap_or(request);
    }
    if matches!(request, "ok" | "okay" | "you too") || is_thanks(request) {
        return RecipientIntent::Acknowledgement;
    }
    for prefix in ["thanks ", "thank you ", "please "] {
        request = request.strip_prefix(prefix).unwrap_or(request);
    }
    let command = ["can you ", "could you ", "would you "]
        .iter()
        .find_map(|prefix| request.strip_prefix(prefix));
    let action = command.unwrap_or(request);
    let action = action.strip_prefix("please ").unwrap_or(action);
    if command.is_none() && question {
        return RecipientIntent::Other;
    }
    if is_hangup_command(action) {
        return RecipientIntent::HangUp;
    }
    if is_quiet_request(action) {
        return RecipientIntent::Quiet;
    }
    if is_goodbye(request) {
        return RecipientIntent::Goodbye;
    }
    RecipientIntent::Other
}

fn is_quiet_request(action: &str) -> bool {
    if matches!(
        action,
        "stop" | "stop talking" | "stop speaking" | "be quiet" | "stay quiet" | "thats enough",
    ) {
        return true;
    }
    // Declining more detail is not a refusal to continue the call. Match the whole
    // statement so a follow-up like "but tell me about ..." still gets a response.
    let Some(("i" | "we", rest)) = action.split_once(' ') else {
        return false;
    };
    let rest = rest.strip_prefix("really ").unwrap_or(rest);
    let Some(negative) = rest
        .strip_prefix("dont ")
        .or_else(|| rest.strip_prefix("do not "))
    else {
        return false;
    };
    matches!(
        negative.split_once(" to hear "),
        Some((
            "want"
                | "need"
                | "feel like we need"
                | "feel like i need"
                | "think we need"
                | "think i need",
            "more" | "any more" | "anymore",
        )),
    )
}

fn is_goodbye(request: &str) -> bool {
    matches!(
        request,
        "goodbye"
            | "good bye"
            | "bye"
            | "bye bye"
            | "see ya"
            | "see you later"
            | "talk to you later"
            | "take care"
            | "gotta go"
            | "i gotta go"
            | "i have to go"
            | "i need to go"
            | "im ready to wrap up"
            | "wrap up"
            | "lets wrap up",
    )
}

pub(super) fn is_thanks(request: &str) -> bool {
    matches!(
        request,
        "thanks"
            | "thank you"
            | "thanks again"
            | "thank you very much"
            | "thanks so much"
            | "thank you so much",
    )
}

fn is_hangup_command(mut request: &str) -> bool {
    for prefix in ["i want to ", "lets "] {
        request = request.strip_prefix(prefix).unwrap_or(request);
    }
    // ASR can join a direct request and a parting phrase into one sentence.
    [
        "hang up",
        "end the call",
        "end this call",
        "end call",
        "stop the call",
        "stop calling",
        "stop calling me",
    ]
    .iter()
    .any(|command| {
        request
            .strip_prefix(command)
            .is_some_and(|rest| rest.is_empty() || rest.strip_prefix(' ').is_some_and(is_goodbye))
    })
}

pub(super) fn is_social_closing(text: &str) -> bool {
    // A welcome often has an extra offer of help. "No problem!" can also
    // introduce a substantive reply, which doesn't need closing recovery.
    let first = text.split(['.', '!', '?']).next().unwrap_or(text);
    matches!(
        normalize_farewell_text(first).as_str(),
        "youre welcome" | "youre very welcome" | "my pleasure",
    ) || normalize_farewell_text(text) == "no problem"
        || is_assistant_farewell(text)
}

pub(super) fn stop_reply(state: &mut RealtimeLoopState, sip_handle: &SipCallHandle) {
    cancel_active_turn(state, sip_handle);
    state.discard_pending_reply();
    state.audio.deferred = None;
}

pub(super) fn handle_control(
    state: &mut RealtimeLoopState,
    sip_handle: &SipCallHandle,
    text: &str,
    intent: RecipientIntent,
) -> bool {
    match intent {
        RecipientIntent::HangUp | RecipientIntent::Quiet => {
            stop_reply(state, sip_handle);
            state.dialog.callee_has_spoken = true;
            state.dialog.last_callee_text = Some(text.to_string());
            if intent == RecipientIntent::HangUp {
                state.pending_end = Some(PendingCallEnd {
                    reason: "callee_requested_hangup".to_string(),
                    summary: "Recipient asked to end the call.".to_string(),
                    deadline: tokio::time::Instant::now() + END_CALL_QUIET_GRACE,
                });
            }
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

pub(super) async fn respond_after_closing(
    session: &mut dyn RealtimeModelSession,
    text: &str,
    cancel: &CancellationToken,
    emit: OnPcmuFrame<'_>,
) -> Result<RealtimeTurnOutput, VoiceError> {
    // The speech-to-speech model can hear thanks even when ASR heard a correction.
    // Ground this recovery in the transcript, and check it before playing another farewell.
    let prompt = format!(
        "Recipient: {text}\n\
         If they are correcting you, say sorry and ask what they said in a few words. \
         Otherwise answer their latest words in one short sentence.",
    );
    let mut frames = Vec::new();
    let mut out = session
        .run_text_turn(&prompt, true, cancel, &mut |frame| frames.push(frame))
        .await?;
    if out.cancelled || is_social_closing(&out.spoken_text) {
        out.spoken_text.clear();
        out.audio_frames_emitted = 0;
    } else {
        frames.into_iter().for_each(emit);
    }
    Ok(out)
}

fn is_assistant_farewell(text: &str) -> bool {
    let normalized = normalize_farewell_text(text);
    const PHRASES: &[&str] = &[
        "goodbye",
        "good bye",
        "bye",
        "have a great day",
        "have a good day",
        "have a nice day",
        "have a wonderful day",
        "talk to you later",
        "take care",
    ];
    PHRASES.iter().any(|phrase| {
        normalized
            .strip_suffix(phrase)
            .is_some_and(|start| start.is_empty() || start.ends_with(' '))
    })
}

fn normalize_farewell_text(text: &str) -> String {
    text.chars()
        .filter(|ch| !matches!(*ch, '\'' | '’'))
        .map(|ch| {
            if ch.is_alphanumeric() {
                ch.to_ascii_lowercase()
            } else {
                ' '
            }
        })
        .collect::<String>()
        .split_whitespace()
        .collect::<Vec<_>>()
        .join(" ")
}
