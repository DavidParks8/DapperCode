#![forbid(unsafe_code)]

#[cfg(test)]
#[cfg_attr(coverage_nightly, coverage(off))]
#[path = "intent_tests.rs"]
mod tests;

#[derive(Clone, Copy, PartialEq, Eq)]
pub(super) enum RecipientIntent {
    HangUp,
    Goodbye,
    Quiet,
    Acknowledgement,
    Other,
}

pub(super) fn is_explicit_farewell(text: &str) -> bool {
    matches!(
        recipient_intent(text),
        RecipientIntent::HangUp | RecipientIntent::Goodbye,
    )
}

pub(super) fn recipient_intent(text: &str) -> RecipientIntent {
    const COURTESIES: &[&str] = &["", "please", "thanks", "thank you"];
    let parts: Vec<_> = text
        .split_inclusive(['.', '!', '?', ';'])
        .map(|part| (normalize_farewell_text(part), part.ends_with('?')))
        .filter(|(words, _)| !COURTESIES.contains(&words.as_str()))
        .collect();
    // "Goodbye. Have a merry Christmas!" is still goodbye. A wish alone may be for anyone.
    let is_wish = |words: &str| is_good_wish(strip_leading(words, FILLERS));
    let only_wishes = parts.iter().all(|(words, _)| is_wish(words));
    let mut clauses = parts
        .iter()
        .rev()
        .filter(|(words, _)| only_wishes || !is_wish(words))
        .map(|(words, question)| clause_intent(words, *question));
    let last = clauses.next().unwrap_or(RecipientIntent::Acknowledgement);
    // ASR can put a period or a comma between "end the call" and "goodbye".
    if last == RecipientIntent::Goodbye && clauses.next() == Some(RecipientIntent::HangUp) {
        return RecipientIntent::HangUp;
    }
    last
}

const FILLERS: &[&str] = &[
    "well ",
    "okay ",
    "ok ",
    "lily ",
    "yeah ",
    "yes ",
    "yep ",
    "no ",
    "so ",
    "alright ",
    "all right ",
    "and ",
    "um ",
    "uh ",
    "oh ",
    "hey ",
    "again ",
    "actually ",
    "look ",
    "just ",
];
const TRAILERS: &[&str] = &[
    " lily",
    " thanks",
    " thank you",
    " please",
    " now",
    " right now",
    " already",
    " then",
    " for me",
];
// People ask for the call to end in many ways. Each must lead straight into the command,
// so "you shouldn't end the call" and "if you end the call" don't count.
const REQUESTS: &[&str] = &[
    "i want to ",
    "i want you to ",
    "id like to ",
    "id like you to ",
    "i need you to ",
    "lets ",
    "you should ",
    "you can ",
    "you could ",
    "you may ",
    "you need to ",
    "you have to ",
    "you didnt ",
    "you did not ",
    "you still didnt ",
    "i said ",
    "i said to ",
    "i told you to ",
    "i asked you to ",
    "go ahead and ",
    "just ",
    "please ",
    "probably ",
];

pub(super) fn strip_leading<'a>(mut text: &'a str, parts: &[&str]) -> &'a str {
    while let Some(rest) = parts.iter().find_map(|part| text.strip_prefix(part)) {
        text = rest;
    }
    text
}

fn clause_intent(mut request: &str, question: bool) -> RecipientIntent {
    request = strip_leading(request, FILLERS);
    while let Some(rest) = TRAILERS.iter().find_map(|part| request.strip_suffix(part)) {
        request = rest;
    }
    if matches!(request, "ok" | "okay" | "you too") || is_thanks(request) {
        return RecipientIntent::Acknowledgement;
    }
    for prefix in ["thanks ", "thank you ", "please "] {
        request = request.strip_prefix(prefix).unwrap_or(request);
    }
    let command = [
        "can you ",
        "could you ",
        "would you ",
        "can we ",
        "why didnt you ",
        "why wont you ",
    ]
    .iter()
    .find_map(|prefix| request.strip_prefix(prefix));
    let action = command.unwrap_or(request);
    let action = action.strip_prefix("please ").unwrap_or(action);
    if command.is_none() && question {
        return RecipientIntent::Other;
    }
    if is_hangup_command(action) {
        return RecipientIntent::HangUp;
    }
    if is_quiet_request(action) {
        return RecipientIntent::Quiet;
    }
    if is_goodbye(request) {
        return RecipientIntent::Goodbye;
    }
    RecipientIntent::Other
}

fn is_quiet_request(action: &str) -> bool {
    if matches!(
        action,
        "stop" | "stop talking" | "stop speaking" | "be quiet" | "stay quiet" | "thats enough",
    ) {
        return true;
    }
    // Declining more detail is not a refusal to continue the call. Match the whole
    // statement so a follow-up like "but tell me about ..." still gets a response.
    let Some(("i" | "we", rest)) = action.split_once(' ') else {
        return false;
    };
    let rest = rest.strip_prefix("really ").unwrap_or(rest);
    let Some(negative) = rest
        .strip_prefix("dont ")
        .or_else(|| rest.strip_prefix("do not "))
    else {
        return false;
    };
    matches!(
        negative.split_once(" to hear "),
        Some((
            "want"
                | "need"
                | "feel like we need"
                | "feel like i need"
                | "think we need"
                | "think i need",
            "more" | "any more" | "anymore",
        )),
    )
}

fn is_goodbye(request: &str) -> bool {
    matches!(
        request,
        "goodbye"
            | "good bye"
            | "bye"
            | "bye bye"
            | "see ya"
            | "see you later"
            | "talk to you later"
            | "take care"
            | "gotta go"
            | "i gotta go"
            | "i have to go"
            | "i need to go"
            | "im ready to wrap up"
            | "wrap up"
            | "lets wrap up",
    )
}

pub(super) fn is_thanks(request: &str) -> bool {
    matches!(
        request,
        "thanks"
            | "thank you"
            | "thanks again"
            | "thank you very much"
            | "thanks so much"
            | "thank you so much",
    )
}

fn is_hangup_command(request: &str) -> bool {
    let request = strip_leading(request, REQUESTS);
    // ASR can join a direct request and a parting phrase into one sentence.
    [
        "hang up",
        "hang up the phone",
        "hang up the call",
        "disconnect",
        "disconnect the call",
        "end the phone call",
        "end the conversation",
        "end the call",
        "end this call",
        "end call",
        "stop the call",
        "stop calling",
        "stop calling me",
    ]
    .iter()
    .any(|command| {
        request
            .strip_prefix(command)
            .is_some_and(|rest| rest.is_empty() || rest.strip_prefix(' ').is_some_and(is_goodbye))
    })
}

pub(super) fn is_social_closing(text: &str) -> bool {
    // A welcome often has an extra offer of help. "No problem!" can also
    // introduce a substantive reply, which doesn't need closing recovery.
    let first = text.split(['.', '!', '?']).next().unwrap_or(text);
    matches!(
        normalize_farewell_text(first).as_str(),
        "youre welcome" | "youre very welcome" | "my pleasure",
    ) || normalize_farewell_text(text) == "no problem"
        || is_assistant_farewell(text)
}

// "Thank you, you too. Merry Christmas!" but not "You too. What year is this one?"
pub(super) fn returns_farewell(text: &str) -> bool {
    let mut said_goodbye = false;
    let only_goodbyes = text
        .split(['.', '!', '?', ';', ','])
        .map(normalize_farewell_text)
        .all(|words| {
            let clause = strip_leading(&words, FILLERS);
            let goodbye = matches!(clause, "you too" | "you as well" | "same to you")
                || is_goodbye(clause)
                || is_good_wish(clause);
            said_goodbye |= goodbye;
            goodbye || clause.is_empty() || is_thanks(clause) || matches!(clause, "ok" | "okay")
        });
    only_goodbyes && said_goodbye
}

fn is_good_wish(clause: &str) -> bool {
    let wish = strip_leading(
        clause,
        &[
            "i hope you ",
            "hope you ",
            "you ",
            "have a ",
            "have ",
            "very ",
            "enjoy your ",
        ],
    );
    matches!(
        wish,
        "merry christmas" | "happy holidays" | "happy new year" | "good night" | "good one",
    ) || (wish != clause
        && [
            "day",
            "night",
            "evening",
            "weekend",
            "one",
            "time",
            "christmas",
            "holiday",
        ]
        .iter()
        .any(|end| wish.ends_with(end)))
}

pub(super) fn is_assistant_farewell(text: &str) -> bool {
    let normalized = normalize_farewell_text(text);
    const PHRASES: &[&str] = &[
        "goodbye",
        "good bye",
        "bye",
        "have a great day",
        "have a good day",
        "have a nice day",
        "have a wonderful day",
        "talk to you later",
        "take care",
    ];
    PHRASES.iter().any(|phrase| {
        normalized
            .strip_suffix(phrase)
            .is_some_and(|start| start.is_empty() || start.ends_with(' '))
    })
}

pub(super) fn normalize_farewell_text(text: &str) -> String {
    text.chars()
        .filter(|ch| !matches!(*ch, '\'' | '’'))
        .map(|ch| {
            if ch.is_alphanumeric() {
                ch.to_ascii_lowercase()
            } else {
                ' '
            }
        })
        .collect::<String>()
        .split_whitespace()
        .collect::<Vec<_>>()
        .join(" ")
}
