#![forbid(unsafe_code)]

use super::{finish_done_event, Lfm3RealtimeSession};
use crate::phone_call::audio::{RTP_FRAME_SAMPLES, VAD_MAX_UTTERANCE_SAMPLES};
use crate::phone_call::normalize_echo_tokens;
use crate::phone_call::realtime::intent::is_thanks;
use crate::phone_call::realtime::lfm3_audio::{
    decode_audio_delta, realtime_error, Lfm3OutputEncoder,
};
use crate::phone_call::realtime::recipient::asks_for_demonstration;
use crate::phone_call::realtime::strategy::{
    OnPcmuFrame, ReactionKind, RealtimeReaction, RealtimeTurnOutput,
};
use crate::phone_call::voice::{ends_with_common_abbreviation, VoiceError, VoicePipelineClient};
use serde_json::Value;
use std::time::Duration;
use tokio::sync::oneshot;
use tokio::time::Instant;
use tokio_util::sync::CancellationToken;

const REACTION_TIMEOUT: Duration = Duration::from_secs(6);
const SPLIT_REPLY_WINDOW: Duration = Duration::from_secs(1);
const MAX_SPLIT_REPLY_FRAMES: usize = 150; // Three seconds of PCMU.

/// Reads the reply so far, and whether it is complete.
pub(super) type ObserveText<'a> = &'a mut (dyn FnMut(&str, bool) + Send);

fn show(observe: &mut Option<ObserveText<'_>>, text: &str, done: bool) {
    if let Some(read) = observe {
        read(text, done);
    }
}

struct ReplyPlayback<'a> {
    emit: OnPcmuFrame<'a>,
    first_native_packet: bool,
    held: Vec<[u8; RTP_FRAME_SAMPLES]>,
    deadline: Option<Instant>,
}

impl<'a> ReplyPlayback<'a> {
    fn new(emit: OnPcmuFrame<'a>, first_native_packet: bool) -> Self {
        Self {
            emit,
            first_native_packet,
            held: Vec::new(),
            deadline: None,
        }
    }

    // Both parts of a short answer can arrive before the first native audio packet.
    // If more text arrives, resume streaming rather than waiting for a long reply.
    fn check_split_reply(&mut self, text: &str) {
        if !std::mem::take(&mut self.first_native_packet) {
            return;
        }
        let Some(body) = text.trim_end().strip_suffix(['.', '!']) else {
            return;
        };
        if body.contains("! ") || body.contains(". ") {
            self.deadline = Some(Instant::now() + SPLIT_REPLY_WINDOW);
        }
    }

    fn push(&mut self, frame: [u8; RTP_FRAME_SAMPLES]) {
        if self.deadline.is_none() {
            (self.emit)(frame);
            return;
        }
        self.held.push(frame);
        if self.held.len() >= MAX_SPLIT_REPLY_FRAMES {
            self.release();
        }
    }

    fn release(&mut self) {
        self.deadline = None;
        self.held.drain(..).for_each(&mut *self.emit);
    }

    async fn finish(
        mut self,
        voice: &VoicePipelineClient,
        cancel: &CancellationToken,
        event: &Value,
        text: String,
        encoder: &mut Lfm3OutputEncoder,
    ) -> RealtimeTurnOutput {
        let mut out = finish_done_event(event, text, encoder, &mut |frame| self.push(frame));
        if self.held.is_empty() {
            return out;
        }
        let completed = event["response"]["status"] == "completed";
        // On a completed, tool-free response `cancelled` means a voiced cutoff.
        if completed && out.cancelled && !cancel.is_cancelled() {
            if let Some(repair) =
                render_speech(voice, out.spoken_text.clone(), cancel, self.emit).await
            {
                return repair;
            }
        }
        if completed && !cancel.is_cancelled() {
            self.release();
        } else {
            out.audio_frames_emitted = 0;
            out.cancelled = true;
        }
        out
    }
}

impl Lfm3RealtimeSession {
    async fn next_response_event(
        &mut self,
        cancel: &CancellationToken,
        playback: &mut ReplyPlayback<'_>,
    ) -> Result<Value, VoiceError> {
        let next = self.recv_event(cancel);
        tokio::pin!(next);
        if let Some(deadline) = playback.deadline {
            if let Ok(event) = tokio::time::timeout_at(deadline, &mut next).await {
                return event;
            }
            playback.release();
        }
        next.await
    }

    pub(super) async fn collect_response(
        &mut self,
        cancel: &CancellationToken,
        on_pcmu_frame: OnPcmuFrame<'_>,
        mut observe: Option<ObserveText<'_>>,
    ) -> Result<RealtimeTurnOutput, VoiceError> {
        let mut spoken_text = String::new();
        let mut encoder = Lfm3OutputEncoder::new();
        let mut samples_buf = Vec::new();
        let mut playback = ReplyPlayback::new(on_pcmu_frame, observe.is_none());
        loop {
            let event = match self.next_response_event(cancel, &mut playback).await {
                Ok(ev) => ev,
                Err(VoiceError::Cancelled) => {
                    let tool_calls = self.cancel_and_drain().await?;
                    return Ok(RealtimeTurnOutput {
                        spoken_text: spoken_text.trim().to_string(),
                        tool_calls,
                        audio_frames_emitted: encoder.frames_emitted() - playback.held.len(),
                        cancelled: true,
                    });
                }
                Err(err) => return Err(err),
            };
            match event.get("type").and_then(Value::as_str).unwrap_or("") {
                "response.output_text.delta" | "response.output_audio_transcript.delta" => {
                    if let Some(delta) = event.get("delta").and_then(Value::as_str) {
                        playback.release();
                        spoken_text.push_str(delta);
                    }
                }
                "response.output_audio.delta" | "response.audio.delta" => {
                    decode_audio_delta(&event, &mut samples_buf)?;
                    if samples_buf.is_empty() {
                        continue;
                    }
                    playback.check_split_reply(&spoken_text);
                    show(&mut observe, &spoken_text, false);
                    encoder.push_pcm24k(&samples_buf, &mut |frame| playback.push(frame));
                }
                "response.done" if event["response"]["status"] != "failed" => {
                    // With its tools available the model can answer in text alone. A reader
                    // can still speak that, so don't judge it by the missing audio.
                    let written = spoken_text.trim().to_string();
                    let output = playback
                        .finish(&self.voice, cancel, &event, spoken_text, &mut encoder)
                        .await;
                    if !output.cancelled {
                        show(&mut observe, &written, true);
                    }
                    return Ok(output);
                }
                "response.done" | "error" => {
                    return Err(realtime_error(self.endpoint.clone(), &event))
                }
                _ => {}
            }
        }
    }

    /// Lets the model finish a reply in private while something else decides what to say.
    pub(super) async fn buffered_draft(
        &mut self,
        observe: ObserveText<'_>,
        cancel: &CancellationToken,
        original: &mut Vec<[u8; RTP_FRAME_SAMPLES]>,
    ) -> Result<RealtimeTurnOutput, VoiceError> {
        let mut buffer = |frame| {
            if original.len() < VAD_MAX_UTTERANCE_SAMPLES / RTP_FRAME_SAMPLES {
                original.push(frame);
            } else if !cancel.is_cancelled() {
                eprintln!("Realtime draft exceeded the utterance limit; dropping it");
                cancel.cancel();
            }
        };
        let response = self.collect_response(cancel, &mut buffer, Some(observe));
        tokio::pin!(response);
        if let Ok(output) = tokio::time::timeout(REACTION_TIMEOUT, &mut response).await {
            return output;
        }
        eprintln!("Realtime draft timed out");
        cancel.cancel();
        response.await
    }

    pub(super) async fn collect_reaction(
        &mut self,
        reaction: &RealtimeReaction,
        cancel: &CancellationToken,
        emit: OnPcmuFrame<'_>,
    ) -> Result<RealtimeTurnOutput, VoiceError> {
        // Interleaved audio can repeat words that don't appear in the text. Render the
        // first complete thought, not a guessed slice of that audio. Keep the original
        // private until the local speech endpoint has actually produced a voiced frame.
        let voice = self.voice.clone();
        let draft_cancel = cancel.child_token();
        let (offer, ready) = oneshot::channel();
        let mut original = Vec::new();
        let draft = async {
            let mut offer = Some((reaction, offer));
            self.buffered_draft(
                &mut |text, done| offer_reaction(&mut offer, text, done),
                &draft_cancel,
                &mut original,
            )
            .await
        };
        let render = async {
            let line = ready.await.ok()?;
            render_speech(&voice, line, cancel, &mut |frame| {
                draft_cancel.cancel();
                emit(frame);
            })
            .await
        };
        let (draft, rendered) = tokio::join!(draft, render);
        let out = draft?;
        if let Some(rendered) = rendered {
            return Ok(RealtimeTurnOutput {
                tool_calls: out.tool_calls,
                ..rendered
            });
        }
        if !draft_cancel.is_cancelled() && usable_draft(&out, reaction) {
            original.into_iter().for_each(emit);
            return Ok(out);
        }
        Ok(RealtimeTurnOutput {
            cancelled: true,
            tool_calls: out.tool_calls,
            ..RealtimeTurnOutput::default()
        })
    }
}

pub(super) fn echoes_request(words: &[String], reaction: &RealtimeReaction) -> bool {
    let request = normalize_echo_tokens(&reaction.recipient);
    let spoken = words.join(" ");
    words == request
        || (reaction.repeats_previous() && asks_for_demonstration(&spoken))
        || (is_thanks(&spoken) && is_thanks(&request.join(" ")))
}

fn usable_draft(out: &RealtimeTurnOutput, reaction: &RealtimeReaction) -> bool {
    if out.cancelled || !out.tool_calls.is_empty() {
        return false;
    }
    let text = &out.spoken_text;
    let unwanted_question = if reaction.kind == ReactionKind::ResumeQuestion {
        reaction_line(text, reaction, true) != Some(text.trim())
    } else {
        text.contains('?') && (text.contains(['.', '!']) || reaction.previous.ends_with(text))
    };
    if text
        .split_inclusive(['.', '!', '?'])
        .any(|part| echoes_request(&normalize_echo_tokens(part), reaction))
        || unwanted_question
    {
        eprintln!("Suppressing a copied request or unsolicited follow-up in a reaction");
        return false;
    }
    true
}

fn offer_reaction(
    offer: &mut Option<(&RealtimeReaction, oneshot::Sender<String>)>,
    text: &str,
    done: bool,
) {
    let Some((reaction, _)) = offer else {
        return;
    };
    let Some(line) = reaction_line(text, reaction, done) else {
        return;
    };
    if let Some((_, send)) = offer.take() {
        let _ = send.send(line.to_string());
    }
}

fn matches_reaction(line: &str, previous: &[String], reaction: &RealtimeReaction) -> bool {
    let words = normalize_echo_tokens(line);
    if words.is_empty() || echoes_request(&words, reaction) {
        return false;
    }
    match reaction.kind {
        // The last turn may have been an apology followed by the original question.
        ReactionKind::ResumeQuestion => line.ends_with('?') && !previous.ends_with(&words),
        _ => !line.ends_with('?') && words != previous,
    }
}

fn reaction_line<'a>(text: &'a str, reaction: &'a RealtimeReaction, done: bool) -> Option<&'a str> {
    let mut start = 0;
    let mut intro = None;
    let previous = normalize_echo_tokens(&reaction.previous);
    for (pos, mark) in text.match_indices(['.', '!', '?']) {
        let end = pos + mark.len();
        let line = text[start..end].trim();
        if !is_sentence_end(line, &text[end..], done) {
            continue;
        }
        if mark == "?" && intro.is_some() {
            return intro;
        }
        if !matches_reaction(line, &previous, reaction) {
            start = end;
            continue;
        }
        // "Wow!" can introduce a thought, but "Anytime!" already answers thanks.
        if mark == "!"
            && !line.contains(char::is_whitespace)
            && !is_thanks(&normalize_echo_tokens(&reaction.recipient).join(" "))
        {
            intro = Some(line);
            continue;
        }
        return Some(line);
    }
    if !done {
        return None;
    }
    intro.or_else(|| reply_to_echo(text, reaction))
}

fn reply_to_echo<'a>(text: &str, reaction: &'a RealtimeReaction) -> Option<&'a str> {
    let words = normalize_echo_tokens(text);
    if !echoes_request(&words, reaction) {
        return None;
    }
    if is_thanks(&words.join(" ")) {
        return Some("You're welcome!");
    }
    // If the only draft was "show me!" the listener still asked to hear our last point.
    reaction
        .repeats_previous()
        .then_some(reaction.previous.as_str())
}

pub(super) fn is_sentence_end(line: &str, tail: &str, done: bool) -> bool {
    if tail.starts_with(|next: char| !next.is_whitespace()) {
        return false;
    }
    let Some(stem) = line.strip_suffix('.') else {
        return true;
    };
    // "3." at a chunk boundary can still become "3.5".
    let partial_number =
        !done && tail.is_empty() && stem.ends_with(|digit: char| digit.is_ascii_digit());
    !partial_number && !ends_with_common_abbreviation(line)
}

pub(super) async fn render_speech(
    voice: &VoicePipelineClient,
    line: String,
    cancel: &CancellationToken,
    emit: OnPcmuFrame<'_>,
) -> Option<RealtimeTurnOutput> {
    let mut encoder = Lfm3OutputEncoder::new();
    let synthesis = voice.synthesize_speech_pcm24k(&line, cancel, |samples| {
        encoder.push_pcm24k(samples, emit);
    });
    let completed = match tokio::time::timeout(REACTION_TIMEOUT, synthesis).await {
        Ok(Ok(_)) => {
            encoder.flush_tail(emit);
            true
        }
        Ok(Err(VoiceError::Cancelled)) => false,
        Ok(Err(_)) => {
            eprintln!("Realtime speech synthesis failed");
            false
        }
        Err(_) => {
            eprintln!("Realtime speech synthesis timed out");
            false
        }
    };
    if completed && encoder.frames_emitted() == 0 {
        eprintln!("Realtime speech synthesis contained no audible speech");
    }
    (encoder.frames_emitted() > 0).then_some(RealtimeTurnOutput {
        spoken_text: line,
        audio_frames_emitted: encoder.frames_emitted(),
        cancelled: !completed || encoder.ends_in_speech(),
        tool_calls: Vec::new(),
    })
}
