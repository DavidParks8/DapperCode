#![forbid(unsafe_code)]

#[cfg(test)]
#[cfg_attr(coverage_nightly, coverage(off))]
#[path = "lfm3_reply_tests.rs"]
mod tests;

use super::response::{echoes_request, is_sentence_end, render_speech};
use super::Lfm3RealtimeSession;
use crate::phone_call::normalize_echo_tokens;
use crate::phone_call::realtime::intent::{is_social_closing, recipient_intent, RecipientIntent};
use crate::phone_call::realtime::reply::{asks_if_human, AI_DISCLOSURE};
use crate::phone_call::realtime::strategy::{
    OnPcmuFrame, ReactionKind, RealtimeReaction, RealtimeTurnOutput,
};
use crate::phone_call::voice::{VoiceError, VoicePipelineClient};
use tokio::sync::mpsc;
use tokio_util::sync::CancellationToken;

const MAX_STATEMENTS: usize = 2;
const RETRY_PROMPT: &str = "You repeated their question. Answer it yourself, using your call objective. A few words, not a question.";

/// Picks the sentences worth saying out of a reply while it is still being written.
struct ReplyLines<'a> {
    reaction: &'a RealtimeReaction,
    send: mpsc::UnboundedSender<String>,
    read: usize,
    statements: usize,
    question: Option<String>,
    declined: Option<String>,
    can_retry: bool,
}

impl<'a> ReplyLines<'a> {
    fn new(
        reaction: &'a RealtimeReaction,
        send: mpsc::UnboundedSender<String>,
        can_retry: bool,
    ) -> Self {
        Self {
            reaction,
            send,
            read: 0,
            statements: 0,
            question: None,
            declined: None,
            can_retry,
        }
    }

    /// Returns true once there is nothing left to wait for.
    fn read(&mut self, text: &str, done: bool) -> bool {
        while let Some(end) = next_sentence(text, self.read, done) {
            let line = text[self.read..end].trim();
            self.read = end;
            self.consider(line);
            if self.statements >= MAX_STATEMENTS {
                return true;
            }
        }
        if done {
            self.finish();
        }
        done
    }

    fn consider(&mut self, line: &str) {
        if line.is_empty() {
            return;
        }
        if is_unwanted(line, self.reaction) {
            if is_only_unhelpful(line, self.reaction) {
                self.declined.get_or_insert_with(|| line.to_string());
            }
            return;
        }
        // A question can set up a joke. Otherwise decide once the reply is complete.
        if line.ends_with('?') {
            self.question = Some(line.to_string());
            return;
        }
        let line = match self.question.take() {
            Some(question) => format!("{question} {line}"),
            None => line.to_string(),
        };
        self.statements += 1;
        let _ = self.send.send(line);
    }

    fn finish(&mut self) {
        if self.statements == 0 && self.can_retry && self.question.is_some() {
            return;
        }
        // Friends don't interview each other. A call with a purpose needs its answers.
        let may_ask = !is_social(self.reaction) || !self.reaction.previous.contains('?');
        let last = if self.statements == 0 {
            let honest = asks_if_human(&self.reaction.recipient).then(|| AI_DISCLOSURE.to_string());
            honest.or(self.question.take()).or(self.declined.take())
        } else {
            self.question.take().filter(|_| may_ask)
        };
        if let Some(line) = last {
            let _ = self.send.send(line);
        }
    }
}

fn is_unwanted(line: &str, reaction: &RealtimeReaction) -> bool {
    let words = normalize_echo_tokens(line);
    let spoken = words.join(" ");
    let leaving = recipient_intent(&reaction.recipient) != RecipientIntent::Other;
    words.is_empty()
        || echoes_request(&words, reaction)
        || words == normalize_echo_tokens(&reaction.previous)
        || reads_out_instructions(line, &spoken)
        || is_offer_of_help(&spoken)
        || (is_social(reaction) && !leaving && is_social_closing(line))
        || (asks_if_human(&reaction.recipient) && !words.iter().any(|word| word == "ai"))
}

fn is_social(reaction: &RealtimeReaction) -> bool {
    reaction.kind == ReactionKind::Reply { social: true }
}

// Better a stock phrase than silence, but never repeat a command or claim to be human.
fn is_only_unhelpful(line: &str, reaction: &RealtimeReaction) -> bool {
    is_offer_of_help(&normalize_echo_tokens(line).join(" ")) && !asks_if_human(&reaction.recipient)
}

fn reads_out_instructions(line: &str, spoken: &str) -> bool {
    // Our own voice asking to hang up could come back through a speakerphone.
    recipient_intent(line) == RecipientIntent::HangUp
        || spoken.starts_with("recipient ")
        || spoken.contains("the recipient ")
}

fn is_offer_of_help(spoken: &str) -> bool {
    [
        "help you with",
        "can i help",
        "can i do for you",
        "can i assist",
        "here to help",
        "happy to help",
        "anything else",
        "would you like to talk about",
        "would you like to chat about",
        "would you like to discuss",
    ]
    .iter()
    .any(|offer| spoken.contains(offer))
}

fn next_sentence(text: &str, start: usize, done: bool) -> Option<usize> {
    let rest = &text[start..];
    let end = rest
        .match_indices(['.', '!', '?'])
        .map(|(at, mark)| at + mark.len())
        .find(|&end| is_sentence_end(rest[..end].trim(), &rest[end..], done));
    end.or_else(|| (done && !rest.trim().is_empty()).then_some(rest.len()))
        .map(|end| start + end)
}

impl Lfm3RealtimeSession {
    /// Asking a question back isn't an answer. Leave it unsaid and try once more.
    pub(super) async fn answer_or_retry(
        &mut self,
        reaction: &RealtimeReaction,
        cancel: &CancellationToken,
        emit: OnPcmuFrame<'_>,
    ) -> Result<RealtimeTurnOutput, VoiceError> {
        let needs_answer = reaction.kind == ReactionKind::Reply { social: false }
            && reaction.recipient.contains('?');
        if let Some(answer) = self
            .collect_reply(reaction, needs_answer, cancel, emit)
            .await?
        {
            return Ok(answer);
        }
        self.start_text_turn(RETRY_PROMPT, true, cancel).await?;
        let answer = self.collect_reply(reaction, false, cancel, emit).await?;
        Ok(answer.unwrap_or_default())
    }

    /// Speaks each finished sentence while the model is still writing the next one.
    /// Returns nothing if the draft only asked a question and may be tried again.
    async fn collect_reply(
        &mut self,
        reaction: &RealtimeReaction,
        can_retry: bool,
        cancel: &CancellationToken,
        emit: OnPcmuFrame<'_>,
    ) -> Result<Option<RealtimeTurnOutput>, VoiceError> {
        let voice = self.voice.clone();
        let draft_cancel = cancel.child_token();
        let (send, mut lines) = mpsc::unbounded_channel();
        let mut original = Vec::new();
        // The draft owns the picker, so there are no more lines once it ends.
        let draft = async {
            let mut picker = ReplyLines::new(reaction, send, can_retry);
            let mut observe = |text: &str, done: bool| {
                if picker.read(text, done) && !done {
                    draft_cancel.cancel();
                }
            };
            self.buffered_draft(&mut observe, &draft_cancel, &mut original)
                .await
        };
        let speak = async {
            let spoken = speak_lines(&voice, &mut lines, cancel, emit).await;
            if spoken.audio_frames_emitted > 0 {
                draft_cancel.cancel();
            }
            spoken
        };
        let (draft, mut spoken) = tokio::join!(draft, speak);
        let draft = draft?;
        spoken.cancelled |= cancel.is_cancelled() || spoken.audio_frames_emitted == 0;
        if spoken.audio_frames_emitted > 0 || draft.cancelled || cancel.is_cancelled() {
            spoken.tool_calls = draft.tool_calls;
            return Ok(Some(spoken));
        }
        if can_retry && only_asks(&draft.spoken_text) {
            return Ok(None);
        }
        // Speech synthesis failed. The model's own recording is fine if every word is.
        if !original.is_empty() && is_all_welcome(&draft.spoken_text, reaction) {
            original.into_iter().for_each(emit);
            return Ok(Some(draft));
        }
        Ok(Some(RealtimeTurnOutput {
            spoken_text: String::new(),
            audio_frames_emitted: 0,
            cancelled: draft.tool_calls.is_empty(),
            tool_calls: draft.tool_calls,
        }))
    }
}

fn only_asks(text: &str) -> bool {
    !text.is_empty()
        && text
            .split_inclusive(['.', '!', '?'])
            .all(|line| line.ends_with('?'))
}

fn is_all_welcome(text: &str, reaction: &RealtimeReaction) -> bool {
    text.split_inclusive(['.', '!', '?'])
        .all(|line| !is_unwanted(line, reaction))
}

async fn speak_lines(
    voice: &VoicePipelineClient,
    lines: &mut mpsc::UnboundedReceiver<String>,
    cancel: &CancellationToken,
    emit: OnPcmuFrame<'_>,
) -> RealtimeTurnOutput {
    let mut spoken = RealtimeTurnOutput::default();
    while let Some(line) = lines.recv().await {
        let Some(part) = render_speech(voice, line, cancel, emit).await else {
            break;
        };
        if !spoken.spoken_text.is_empty() {
            spoken.spoken_text.push(' ');
        }
        spoken.spoken_text.push_str(&part.spoken_text);
        spoken.audio_frames_emitted += part.audio_frames_emitted;
        spoken.cancelled = part.cancelled;
        if part.cancelled {
            break;
        }
    }
    spoken
}
