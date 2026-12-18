#![forbid(unsafe_code)]

use crate::phone_call::normalize_echo_tokens;

pub(super) const RECALL: &str =
    "Answer them directly from what they told you earlier in this call. One short sentence.";

pub(super) struct DeliveryTopic {
    text: String,
    proud: bool,
}

impl DeliveryTopic {
    fn separation(&self) -> bool {
        mentions_separation(&normalize_echo_tokens(&self.text).join(" "))
    }

    fn achievement(&self) -> bool {
        let words = normalize_echo_tokens(&self.text).join(" ");
        let (_, body) = update_body(&words);
        own_achievement(body)
    }

    pub(super) fn reaction(
        text: &str,
        words: &str,
        prior: Option<&Self>,
    ) -> Option<(Self, String)> {
        // Pride adds feeling, not a new subject. Keep just the event, including corrections.
        if let Some(event) = prior.filter(|event| {
            !text.contains('?') && expresses_self_pride(words) && event.achievement()
        }) {
            let prompt = format!(
                "They told you: \"{}\"\nThey added: \"{text}\"\nBack them up, like \"As you should be!\" Just a few words.",
                event.text,
            );
            return Some((
                Self {
                    text: event.text.clone(),
                    proud: true,
                },
                prompt,
            ));
        }
        let prompt = reaction_prompt(text, words)?;
        Some((
            Self {
                text: text.into(),
                proud: false,
            },
            prompt,
        ))
    }
}

pub(super) fn requests_lookup(words: &str) -> bool {
    words.contains("look up ")
        || words.contains("look it up")
        || words.split_whitespace().any(|word| {
            matches!(
                word,
                "search" | "check" | "current" | "latest" | "recent" | "news" | "today" | "now",
            )
        })
}

pub(super) fn follow_up(words: &str, topic: Option<&DeliveryTopic>) -> Option<&'static str> {
    let request = words.strip_prefix("do you have ").unwrap_or(words);
    if request.starts_with("any ideas for ") || request.starts_with("any suggestions for ") {
        if topic.is_some_and(DeliveryTopic::separation) {
            return Some(
                r#"Suggest a way to actually do that together despite the distance. One short line, starting with "You could"."#,
            );
        }
        Some("Give one concrete suggestion that fits their situation. One short sentence.")
    } else if words.contains(" did i say ") || words.ends_with(" did i say") {
        Some(RECALL)
    } else {
        None
    }
}

fn mentions_separation(words: &str) -> bool {
    let Some((lead, object)) = words.split_once(" miss ") else {
        return false;
    };
    (lead == "ill" || lead.ends_with(" ill") || lead.ends_with(" going to"))
        && !lead
            .split_whitespace()
            .any(|word| matches!(word, "not" | "never"))
        && object
            .split_whitespace()
            .any(|word| matches!(word, "him" | "her" | "them" | "our"))
}

fn update_body(words: &str) -> (bool, impl Iterator<Item = &str> + Clone) {
    let terms = words.split_whitespace().skip_while(|word| {
        matches!(
            *word,
            "hey" | "oh" | "well" | "so" | "honestly" | "actually" | "um" | "uh",
        )
    });
    let intro = terms.clone().take(2).eq(["guess", "what"]);
    (intro, terms.skip(if intro { 2 } else { 0 }))
}

fn own_achievement<'a>(mut body: impl Iterator<Item = &'a str>) -> bool {
    if !matches!(body.next(), Some("i" | "ive")) {
        return false;
    }
    let verb = body.find(|word| !matches!(*word, "just" | "finally" | "have"));
    match verb {
        Some("passed") => !matches!(body.next(), Some("out" | "away")),
        Some(
            "won" | "earned" | "finished" | "completed" | "graduated" | "qualified" | "achieved",
        ) => true,
        _ => false,
    }
}

fn expresses_self_pride(words: &str) -> bool {
    let (_, mut body) = update_body(words);
    match body.next() {
        Some("im") => {}
        Some("i") if matches!(body.next(), Some("am" | "feel")) => {}
        _ => return false,
    }
    body.skip_while(|word| matches!(*word, "so" | "very" | "really" | "pretty"))
        .eq(["proud", "of", "myself"])
}

pub(super) fn redelivery_prompt(
    text: &str,
    statement: &str,
    topic: Option<&DeliveryTopic>,
    upbeat: bool,
    demo: bool,
) -> String {
    if upbeat && demo {
        return format!(
            r#"They asked for an enthusiastic delivery ("{text}"). You said "{statement}". Say how thrilled you are for the person you just mentioned. One excited line!"#,
        );
    }
    let last = format!(r#"Your last reply was "{statement}"."#);
    let context = topic
        .map(|story| format!(r#"They told you: "{}""#, story.text))
        .unwrap_or_default();
    if upbeat {
        return format!("Recipient: {text}\n{last} Give them an excited reaction about their news, using \"you\" or \"your\". One line!\n{context}");
    }
    if demo {
        let guidance = if topic.is_some_and(|story| story.proud) {
            "Celebrate what they did with one short exclamation. Mention what they did!"
        } else {
            "Give them one more heartfelt line that shows you share their feelings."
        };
        return format!("{last} {context}\n{guidance}");
    }
    let guidance = if topic.is_some_and(DeliveryTopic::separation) {
        r#"Speak to them softly about being apart. One short line, starting with "I can imagine"."#
    } else {
        "Respond directly to your friend. Match how they feel in one short sentence."
    };
    format!("Recipient: {text}\n{last} {context}\n{guidance}")
}

pub(super) fn reaction_prompt(text: &str, words: &str) -> Option<String> {
    const REQUEST_WORDS: &[&str] = &[
        "you", "your", "what", "when", "where", "who", "why", "how", "which", "please", "search",
        "look", "check", "find", "press", "dial",
    ];
    // "Guess what?" can introduce news. Keep a real question in the rest of the turn.
    let (intro, mut body) = update_body(words);
    let statement = text
        .split_once('?')
        .filter(|(head, _)| intro && head.trim_end().to_ascii_lowercase().ends_with("guess what"))
        .map_or(text, |(_, rest)| rest);
    let mut first = body.clone();
    let subject = first.next();
    let personal = matches!(
        (subject, first.next()),
        (Some("im" | "ive" | "weve" | "my" | "our"), Some(_))
            | (Some("ill"), Some("miss"))
            | (
                Some("i" | "we"),
                Some("am" | "feel" | "felt" | "got" | "had" | "just" | "finally" | "miss")
            ),
    ) || own_achievement(body.clone());
    if !personal || statement.contains('?') || body.any(|word| REQUEST_WORDS.contains(&word)) {
        return None;
    }
    if matches!(subject, Some("i" | "im" | "ill")) && mentions_separation(words) {
        return Some(format!(
            "They said: \"{text}\"\nA few quiet, sympathetic words about how hard it will be for them. No advice.",
        ));
    }
    if intro {
        return Some(format!(
            "They said: \"{text}\"\nRespond to their news like a friend. Say who and what in one short sentence.",
        ));
    }
    Some(format!(
        "Respond with empathy, one short statement. Don't ask a question.\nThey said: \"{text}\"",
    ))
}

pub(super) fn corrected_detail(text: &str) -> Option<(&str, &str)> {
    if text.contains('?') {
        return None;
    }
    // Keep the original spelling and punctuation of names, dates and times.
    let lower = text.to_ascii_lowercase();
    let start = lower.find("i meant ")? + "i meant ".len();
    let end = start + lower[start..].find(" not ")?;
    let detail = text[start..end].trim_end_matches([',', ' ', ';', '.', '!', '—']);
    let old = text[end + " not ".len()..].trim_end_matches(['.', '!', ' ']);
    (!detail.is_empty()).then_some((detail, old))
}

// Only revise the prompt context, never the transcript or the words used to authorize tools.
pub(super) fn corrected_update(
    mut topic: DeliveryTopic,
    old: &str,
    detail: &str,
) -> Option<DeliveryTopic> {
    let line = &mut topic.text;
    let lower = line.to_ascii_lowercase();
    let old = old.to_ascii_lowercase();
    let mut matches = lower.match_indices(&old);
    let (start, _) = matches.next()?;
    let end = start + old.len();
    if old.is_empty()
        || matches.next().is_some()
        || line[..start].ends_with(char::is_alphanumeric)
        || line[end..].starts_with(char::is_alphanumeric)
    {
        return None;
    }
    line.replace_range(start..end, detail);
    Some(topic)
}
