#![forbid(unsafe_code)]

use super::farewell::{handle_control, record_user_text, reopens_closing, stop_reply};
use super::intent::{is_social_closing, is_thanks, recipient_intent, RecipientIntent};
use super::personal;
use super::reply::grounded_reply;
use super::state::{DeferredUtterance, RealtimeLoopState, RecipientInput};
use super::strategy::ReactionKind;
use super::turn_runner::enqueue_recipient_turn;
use crate::phone_call::sip::SipCallHandle;
use crate::phone_call::{
    is_incomplete_utterance, normalize_echo_tokens, ConnectedCallContext,
    INCOMPLETE_UTTERANCE_DEFER,
};

pub(super) async fn flush_deferred_audio_turn(
    ctx: &ConnectedCallContext,
    sip_handle: &SipCallHandle,
    state: &mut RealtimeLoopState,
) {
    let Some(deferred) = state.audio.deferred.take() else {
        return;
    };
    record_user_text(ctx, state, &deferred.text).await;
    let previous = &state.audio.echo_tracker.recent_text;
    let objective = &state.dialog.prompt_params.objective;
    let input = grounded_reply(&deferred.text, previous, objective, false)
        .unwrap_or_else(|| RecipientInput::Text(deferred.text.clone()));
    enqueue_recipient_turn(ctx, sip_handle, state, input);
    state.dialog.last_callee_text = Some(deferred.text);
    state.dialog.delivery_topic = None;
}

// Only the current recognition task may call this.
pub(super) async fn handle_recipient_text(
    ctx: &ConnectedCallContext,
    sip_handle: &SipCallHandle,
    state: &mut RealtimeLoopState,
    text: String,
    samples_8k: Vec<i16>,
) {
    let intent = recipient_intent(&text);
    let mut topic = state.dialog.delivery_topic.take();
    let directed =
        !state.transport_on_hold && !state.dialog.attention.is_other_person_address(&text);
    if directed {
        if handle_control(state, sip_handle, &text, intent) {
            record_user_text(ctx, state, &text).await;
            return;
        }
        if state.pending_end.is_some() && !reopens_closing(state, &text) {
            return;
        }
    }
    if is_incomplete_utterance(&text) {
        stop_reply(state, sip_handle);
        state.dialog.delivery_topic = topic;
        state.audio.deferred = Some(DeferredUtterance {
            samples_8k,
            text,
            deadline: tokio::time::Instant::now() + INCOMPLETE_UTTERANCE_DEFER,
        });
        return;
    }
    record_user_text(ctx, state, &text).await;
    let previous = &state.audio.echo_tracker.recent_text;
    let input = if directed && intent != RecipientIntent::Goodbye {
        let input = conversation_input(&text, previous, state.previous_request(), &mut topic)
            .or_else(|| {
                let objective = &state.dialog.prompt_params.objective;
                grounded_reply(&text, previous, objective, state.audio.vad.is_ivr_mode())
            });
        state.dialog.delivery_topic = topic;
        input
    } else {
        None
    };
    // The speech model still handles goodbyes, phone menus and refusals with its own tools.
    let input = input.unwrap_or(RecipientInput::Audio(samples_8k));
    enqueue_recipient_turn(ctx, sip_handle, state, input);
    state.dialog.last_callee_text = Some(text);
}

fn delivery_input(
    text: &str,
    words: &str,
    last_reply: &str,
    last_request: Option<&str>,
    topic: Option<&personal::DeliveryTopic>,
) -> Option<RecipientInput> {
    let demo = asks_for_demonstration(words);
    let prior;
    let request = if demo {
        prior = normalize_echo_tokens(last_request?).join(" ");
        &prior
    } else {
        words
    };
    let guidance = voice_feedback_guidance(request)?;
    let upbeat = request.contains("more excitement") || request.contains("more energy");
    let repeat = request.contains("say that") || request.contains("say it");
    if !last_reply.is_empty() && (repeat || (demo && upbeat)) {
        let statement = last_reply
            .split_once('?')
            .and_then(|(lead, _)| lead.rfind(['.', '!']).map(|end| &lead[..=end]))
            .unwrap_or(last_reply);
        return Some(RecipientInput::reaction(
            personal::redelivery_prompt(text, statement, topic, upbeat, demo),
            text.into(),
            statement.into(),
            ReactionKind::Redelivery,
        ));
    }
    if demo {
        let lively = r#"Sound lively! One playful line, like "Now I'm getting into it!""#;
        return Some(RecipientInput::reaction(
            format!("Recipient: {text}\n{lively}"),
            text.into(),
            last_reply.into(),
            ReactionKind::Redelivery,
        ));
    }
    Some(RecipientInput::Text(format!(
        "Recipient: {text}\n{guidance}",
    )))
}

fn conversation_input(
    text: &str,
    last_reply: &str,
    last_request: Option<&str>,
    topic: &mut Option<personal::DeliveryTopic>,
) -> Option<RecipientInput> {
    let words = normalize_echo_tokens(text).join(" ");
    let prior = topic.take().filter(|_| last_request.is_some());
    if let Some(input) = delivery_input(text, &words, last_reply, last_request, prior.as_ref()) {
        *topic = prior;
        return Some(input);
    }
    let reaction =
        |kind, prompt| RecipientInput::reaction(prompt, text.into(), last_reply.into(), kind);
    let after_cutoff =
        || last_request.is_some_and(|last| reports_cutoff(&normalize_echo_tokens(last).join(" ")));
    let guidance = if let Some(reply) = acknowledgement_guidance(text, &words) {
        return Some(reaction(
            ReactionKind::Statement,
            format!("Recipient: {text}\n{reply}"),
        ));
    } else if (words.starts_with("you didnt say ") || words.starts_with("you did not say "))
        && after_cutoff()
    {
        "Ask the missing question now. No introduction or apology."
    } else if last_reply.ends_with('?') && asks_to_continue(&words) && after_cutoff() {
        let guidance = "Ask how much they heard before you cut out, in one short question.";
        return Some(reaction(
            ReactionKind::ResumeQuestion,
            format!("Recipient: {text}\n{guidance}"),
        ));
    } else if let Some((detail, old)) = personal::corrected_detail(text) {
        *topic = prior.and_then(|line| personal::corrected_update(line, old, detail));
        let prompt = format!(
            "Recipient: {text}\nAcknowledge the correction with \"Oh, {detail}!\" Nothing else.",
        );
        return Some(reaction(ReactionKind::Statement, prompt));
    } else if reports_cutoff(&words) && !is_social_closing(last_reply) {
        return repeat_after_cutoff(text, last_reply);
    } else if let Some((update, prompt)) =
        personal::DeliveryTopic::reaction(text, &words, prior.as_ref())
    {
        *topic = Some(update);
        return Some(reaction(ReactionKind::Statement, prompt));
    } else {
        personal::follow_up(&words, prior.as_ref())
            .filter(|_| !personal::requests_lookup(&words))?
    };
    Some(RecipientInput::Text(format!(
        "Recipient: {text}\n{guidance}",
    )))
}

fn repeat_after_cutoff(text: &str, last_reply: &str) -> Option<RecipientInput> {
    let last_point = last_reply
        .split_inclusive(['.', '!', '?', '—'])
        .map(str::trim)
        .rfind(|part| part.chars().any(char::is_alphanumeric))?;
    Some(RecipientInput::Text(format!(
        "Recipient: {text}\nThey missed the end. Say \"Sorry, I cut out!\" then say this clearly: {last_point}",
    )))
}

fn declines_clarification(words: &str) -> bool {
    let words = words.replace("do not ", "dont ");
    let Some((reason, "" | " that" | " what happened")) = words.rsplit_once(" clarify") else {
        return false;
    };
    [
        "no need to",
        "dont feel the need to",
        "dont need to",
        "dont want to",
    ]
    .iter()
    .any(|phrase| reason.ends_with(phrase))
}

fn acknowledgement_guidance(text: &str, words: &str) -> Option<&'static str> {
    if !text.trim_end().ends_with('?') && declines_clarification(words) {
        return Some("Let them know there's no pressure to explain. One short, casual statement.");
    }
    if is_thanks(words) {
        return Some("Let them know they're welcome. No follow-up.");
    }
    // A line check can follow an unanswered clarification. A longer request that
    // starts with the same words still needs a normal reply and access to tools.
    let check = words
        .strip_prefix("hello ")
        .or_else(|| words.strip_prefix("hey "))
        .unwrap_or(words);
    let check = check
        .strip_suffix(" now")
        .or_else(|| check.strip_suffix(" okay"))
        .or_else(|| check.strip_suffix(" ok"))
        .unwrap_or(check);
    matches!(
        check,
        "can you hear me"
            | "can you still hear me"
            | "do you hear me"
            | "are you there"
            | "are you still there"
            | "you still there",
    )
    .then_some("Reassure them you're right here and hear them. One very short statement.")
}

fn asks_to_continue(words: &str) -> bool {
    let request = words.strip_prefix("please ").unwrap_or(words);
    ["keep going", "go on", "continue"].iter().any(|phrase| {
        request
            .strip_prefix(phrase)
            .is_some_and(|tail| tail.is_empty() || tail.starts_with(" with "))
    })
}

fn reports_cutoff(words: &str) -> bool {
    let words = words.replace("you just ", "you ");
    let report = words
        .rsplit_once("why did ")
        .map(|(_, tail)| tail)
        .unwrap_or(&words);
    let report = report
        .split_once(" in the middle")
        .map(|(stem, _)| stem)
        .unwrap_or(report);
    matches!(
        report.trim_end_matches(" mid sentence"),
        "you cut out"
            | "you cut off"
            | "you got cut off"
            | "you stopped talking"
            | "you stop talking"
            | "you stopped speaking"
            | "you stop speaking"
            | "you didnt finish your sentence"
            | "i missed the last part",
    )
}

pub(super) fn voice_feedback_guidance(words: &str) -> Option<&'static str> {
    let asks_about_technique =
        words.starts_with("how can you ") || words.starts_with("how do you ");
    if asks_about_technique
        || words.contains("search ")
        || words.contains("look up ")
        || words.contains("my voice")
    {
        return None;
    }
    let directed = [
        "your voice",
        "your tone",
        "you sound",
        "you speak more",
        "you speak with",
        "you talk with",
        "you say that",
        "you say it",
    ]
    .iter()
    .any(|subject| words.contains(subject));
    if !directed {
        return None;
    }
    let flat = words.split_whitespace().any(|word| {
        matches!(
            word,
            "flat" | "monotone" | "monotonous" | "robotic" | "lifeless" | "emotionless" | "bored",
        )
    }) || words.contains("like a robot");
    let more_expression = [
        "more expressive",
        "more emotion",
        "more energy",
        "more animated",
        "more excitement",
        "more feeling",
    ]
    .iter()
    .any(|quality| words.contains(quality));
    if flat {
        Some(
            r#"Speak with a smile. In one short line, tell them how YOU sounded, like "Oof, I did sound flat!""#,
        )
    } else {
        more_expression.then_some(
            "Show more expression in YOUR voice. Try your last thought again with real energy!",
        )
    }
}

pub(super) fn asks_for_demonstration(words: &str) -> bool {
    let request = words.strip_prefix("how about ").unwrap_or(words);
    let request = request.strip_prefix("come on ").unwrap_or(request);
    matches!(
        request,
        "you try"
            | "you try it"
            | "you try that"
            | "you try doing that"
            | "try it"
            | "show me"
            | "lets hear it",
    )
}
