use super::{recipient_intent, returns_farewell, RecipientIntent};

#[test]
fn natural_requests_to_hang_up_are_commands() {
    for text in [
        "Yeah, you should end the call now.",
        "Again, you didn't end the call. End the call.",
        "You didn't end the call.",
        "Okay, you can hang up now.",
        "Why didn't you end the call?",
        "I told you to hang up the phone.",
        "Please just end the call already.",
        "Um, can we end the call?",
        "Can you hang up for me?",
    ] {
        assert!(recipient_intent(text) == RecipientIntent::HangUp, "{text}");
    }
    for text in [
        "You shouldn't end the call.",
        "Don't end the call.",
        "I told you not to end the call.",
        "Did you end the call?",
        "Why did you end the call?",
        "If you end the call, I'll be sad.",
        "You should end the call with a joke.",
        "Please send the card.",
        "Leave then the call.",
        "These are your pennies.",
    ] {
        assert!(recipient_intent(text) != RecipientIntent::HangUp, "{text}");
    }
}

#[test]
fn good_wishes_do_not_hide_a_goodbye_or_become_one() {
    assert!(recipient_intent("Okay, goodbye. Have a merry Christmas!") == RecipientIntent::Goodbye);
    assert!(recipient_intent("End the call. Have a good night!") == RecipientIntent::HangUp);
    for text in [
        "Have a merry Christmas!",
        "You're welcome. Merry Christmas!",
        "Is it open? Have a good day.",
    ] {
        assert!(recipient_intent(text) == RecipientIntent::Other, "{text}");
    }
}

#[test]
fn only_a_whole_goodbye_returns_one() {
    for text in [
        "Thank you, you too.",
        "And have a very Merry Christmas!",
        "Okay, bye bye.",
        "Thanks. Same to you. Good night!",
    ] {
        assert!(returns_farewell(text), "{text}");
    }
    for text in [
        "Thank you.",
        "You too. What year is this one?",
        "Did you have a good day?",
        "I had a merry Christmas.",
        "Wait, one more thing.",
    ] {
        assert!(!returns_farewell(text), "{text}");
    }
}
