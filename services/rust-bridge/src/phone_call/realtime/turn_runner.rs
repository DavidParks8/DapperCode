#![forbid(unsafe_code)]

use super::farewell::{is_social_closing, record_user_text, respond_after_closing};
use super::recipient::{handle_recipient_text, respond_while_recognizing};
use super::state::{
    ActiveRealtimeTurn, AsrResult, AsrTask, PendingShortCheck, PrecheckKind, RealtimeLoopState,
    RealtimeTurnRequest, RecipientInput, ToolOutputSubmission,
};
use super::strategy::{RealtimeModelSession, RealtimeTurnOutput};
use super::tool_loop::submit_tool_outputs_batch;
use crate::phone_call::audio::{
    mulaw_frame_mean_abs, VadEvent, RTP_FRAME_SAMPLES, VAD_MAX_UTTERANCE_SAMPLES,
    VAD_PREROLL_FRAMES,
};
use crate::phone_call::room_attention::{AttentionDecision, UtteranceAcoustics};
use crate::phone_call::sip::{InboundRtpAudioFrame, SipCallHandle, RTP_FRAME_INTERVAL};
use crate::phone_call::voice::VoiceError;
use crate::phone_call::{
    publish_in_call_card_update, quiet_media_timeout, set_call_hold, wait_for_outbound_media_drain,
    ConnectedCallContext,
};
use std::sync::Arc;
use std::time::{Duration, Instant};
use tokio::sync::oneshot;
use tokio_util::sync::CancellationToken;

const SHORT_SPEECH_CHECK_SAMPLES: usize = 16_000; // 2.0 s of net speech @ 8 kHz
const MAX_ECHO_PRECHECK_SAMPLES: usize = 40_000; // 5.0 s: longer clips are unambiguously human speech
const MAX_DEFERRED_AUDIO_SAMPLES: usize = VAD_MAX_UTTERANCE_SAMPLES;
const RECOGNITION_TIMEOUT: Duration = Duration::from_secs(6);

#[must_use]
pub fn should_precheck_utterance(net_speech_samples: usize, near_assistant: bool) -> bool {
    net_speech_samples < SHORT_SPEECH_CHECK_SAMPLES
        || (near_assistant && net_speech_samples < MAX_ECHO_PRECHECK_SAMPLES)
}

pub(super) fn cancel_active_turn(state: &mut RealtimeLoopState, sip_handle: &SipCallHandle) {
    if let Some(turn) = &state.active_turn {
        turn.cancel.cancel();
    }
    if let Some(batch) = state.dialog.pending_tools.take() {
        state
            .dialog
            .cancelled_tool_outputs
            .extend(batch.cancel_all());
    }
    sip_handle.clear_outbound_audio();
}

pub(super) async fn process_inbound_frame(
    ctx: &ConnectedCallContext,
    sip_handle: &SipCallHandle,
    state: &mut RealtimeLoopState,
    frame: InboundRtpAudioFrame,
) -> Option<(Vec<i16>, bool)> {
    let now = Instant::now();
    let outbound_mean = mulaw_frame_mean_abs(&frame.outbound_pcmu);
    if frame.outbound_playing {
        state.audio.echo_tracker.note_outbound_audio(now);
    }
    let event = state.audio.vad.process_mulaw_frame(
        &frame.inbound_pcmu,
        frame.outbound_playing,
        outbound_mean,
    );
    if state.audio.vad.last_frame_voiced() {
        state.audio.discard_preview();
        state.audio.speech_quiet_deadline =
            Some(tokio::time::Instant::now() + quiet_media_timeout(&state.audio.vad));
    } else if state.audio.deferred.is_none() && state.audio.current_asr.is_none() {
        if let Some(samples) = state.audio.vad.transcription_preview() {
            let acoustics = UtteranceAcoustics::from_pcm_8k(samples);
            if !state
                .dialog
                .attention
                .should_drop_before_asr(&acoustics, now)
            {
                // A preview has no turn identity until VAD actually finishes the utterance.
                state.audio.preview = Some(spawn_recognition(ctx, state, samples.to_vec()));
            }
        }
    }
    match event {
        Some(VadEvent::BargeIn) => {
            state.note_barge_in(now);
            cancel_active_turn(state, sip_handle);
            publish_in_call_card_update(ctx, state.dialog.conversation.transcript()).await;
            None
        }
        Some(VadEvent::UtteranceComplete(samples)) => {
            state.audio.speech_quiet_deadline = None;
            let near = state.audio.take_utterance_near_outbound(now);
            Some((samples, near))
        }
        None => {
            let pending = state.audio.vad.has_pending_speech();
            state.audio.note_pending_speech(pending, now);
            None
        }
    }
}

pub(super) fn handle_completed_utterance(
    ctx: &ConnectedCallContext,
    sip_handle: &SipCallHandle,
    state: &mut RealtimeLoopState,
    samples_8k: Vec<i16>,
    near_assistant: bool,
) {
    let now = Instant::now();
    let acoustics = UtteranceAcoustics::from_pcm_8k(&samples_8k);
    if state
        .dialog
        .attention
        .should_drop_before_asr(&acoustics, now)
    {
        state.audio.discard_preview();
        return;
    }
    let overhead_frames = VAD_PREROLL_FRAMES.saturating_add(state.audio.vad.hangover_frames());
    let net_speech_samples = samples_8k
        .len()
        .saturating_sub(overhead_frames.saturating_mul(RTP_FRAME_SAMPLES));
    let (samples_8k, kind) = match state.audio.deferred.take() {
        Some(mut prefix) => {
            state.audio.discard_preview();
            (
                combine_with_deferred(&mut prefix.samples_8k, samples_8k),
                PrecheckKind::Continuation,
            )
        }
        None if net_speech_samples < SHORT_SPEECH_CHECK_SAMPLES => {
            (samples_8k, PrecheckKind::Short)
        }
        None => (samples_8k, PrecheckKind::Long),
    };
    let handle = state
        .audio
        .preview
        .take()
        .unwrap_or_else(|| spawn_recognition(ctx, state, samples_8k.clone()));
    let check = PendingShortCheck {
        samples_8k,
        acoustics,
        captured_at: now,
        near_assistant_audio: near_assistant,
        kind,
        handle,
    };
    dispatch_recognition(ctx, sip_handle, state, check, net_speech_samples);
}

fn dispatch_recognition(
    ctx: &ConnectedCallContext,
    sip_handle: &SipCallHandle,
    state: &mut RealtimeLoopState,
    check: PendingShortCheck,
    net_speech_samples: usize,
) {
    let needs_transcript = matches!(check.kind, PrecheckKind::Continuation)
        || state.pending_end.is_some()
        || is_social_closing(&state.audio.echo_tracker.recent_text);
    if check.handle.is_finished()
        || needs_transcript
        || should_precheck_utterance(net_speech_samples, check.near_assistant_audio)
        || state
            .dialog
            .attention
            .should_precheck_for_side_talk(&check.acoustics, check.captured_at)
    {
        state.audio.start_precheck(check);
        return;
    }
    state
        .dialog
        .attention
        .note_directed_user_turn(&check.acoustics, check.captured_at);
    let (approve, ready) = oneshot::channel();
    // Keep the conversational context with this recognition, never as authority for a tool.
    let previous_request = state.previous_request().map(str::to_owned);
    enqueue_recipient_turn(
        ctx,
        sip_handle,
        state,
        RecipientInput::UnconfirmedAudio(check.samples_8k.clone(), ready),
    );
    state
        .audio
        .start_background_asr(check, previous_request, approve);
}

fn spawn_recognition(
    ctx: &ConnectedCallContext,
    state: &RealtimeLoopState,
    samples_8k: Vec<i16>,
) -> AsrTask {
    let strategy = Arc::clone(&state.dialog.strategy);
    let http = ctx.voice_client.http_client().clone();
    let base = ctx.voice_client.llm_base_url().clone();
    let model = ctx.voice_client.llm_model().to_string();
    let cancel = ctx.slot.cancel.child_token();
    // A preview starts during the listening window. Don't charge that head start
    // against the time a recognizer normally gets after the utterance ends.
    let remaining =
        u32::try_from(state.audio.vad.remaining_hangover_frames()).expect("bounded hangover");
    let timeout = RECOGNITION_TIMEOUT + RTP_FRAME_INTERVAL * remaining;
    tokio::spawn(async move {
        strategy
            .transcribe_pcm_8k(&http, &base, &model, &samples_8k, timeout, &cancel)
            .await
    })
}

pub(super) async fn handle_short_check_result(
    ctx: &ConnectedCallContext,
    sip_handle: &SipCallHandle,
    state: &mut RealtimeLoopState,
    result: AsrResult,
) {
    let Some(check) = state.audio.short_check.take() else {
        return;
    };
    let current = state.audio.finish_asr(check.handle.id());
    let Ok(Ok(Some(text))) = result else {
        if !matches!(result, Ok(Ok(None) | Err(VoiceError::Cancelled))) {
            eprintln!("Realtime speech precheck failed; no hang-up authorized by this audio");
        }
        if current && !matches!(check.kind, PrecheckKind::Short) && state.pending_end.is_none() {
            enqueue_recipient_turn(
                ctx,
                sip_handle,
                state,
                RecipientInput::Audio(check.samples_8k),
            );
        }
        return;
    };
    if is_ignored_precheck_utterance(state, &text, &check) {
        return;
    }
    if !current {
        record_user_text(ctx, state, &text).await;
        return;
    }
    handle_recipient_text(
        ctx,
        sip_handle,
        state,
        text,
        check.samples_8k,
        Some(check.kind),
        None,
    )
    .await;
}

fn is_ignored_precheck_utterance(
    state: &mut RealtimeLoopState,
    text: &str,
    check: &PendingShortCheck,
) -> bool {
    state.audio.echo_tracker.matches_self_echo(
        text,
        check.near_assistant_audio,
        None,
        Instant::now(),
    ) || state.dialog.attention.classify_transcribed_utterance(
        text,
        &check.acoustics,
        check.captured_at,
    ) == AttentionDecision::SideConversation
}

pub(super) fn enqueue_recipient_turn(
    ctx: &ConnectedCallContext,
    sip_handle: &SipCallHandle,
    state: &mut RealtimeLoopState,
    input: RecipientInput,
) {
    state.supersede_closing();
    cancel_active_turn(state, sip_handle);
    state.audio.deferred = None;
    state.opening_window_elapsed = true;
    state.dialog.callee_has_spoken = true;
    if state.dialog.conversation.is_on_hold() && !state.transport_on_hold {
        set_call_hold(&ctx.slot, &mut state.dialog.conversation, false);
        state.audio.vad.set_ivr_mode(false);
    }
    state.queue_reply(input);
}

pub(super) fn queue_opening_greeting(state: &mut RealtimeLoopState) {
    if state.waiting_for_recipient() {
        return;
    }
    state.opening_greeting_pending = false;
    let cue = match state
        .dialog
        .prompt_params
        .first_message
        .as_deref()
        .map(str::trim)
        .filter(|text| !text.is_empty())
    {
        Some(first) => {
            format!(
                "The call just connected. Give one warm, brief greeting, then listen. \
                 Ask at most one question. Guidance: {first}",
            )
        }
        None => "The call just connected. Greet the other person warmly and briefly.".to_string(),
    };
    state.pending_turn = Some(RealtimeTurnRequest::Text {
        prompt: cue,
        force_audio: true,
    });
}

pub(super) fn maybe_dispatch_pending_turn(
    ctx: &ConnectedCallContext,
    sip_handle: &SipCallHandle,
    state: &mut RealtimeLoopState,
) {
    if state.waiting_for_recipient() || state.active_turn.is_some() || state.session.is_none() {
        return;
    }
    if state.opening_greeting_pending
        && state.opening_window_elapsed
        && state.pending_turn.is_none()
    {
        queue_opening_greeting(state);
    }
    let Some(request) = state.pending_turn.take() else {
        return;
    };
    let session = state.session.take().expect("checked is_some");
    state.active_turn = Some(spawn_realtime_turn(
        session,
        request,
        sip_handle,
        &ctx.slot.cancel,
    ));
}

fn spawn_realtime_turn(
    session: Box<dyn RealtimeModelSession>,
    request: RealtimeTurnRequest,
    sip_handle: &SipCallHandle,
    parent_cancel: &CancellationToken,
) -> ActiveRealtimeTurn {
    let cancel = parent_cancel.child_token();
    let is_reaction = matches!(
        request,
        RealtimeTurnRequest::Recipient {
            input: RecipientInput::Reaction(..),
            ..
        },
    );
    let rtp = sip_handle.clone();
    let handle = tokio::spawn(execute_realtime_turn(session, request, rtp, cancel.clone()));
    ActiveRealtimeTurn {
        cancel,
        is_reaction,
        handle,
        discarded_at_start: sip_handle.outbound_playback_state().discarded_frames,
    }
}

async fn execute_realtime_turn(
    mut session: Box<dyn RealtimeModelSession>,
    request: RealtimeTurnRequest,
    rtp: SipCallHandle,
    task_cancel: CancellationToken,
) -> (
    Box<dyn RealtimeModelSession>,
    Result<RealtimeTurnOutput, VoiceError>,
) {
    let mut first = true;
    let mut emit_frame = |frame| {
        rtp.enqueue_realtime_frame(frame, std::mem::take(&mut first), &task_cancel);
    };
    let result = match request {
        RealtimeTurnRequest::Recipient {
            input,
            prior_tool_outputs,
        } => {
            run_recipient_request(
                session.as_mut(),
                input,
                &prior_tool_outputs,
                &task_cancel,
                &mut emit_frame,
            )
            .await
        }
        RealtimeTurnRequest::Text {
            prompt,
            force_audio,
        } => {
            session
                .run_text_turn(&prompt, force_audio, &task_cancel, &mut emit_frame)
                .await
        }
        RealtimeTurnRequest::ToolOutputs {
            outputs,
            request_spoken_reply,
        } => {
            submit_tool_outputs_batch(
                session.as_mut(),
                &outputs,
                request_spoken_reply,
                &task_cancel,
                &mut emit_frame,
            )
            .await
        }
    };
    if let Ok(ref out) = result {
        if out.audio_frames_emitted > 0 {
            rtp.finish_realtime_audio();
            let _ = wait_for_outbound_media_drain(&rtp, &task_cancel).await;
        }
    }
    (session, result)
}

async fn run_recipient_request(
    session: &mut dyn RealtimeModelSession,
    input: RecipientInput,
    prior_tool_outputs: &[ToolOutputSubmission],
    cancel: &CancellationToken,
    emit_frame: &mut (dyn FnMut([u8; RTP_FRAME_SAMPLES]) + Send),
) -> Result<RealtimeTurnOutput, VoiceError> {
    if !prior_tool_outputs.is_empty() {
        submit_tool_outputs_batch(session, prior_tool_outputs, false, cancel, &mut |_| {}).await?;
    }
    match input {
        RecipientInput::Audio(pcm_8k) => session.run_audio_turn(&pcm_8k, cancel, emit_frame).await,
        RecipientInput::UnconfirmedAudio(pcm, ready) => {
            respond_while_recognizing(session, &pcm, ready, cancel, emit_frame).await
        }
        RecipientInput::Text(text) => session.run_text_turn(&text, true, cancel, emit_frame).await,
        RecipientInput::Reaction(reaction) => {
            session
                .run_reaction_turn(&reaction, cancel, emit_frame)
                .await
        }
        RecipientInput::AfterClosing(text) => {
            respond_after_closing(session, &text, cancel, emit_frame).await
        }
    }
}

fn append_bounded_samples(target: &mut Vec<i16>, extra: &[i16]) {
    let remaining = MAX_DEFERRED_AUDIO_SAMPLES.saturating_sub(target.len());
    let count = remaining.min(extra.len());
    target.extend_from_slice(&extra[..count]);
}

fn combine_with_deferred(deferred: &mut Vec<i16>, latest: Vec<i16>) -> Vec<i16> {
    if deferred.is_empty() {
        return latest;
    }
    let mut combined = std::mem::take(deferred);
    append_bounded_samples(&mut combined, &latest);
    combined
}

pub(super) async fn poll_short_check(slot: &mut Option<PendingShortCheck>) -> AsrResult {
    match slot.as_mut() {
        Some(check) => (&mut check.handle).await,
        None => std::future::pending().await,
    }
}

pub(super) async fn poll_active_realtime_turn(
    slot: &mut Option<ActiveRealtimeTurn>,
) -> Result<
    (
        Box<dyn RealtimeModelSession>,
        Result<RealtimeTurnOutput, VoiceError>,
    ),
    tokio::task::JoinError,
> {
    match slot.as_mut() {
        Some(turn) => (&mut turn.handle).await,
        None => std::future::pending().await,
    }
}

#[cfg(test)]
#[path = "turn_runner_tests.rs"]
mod tests;
