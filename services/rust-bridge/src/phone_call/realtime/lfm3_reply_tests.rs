use super::ReplyLines;
use crate::phone_call::realtime::reply::AI_DISCLOSURE;
use crate::phone_call::realtime::strategy::{ReactionKind, RealtimeReaction};
use tokio::sync::mpsc;

/// Feeds a draft one character at a time, the way the model writes it.
fn lines_for(recipient: &str, previous: &str, social: bool, draft: &str) -> Vec<String> {
    first_lines_for(recipient, previous, social, draft, false)
}

fn first_lines_for(
    recipient: &str,
    previous: &str,
    social: bool,
    draft: &str,
    can_retry: bool,
) -> Vec<String> {
    let reaction = RealtimeReaction {
        prompt: String::new(),
        recipient: recipient.to_string(),
        previous: previous.to_string(),
        kind: ReactionKind::Reply { social },
    };
    let (send, mut lines) = mpsc::unbounded_channel();
    let mut picker = ReplyLines::new(&reaction, send, can_retry);
    let finished = draft
        .char_indices()
        .any(|(at, ch)| picker.read(&draft[..at + ch.len_utf8()], false));
    if !finished {
        picker.read(draft, true);
    }
    drop(picker);
    std::iter::from_fn(|| lines.try_recv().ok()).collect()
}

#[test]
fn friends_can_ask_something_but_do_not_interview() {
    let heard = "I found an old penny.";
    let draft = "That's a cool find! What's the story behind it?";
    assert_eq!(
        lines_for(heard, "Hey there.", true, draft),
        ["That's a cool find!", "What's the story behind it?"],
    );
    assert_eq!(
        lines_for(heard, "Hey! What's on your mind?", true, draft),
        ["That's a cool find!"],
        "two questions in a row feel like an interview",
    );
    assert_eq!(
        lines_for(
            "Tell me a joke.",
            "Ready?",
            true,
            "Sure! Why did the hen cross? To get away. Ha! More?"
        ),
        ["Sure!", "Why did the hen cross? To get away."],
        "keep a setup with its punchline",
    );
}

#[test]
fn a_call_with_a_purpose_keeps_asking_what_it_needs() {
    assert_eq!(
        lines_for(
            "Yeah, it's ready.",
            "Is the Civic ready?",
            false,
            "Great! What's the cost?"
        ),
        ["Great!", "What's the cost?"],
    );
}

#[test]
fn answering_a_question_with_a_question_gets_one_more_try() {
    let (asked, dodge) = (
        "Sure, for how many people?",
        "How many people are in your party?",
    );
    assert!(first_lines_for(asked, "", false, dodge, true).is_empty());
    assert_eq!(
        lines_for(asked, "", false, dodge),
        [dodge],
        "but never dead air",
    );
    assert_eq!(
        first_lines_for(asked, "", false, "Four. Is that okay?", true),
        ["Four.", "Is that okay?"],
    );
}

#[test]
fn stock_offers_and_unprompted_goodbyes_stay_unsaid() {
    assert_eq!(
        lines_for(
            "I wanna know, do you work for NPR?",
            "",
            true,
            "Nope, I don't work for NPR. What else can I help you with?",
        ),
        ["Nope, I don't work for NPR."],
    );
    assert_eq!(
        lines_for(
            "Another wheat penny.",
            "",
            true,
            "Oh, another one! It was a lovely conversation. Have a wonderful day!",
        ),
        ["Oh, another one!", "It was a lovely conversation."],
    );
    // Anything beats dead air.
    assert_eq!(
        lines_for("Uh, okay then.", "", true, "I'm here to help."),
        ["I'm here to help."],
    );
}

#[test]
fn instructions_and_hangup_commands_are_never_read_aloud() {
    for draft in [
        "End the call now.",
        r#"The recipient said, "End the call.""#,
        "Recipient: these are your pennies.",
    ] {
        assert!(
            lines_for("These are your pennies.", "", true, draft).is_empty(),
            "{draft}",
        );
    }
}

#[test]
fn never_claims_to_be_a_person() {
    let asked = "Wait, are you a real person?";
    assert_eq!(
        lines_for(
            asked,
            "",
            true,
            "Haha, I'm definitely a real person! What's up?"
        ),
        [AI_DISCLOSURE],
    );
    assert_eq!(
        lines_for(asked, "", true, "Nah, I'm an AI assistant!"),
        ["Nah, I'm an AI assistant!"],
    );
}
