use super::{asks_if_human, grounded_reply};
use crate::phone_call::realtime::state::RecipientInput;
use crate::phone_call::realtime::strategy::{ReactionKind, RealtimeReaction};

const CHAT: &str = "Have a relaxed conversation about whatever the listener wants.";

fn reaction(text: &str, objective: &str) -> RealtimeReaction {
    let Some(RecipientInput::Reaction(reaction)) = grounded_reply(text, "", objective, false)
    else {
        panic!("expected a grounded reply to {text}");
    };
    reaction
}

#[test]
fn only_questions_about_the_outside_world_can_search() {
    for text in [
        "What's the weather in Seattle tonight?",
        "Who won the World Series last year?",
        "Can you tell me when the library opens?",
        "Tell me who won the World Series.",
        "I'm nervous. Can you check the train schedule?",
        "Look up the bus times.",
        "Any ideas for events in town today?",
    ] {
        assert!(reaction(text, CHAT).kind == ReactionKind::Lookup, "{text}");
    }
    for text in [
        "Well, here's a coin that's been in there a long time.",
        "I wanna know, do you work for NPR?",
        "What year is the other one?",
        "Who's Mary? Are you cheating on us?",
        "You know what's crazy? My computer is doing this offline.",
        "Pennies were discontinued.",
    ] {
        assert!(
            reaction(text, CHAT).kind == ReactionKind::Reply { social: true },
            "{text}",
        );
    }
}

#[test]
fn a_call_with_a_purpose_answers_from_it() {
    let objective = "Book a table for four this Friday at 7 pm under Parks.";
    let reply = reaction("Sure, for how many people?", objective);
    assert!(reply.kind == ReactionKind::Reply { social: false });
    assert!(reply.prompt.contains(objective) && !reply.prompt.contains("friend."));
}

#[test]
fn refusals_and_phone_menus_keep_the_models_own_tools() {
    for text in [
        "You have the wrong number.",
        "I don't want to talk to you.",
        "For reservations, press one.",
    ] {
        assert!(grounded_reply(text, "", CHAT, false).is_none(), "{text}");
    }
    assert!(grounded_reply("Hello there.", "", CHAT, true).is_none());
}

#[test]
fn recognizes_questions_about_being_human() {
    for text in [
        "Are you a real person?",
        "Wait, are you an AI?",
        "Am I talking to a robot?",
    ] {
        assert!(asks_if_human(text), "{text}");
    }
    for text in ["Are you cheating on us?", "Is that a real penny?"] {
        assert!(!asks_if_human(text), "{text}");
    }
}
