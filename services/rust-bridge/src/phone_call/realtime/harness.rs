#![forbid(unsafe_code)]

#[cfg(test)]
#[cfg_attr(coverage_nightly, coverage(off))]
#[path = "harness_tests.rs"]
pub(super) mod tests;

use super::farewell::{
    finish_cancelled_call, finish_deadline_call, finish_pending_end, maybe_arm_mutual_farewell,
    record_cancelled_speech, record_completed_speech, record_user_text,
};
use super::recipient::flush_deferred_audio_turn;
use super::registry::RealtimeStrategyRegistry;
use super::state::{
    AsrResult, RealtimeAudioState, RealtimeDialogState, RealtimeLoopState, RecipientInput,
};
use super::strategy::{
    RealtimeConnectConfig, RealtimeModelSession, RealtimeModelStrategy, RealtimeTurnOutput,
};
use super::tool_loop::{
    dispatch_tool_calls, handle_pending_tool_done, poll_pending_tools, ToolJoinResult,
};
use super::tools::RealtimeToolRegistry;
use super::turn_runner::{
    cancel_active_turn, handle_completed_utterance, handle_short_check_result,
    maybe_dispatch_pending_turn, poll_active_realtime_turn, poll_short_check,
    process_inbound_frame, queue_opening_greeting,
};
use crate::phone_call::audio::VadEvent;
use crate::phone_call::sip::{InboundRtpAudioFrame, SipCallEvent, SipCallHandle};
use crate::phone_call::voice::VoiceError;
use crate::phone_call::{
    publish_in_call_card_update, recv_optional_inbound_audio, recv_optional_sip_event,
    requests_immediate_speech_stop, set_call_hold, settle_connected_call, sync_shared_transcript,
    wait_for_pending_end, CallLoopExit, ConnectedCallContext,
};
use std::sync::Arc;
use std::time::Instant;
use tokio::sync::mpsc;

type TurnJoinResult = Result<
    (
        Box<dyn RealtimeModelSession>,
        Result<RealtimeTurnOutput, VoiceError>,
    ),
    tokio::task::JoinError,
>;

enum HarnessEvent {
    Cancelled,
    CallDeadline,
    PendingEndReady,
    Sip(Option<SipCallEvent>),
    Steer(String),
    InboundAudio(Option<Box<InboundRtpAudioFrame>>),
    SpeechQuiet,
    ContinuationDue,
    LateTranscript(AsrResult),
    ShortCheckDone(AsrResult),
    ToolDone(usize, ToolJoinResult),
    TurnDone(TurnJoinResult),
    OpeningDue,
}

/// Runs a connected realtime speech-to-speech phone call using the registered strategy and tool
/// registry for the configured model.
pub(in crate::phone_call) async fn run_connected_realtime_call(mut ctx: ConnectedCallContext) {
    let registry = RealtimeStrategyRegistry::default();
    let sip_handle = ctx.sip_session.control_handle();
    let Some(strategy) = registry.resolve_for_client(&ctx.voice_client) else {
        let _ = sip_handle.hangup().await;
        settle_connected_call(
            &ctx,
            Vec::new(),
            CallLoopExit::Failed {
                error: format!(
                    "no realtime voice strategy registered for model '{}'",
                    ctx.voice_client.llm_model(),
                ),
            },
        )
        .await;
        return;
    };
    let tools = RealtimeToolRegistry::with_default_phone_tools();
    run_connected_realtime_call_with_strategy(&mut ctx, strategy, tools).await;
}

/// Entrypoint accepting injected strategy and tool registries for dependency inversion and testing.
pub(in crate::phone_call) async fn run_connected_realtime_call_with_strategy(
    ctx: &mut ConnectedCallContext,
    strategy: Arc<dyn RealtimeModelStrategy>,
    tools: RealtimeToolRegistry,
) {
    let sip_handle = ctx.sip_session.control_handle();
    let mut event_rx = ctx.sip_session.take_event_receiver();
    let mut inbound_audio_rx = ctx.sip_session.take_inbound_audio_receiver();
    let dialog = RealtimeDialogState::new(ctx, strategy, tools);

    let Some(session) = connect_realtime_or_settle(ctx, &sip_handle, &dialog).await else {
        return;
    };

    let mut state = RealtimeLoopState {
        dialog,
        audio: RealtimeAudioState::new(),
        transport_on_hold: false,
        opening_greeting_pending: true,
        opening_window_elapsed: false,
        pending_turn: None,
        pending_end: None,
        session: Some(session),
        active_turn: None,
    };

    let opening_deadline = tokio::time::Instant::now() + ctx.service.timeouts.opening_greeting_wait;
    let call_deadline = tokio::time::Instant::now() + ctx.service.timeouts.max_call_duration;

    let exit = run_realtime_loop(
        ctx,
        &sip_handle,
        &mut event_rx,
        &mut inbound_audio_rx,
        &mut state,
        opening_deadline,
        call_deadline,
    )
    .await;

    ctx.slot.cancel.cancel();
    settle_connected_call(ctx, state.dialog.conversation.transcript().to_vec(), exit).await;
}

async fn connect_realtime_or_settle(
    ctx: &ConnectedCallContext,
    sip_handle: &SipCallHandle,
    dialog: &RealtimeDialogState,
) -> Option<Box<dyn RealtimeModelSession>> {
    let connect_config = RealtimeConnectConfig {
        voice_client: ctx.voice_client.clone(),
        prompt_params: dialog.prompt_params.clone(),
        initial_steers: ctx.initial_steers.clone(),
        tools: dialog.tools.specs(),
    };
    match dialog
        .strategy
        .connect(&connect_config, &ctx.slot.cancel)
        .await
    {
        Ok(session) => Some(session),
        Err(VoiceError::Cancelled) => {
            let _ = sip_handle.hangup().await;
            settle_connected_call(
                ctx,
                dialog.conversation.transcript().to_vec(),
                CallLoopExit::Completed {
                    end_reason: "mobile_hangup".to_string(),
                    outcome_summary: None,
                },
            )
            .await;
            None
        }
        Err(err) => {
            let _ = sip_handle.hangup().await;
            settle_connected_call(
                ctx,
                dialog.conversation.transcript().to_vec(),
                CallLoopExit::Failed {
                    error: format!(
                        "{} ({}): {err}",
                        dialog.strategy.id(),
                        ctx.voice_client.llm_model(),
                    ),
                },
            )
            .await;
            None
        }
    }
}

async fn run_realtime_loop(
    ctx: &mut ConnectedCallContext,
    sip_handle: &SipCallHandle,
    event_rx: &mut Option<mpsc::Receiver<SipCallEvent>>,
    inbound_audio_rx: &mut Option<mpsc::Receiver<InboundRtpAudioFrame>>,
    state: &mut RealtimeLoopState,
    opening_deadline: tokio::time::Instant,
    call_deadline: tokio::time::Instant,
) -> CallLoopExit {
    loop {
        let event = poll_next_event(
            ctx,
            event_rx,
            inbound_audio_rx,
            state,
            opening_deadline,
            call_deadline,
        )
        .await;
        if let Some(exit) =
            handle_harness_event(ctx, sip_handle, event_rx, inbound_audio_rx, state, event).await
        {
            return exit;
        }
        maybe_dispatch_pending_turn(ctx, sip_handle, state);
    }
}

async fn poll_next_event(
    ctx: &mut ConnectedCallContext,
    event_rx: &mut Option<mpsc::Receiver<SipCallEvent>>,
    inbound_audio_rx: &mut Option<mpsc::Receiver<InboundRtpAudioFrame>>,
    state: &mut RealtimeLoopState,
    opening_deadline: tokio::time::Instant,
    call_deadline: tokio::time::Instant,
) -> HarnessEvent {
    let pending_end_ready = state.can_finish_closing();
    let turn_ready = state.can_collect_turn();
    let opening_ready = state.opening_greeting_pending
        && !state.opening_window_elapsed
        && state.active_turn.is_none();
    let quiet_at = state.audio.speech_quiet_deadline.unwrap_or(call_deadline);
    let cont_at = state
        .audio
        .deferred
        .as_ref()
        .map_or(call_deadline, |clip| clip.deadline);
    tokio::select! {
        biased;
        () = ctx.slot.cancel.cancelled() => HarnessEvent::Cancelled,
        () = tokio::time::sleep_until(call_deadline) => HarnessEvent::CallDeadline,
        sip_ev = recv_optional_sip_event(event_rx), if event_rx.is_some() => HarnessEvent::Sip(sip_ev),
        Some(text) = ctx.steer_rx.recv() => HarnessEvent::Steer(text),
        Some(Ok(result)) = state.audio.late_checks.join_next(), if !state.audio.late_checks.is_empty() => HarnessEvent::LateTranscript(result),
        audio_opt = recv_optional_inbound_audio(inbound_audio_rx), if inbound_audio_rx.is_some() => HarnessEvent::InboundAudio(audio_opt.map(Box::new)),
        () = wait_for_pending_end(&state.pending_end), if pending_end_ready => HarnessEvent::PendingEndReady,
        () = tokio::time::sleep_until(quiet_at), if state.audio.speech_quiet_deadline.is_some() => HarnessEvent::SpeechQuiet,
        () = tokio::time::sleep_until(cont_at), if state.audio.deferred.is_some() && !state.audio.speech_pending() && !state.transport_on_hold => HarnessEvent::ContinuationDue,
        res = poll_short_check(&mut state.audio.short_check), if state.audio.short_check.is_some() => HarnessEvent::ShortCheckDone(res),
        (idx, res) = poll_pending_tools(&mut state.dialog.pending_tools), if state.dialog.pending_tools.is_some() => HarnessEvent::ToolDone(idx, res),
        res = poll_active_realtime_turn(&mut state.active_turn), if turn_ready => HarnessEvent::TurnDone(res),
        () = tokio::time::sleep_until(opening_deadline), if opening_ready => HarnessEvent::OpeningDue,
    }
}

async fn handle_harness_event(
    ctx: &mut ConnectedCallContext,
    sip_handle: &SipCallHandle,
    event_rx: &mut Option<mpsc::Receiver<SipCallEvent>>,
    inbound_audio_rx: &mut Option<mpsc::Receiver<InboundRtpAudioFrame>>,
    state: &mut RealtimeLoopState,
    event: HarnessEvent,
) -> Option<CallLoopExit> {
    match event {
        HarnessEvent::Cancelled => Some(finish_cancelled_call(ctx, sip_handle, state).await),
        HarnessEvent::CallDeadline => Some(finish_deadline_call(sip_handle, state).await),
        HarnessEvent::PendingEndReady => Some(finish_pending_end(sip_handle, state).await),
        HarnessEvent::Sip(sip_ev) => {
            handle_sip_event_opt(ctx, sip_handle, event_rx, state, sip_ev).await
        }
        HarnessEvent::Steer(text) => {
            handle_realtime_steer(ctx, sip_handle, state, &text).await;
            None
        }
        HarnessEvent::InboundAudio(frame_opt) => {
            handle_inbound_audio_opt(
                ctx,
                sip_handle,
                inbound_audio_rx,
                state,
                frame_opt.map(|boxed| *boxed),
            )
            .await;
            None
        }
        HarnessEvent::SpeechQuiet => {
            handle_speech_quiet(ctx, state);
            None
        }
        HarnessEvent::ContinuationDue => {
            flush_deferred_audio_turn(ctx, sip_handle, state).await;
            None
        }
        HarnessEvent::LateTranscript(result) => {
            record_late_transcript(ctx, state, result).await;
            None
        }
        HarnessEvent::ShortCheckDone(res) => {
            handle_short_check_result(ctx, sip_handle, state, res).await;
            None
        }
        HarnessEvent::ToolDone(idx, res) => {
            handle_pending_tool_done(state, idx, res);
            None
        }
        HarnessEvent::TurnDone(res) => handle_realtime_turn_done(ctx, sip_handle, state, res).await,
        HarnessEvent::OpeningDue => {
            state.opening_window_elapsed = true;
            queue_opening_greeting(state);
            None
        }
    }
}

// It belongs in the call history, but the newer remark decides what happens.
async fn record_late_transcript(
    ctx: &ConnectedCallContext,
    state: &mut RealtimeLoopState,
    result: AsrResult,
) {
    if let Ok(Ok(Some(text))) = result {
        record_user_text(ctx, state, &text).await;
    }
}

async fn handle_sip_event_opt(
    ctx: &mut ConnectedCallContext,
    sip_handle: &SipCallHandle,
    event_rx: &mut Option<mpsc::Receiver<SipCallEvent>>,
    state: &mut RealtimeLoopState,
    sip_ev: Option<SipCallEvent>,
) -> Option<CallLoopExit> {
    let Some(event) = sip_ev else {
        *event_rx = None;
        return None;
    };
    match event {
        SipCallEvent::Ended { reason } => {
            cancel_active_turn(state, sip_handle);
            Some(CallLoopExit::Completed {
                end_reason: reason,
                outcome_summary: None,
            })
        }
        SipCallEvent::HoldChanged {
            on_hold,
            negotiated_dtmf_pt,
        } => {
            ctx.negotiated_dtmf_pt = negotiated_dtmf_pt;
            if state.transport_on_hold != on_hold {
                state.transport_on_hold = on_hold;
                set_call_hold(&ctx.slot, &mut state.dialog.conversation, on_hold);
                state.audio.vad.set_ivr_mode(on_hold);
                if on_hold {
                    state.supersede_closing();
                    cancel_active_turn(state, sip_handle);
                }
                publish_in_call_card_update(ctx, state.dialog.conversation.transcript()).await;
            }
            None
        }
        SipCallEvent::Ringing | SipCallEvent::Connected { .. } => None,
    }
}

async fn handle_realtime_steer(
    ctx: &ConnectedCallContext,
    sip_handle: &SipCallHandle,
    state: &mut RealtimeLoopState,
    instruction: &str,
) {
    state.supersede_closing();
    state.dialog.conversation.inject_steer(instruction);
    sync_shared_transcript(&ctx.slot, state.dialog.conversation.transcript());
    publish_in_call_card_update(ctx, state.dialog.conversation.transcript()).await;
    if requests_immediate_speech_stop(instruction) {
        cancel_active_turn(state, sip_handle);
    }
    if !state.transport_on_hold {
        state.queue_reply(RecipientInput::Text(format!(
            "[Private live instruction from caller]: {instruction}. Follow this naturally on the call.",
        )));
    }
}

async fn handle_inbound_audio_opt(
    ctx: &ConnectedCallContext,
    sip_handle: &SipCallHandle,
    inbound_audio_rx: &mut Option<mpsc::Receiver<InboundRtpAudioFrame>>,
    state: &mut RealtimeLoopState,
    frame_opt: Option<InboundRtpAudioFrame>,
) {
    let Some(frame) = frame_opt else {
        *inbound_audio_rx = None;
        return;
    };
    if let Some((samples, near)) = process_inbound_frame(ctx, sip_handle, state, frame).await {
        handle_completed_utterance(ctx, state, samples, near);
    }
}

fn handle_speech_quiet(ctx: &ConnectedCallContext, state: &mut RealtimeLoopState) {
    state.audio.speech_quiet_deadline = None;
    if let Some(VadEvent::UtteranceComplete(samples)) = state.audio.vad.finish_after_media_quiet() {
        let near = state.audio.take_utterance_near_outbound(Instant::now());
        handle_completed_utterance(ctx, state, samples, near);
    }
}

async fn handle_realtime_turn_done(
    ctx: &ConnectedCallContext,
    sip_handle: &SipCallHandle,
    state: &mut RealtimeLoopState,
    join_res: TurnJoinResult,
) -> Option<CallLoopExit> {
    let turn = state.active_turn.take().expect("polled an active turn");
    let (session, turn_res) = match join_res {
        Ok(pair) => pair,
        Err(err) => {
            let _ = sip_handle.hangup().await;
            return Some(CallLoopExit::Failed {
                error: format!("realtime voice task failed: {err}"),
            });
        }
    };
    state.session = Some(session);

    let mut out = match turn_res {
        Ok(out) => out,
        Err(VoiceError::Cancelled) => return None,
        Err(err) => {
            let _ = sip_handle.hangup().await;
            return Some(CallLoopExit::Failed {
                error: err.to_string(),
            });
        }
    };
    let interrupted = turn.cancel.is_cancelled() || out.cancelled;
    if interrupted || turn.is_reaction {
        // Speech from a reaction never authorizes actions from its draft.
        state.cancel_unhandled_tools(std::mem::take(&mut out.tool_calls));
    }
    if interrupted {
        let discarded = sip_handle
            .outbound_playback_state()
            .discarded_frames
            .saturating_sub(turn.discarded_at_start);
        if out.audio_frames_emitted > discarded {
            record_cancelled_speech(ctx, state, &out.spoken_text).await;
        }
        return None;
    }

    record_turn_and_dispatch_tools(ctx, sip_handle, state, out).await
}

async fn record_turn_and_dispatch_tools(
    ctx: &ConnectedCallContext,
    sip_handle: &SipCallHandle,
    state: &mut RealtimeLoopState,
    out: RealtimeTurnOutput,
) -> Option<CallLoopExit> {
    // Background synthesis shares the provider with the greeting.
    if out.audio_frames_emitted > 0 {
        state
            .dialog
            .tools
            .warm_up(&state.dialog.strategy, &ctx.voice_client, &ctx.slot.cancel);
    }
    let had_tools = !out.tool_calls.is_empty();
    record_completed_speech(ctx, state, &out.spoken_text).await;
    if let Some(exit) = dispatch_tool_calls(
        ctx,
        sip_handle,
        state,
        out.tool_calls,
        !out.spoken_text.is_empty(),
    )
    .await
    {
        return Some(exit);
    }
    maybe_arm_mutual_farewell(state, had_tools, &out.spoken_text);
    None
}
