use super::{
    execute_web_search_with_endpoints, is_self_name_query, parse_ddg_lite_snippets,
    parse_wikipedia_snippets, sanitize_query, send_bounded_text, FillerClip, SearchFillerBank,
    WebSearchTool, MAX_QUERY_CHARS, MAX_RESPONSE_BYTES, SEARCH_FILLER_PHRASES,
};
use crate::phone_call::audio::RTP_FRAME_SAMPLES;
use crate::phone_call::realtime::lfm3_strategy::Lfm3AudioStrategy;
use crate::phone_call::realtime::strategy::{RealtimeModelStrategy, RealtimeToolInvocation};
use crate::phone_call::realtime::tools::{
    RealtimeTool, ToolDispatch, ToolExecutionContext, ToolHost,
};
use crate::phone_call::voice::{VoicePipelineClient, VoicePipelineConfig};
use axum::http::StatusCode;
use axum::routing::{get, post};
use axum::Router;
use serde_json::json;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::Arc;
use std::time::Duration;
use tokio::net::TcpListener;
use tokio_util::sync::CancellationToken;

struct SearchHost(Option<&'static str>);

impl ToolHost for SearchHost {
    fn callee_has_spoken(&self) -> bool {
        self.0.is_some()
    }

    fn last_callee_text(&self) -> Option<&str> {
        self.0
    }

    fn assistant_spoke_in_turn(&self) -> bool {
        false
    }

    fn transmit_dtmf(&mut self, _digits: &str) -> Result<(), String> {
        Ok(())
    }

    fn set_ivr_mode(&mut self, _enabled: bool) {}

    fn schedule_call_end(&mut self, _reason: String, _summary: String) {}

    fn fail_call(&mut self, _error: String) {}
}

fn web_invocation(call_id: &str, arguments: serde_json::Value) -> RealtimeToolInvocation {
    RealtimeToolInvocation {
        call_id: call_id.to_string(),
        name: "web_search".to_string(),
        arguments,
    }
}

#[test]
fn parse_ddg_lite_snippets_strips_tags_decodes_entities_and_bounds_count() {
    let html = r#"
        <tr><td class="result-snippet">End cities &amp; <b>ships</b> spawn in chunks 0-8 &quot;infinitely&quot;.</td></tr>
        <tr><td class='result-snippet'>White chocolate uses cocoa butter&#39;s fat, sugar, and milk.</td></tr>
        <tr><td class="result-snippet">Third result</td></tr>
        <tr><td class="result-snippet">Fourth result</td></tr>
        <tr><td class="result-snippet">Fifth result ignored</td></tr>
    "#;
    let parsed = parse_ddg_lite_snippets(html);
    assert_eq!(parsed.len(), 3);
    assert_eq!(
        parsed[0],
        r#"End cities & ships spawn in chunks 0-8 "infinitely"."#,
    );
    assert_eq!(
        parsed[1],
        "White chocolate uses cocoa butter's fat, sugar, and milk.",
    );
    assert_eq!(sanitize_query("  hello   world \n "), "hello world");
}

#[test]
fn search_parsers_bound_input_and_ignore_empty_or_malformed_results() {
    assert_eq!(
        sanitize_query(&"é".repeat(MAX_QUERY_CHARS + 1)),
        "é".repeat(MAX_QUERY_CHARS),
    );
    assert_eq!(sanitize_query(" \t\n "), "");
    for query in [
        "What's my name?",
        "what is your name",
        "my name",
        "your name?",
    ] {
        assert!(is_self_name_query(query), "{query:?}");
    }
    assert!(!is_self_name_query("what is my full name"));

    assert_eq!(
        parse_ddg_lite_snippets(
            "<td class='result-snippet'>  </td><td class='result-snippet'>Useful &lt;text&gt;</td>"
        ),
        ["Useful <text>"],
    );
    assert!(parse_ddg_lite_snippets("<td class='result-snippet'>missing close").is_empty());
    assert!(parse_ddg_lite_snippets("<td class='result-snippet'").is_empty());
    assert!(parse_ddg_lite_snippets("<html>No results</html>").is_empty());
    assert_eq!(
        parse_ddg_lite_snippets(
            r#"<td class='result-snippet'>First</td><td class="result-snippet">Second</td>"#
        ),
        ["First", "Second"],
    );
    assert!(parse_wikipedia_snippets("not json").is_none());
    assert!(parse_wikipedia_snippets(r#"{"query":null}"#).is_none());
    assert_eq!(
        parse_wikipedia_snippets(
            r#"{"query":{"search":[{"title":" ","snippet":"ignored"},{"title":"Visible","snippet":"A &amp; B"},{"title":"Empty result","snippet":" "},{"title":"Third","snippet":"Text"},{"title":"Beyond limit","snippet":"Ignored"}]}}"#
        ),
        Some(vec!["Visible: A & B".to_string()]),
    );
    assert_eq!(
        parse_wikipedia_snippets(r#"{"query":{"search":[]}}"#),
        Some(vec![]),
    );
}

#[test]
fn web_search_deduplicates_nonempty_queries() {
    let tool = WebSearchTool::default();

    assert!(!tool.is_duplicate_and_record(""));
    assert!(!tool.is_duplicate_and_record("minecraft end cities"));
    assert!(tool.is_duplicate_and_record("minecraft end cities"));
    assert!(!tool.is_duplicate_and_record("white chocolate"));
}

#[test]
fn poisoned_search_locks_fail_without_panicking() {
    let tool = Arc::new(WebSearchTool::default());
    let bank = tool.fillers.get_or_init(SearchFillerBank::default);
    bank.clips.lock().unwrap().push(FillerClip {
        text: "One sec.",
        frames: vec![[0xFF; RTP_FRAME_SAMPLES]],
    });
    assert!(!bank
        .next_clip()
        .expect("seeded filler clip is playable")
        .frames
        .is_empty());
    assert!(!tool.is_duplicate_and_record("same query"));

    let clips = Arc::clone(&bank.clips);
    assert!(std::thread::spawn(move || {
        let _guard = clips.lock().expect("lock filler clips");
        panic!("poison filler clips");
    })
    .join()
    .is_err());
    assert!(bank.next_clip().is_none());

    let query_tool = Arc::clone(&tool);
    assert!(std::thread::spawn(move || {
        let _guard = query_tool.last_query.lock().expect("lock previous query");
        panic!("poison previous query");
    })
    .join()
    .is_err());
    assert!(!tool.is_duplicate_and_record("same query"));
}

#[tokio::test]
async fn conversational_questions_skip_the_lookup_and_filler_without_poisoning_a_later_search() {
    let tool = Arc::new(WebSearchTool::default());
    let http = crate::tls::http_client();
    let cancel = CancellationToken::new();
    cancel.cancel();
    let dispatch = |text, query| {
        tool.clone().dispatch(
            web_invocation("lookup", json!({"query": query})),
            &mut ToolExecutionContext {
                http: &http,
                host: &mut SearchHost(Some(text)),
                call_cancel: &cancel,
            },
        )
    };

    for text in [
        "I want to play Minecraft. Can you tell me what you know about Minecraft? Why?",
        "What do you know about Minecraft?",
        "Why is the emotion of your voice so flat?",
        "Can you sound more expressive?",
        "You sound bored. Could you say that with a little more excitement?",
        "You sound like a robot.",
        "Hey, I got the job! I start on Monday.",
        "Honestly, I'm a little nervous about my first day.",
        "My little sister's moving abroad.",
        "Guess what? My brother just got a job at a bakery!",
        "Hey, guess what, we got the keys!",
        "Any ideas for keeping that tradition going?",
        "Do you have any suggestions for cheering him up?",
        "I feel a bit lost today.",
        "What did I finish?",
        "Which day did I say I was leaving?",
        "Uhm, can you tell me?",
        "What?",
    ] {
        let ToolDispatch::ReplyInstead {
            call_id, prompt, ..
        } = dispatch(text, "Minecraft")
        else {
            panic!("unexpected search after {text}");
        };
        assert_eq!(call_id, "lookup");
        assert!(!prompt.is_empty());
    }
    for (text, query) in [
        ("Can you search for Minecraft?", "Minecraft"),
        ("I'm nervous. Look up the train schedule.", "train schedule"),
        ("I just moved. Check today's weather.", "weather"),
        ("What did I miss in the latest news?", "recent news"),
        ("My flight is delayed. When is the next one?", "next flight"),
        (
            "Guess what? My flight is late. Can you check it?",
            "flight status",
        ),
        ("Guess what my city's population is?", "local population"),
        ("Any ideas for concerts playing today?", "local concerts"),
        ("Look up some ideas for a new recipe.", "recipes"),
        (
            "Look up why your voice sounds flat on recordings.",
            "recorded speech",
        ),
        (
            "What do you know about the latest update?",
            "Minecraft updates",
        ),
        ("When was it released?", "Minecraft release date"),
        ("How do I make my voice less flat?", "speech techniques"),
        (
            "How can you sound more expressive on stage?",
            "acting classes",
        ),
    ] {
        let ToolDispatch::Async { task, .. } = dispatch(text, query) else {
            panic!("expected a factual lookup after {text}");
        };
        task.handle.await.unwrap();
    }
}

#[tokio::test]
async fn web_search_dispatch_skips_empty_and_duplicate_queries() {
    let tool = Arc::new(WebSearchTool::default());
    let http = crate::tls::http_client_builder()
        .no_proxy()
        .build()
        .expect("test HTTP client builds");
    let cancel = CancellationToken::new();
    let mut host = SearchHost(None);
    let mut context = ToolExecutionContext {
        http: &http,
        host: &mut host,
        call_cancel: &cancel,
    };

    for (call_id, arguments) in [
        ("missing", json!({})),
        ("wrong-type", json!({"query": 42})),
        ("empty", json!({"query": " \n "})),
    ] {
        let ToolDispatch::Immediate(outcome) = tool
            .clone()
            .dispatch(web_invocation(call_id, arguments), &mut context)
        else {
            panic!("empty search query must not start a task");
        };
        assert_eq!(outcome.output, r#"{"ok":true}"#);
        assert!(!outcome.request_spoken_reply);
    }

    let ToolDispatch::Async { task, filler } = tool.clone().dispatch(
        web_invocation("first", json!({"query": "Minecraft End Cities"})),
        &mut context,
    ) else {
        panic!("first non-empty query starts a search");
    };
    assert!(filler.is_none());
    task.cancel.cancel();
    assert!(
        task.handle
            .await
            .expect("cancelled search completes")
            .request_spoken_reply,
    );

    let ToolDispatch::Immediate(duplicate) = tool.dispatch(
        web_invocation("duplicate", json!({"query": " minecraft\tend cities "})),
        &mut context,
    ) else {
        panic!("repeated normalized query must not start another task");
    };
    assert_eq!(duplicate.output, r#"{"ok":true}"#);
    assert!(!duplicate.request_spoken_reply);
}

#[test]
fn search_filler_bank_has_no_clip_before_warming() {
    assert!(SearchFillerBank::default().next_clip().is_none());
}

#[tokio::test]
async fn search_skips_empty_queries_and_falls_back_when_sources_are_unavailable() {
    let http = crate::tls::http_client();
    let cancel = CancellationToken::new();
    assert_eq!(
        execute_web_search_with_endpoints(&http, " \t\n ", "not a URL", "not a URL", &cancel).await,
        "No background notes found. Reply naturally from what you know.",
    );
    assert_eq!(
        execute_web_search_with_endpoints(
            &http,
            "external facts",
            "not a URL",
            "not a URL",
            &cancel
        )
        .await,
        "No background notes found. Answer naturally from what you know or say you are not sure.",
    );
}

#[tokio::test]
async fn bounded_http_search_truncates_large_successful_responses() {
    let response_body = "x".repeat(MAX_RESPONSE_BYTES + 1);
    let app = Router::new().route(
        "/large",
        get(move || {
            let response_body = response_body.clone();
            async move { response_body }
        }),
    );
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    tokio::spawn(async move {
        axum::serve(listener, app).await.unwrap();
    });

    let http = crate::tls::http_client_builder()
        .no_proxy()
        .build()
        .expect("test HTTP client builds");
    let response = send_bounded_text(
        http.get(format!("http://{addr}/large")),
        &CancellationToken::new(),
    )
    .await
    .expect("successful response is returned");

    assert_eq!(response.len(), MAX_RESPONSE_BYTES);
    assert!(response.chars().all(|character| character == 'x'));
}

#[tokio::test]
async fn bounded_http_search_returns_none_when_cancelled() {
    let requests = Arc::new(AtomicUsize::new(0));
    let app = Router::new().route(
        "/search",
        get({
            let requests = Arc::clone(&requests);
            move || {
                let requests = Arc::clone(&requests);
                async move {
                    requests.fetch_add(1, Ordering::SeqCst);
                    "ok"
                }
            }
        }),
    );
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    tokio::spawn(async move {
        axum::serve(listener, app).await.unwrap();
    });

    let http = crate::tls::http_client_builder()
        .no_proxy()
        .build()
        .expect("test HTTP client builds");
    let url = format!("http://{addr}/search");
    assert_eq!(
        send_bounded_text(http.get(&url), &CancellationToken::new())
            .await
            .as_deref(),
        Some("ok"),
    );
    assert_eq!(requests.load(Ordering::SeqCst), 1);

    let cancel = CancellationToken::new();
    cancel.cancel();
    assert!(send_bounded_text(http.get(&url), &cancel).await.is_none());
    assert_eq!(requests.load(Ordering::SeqCst), 1);
}

#[tokio::test]
async fn execute_web_search_uses_ddg_falls_back_to_wikipedia_and_answers_self_name() {
    let app = Router::new()
        .route(
            "/ddg-ok",
            post(|| async {
                r#"<table><tr><td class="result-snippet">End cities generate infinitely across the outer End islands.</td></tr></table>"#
            }),
        )
        .route(
            "/ddg-empty",
            post(|| async { (StatusCode::ACCEPTED, "<html>challenge</html>") }),
        )
        .route(
            "/ddg-error",
            post(|| async {
                (
                    StatusCode::SERVICE_UNAVAILABLE,
                    r#"<td class="result-snippet">This error-body result must be ignored.</td>"#,
                )
            }),
        )
        .route(
            "/wiki-ok",
            get(|| async {
                json!({
                    "query": {
                        "search": [{
                            "title": "White chocolate",
                            "snippet": r#"<span class="searchmatch">White chocolate</span> is made from cocoa butter, sugar, and milk solids."#
                        }]
                    }
                })
                .to_string()
            }),
        )
        .route(
            "/wiki-empty",
            get(|| async { json!({"query":{"search":[]}}).to_string() }),
        );
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    tokio::spawn(async move {
        axum::serve(listener, app).await.unwrap();
    });

    let http = crate::tls::http_client_builder()
        .no_proxy()
        .build()
        .expect("test HTTP client builds");
    let cancel = CancellationToken::new();

    let self_name = execute_web_search_with_endpoints(
        &http,
        "What's my name?",
        &format!("http://{addr}/ddg-empty"),
        &format!("http://{addr}/wiki-ok"),
        &cancel,
    )
    .await;
    assert_eq!(self_name, "Your name is Lily.");

    let ddg_res = execute_web_search_with_endpoints(
        &http,
        "Minecraft end cities",
        &format!("http://{addr}/ddg-ok"),
        &format!("http://{addr}/wiki-ok"),
        &cancel,
    )
    .await;
    assert!(
        ddg_res.contains("End cities generate infinitely across the outer End islands."),
        "ddg_res={ddg_res:?}",
    );
    assert!(ddg_res.starts_with("Background notes"));

    let wiki_fallback = execute_web_search_with_endpoints(
        &http,
        "how is white chocolate made",
        &format!("http://{addr}/ddg-empty"),
        &format!("http://{addr}/wiki-ok"),
        &cancel,
    )
    .await;
    assert!(
        wiki_fallback.contains(
            "White chocolate: White chocolate is made from cocoa butter, sugar, and milk solids.",
        ),
        "wiki_fallback={wiki_fallback:?}",
    );

    let no_results = execute_web_search_with_endpoints(
        &http,
        "unavailable fact",
        &format!("http://{addr}/ddg-error"),
        &format!("http://{addr}/wiki-empty"),
        &cancel,
    )
    .await;
    assert_eq!(
        no_results,
        "No background notes found. Answer naturally from what you know or say you are not sure.",
    );
}

#[tokio::test]
async fn search_filler_bank_prewarms_via_strategy_and_rotates_round_robin() {
    let pcm_24k: Vec<u8> = [8_000_i16; 960]
        .iter()
        .flat_map(|sample| sample.to_le_bytes())
        .collect();
    let app = Router::new().route(
        "/v1/audio/speech",
        post(move || {
            let bytes = pcm_24k.clone();
            async move { (StatusCode::OK, bytes) }
        }),
    );
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    tokio::spawn(async move {
        axum::serve(listener, app).await.unwrap();
    });

    let base_url = format!("http://{addr}/v1");
    let client = VoicePipelineClient::new(VoicePipelineConfig {
        stt_base_url: base_url.clone(),
        llm_base_url: base_url.clone(),
        tts_base_url: base_url,
        ..VoicePipelineConfig::default()
    })
    .unwrap();
    let cancel = CancellationToken::new();
    let strategy: Arc<dyn RealtimeModelStrategy> = Arc::new(Lfm3AudioStrategy);
    let tool = WebSearchTool::default();
    tool.warm_up(&strategy, &client, &cancel);
    tool.warm_up(&strategy, &client, &cancel);
    let bank = tool.fillers.get().expect("warmup started");

    for _ in 0..50 {
        if bank.clips.lock().unwrap().len() == SEARCH_FILLER_PHRASES.len() {
            break;
        }
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
    assert_eq!(
        bank.clips.lock().unwrap().len(),
        SEARCH_FILLER_PHRASES.len(),
    );

    let first = bank.next_clip().expect("first clip");
    let second = bank.next_clip().expect("second clip");
    let third = bank.next_clip().expect("third clip");
    let fourth = bank.next_clip().expect("wrapped clip");
    assert_eq!(first.text, SEARCH_FILLER_PHRASES[0]);
    assert_eq!(second.text, SEARCH_FILLER_PHRASES[1]);
    assert_eq!(third.text, SEARCH_FILLER_PHRASES[2]);
    assert_eq!(fourth.text, SEARCH_FILLER_PHRASES[0]);
    assert!(!first.frames.is_empty());
}
