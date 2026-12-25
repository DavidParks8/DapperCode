#![forbid(unsafe_code)]

use super::{RealtimeTool, ToolDispatch, ToolExecutionContext, ToolOutcome};
use crate::phone_call::normalize_echo_tokens;
use crate::phone_call::realtime::intent::is_explicit_farewell;
use crate::phone_call::realtime::strategy::{RealtimeToolInvocation, RealtimeToolSpec};
use serde_json::{json, Value};
use std::sync::Arc;

pub struct EndCallTool;

impl RealtimeTool for EndCallTool {
    fn name(&self) -> &'static str {
        "end_call"
    }

    fn spec(&self) -> RealtimeToolSpec {
        RealtimeToolSpec {
            name: self.name(),
            description: "End the phone call ONLY when the recipient explicitly asks to disconnect, refuses to continue, reports a wrong number/emergency, or says goodbye after the call is resolved.",
            prompt_guidance: Some("Call end_call immediately when the other person says goodbye, explicitly asks to hang up or stop the call, refuses to talk, says it is a wrong number, or reports an emergency. Never end on a question about being cut off or why you stopped talking. Apologize briefly and continue."),
            parameters: json!({
                "type": "object",
                "properties": {
                    "reason": {
                        "type": "string",
                        "description": "Short reason for ending the call."
                    },
                    "outcome_summary": {
                        "type": "string",
                        "description": "Brief summary of what happened on the call."
                    }
                },
                "required": ["reason"]
            }),
        }
    }

    fn dispatch(
        self: Arc<Self>,
        invocation: RealtimeToolInvocation,
        ctx: &mut ToolExecutionContext<'_>,
    ) -> ToolDispatch {
        if !ctx.host.callee_has_spoken() {
            return ToolDispatch::Immediate(ToolOutcome {
                call_id: invocation.call_id,
                output:
                    "Cannot end the call before the recipient has spoken. Wait for their reply."
                        .to_string(),
                request_spoken_reply: false,
            });
        }
        let last = ctx.host.last_callee_text();
        if !last.is_some_and(confirms_end) {
            return ToolDispatch::ReplyInstead {
                call_id: invocation.call_id,
                output: r#"{"error":"unconfirmed_end"}"#.to_string(),
                prompt: match last {
                    Some(text) => format!(
                        "Recipient: {text}\nAnswer them directly in one short sentence. \
                         If you cut off, apologize briefly and continue.",
                    ),
                    None => "Ask the listener to repeat what they said.".to_string(),
                },
            };
        }
        let reason = trimmed_field(&invocation.arguments, "reason").unwrap_or("Call completed");
        let summary = trimmed_field(&invocation.arguments, "outcome_summary").unwrap_or(reason);
        ctx.host
            .schedule_call_end(reason.to_string(), summary.to_string());
        ToolDispatch::Immediate(ToolOutcome {
            call_id: invocation.call_id,
            output: r#"{"ok":true}"#.to_string(),
            request_spoken_reply: !ctx.host.assistant_spoke_in_turn(),
        })
    }
}

pub(in crate::phone_call::realtime) fn confirms_end(text: &str) -> bool {
    if is_explicit_farewell(text) {
        return true;
    }
    if text.trim_end().ends_with('?') {
        return false;
    }
    let words = normalize_echo_tokens(text).join(" ");
    let statement = words.strip_prefix("sorry ").unwrap_or(&words);
    let statement = statement.strip_prefix("please ").unwrap_or(statement);
    if [
        "i cant talk",
        "i dont want to talk",
        "i cant continue",
        "i dont want to continue",
        "do not call",
        "do not call me",
        "dont call me",
    ]
    .iter()
    .any(|phrase| {
        matches!(
            statement.strip_prefix(phrase),
            Some("" | " now" | " right now" | " anymore" | " again" | " to you" | " to a robot"),
        )
    }) {
        return true;
    }
    [
        "wrong number",
        "you have the wrong number",
        "youve got the wrong number",
        "you called the wrong number",
        "youve called the wrong number",
        "this is an emergency",
        "i have an emergency",
        "theres an emergency",
        "this is a medical emergency",
        "theres a fire",
    ]
    .iter()
    .any(|phrase| {
        statement
            .strip_prefix(phrase)
            .is_some_and(|rest| rest.is_empty() || rest.starts_with(' '))
    })
}

fn trimmed_field<'a>(args: &'a Value, key: &str) -> Option<&'a str> {
    args.get(key)
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|text| !text.is_empty())
}
