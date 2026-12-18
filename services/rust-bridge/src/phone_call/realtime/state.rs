#![forbid(unsafe_code)]

use super::personal::DeliveryTopic;
use super::strategy::{
    ReactionKind, RealtimeModelSession, RealtimeModelStrategy, RealtimeReaction,
    RealtimeToolInvocation, RealtimeTurnOutput,
};
use super::tool_loop::PendingToolBatch;
use super::tools::RealtimeToolRegistry;
use crate::phone_call::audio::TelephonyVad;
use crate::phone_call::room_attention::{RoomAttentionTracker, UtteranceAcoustics};
use crate::phone_call::voice::{VoiceCallPromptParams, VoiceConversation, VoiceError};
use crate::phone_call::{
    sync_shared_transcript, AssistantEchoTracker, ConnectedCallContext, PendingCallEnd,
};
use std::sync::Arc;
use std::time::{Duration, Instant};
use tokio::sync::oneshot;
use tokio::task::{Id, JoinHandle, JoinSet};
use tokio_util::sync::CancellationToken;

const REALTIME_ECHO_WINDOW: Duration = Duration::from_millis(1_000);

#[derive(Debug, Clone, PartialEq, Eq)]
pub(super) struct ToolOutputSubmission {
    pub call_id: String,
    pub output: String,
}

pub(super) enum RealtimeTurnRequest {
    Recipient {
        input: RecipientInput,
        prior_tool_outputs: Vec<ToolOutputSubmission>,
    },
    Text {
        prompt: String,
        force_audio: bool,
    },
    ToolOutputs {
        outputs: Vec<ToolOutputSubmission>,
        request_spoken_reply: bool,
    },
}

pub(super) enum RecipientInput {
    Audio(Vec<i16>),
    UnconfirmedAudio(Vec<i16>, oneshot::Receiver<()>),
    Text(String),
    Reaction(RealtimeReaction),
    AfterClosing(String),
}

impl RecipientInput {
    pub(super) fn reaction(
        prompt: String,
        recipient: String,
        previous: String,
        kind: ReactionKind,
    ) -> Self {
        Self::Reaction(RealtimeReaction {
            prompt,
            recipient,
            previous,
            kind,
        })
    }
}

pub(super) struct ActiveRealtimeTurn {
    pub cancel: CancellationToken,
    pub is_reaction: bool,
    pub discarded_at_start: usize,
    pub handle: JoinHandle<(
        Box<dyn RealtimeModelSession>,
        Result<RealtimeTurnOutput, VoiceError>,
    )>,
}

pub(super) enum PrecheckKind {
    Short,
    Long,
    Continuation,
}

pub(super) type AsrTask = JoinHandle<Result<Option<String>, VoiceError>>;
pub(super) type AsrResult = Result<Result<Option<String>, VoiceError>, tokio::task::JoinError>;

pub(super) struct PendingShortCheck {
    pub samples_8k: Vec<i16>,
    pub acoustics: UtteranceAcoustics,
    pub captured_at: Instant,
    pub near_assistant_audio: bool,
    pub kind: PrecheckKind,
    pub handle: AsrTask,
}

pub(super) struct RealtimeDialogState {
    pub strategy: Arc<dyn RealtimeModelStrategy>,
    pub tools: RealtimeToolRegistry,
    pub conversation: VoiceConversation,
    pub prompt_params: VoiceCallPromptParams,
    pub callee_has_spoken: bool,
    pub last_callee_text: Option<String>,
    pub delivery_topic: Option<DeliveryTopic>,
    pub pending_tools: Option<PendingToolBatch>,
    pub cancelled_tool_outputs: Vec<ToolOutputSubmission>,
    pub attention: RoomAttentionTracker,
}

impl RealtimeDialogState {
    pub(super) fn new(
        ctx: &ConnectedCallContext,
        strategy: Arc<dyn RealtimeModelStrategy>,
        tools: RealtimeToolRegistry,
    ) -> Self {
        let prompt_params = VoiceCallPromptParams {
            user_display_name: ctx.runtime_config.user_display_name.clone(),
            callee_name: ctx.validated.callee_name.clone(),
            objective: ctx.validated.objective.clone(),
            first_message: ctx.validated.first_message.clone(),
            context: ctx.validated.context.clone(),
        };
        let mut conversation = VoiceConversation::new(prompt_params.clone());
        for steer in &ctx.initial_steers {
            conversation.inject_steer(steer);
        }
        sync_shared_transcript(&ctx.slot, conversation.transcript());
        let attention = RoomAttentionTracker::new(&prompt_params.user_display_name);
        Self {
            strategy,
            tools,
            conversation,
            prompt_params,
            callee_has_spoken: false,
            last_callee_text: None,
            delivery_topic: None,
            pending_tools: None,
            cancelled_tool_outputs: Vec::new(),
            attention,
        }
    }

    pub(super) fn directed_callee_text(&self) -> Option<&str> {
        self.last_callee_text.as_deref().filter(|text| {
            !self.conversation.is_on_hold() && !self.attention.is_other_person_address(text)
        })
    }
}

pub(super) struct BackgroundAsr {
    pub near_audio: bool,
    pub samples: Vec<i16>,
    pub result: AsrResult,
    pub previous_request: Option<String>,
    pub approve: oneshot::Sender<()>,
}

pub(super) type BackgroundAsrResult = Result<(Id, BackgroundAsr), tokio::task::JoinError>;

pub(super) struct DeferredUtterance {
    pub samples_8k: Vec<i16>,
    pub text: String,
    pub deadline: tokio::time::Instant,
}

pub(super) struct RealtimeAudioState {
    pub vad: TelephonyVad,
    pub echo_tracker: AssistantEchoTracker,
    pub utterance_near_outbound: bool,
    pub interrupted_request: Option<String>,
    pub deferred: Option<DeferredUtterance>,
    pub speech_quiet_deadline: Option<tokio::time::Instant>,
    pub preview: Option<AsrTask>,
    pub short_check: Option<PendingShortCheck>,
    pub bg_asr: JoinSet<BackgroundAsr>,
    pub current_asr: Option<Id>,
}

impl RealtimeAudioState {
    pub(super) fn new() -> Self {
        Self {
            vad: TelephonyVad::new(),
            echo_tracker: AssistantEchoTracker::default(),
            utterance_near_outbound: false,
            interrupted_request: None,
            deferred: None,
            speech_quiet_deadline: None,
            preview: None,
            short_check: None,
            bg_asr: JoinSet::new(),
            current_asr: None,
        }
    }

    pub(super) fn speech_pending(&self) -> bool {
        self.vad.has_pending_speech()
            || self
                .short_check
                .as_ref()
                .is_some_and(|check| self.current_asr == Some(check.handle.id()))
    }

    pub(super) fn start_precheck(&mut self, check: PendingShortCheck) {
        self.current_asr = Some(check.handle.id());
        if let Some(old) = self.short_check.replace(check) {
            old.handle.abort();
        }
    }

    pub(super) fn discard_preview(&mut self) {
        if let Some(handle) = self.preview.take() {
            handle.abort();
        }
    }

    pub(super) fn start_background_asr(
        &mut self,
        check: PendingShortCheck,
        previous_request: Option<String>,
        approve: oneshot::Sender<()>,
    ) {
        let task = self.bg_asr.spawn(async move {
            BackgroundAsr {
                near_audio: check.near_assistant_audio,
                samples: check.samples_8k,
                result: check.handle.await,
                previous_request,
                approve,
            }
        });
        self.current_asr = Some(task.id());
    }

    pub(super) fn finish_asr(&mut self, id: Id) -> bool {
        let current = self.current_asr == Some(id);
        if current {
            self.current_asr = None;
        }
        current
    }

    pub(super) fn within_realtime_echo_window(&self, now: Instant) -> bool {
        // Playback completion also updates this clock when the peer sends no RTP while listening.
        self.echo_tracker
            .last_audio_at
            .is_some_and(|at| now.saturating_duration_since(at) <= REALTIME_ECHO_WINDOW)
    }

    pub(super) fn note_pending_speech(&mut self, pending: bool, now: Instant) {
        self.echo_tracker.note_vad_pending(pending, now);
        if pending && self.within_realtime_echo_window(now) {
            self.utterance_near_outbound = true;
        } else if !pending {
            self.utterance_near_outbound = false;
        }
    }

    pub(super) fn take_utterance_near_outbound(&mut self, now: Instant) -> bool {
        let _ = self.echo_tracker.take_utterance_near_audio(now);
        let near = self.utterance_near_outbound || self.within_realtime_echo_window(now);
        self.utterance_near_outbound = false;
        near
    }
}

pub(super) struct RealtimeLoopState {
    pub dialog: RealtimeDialogState,
    pub audio: RealtimeAudioState,
    pub transport_on_hold: bool,
    pub opening_greeting_pending: bool,
    pub opening_window_elapsed: bool,
    pub pending_turn: Option<RealtimeTurnRequest>,
    pub pending_end: Option<PendingCallEnd>,
    pub session: Option<Box<dyn RealtimeModelSession>>,
    pub active_turn: Option<ActiveRealtimeTurn>,
}

impl RealtimeLoopState {
    pub(super) fn note_barge_in(&mut self, now: Instant) {
        self.audio.echo_tracker.note_vad_pending(true, now);
        self.audio.utterance_near_outbound = true;
        self.audio.current_asr = None;
        // Keep the closing until we can distinguish another goodbye from a change of mind.
        if self.pending_end.is_none() {
            self.audio.interrupted_request = self.dialog.directed_callee_text().map(str::to_owned);
            self.dialog.last_callee_text = None;
        }
    }

    // A barge-in can refer to the previous request but must revoke its tool authority.
    pub(super) fn previous_request(&self) -> Option<&str> {
        self.dialog
            .directed_callee_text()
            .or(self.audio.interrupted_request.as_deref())
    }

    pub(super) fn can_collect_turn(&self) -> bool {
        // A cancelled turn can finish even while a newer recognition is pending.
        self.active_turn
            .as_ref()
            .is_some_and(|turn| turn.cancel.is_cancelled() || self.audio.current_asr.is_none())
    }

    pub(super) fn cancel_unhandled_tools(&mut self, calls: Vec<RealtimeToolInvocation>) {
        let outputs = match &mut self.pending_turn {
            Some(RealtimeTurnRequest::Recipient {
                prior_tool_outputs, ..
            }) => prior_tool_outputs,
            _ => &mut self.dialog.cancelled_tool_outputs,
        };
        outputs.extend(calls.into_iter().map(|call| ToolOutputSubmission {
            call_id: call.call_id,
            output: r#"{"cancelled":true}"#.to_string(),
        }));
    }

    pub(super) fn discard_pending_reply(&mut self) {
        self.opening_greeting_pending = false;
        // Replacing queued speech doesn't discharge the previous turn's tool calls.
        if let Some(
            RealtimeTurnRequest::ToolOutputs { outputs, .. }
            | RealtimeTurnRequest::Recipient {
                prior_tool_outputs: outputs,
                ..
            },
        ) = self.pending_turn.take()
        {
            self.dialog.cancelled_tool_outputs.extend(outputs);
        }
    }

    pub(super) fn queue_reply(&mut self, input: RecipientInput) {
        self.discard_pending_reply();
        self.pending_turn = Some(RealtimeTurnRequest::Recipient {
            input,
            prior_tool_outputs: std::mem::take(&mut self.dialog.cancelled_tool_outputs),
        });
    }

    pub(super) fn waiting_for_recipient(&self) -> bool {
        self.transport_on_hold || self.audio.speech_pending() || self.audio.deferred.is_some()
    }

    pub(super) fn supersede_closing(&mut self) {
        self.pending_end = None;
        self.dialog.last_callee_text = None;
        self.audio.interrupted_request = None;
        self.audio.discard_preview();
        // Late transcripts still belong in the call history, not in the new turn's decision.
        self.audio.current_asr = None;
    }

    pub(super) fn can_finish_closing(&self) -> bool {
        self.pending_end.is_some()
            && !self.waiting_for_recipient()
            // A cancelled turn drains only for socket reuse. Ending the call won't reuse it.
            && self.active_turn.as_ref().is_none_or(|turn| turn.cancel.is_cancelled())
            && self.pending_turn.is_none()
            && self.dialog.pending_tools.is_none()
            && self.audio.current_asr.is_none()
    }
}

#[cfg(test)]
#[path = "state_tests.rs"]
mod tests;
