#![forbid(unsafe_code)]

#[cfg(test)]
#[cfg_attr(coverage_nightly, coverage(off))]
#[path = "reply_tests.rs"]
mod tests;

use super::intent::strip_leading;
use super::personal;
use super::state::RecipientInput;
use super::strategy::ReactionKind;
use super::tools::end_call::confirms_end;
use crate::phone_call::normalize_echo_tokens;

pub(super) const AI_DISCLOSURE: &str = "I'm an AI assistant, not a person.";

/// Answers recognized words. The speech model often mishears a caller that the recognizer
/// understood, then searches for its own mistake.
pub(super) fn grounded_reply(
    text: &str,
    previous: &str,
    objective: &str,
    pressing_keys: bool,
) -> Option<RecipientInput> {
    let words = normalize_echo_tokens(text).join(" ");
    if pressing_keys || confirms_end(text) || mentions_keypad(&words) {
        return None;
    }
    if needs_lookup(text) {
        return Some(RecipientInput::reaction(
            text.to_string(),
            text.to_string(),
            previous.to_string(),
            ReactionKind::Lookup,
        ));
    }
    let social = is_social_call(objective);
    let prompt = if asks_if_human(text) {
        format!("Recipient: {text}\nTell them you're an AI assistant. One casual sentence.")
    } else if social {
        format!(
            "Recipient: {text}\nAnswer what they said as Lily, their funny, caring friend. One short sentence.",
        )
    } else {
        format!(
            "Call objective: {objective}\nThe recipient just said: \"{text}\"\nSay your answer to them. One short, friendly sentence.",
        )
    };
    Some(RecipientInput::reaction(
        prompt,
        text.to_string(),
        previous.to_string(),
        ReactionKind::Reply { social },
    ))
}

fn is_social_call(objective: &str) -> bool {
    normalize_echo_tokens(objective)
        .iter()
        .any(|word| matches!(word.as_str(), "conversation" | "chat" | "chatting"))
}

fn mentions_keypad(words: &str) -> bool {
    words.split_whitespace().any(|word| {
        matches!(
            word,
            "press" | "dial" | "menu" | "keypad" | "extension" | "pound",
        )
    })
}

pub(super) fn asks_if_human(text: &str) -> bool {
    let words = normalize_echo_tokens(text).join(" ");
    let asks = words.contains("are you ") || words.contains("am i talking to ");
    asks && words
        .rsplit_once("are you ")
        .or_else(|| words.rsplit_once("am i talking to "))
        .is_some_and(|(_, rest)| {
            rest.split_whitespace().any(|word| {
                matches!(
                    word,
                    "human" | "person" | "real" | "robot" | "ai" | "bot" | "machine" | "computer",
                )
            })
        })
}

// Only a question about the outside world needs a search. "Who's Mary?" and "What year
// is the other one?" are about this conversation.
fn needs_lookup(text: &str) -> bool {
    let trimmed = text.trim_end();
    let request = trimmed
        .trim_end_matches(['.', '!', '?'])
        .rsplit(['.', '!', '?'])
        .next()
        .map(normalize_echo_tokens)
        .map(|tokens| tokens.join(" "))
        .unwrap_or_default();
    let whole = request.len();
    let request = strip_leading(&request, LOOKUP_LEADS);
    // "Tell me who won the World Series." is a question without a question mark.
    let lead_in = request.len() < whole;
    if LOOKUP_COMMANDS
        .iter()
        .any(|command| request.starts_with(command))
    {
        return true;
    }
    let mut words = request.split_whitespace();
    let asks = words
        .next()
        .is_some_and(|word| QUESTION_WORDS.contains(&word))
        && (trimmed.ends_with('?') || lead_in);
    (asks || (trimmed.ends_with('?') && personal::requests_lookup(request)))
        && request.split_whitespace().count() >= 4
        && !request
            .split_whitespace()
            .any(|word| SHARED_CONTEXT.contains(&word))
}

const LOOKUP_LEADS: &[&str] = &[
    "hey ",
    "um ",
    "uhm ",
    "uh ",
    "okay ",
    "so ",
    "please ",
    "can you ",
    "could you ",
    "would you ",
    "tell me ",
    "do you know ",
    "i want to know ",
    "i wanna know ",
];
const LOOKUP_COMMANDS: &[&str] = &[
    "look up ",
    "look it up",
    "look that up",
    "search ",
    "google ",
    "find out ",
    "check the ",
];
const QUESTION_WORDS: &[&str] = &[
    "what", "whats", "when", "whens", "where", "wheres", "who", "whos", "which", "how", "is",
    "are", "did", "does", "will",
];
const SHARED_CONTEXT: &[&str] = &[
    "you", "your", "youre", "i", "im", "me", "my", "we", "us", "our", "it", "this", "that",
    "thats", "these", "those", "one", "ones", "he", "she", "they", "him", "her", "them", "here",
];
