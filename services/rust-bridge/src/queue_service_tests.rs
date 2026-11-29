use super::{
    definitive_settlement_was_interrupted, json, mpsc, normalize_queue_pending,
    replace_turn_start_text, Arc, AtomicBool, AtomicU64, BridgeQueueService,
    BridgeQueueSubmissionReceipt, BridgeQueuedMessageEntry, BridgeThreadQueueCancelRequest,
    BridgeThreadQueueDisposition, BridgeThreadQueueEditCommitRequest, BridgeThreadQueueEditRequest,
    BridgeThreadQueueError, BridgeThreadQueueRuntime, BridgeThreadQueueSendRequest,
    BridgeThreadQueueSendResponse, BridgeThreadQueueSteerRequest, CanonicalHubEvent, ClientHub,
    DurableQueueReceipt, DurableQueueReceiptFile, DurableQueueSubmissions, Duration, HashMap,
    HashSet, Notify, Ordering, PendingApproval, PendingSteerDispatch, PendingUserInputRequest,
    QueueCompletionDisposition, QueueRuntimeDispatcher, QueueRuntimeSnapshot,
    QueueSubmissionCancelOutcome, ThreadRetirementFence, Value, VecDeque,
    DEFINITIVE_SETTLEMENT_INTERRUPTED_PREFIX, INDETERMINATE_OPERATION_PREFIX,
    INTERNAL_NOTIFICATION_CHANNEL_CAPACITY, PUSH_ID_MAX_BYTES, QUEUE_COMPLETION_DISPOSITION_LIMIT,
    QUEUE_IDENTIFIER_MAX_BYTES, QUEUE_MAX_BYTES_PER_THREAD, QUEUE_MAX_CONTENT_BYTES,
    QUEUE_MAX_ITEMS_PER_THREAD, QUEUE_MAX_ITEM_BYTES, QUEUE_RECEIPT_STORE_MAX_BYTES,
    SCHEDULED_PROMPT_PUBLIC_ACTION_ERROR, SCHEDULED_PROMPT_SUBMISSION_PREFIX,
    SUBMISSION_DEDUPE_LIMIT,
};
use std::sync::Mutex as StdMutex;

use agent_client_protocol::v1::schema::{ContentBlock, StopReason, ToolCallStatus, ToolKind};
use futures_util::future::BoxFuture;

use crate::acp::events::CanonicalEvent;

use tokio::sync::oneshot;

struct SteerCall {
    thread_id: String,
    expected_run_id: String,
    expected_source_turn_id: String,
    prompt_generation: u64,
    prompt: Vec<ContentBlock>,
    response: oneshot::Sender<Result<(), String>>,
}

struct LiveAgentMessageCall {
    thread_id: String,
    expected_run_id: String,
    expected_source_turn_id: String,
    prompt_generation: u64,
    prompt: Vec<ContentBlock>,
    response: oneshot::Sender<Result<crate::acp::harness::HarnessAgentMessageOutcome, String>>,
}

struct PrepareCall {
    thread_id: String,
    response: oneshot::Sender<Result<u64, String>>,
}

struct VerifyEpochCall {
    thread_id: String,
    epoch: u64,
    response: oneshot::Sender<Result<bool, String>>,
}

struct TurnStartCall {
    thread_id: String,
    turn_start: Value,
    response: oneshot::Sender<Result<String, String>>,
}

struct DispositionUpdateCall {
    message_id: String,
    disposition: crate::agent_messaging::AgentMessageDisposition,
    response: oneshot::Sender<Result<(), String>>,
}

struct FakeQueueDispatcher {
    snapshot: StdMutex<QueueRuntimeSnapshot>,
    snapshot_error: StdMutex<Option<String>>,
    supports_steer: AtomicBool,
    supports_live_agent_message: AtomicBool,
    manual_epoch: Arc<AtomicBool>,
    supports_steer_error: StdMutex<Option<String>>,
    steer_tx: mpsc::UnboundedSender<SteerCall>,
    live_agent_message_tx: mpsc::UnboundedSender<LiveAgentMessageCall>,
    prepare_tx: mpsc::UnboundedSender<PrepareCall>,
    verify_epoch_tx: mpsc::UnboundedSender<VerifyEpochCall>,
    turn_start_tx: mpsc::UnboundedSender<TurnStartCall>,
    disposition_update_tx: mpsc::UnboundedSender<DispositionUpdateCall>,
    manual_disposition_update: Arc<AtomicBool>,
    record_agent_messages_error: StdMutex<Option<String>>,
    update_agent_message_failures: AtomicU64,
    recorded_agent_messages:
        Arc<StdMutex<Vec<(String, crate::agent_messaging::AgentMessageOrigin)>>>,
    published_agent_message_ids: Arc<StdMutex<Vec<String>>>,
    removed_agent_message_ids: Arc<StdMutex<Vec<String>>>,
    updated_agent_message_dispositions:
        Arc<StdMutex<Vec<(String, crate::agent_messaging::AgentMessageDisposition)>>>,
}

struct FakeReceivers {
    steer: mpsc::UnboundedReceiver<SteerCall>,
    live_agent_message: mpsc::UnboundedReceiver<LiveAgentMessageCall>,
    prepare: mpsc::UnboundedReceiver<PrepareCall>,
    verify_epoch: mpsc::UnboundedReceiver<VerifyEpochCall>,
    turn_start: mpsc::UnboundedReceiver<TurnStartCall>,
    disposition_update: mpsc::UnboundedReceiver<DispositionUpdateCall>,
    manual_disposition_update: Arc<AtomicBool>,
    manual_epoch: Arc<AtomicBool>,
    recorded_agent_messages:
        Arc<StdMutex<Vec<(String, crate::agent_messaging::AgentMessageOrigin)>>>,
    published_agent_message_ids: Arc<StdMutex<Vec<String>>>,
    removed_agent_message_ids: Arc<StdMutex<Vec<String>>>,
    updated_agent_message_dispositions:
        Arc<StdMutex<Vec<(String, crate::agent_messaging::AgentMessageDisposition)>>>,
}

impl QueueRuntimeDispatcher for FakeQueueDispatcher {
    fn read_snapshot<'a>(
        &'a self,
        _thread_id: &'a str,
    ) -> BoxFuture<'a, Result<QueueRuntimeSnapshot, String>> {
        let error = self
            .snapshot_error
            .lock()
            .expect("snapshot error lock")
            .clone();
        if let Some(error) = error {
            return Box::pin(async move { Err(error) });
        }
        let snapshot = self.snapshot.lock().expect("snapshot lock").clone();
        Box::pin(async move { Ok(snapshot) })
    }

    fn supports_steer(&self, _thread_id: &str) -> Result<bool, String> {
        let error = self
            .supports_steer_error
            .lock()
            .expect("supports steer error lock")
            .clone();
        if let Some(error) = error {
            return Err(error);
        }
        Ok(self.supports_steer.load(Ordering::SeqCst))
    }

    fn supports_live_agent_message(&self, _thread_id: &str) -> Result<bool, String> {
        Ok(self.supports_live_agent_message.load(Ordering::SeqCst))
    }

    fn prepare_steer<'a>(&'a self, thread_id: &'a str) -> BoxFuture<'a, Result<u64, String>> {
        if !self.manual_epoch.load(Ordering::SeqCst) {
            return Box::pin(async { Ok(1) });
        }
        Box::pin(async move {
            let (response, received) = oneshot::channel();
            self.prepare_tx
                .send(PrepareCall {
                    thread_id: thread_id.to_string(),
                    response,
                })
                .map_err(|_| "prepare receiver closed".to_string())?;
            received
                .await
                .map_err(|_| "prepare response dropped".to_string())?
        })
    }

    fn current_steer_epoch<'a>(
        &'a self,
        _thread_id: &'a str,
    ) -> BoxFuture<'a, Result<u64, String>> {
        Box::pin(async { Ok(1) })
    }

    fn verify_steer_epoch<'a>(
        &'a self,
        thread_id: &'a str,
        epoch: u64,
    ) -> BoxFuture<'a, Result<bool, String>> {
        if !self.manual_epoch.load(Ordering::SeqCst) {
            return Box::pin(async { Ok(true) });
        }
        Box::pin(async move {
            let (response, received) = oneshot::channel();
            self.verify_epoch_tx
                .send(VerifyEpochCall {
                    thread_id: thread_id.to_string(),
                    epoch,
                    response,
                })
                .map_err(|_| "verify epoch receiver closed".to_string())?;
            received
                .await
                .map_err(|_| "verify epoch response dropped".to_string())?
        })
    }

    fn steer<'a>(
        &'a self,
        thread_id: &'a str,
        expected_run_id: String,
        expected_source_turn_id: String,
        prompt_generation: u64,
        _interaction_epoch: u64,
        prompt: Vec<ContentBlock>,
    ) -> BoxFuture<'a, Result<(), String>> {
        Box::pin(async move {
            let (response, received) = oneshot::channel();
            self.steer_tx
                .send(SteerCall {
                    thread_id: thread_id.to_string(),
                    expected_run_id,
                    expected_source_turn_id,
                    prompt_generation,
                    prompt,
                    response,
                })
                .map_err(|_| "steer receiver closed".to_string())?;
            received
                .await
                .map_err(|_| "steer response dropped".to_string())?
        })
    }

    fn deliver_live_agent_message<'a>(
        &'a self,
        thread_id: &'a str,
        expected_run_id: String,
        expected_source_turn_id: String,
        prompt_generation: u64,
        _interaction_epoch: u64,
        prompt: Vec<ContentBlock>,
    ) -> BoxFuture<'a, Result<crate::acp::harness::HarnessAgentMessageOutcome, String>> {
        Box::pin(async move {
            let (response, received) = oneshot::channel();
            self.live_agent_message_tx
                .send(LiveAgentMessageCall {
                    thread_id: thread_id.to_string(),
                    expected_run_id,
                    expected_source_turn_id,
                    prompt_generation,
                    prompt,
                    response,
                })
                .map_err(|_| "live agent message receiver closed".to_string())?;
            received
                .await
                .map_err(|_| "live agent message response dropped".to_string())?
        })
    }

    fn turn_start<'a>(
        &'a self,
        thread_id: &'a str,
        turn_start: &'a Value,
        _source_turn_id: &'a str,
    ) -> BoxFuture<'a, Result<String, String>> {
        let turn_start = turn_start.clone();
        Box::pin(async move {
            let (response, received) = oneshot::channel();
            self.turn_start_tx
                .send(TurnStartCall {
                    thread_id: thread_id.to_string(),
                    turn_start,
                    response,
                })
                .map_err(|_| "turn start receiver closed".to_string())?;
            received
                .await
                .map_err(|_| "turn start response dropped".to_string())?
        })
    }

    fn record_agent_messages<'a>(
        &'a self,
        messages: Vec<(String, crate::agent_messaging::AgentMessageOrigin)>,
    ) -> BoxFuture<'a, Result<(), String>> {
        let error = self
            .record_agent_messages_error
            .lock()
            .expect("record agent messages error lock")
            .clone();
        if let Some(error) = error {
            return Box::pin(async move { Err(error) });
        }
        self.recorded_agent_messages
            .lock()
            .expect("recorded agent messages lock")
            .extend(messages);
        Box::pin(async { Ok(()) })
    }

    fn update_agent_message_disposition<'a>(
        &'a self,
        message_id: &'a str,
        disposition: crate::agent_messaging::AgentMessageDisposition,
    ) -> BoxFuture<'a, Result<(), String>> {
        if self.manual_disposition_update.load(Ordering::SeqCst) {
            return Box::pin(async move {
                let (response, received) = oneshot::channel();
                self.disposition_update_tx
                    .send(DispositionUpdateCall {
                        message_id: message_id.to_string(),
                        disposition,
                        response,
                    })
                    .map_err(|_| "disposition update receiver closed".to_string())?;
                received
                    .await
                    .map_err(|_| "disposition update response dropped".to_string())?
            });
        }
        self.updated_agent_message_dispositions
            .lock()
            .expect("updated agent message dispositions lock")
            .push((message_id.to_string(), disposition));
        if self
            .update_agent_message_failures
            .try_update(Ordering::SeqCst, Ordering::SeqCst, |remaining| {
                remaining.checked_sub(1)
            })
            .is_ok()
        {
            return Box::pin(async { Err("journal update unavailable".to_string()) });
        }
        Box::pin(async { Ok(()) })
    }

    fn publish_agent_message<'a>(&'a self, message_id: &'a str) -> BoxFuture<'a, ()> {
        self.published_agent_message_ids
            .lock()
            .expect("published agent message ids lock")
            .push(message_id.to_string());
        Box::pin(async {})
    }

    fn remove_agent_message<'a>(
        &'a self,
        message_id: &'a str,
    ) -> BoxFuture<'a, Result<(), String>> {
        self.removed_agent_message_ids
            .lock()
            .expect("removed agent message ids lock")
            .push(message_id.to_string());
        self.recorded_agent_messages
            .lock()
            .expect("recorded agent messages lock")
            .retain(|(_, message)| message.message_id != message_id);
        Box::pin(async { Ok(()) })
    }
}

fn fake_dispatcher() -> (Arc<FakeQueueDispatcher>, FakeReceivers) {
    let (steer_tx, steer) = mpsc::unbounded_channel();
    let (live_agent_message_tx, live_agent_message) = mpsc::unbounded_channel();
    let (prepare_tx, prepare) = mpsc::unbounded_channel();
    let (verify_epoch_tx, verify_epoch) = mpsc::unbounded_channel();
    let (turn_start_tx, turn_start) = mpsc::unbounded_channel();
    let (disposition_update_tx, disposition_update) = mpsc::unbounded_channel();
    let manual_epoch = Arc::new(AtomicBool::new(false));
    let manual_disposition_update = Arc::new(AtomicBool::new(false));
    let recorded_agent_messages = Arc::new(StdMutex::new(Vec::new()));
    let published_agent_message_ids = Arc::new(StdMutex::new(Vec::new()));
    let removed_agent_message_ids = Arc::new(StdMutex::new(Vec::new()));
    let updated_agent_message_dispositions = Arc::new(StdMutex::new(Vec::new()));
    let mut session =
        crate::acp::snapshot::SessionSnapshot::new("agent".to_string(), "thread".to_string());
    session.active_run_id = Some("run".to_string());
    session.active_source_turn_id = Some("turn".to_string());
    session.active_generation = Some(7);
    (
        Arc::new(FakeQueueDispatcher {
            snapshot: StdMutex::new(QueueRuntimeSnapshot {
                session,
                pending_approval_ids: HashSet::new(),
                pending_user_input_ids: HashSet::new(),
            }),
            snapshot_error: StdMutex::new(None),
            supports_steer: AtomicBool::new(true),
            supports_live_agent_message: AtomicBool::new(false),
            manual_epoch: manual_epoch.clone(),
            supports_steer_error: StdMutex::new(None),
            steer_tx,
            live_agent_message_tx,
            prepare_tx,
            verify_epoch_tx,
            turn_start_tx,
            disposition_update_tx,
            manual_disposition_update: manual_disposition_update.clone(),
            record_agent_messages_error: StdMutex::new(None),
            update_agent_message_failures: AtomicU64::new(0),
            recorded_agent_messages: recorded_agent_messages.clone(),
            published_agent_message_ids: published_agent_message_ids.clone(),
            removed_agent_message_ids: removed_agent_message_ids.clone(),
            updated_agent_message_dispositions: updated_agent_message_dispositions.clone(),
        }),
        FakeReceivers {
            steer,
            live_agent_message,
            prepare,
            verify_epoch,
            turn_start,
            disposition_update,
            manual_disposition_update,
            manual_epoch,
            recorded_agent_messages,
            published_agent_message_ids,
            removed_agent_message_ids,
            updated_agent_message_dispositions,
        },
    )
}

fn queued(id: &str) -> BridgeQueuedMessageEntry {
    BridgeQueuedMessageEntry {
        id: id.to_string(),
        submission_id: format!("submission-{id}"),
        created_at: format!("created-{id}"),
        content: format!("content-{id}"),
        turn_start: json!({
            "input": [
                {"type": "text", "text": format!("text-{id}"), "text_elements": []},
                {"type": "mention", "name": "source.rs", "path": "/repo/source.rs"},
                {"type": "localImage", "path": "/repo/screen.png"}
            ]
        }),
        agent_message: None,
    }
}

fn scheduled(id: &str) -> BridgeQueuedMessageEntry {
    let mut entry = queued(id);
    entry.submission_id = format!("{SCHEDULED_PROMPT_SUBMISSION_PREFIX}{id}");
    entry
}

fn active_runtime(item_ids: &[&str], tool_ids: &[&str]) -> BridgeThreadQueueRuntime {
    BridgeThreadQueueRuntime {
        items: item_ids.iter().map(|id| queued(id)).collect(),
        active_turn_id: Some("turn".to_string()),
        active_run_id: Some("run".to_string()),
        active_prompt_generation: Some(7),
        active_tool_call_ids: tool_ids.iter().map(|id| id.to_string()).collect(),
        live_generation_known: true,
        thread_running: true,
        ..BridgeThreadQueueRuntime::default()
    }
}

async fn service_with_runtime(
    item_ids: &[&str],
    tool_ids: &[&str],
) -> (Arc<BridgeQueueService>, FakeReceivers) {
    let (backend, receivers) = fake_dispatcher();
    let service = BridgeQueueService::new(backend.clone(), Arc::new(ClientHub::new()));
    service
        .threads
        .write()
        .await
        .insert("thread".to_string(), active_runtime(item_ids, tool_ids));
    (service, receivers)
}

async fn assert_late_dispatch_blocker<Configure>(
    service: &Arc<BridgeQueueService>,
    calls: &mut FakeReceivers,
    configure: Configure,
) where
    Configure: FnOnce(&mut BridgeThreadQueueRuntime),
{
    calls.manual_epoch.store(true, Ordering::SeqCst);
    {
        let mut threads = service.threads.write().await;
        let runtime = threads.get_mut("thread").unwrap();
        *runtime = active_runtime(&[], &[]);
        runtime.pending_steers.push_back(queued("steer"));
    }

    let dispatch_service = Arc::clone(service);
    let dispatch = tokio::spawn(async move {
        dispatch_service
            .drain_pending_steers("thread".to_string())
            .await;
    });
    let prepare = tokio::time::timeout(Duration::from_secs(1), calls.prepare.recv())
        .await
        .expect("steer preparation timeout")
        .expect("steer preparation");
    prepare.response.send(Ok(1)).unwrap();
    let verify = tokio::time::timeout(Duration::from_secs(1), calls.verify_epoch.recv())
        .await
        .expect("steer epoch verification timeout")
        .expect("steer epoch verification");
    {
        let mut threads = service.threads.write().await;
        configure(threads.get_mut("thread").unwrap());
    }
    verify.response.send(Ok(true)).unwrap();
    tokio::time::timeout(Duration::from_secs(1), dispatch)
        .await
        .expect("blocked steer dispatch timeout")
        .expect("blocked steer dispatch task");

    assert!(service
        .read_queue("thread")
        .await
        .pending_steers
        .iter()
        .any(|entry| entry.id == "steer"));
    assert!(calls.steer.try_recv().is_err());
}

#[test]
fn runtime_blockers_report_each_busy_state() {
    let mut runtime = BridgeThreadQueueRuntime::default();
    assert!(!BridgeQueueService::runtime_has_blockers(&runtime));

    runtime.thread_running = true;
    assert!(BridgeQueueService::runtime_has_blockers(&runtime));
    runtime.thread_running = false;

    runtime.turn_start_in_flight = true;
    assert!(BridgeQueueService::runtime_has_blockers(&runtime));
    runtime.turn_start_in_flight = false;

    runtime.action_in_flight_item_id = Some("item".to_string());
    assert!(BridgeQueueService::runtime_has_blockers(&runtime));
    runtime.action_in_flight_item_id = None;

    runtime.steer_prepare_in_flight = true;
    assert!(BridgeQueueService::runtime_has_blockers(&runtime));
    runtime.steer_prepare_in_flight = false;

    runtime.steer_dispatch_in_flight = Some(PendingSteerDispatch {
        entry: queued("steer"),
        expected_turn_id: "turn".to_string(),
        expected_run_id: "run".to_string(),
        prompt_generation: 1,
        crossed_completion_boundary: false,
    });
    assert!(BridgeQueueService::runtime_has_blockers(&runtime));
    runtime.steer_dispatch_in_flight = None;

    runtime.pending_steers.push_back(queued("pending"));
    assert!(BridgeQueueService::runtime_has_blockers(&runtime));
    runtime.pending_steers.clear();

    runtime.pending_approval_ids.insert("approval".to_string());
    assert!(BridgeQueueService::runtime_has_blockers(&runtime));
    runtime.pending_approval_ids.clear();

    runtime.pending_user_input_ids.insert("input".to_string());
    assert!(BridgeQueueService::runtime_has_blockers(&runtime));
}

#[tokio::test]
async fn pending_steer_drain_honors_each_preparation_blocker() {
    let (service, mut calls) = service_with_runtime(&["steer"], &[]).await;
    calls.manual_epoch.store(true, Ordering::SeqCst);
    {
        let mut threads = service.threads.write().await;
        let runtime = threads.get_mut("thread").unwrap();
        runtime
            .pending_steers
            .push_back(runtime.items.pop_front().unwrap());
        runtime.steer_prepare_in_flight = true;
    }
    tokio::time::timeout(
        Duration::from_secs(1),
        service.drain_pending_steers("thread".to_string()),
    )
    .await
    .expect("prepare blocker returns without dispatch");

    {
        let mut threads = service.threads.write().await;
        let runtime = threads.get_mut("thread").unwrap();
        runtime.steer_prepare_in_flight = false;
        runtime.turn_start_in_flight = true;
    }
    tokio::time::timeout(
        Duration::from_secs(1),
        service.drain_pending_steers("thread".to_string()),
    )
    .await
    .expect("turn start blocker returns without dispatch");

    {
        let mut threads = service.threads.write().await;
        let runtime = threads.get_mut("thread").unwrap();
        runtime.turn_start_in_flight = false;
        runtime.action_in_flight_item_id = Some("item".to_string());
    }
    tokio::time::timeout(
        Duration::from_secs(1),
        service.drain_pending_steers("thread".to_string()),
    )
    .await
    .expect("action blocker returns without dispatch");

    {
        let mut threads = service.threads.write().await;
        let runtime = threads.get_mut("thread").unwrap();
        runtime.action_in_flight_item_id = None;
        runtime.thread_running = false;
    }
    tokio::time::timeout(
        Duration::from_secs(1),
        service.drain_pending_steers("thread".to_string()),
    )
    .await
    .expect("stopped thread blocker returns without dispatch");

    assert!(calls.prepare.try_recv().is_err());
}

#[tokio::test]
async fn turn_completion_during_steer_preparation_resumes_auto_dispatch() {
    let (service, mut calls) = service_with_runtime(&["steer"], &[]).await;
    calls.manual_epoch.store(true, Ordering::SeqCst);
    {
        let mut threads = service.threads.write().await;
        let runtime = threads.get_mut("thread").expect("runtime");
        runtime
            .pending_steers
            .push_back(runtime.items.pop_front().expect("queued steer"));
    }
    let drain = tokio::spawn({
        let service = service.clone();
        async move { service.drain_pending_steers("thread".to_string()).await }
    });
    let prepare = calls.prepare.recv().await.expect("steer preparation");

    service
        .handle_canonical_event(finish_event("turn", 7, 2))
        .await;
    prepare.response.send(Ok(1)).expect("prepare completes");
    drain.await.expect("steer drain completes");

    let turn_start = tokio::time::timeout(Duration::from_secs(1), calls.turn_start.recv())
        .await
        .expect("requeued message dispatches")
        .expect("turn start");
    assert_eq!(turn_start.turn_start["input"][0]["text"], "text-steer");
    turn_start
        .response
        .send(Ok("resumed-turn".to_string()))
        .expect("turn starts");
}

#[tokio::test]
async fn cancelling_requeued_work_during_steer_preparation_settles_completion() {
    let (service, mut calls) = service_with_runtime(&["steer"], &[]).await;
    calls.manual_epoch.store(true, Ordering::SeqCst);
    {
        let mut threads = service.threads.write().await;
        let runtime = threads.get_mut("thread").expect("runtime");
        runtime
            .pending_steers
            .push_back(runtime.items.pop_front().expect("queued steer"));
    }
    let drain = tokio::spawn({
        let service = service.clone();
        async move { service.drain_pending_steers("thread".to_string()).await }
    });
    let prepare = calls.prepare.recv().await.expect("steer preparation");

    service
        .handle_canonical_event(finish_event("turn", 7, 3))
        .await;
    service
        .cancel_message(BridgeThreadQueueCancelRequest {
            thread_id: "thread".to_string(),
            item_id: "steer".to_string(),
        })
        .await
        .expect("requeued work cancels");
    prepare.response.send(Ok(1)).expect("prepare completes");
    drain.await.expect("steer drain completes");

    assert_eq!(
        service.wait_for_completion_disposition(3).await,
        Some(QueueCompletionDisposition::Final),
    );
    assert!(service
        .threads
        .read()
        .await
        .get("thread")
        .expect("runtime")
        .pending_completion_event_ids
        .is_empty());
}

#[tokio::test]
async fn a_new_run_settles_stranded_completion_as_continued() {
    let (service, _) = service_with_runtime(&[], &[]).await;
    service
        .threads
        .write()
        .await
        .get_mut("thread")
        .expect("runtime")
        .pending_completion_event_ids
        .push(4);

    service
        .handle_canonical_event(CanonicalHubEvent {
            event_id: 5,
            foreground_mobile_present: false,
            event: CanonicalEvent::RunStarted {
                agent_id: "agent".to_string(),
                thread_id: "thread".to_string(),
                run_id: "next-run".to_string(),
                source_turn_id: "next-turn".to_string(),
                generation: 8,
            },
        })
        .await;

    assert_eq!(
        service.wait_for_completion_disposition(4).await,
        Some(QueueCompletionDisposition::Continued),
    );
}

async fn accept_steer(service: &Arc<BridgeQueueService>, item_id: &str) {
    let response = service
        .steer_message(BridgeThreadQueueSteerRequest {
            thread_id: "thread".to_string(),
            item_id: item_id.to_string(),
        })
        .await
        .expect("steer accepted");
    assert!(response.ok);
}

fn tool_event(id: &str, generation: u64, status: ToolCallStatus) -> CanonicalHubEvent {
    CanonicalHubEvent {
        event_id: 1,
        foreground_mobile_present: false,
        event: CanonicalEvent::Tool {
            agent_id: "agent".to_string(),
            thread_id: "thread".to_string(),
            run_id: Some("run".to_string()),
            source_turn_id: Some("turn".to_string()),
            generation: Some(generation),
            tool_call_id: id.to_string(),
            kind: ToolKind::Edit,
            status,
            title: id.to_string(),
            content: crate::acp::events::FieldUpdate::Set(String::new()),
            structured_content: crate::acp::events::FieldUpdate::Set(Vec::new()),
            locations: crate::acp::events::FieldUpdate::Set(Vec::new()),
        },
    }
}

fn finish_event(source_turn_id: &str, generation: u64, event_id: u64) -> CanonicalHubEvent {
    CanonicalHubEvent {
        event_id,
        foreground_mobile_present: false,
        event: CanonicalEvent::RunFinished {
            agent_id: "agent".to_string(),
            thread_id: "thread".to_string(),
            run_id: "run".to_string(),
            source_turn_id: source_turn_id.to_string(),
            generation,
            stop_reason: StopReason::EndTurn,
        },
    }
}

#[tokio::test]
async fn queue_steer_waits_for_exact_active_tools_and_drains_fifo() {
    let (service, mut calls) = service_with_runtime(&["a", "b"], &["tool-1", "tool-2"]).await;
    accept_steer(&service, "a").await;
    accept_steer(&service, "b").await;
    let snapshot = service.read_queue("thread").await;
    assert_eq!(snapshot.pending_steer_count, 2);
    assert!(snapshot.waiting_for_tool_calls);

    service
        .handle_canonical_event(tool_event("tool-1", 7, ToolCallStatus::InProgress))
        .await;
    service
        .handle_canonical_event(tool_event("unknown", 7, ToolCallStatus::Completed))
        .await;
    service
        .handle_canonical_event(tool_event("tool-1", 7, ToolCallStatus::Completed))
        .await;
    service.drain_pending_steers("thread".to_string()).await;
    assert!(calls.steer.try_recv().is_err());

    service
        .handle_canonical_event(tool_event("tool-1", 7, ToolCallStatus::Completed))
        .await;
    service
        .handle_canonical_event(tool_event("tool-2", 6, ToolCallStatus::Completed))
        .await;
    service.drain_pending_steers("thread".to_string()).await;
    assert!(calls.steer.try_recv().is_err());

    service
        .handle_canonical_event(tool_event("tool-2", 7, ToolCallStatus::Failed))
        .await;
    let first = calls.steer.recv().await.expect("first steer dispatched");
    assert_eq!(first.thread_id, "thread");
    assert_eq!(first.expected_run_id, "run");
    assert_eq!(first.expected_source_turn_id, "turn");
    assert_eq!(first.prompt_generation, 7);
    assert_eq!(first.prompt.len(), 3);
    assert!(matches!(&first.prompt[0], ContentBlock::Text(text) if text.text == "text-a"));
    assert!(
        matches!(&first.prompt[1], ContentBlock::ResourceLink(link) if link.name == "source.rs" && link.uri == "/repo/source.rs"),
    );
    assert!(
        matches!(&first.prompt[2], ContentBlock::ResourceLink(link) if link.mime_type.as_deref() == Some("image/png")),
    );
    first.response.send(Ok(())).expect("ack first steer");
    let second = calls.steer.recv().await.expect("second steer dispatched");
    assert!(matches!(&second.prompt[0], ContentBlock::Text(text) if text.text == "text-b"));
    second.response.send(Ok(())).expect("ack second steer");

    let (service, mut calls) = service_with_runtime(&["reasoning"], &[]).await;
    service
        .handle_canonical_event(CanonicalHubEvent {
            event_id: 4,
            foreground_mobile_present: false,
            event: CanonicalEvent::MessageChunk {
                agent_id: "agent".to_string(),
                thread_id: "thread".to_string(),
                run_id: Some("run".to_string()),
                source_turn_id: Some("turn".to_string()),
                generation: Some(7),
                role: crate::acp::events::MessageRole::Thought,
                message_id: "thought".to_string(),
                content: "considering".to_string(),
                content_block: None,
            },
        })
        .await;
    accept_steer(&service, "reasoning").await;
    let steer = calls.steer.recv().await.expect("thought does not block");
    steer.response.send(Ok(())).expect("reasoning steer ack");
}

#[tokio::test]
async fn queue_steer_prepares_human_input_then_rechecks_tool_barrier() {
    let (service, mut calls) = service_with_runtime(&["a"], &[]).await;
    calls.manual_epoch.store(true, Ordering::SeqCst);
    {
        let mut threads = service.threads.write().await;
        let runtime = threads.get_mut("thread").expect("runtime");
        runtime.pending_approval_ids.insert("approval".to_string());
        runtime
            .pending_user_input_ids
            .insert("elicitation".to_string());
    }
    accept_steer(&service, "a").await;
    let prepare = calls.prepare.recv().await.expect("prepare requested");
    assert_eq!(prepare.thread_id, "thread");
    assert!(calls.steer.try_recv().is_err());

    service
        .handle_canonical_event(tool_event("late-tool", 7, ToolCallStatus::Pending))
        .await;
    prepare.response.send(Ok(1)).expect("prepare acknowledged");
    service
        .handle_canonical_event(CanonicalHubEvent {
            event_id: 2,
            foreground_mobile_present: false,
            event: CanonicalEvent::PermissionResolved {
                agent_id: "agent".to_string(),
                thread_id: "thread".to_string(),
                request_id: "approval".to_string(),
                outcome: "rejected".to_string(),
            },
        })
        .await;
    service
        .handle_canonical_event(CanonicalHubEvent {
            event_id: 3,
            foreground_mobile_present: false,
            event: CanonicalEvent::ElicitationResolved {
                agent_id: "agent".to_string(),
                thread_id: "thread".to_string(),
                request_id: "elicitation".to_string(),
                action: "cancelled".to_string(),
            },
        })
        .await;
    let verify = calls.verify_epoch.recv().await.expect("epoch verified");
    assert_eq!(verify.thread_id, "thread");
    assert_eq!(verify.epoch, 1);
    verify.response.send(Ok(true)).expect("epoch accepted");
    calls.manual_epoch.store(false, Ordering::SeqCst);
    service.drain_pending_steers("thread".to_string()).await;
    assert!(calls.steer.try_recv().is_err());
    service
        .handle_canonical_event(tool_event("late-tool", 7, ToolCallStatus::Completed))
        .await;
    let steer = calls.steer.recv().await.expect("steer after tool terminal");
    steer.response.send(Ok(())).expect("steer ack");

    let (service, mut calls) = service_with_runtime(&["b"], &[]).await;
    calls.manual_epoch.store(true, Ordering::SeqCst);
    service
        .threads
        .write()
        .await
        .get_mut("thread")
        .expect("runtime")
        .pending_approval_ids
        .insert("no-reject".to_string());
    {
        let mut threads = service.threads.write().await;
        let runtime = threads.get_mut("thread").expect("runtime");
        let entry = runtime.items.pop_front().expect("queued entry");
        runtime.pending_steers.push_back(entry);
    }
    let drain = tokio::spawn({
        let service = service.clone();
        async move { service.drain_pending_steers("thread".to_string()).await }
    });
    let prepare = calls.prepare.recv().await.expect("prepare requested");
    prepare
        .response
        .send(Err("permission has no reject option".to_string()))
        .expect("prepare error");
    drain.await.expect("drain task");
    let updated = service.read_queue("thread").await;
    assert_eq!(updated.pending_steers[0].id, "b");
    assert_eq!(updated.pending_steer_count, 1);
    let error = updated.last_error.expect("structured error");
    assert_eq!(error.operation, "steer");
    assert_eq!(error.item_id.as_deref(), Some("b"));
    assert!(calls.steer.try_recv().is_err());
}

#[tokio::test]
async fn late_permission_and_elicitation_force_repreparation_before_steer() {
    for interaction in ["permission", "elicitation"] {
        let (service, mut calls) = service_with_runtime(&[interaction], &[]).await;
        calls.manual_epoch.store(true, Ordering::SeqCst);
        accept_steer(&service, interaction).await;

        let first_prepare = calls.prepare.recv().await.expect("first prepare");
        first_prepare.response.send(Ok(10)).expect("first epoch");
        let first_verify = calls.verify_epoch.recv().await.expect("first verify");
        assert_eq!(first_verify.epoch, 10);
        first_verify
            .response
            .send(Ok(false))
            .expect("late interaction");
        assert!(calls.steer.try_recv().is_err());

        let second_prepare = calls.prepare.recv().await.expect("second prepare");
        second_prepare.response.send(Ok(12)).expect("second epoch");
        let second_verify = calls.verify_epoch.recv().await.expect("second verify");
        assert_eq!(second_verify.epoch, 12);
        second_verify.response.send(Ok(true)).expect("stable epoch");

        let steer = calls.steer.recv().await.expect("steer after repreparation");
        steer.response.send(Ok(())).expect("steer accepted");
    }
}

#[tokio::test]
async fn queue_completion_promotes_pending_and_preserves_in_flight_ownership() {
    let (service, mut calls) = service_with_runtime(&["a", "b"], &["tool"]).await;
    accept_steer(&service, "a").await;
    accept_steer(&service, "b").await;
    service
        .handle_canonical_event(finish_event("other-turn", 7, 10))
        .await;
    assert_eq!(service.read_queue("thread").await.pending_steer_count, 2);
    assert!(calls.turn_start.try_recv().is_err());

    service
        .handle_canonical_event(finish_event("turn", 7, 11))
        .await;
    let first_start = calls.turn_start.recv().await.expect("promoted turn starts");
    assert_eq!(first_start.thread_id, "thread");
    assert_eq!(first_start.turn_start["input"][0]["text"], "text-a");
    first_start
        .response
        .send(Ok("next-turn".to_string()))
        .expect("turn start ack");
    assert_eq!(service.read_queue("thread").await.items[0].id, "b");

    let (service, mut calls) = service_with_runtime(&["c", "d"], &[]).await;
    accept_steer(&service, "c").await;
    let in_flight = calls.steer.recv().await.expect("steer in flight");
    accept_steer(&service, "d").await;
    assert!(service.read_queue("thread").await.steering_in_flight);
    service
        .handle_canonical_event(finish_event("turn", 7, 12))
        .await;
    in_flight
        .response
        .send(Err("turn completed".to_string()))
        .expect("steer failure ack");
    let fallback = calls
        .turn_start
        .recv()
        .await
        .expect("in-flight steer promoted");
    assert_eq!(fallback.turn_start["input"][0]["text"], "text-c");
    assert!(calls.turn_start.try_recv().is_err());
    fallback
        .response
        .send(Ok("fallback-turn".to_string()))
        .expect("fallback ack");
    assert_eq!(service.read_queue("thread").await.items[0].id, "d");
}

#[tokio::test]
async fn queue_cancel_lane_priority_and_unknown_reconcile_are_conservative() {
    let (service, mut calls) = service_with_runtime(&["a", "b"], &["tool"]).await;
    accept_steer(&service, "a").await;
    service
        .cancel_message(BridgeThreadQueueCancelRequest {
            thread_id: "thread".to_string(),
            item_id: "a".to_string(),
        })
        .await
        .expect("pending steer cancels");
    assert_eq!(service.read_queue("thread").await.pending_steer_count, 0);

    accept_steer(&service, "b").await;
    service
        .handle_canonical_event(tool_event("tool", 7, ToolCallStatus::Completed))
        .await;
    let in_flight = calls.steer.recv().await.expect("steer in flight");
    let error = service
        .cancel_message(BridgeThreadQueueCancelRequest {
            thread_id: "thread".to_string(),
            item_id: "b".to_string(),
        })
        .await
        .expect_err("in-flight steer cannot cancel");
    assert!(error.contains("already dispatched"));
    in_flight.response.send(Ok(())).expect("steer ack");

    let (service, mut calls) = service_with_runtime(&[], &[]).await;
    {
        let mut threads = service.threads.write().await;
        let runtime = threads.get_mut("thread").expect("runtime");
        runtime.thread_running = false;
        runtime.active_turn_id = None;
        runtime.active_run_id = None;
        runtime.active_prompt_generation = None;
        runtime.live_generation_known = false;
        runtime.pending_steers.push_back(queued("pending"));
        runtime.items.push_back(queued("normal"));
    }
    service.drain_thread_queue("thread".to_string()).await;
    assert!(calls.turn_start.try_recv().is_err());
    let snapshot = service.read_queue("thread").await;
    assert_eq!(snapshot.pending_steers[0].id, "pending");
    assert_eq!(snapshot.items[0].id, "normal");
    assert_eq!(snapshot.pending_steer_count, 1);
    let serialized = serde_json::to_value(snapshot).expect("snapshot serializes");
    assert!(serialized["pendingSteers"][0].get("turnStart").is_none());

    let (backend, mut calls) = fake_dispatcher();
    backend
        .snapshot
        .lock()
        .expect("snapshot lock")
        .session
        .history_reconstruction = true;
    let service = BridgeQueueService::new(backend.clone(), Arc::new(ClientHub::new()));
    service
        .ensure_thread_runtime("thread")
        .await
        .expect("hydrate");
    {
        let mut threads = service.threads.write().await;
        let runtime = threads.get_mut("thread").expect("runtime");
        assert!(!runtime.live_generation_known);
        runtime.pending_steers.push_back(queued("replay"));
    }
    service.drain_pending_steers("thread".to_string()).await;
    assert!(calls.steer.try_recv().is_err());
}

#[test]
fn bridge_prompt_preserves_official_content_blocks_and_rejects_unknown_blocks() {
    let image = ContentBlock::Image(agent_client_protocol::v1::schema::ImageContent::new(
        "aGVsbG8=",
        "image/png",
    ));
    let image_value = serde_json::to_value(&image).expect("image serializes");
    let prompt = crate::runtime_backend::bridge_prompt(&json!({
        "input": [
            "raw text",
            {"type": "text", "text": "one", "text_elements": []},
            image_value,
            {"type": "mention", "name": "lib.rs", "path": "/repo/lib.rs"},
            {"type": "mention", "path": "/repo/fallback.rs"},
            {"type": "localImage", "path": "/repo/view.webp"},
            {"type": "localImage", "path": "/repo/photo.jpg"},
            {"type": "localImage", "path": "/repo/animation.gif"},
            {"type": "localImage", "path": "/repo/file.unknown"}
        ]
    }))
    .expect("prompt maps");
    assert_eq!(prompt.len(), 9);
    assert!(matches!(&prompt[0], ContentBlock::Text(text) if text.text == "raw text"));
    assert!(matches!(&prompt[1], ContentBlock::Text(text) if text.text == "one"));
    assert_eq!(prompt[2], image);
    assert!(matches!(&prompt[3], ContentBlock::ResourceLink(link) if link.name == "lib.rs"));
    assert!(
        matches!(&prompt[4], ContentBlock::ResourceLink(link) if link.name == "/repo/fallback.rs"),
    );
    assert!(
        matches!(&prompt[5], ContentBlock::ResourceLink(link) if link.mime_type.as_deref() == Some("image/webp")),
    );
    assert!(
        matches!(&prompt[6], ContentBlock::ResourceLink(link) if link.mime_type.as_deref() == Some("image/jpeg")),
    );
    assert!(
        matches!(&prompt[7], ContentBlock::ResourceLink(link) if link.mime_type.as_deref() == Some("image/gif")),
    );
    assert!(matches!(&prompt[8], ContentBlock::ResourceLink(link) if link.mime_type.is_none()));
    assert!(crate::runtime_backend::bridge_prompt(&json!({
        "input": [{"type": "futureBlock", "value": true}]
    }))
    .is_err());
    assert!(crate::runtime_backend::bridge_prompt(&json!({})).is_err());
    assert!(crate::runtime_backend::bridge_prompt(&json!({"input": []})).is_err());
    assert!(crate::runtime_backend::bridge_prompt(&json!({"input": [{}]})).is_err());
    assert!(crate::runtime_backend::bridge_prompt(&json!({"input": [{"type": "text"}]})).is_err());
    assert!(crate::runtime_backend::bridge_prompt(
        &json!({"input": [{"type": "mention", "path": " "}]})
    )
    .is_err());
    assert!(crate::runtime_backend::bridge_prompt(
        &json!({"input": [{"type": "localImage", "path": " "}]})
    )
    .is_err());
}

fn send_request(
    thread_id: &str,
    submission_id: &str,
    content: &str,
) -> BridgeThreadQueueSendRequest {
    BridgeThreadQueueSendRequest {
        thread_id: thread_id.to_string(),
        submission_id: submission_id.to_string(),
        content: content.to_string(),
        turn_start: json!({"input": [{"type": "text", "text": content, "text_elements": []}]}),
    }
}

fn agent_message_fixture(
    message_id: &str,
) -> (
    crate::agent_messaging::AgentMessageEnvelope,
    crate::agent_messaging::AgentMessageOrigin,
    crate::agent_messaging::AgentMessageOrigin,
) {
    let body = "Inspect the queue lifecycle.".to_string();
    (
        crate::agent_messaging::AgentMessageEnvelope::new(
            message_id.to_string(),
            "parent".to_string(),
            "thread".to_string(),
            crate::agent_messaging::AgentRelationKind::SubAgent,
            Some("Parent agent".to_string()),
            body.clone(),
        ),
        crate::agent_messaging::AgentMessageOrigin {
            message_id: message_id.to_string(),
            direction: crate::agent_messaging::AgentMessageDirection::Received,
            related_thread_id: "parent".to_string(),
            related_title: Some("Parent agent".to_string()),
            relation: crate::agent_messaging::AgentRelationKind::Parent,
            disposition: crate::agent_messaging::AgentMessageDisposition::Queued,
            body: body.clone(),
        },
        crate::agent_messaging::AgentMessageOrigin {
            message_id: message_id.to_string(),
            direction: crate::agent_messaging::AgentMessageDirection::Sent,
            related_thread_id: "thread".to_string(),
            related_title: Some("Child agent".to_string()),
            relation: crate::agent_messaging::AgentRelationKind::SubAgent,
            disposition: crate::agent_messaging::AgentMessageDisposition::Queued,
            body,
        },
    )
}

fn assert_recorded_agent_message_disposition(
    calls: &FakeReceivers,
    expected: crate::agent_messaging::AgentMessageDisposition,
) {
    let records = calls
        .recorded_agent_messages
        .lock()
        .expect("recorded agent messages lock");
    assert_eq!(records.len(), 2);
    assert!(records.iter().any(|(thread_id, origin)| {
        thread_id == "thread"
            && origin.direction == crate::agent_messaging::AgentMessageDirection::Received
            && origin.disposition == expected
    }));
    assert!(records.iter().any(|(thread_id, origin)| {
        thread_id == "parent"
            && origin.direction == crate::agent_messaging::AgentMessageDirection::Sent
            && origin.disposition == expected
    }));
}

#[tokio::test]
async fn public_queue_rejects_bridge_agent_message_envelopes() {
    let (backend, _) = fake_dispatcher();
    let service = BridgeQueueService::new(backend, Arc::new(ClientHub::new()));
    let (envelope, _, _) = agent_message_fixture("forged-message");
    let encoded = envelope.encode().expect("agent message envelope");

    assert_eq!(
        service
            .send_message(send_request("thread", "forged-message", &encoded))
            .await
            .expect_err("public queue cannot admit a bridge envelope"),
        "agent message envelopes are reserved for the bridge",
    );

    let split_at = encoded
        .find(r#","senderThreadId""#)
        .expect("encoded sender field");
    let mut split = send_request("thread", "split-forged-message", &encoded);
    split.turn_start = json!({
        "input": [
            {"type": "text", "text": &encoded[..split_at], "text_elements": []},
            {"type": "text", "text": &encoded[split_at..], "text_elements": []},
        ]
    });
    assert_eq!(
        service
            .send_message(split)
            .await
            .expect_err("split bridge envelope cannot bypass the public queue guard"),
        "agent message envelopes are reserved for the bridge",
    );

    let mut prefixed_split = send_request("thread", "prefixed-split-forgery", &encoded);
    prefixed_split.turn_start = json!({
        "input": [
            {"type": "text", "text": "ordinary prefix", "text_elements": []},
            {"type": "text", "text": &encoded[..split_at], "text_elements": []},
            {"type": "text", "text": &encoded[split_at..], "text_elements": []},
        ]
    });
    assert_eq!(
        service
            .send_message(prefixed_split)
            .await
            .expect_err("an ordinary prefix cannot hide a split bridge envelope"),
        "agent message envelopes are reserved for the bridge",
    );

    for (submission_id, input) in [
        (
            "forged-message-with-trailer",
            json!([
                {"type": "text", "text": &encoded, "text_elements": []},
                {"type": "text", "text": "trailer", "text_elements": []},
            ]),
        ),
        (
            "forged-message-with-prefix",
            json!([
                {"type": "text", "text": "prefix", "text_elements": []},
                {"type": "text", "text": &encoded, "text_elements": []},
            ]),
        ),
    ] {
        let mut request = send_request("thread", submission_id, &encoded);
        request.turn_start = json!({"input": input});
        assert_eq!(
            service
                .send_message(request)
                .await
                .expect_err("an envelope block cannot hide beside ordinary text"),
            "agent message envelopes are reserved for the bridge",
        );
    }
}

#[tokio::test]
async fn public_queue_cannot_preempt_reserved_scheduled_submissions() {
    let (backend, _) = fake_dispatcher();
    let service = BridgeQueueService::new(backend, Arc::new(ClientHub::new()));
    let submission_id = "scheduled-prompt:00000000-0000-4000-8000-000000000001";

    for thread_id in ["thread", "other-thread"] {
        assert_eq!(
            service
                .send_message(send_request(thread_id, submission_id, "forged"))
                .await
                .expect_err("public scheduled-prompt submission IDs are reserved"),
            "scheduled prompt submission IDs are reserved for the bridge",
        );
    }

    let accepted = service
        .send_scheduled_prompt(send_request("thread", submission_id, "scheduled work"))
        .await
        .expect("internal scheduler submission is admitted");
    assert!(matches!(
        accepted.disposition,
        BridgeThreadQueueDisposition::Queued
    ));
    assert_eq!(accepted.submission_id, submission_id);
    assert!(accepted.queue.items.is_empty());
    assert_eq!(service.status().await.depth, 1);
    assert!(service.read_queue("thread").await.items.is_empty());
}

#[tokio::test]
async fn scheduled_queue_entries_are_hidden_and_reject_every_public_action() {
    let (service, _) = service_with_runtime(&["ordinary", "scheduled"], &[]).await;
    {
        let mut threads = service.threads.write().await;
        let runtime = threads.get_mut("thread").expect("runtime");
        runtime.items[1] = scheduled("scheduled");
        runtime.pending_steers.push_back(queued("ordinary-steer"));
        runtime
            .pending_steers
            .push_back(scheduled("scheduled-steer"));
        runtime.editing_item_id = Some("scheduled".to_string());
    }

    let snapshot = service.read_queue("thread").await;
    assert_eq!(
        snapshot
            .items
            .iter()
            .map(|item| item.id.as_str())
            .collect::<Vec<_>>(),
        ["ordinary"],
    );
    assert_eq!(
        snapshot
            .pending_steers
            .iter()
            .map(|item| item.id.as_str())
            .collect::<Vec<_>>(),
        ["ordinary-steer"],
    );
    assert_eq!(snapshot.pending_steer_count, 1);
    assert!(snapshot.editing_item_id.is_none());
    let status = service.status().await;
    assert_eq!(status.depth, 2);
    assert_eq!(status.pending_steers, 2);

    let edit = BridgeThreadQueueEditRequest {
        thread_id: "thread".to_string(),
        item_id: "scheduled".to_string(),
    };
    assert_eq!(
        service
            .start_message_edit(edit.clone())
            .await
            .expect_err("scheduled edit start is private"),
        SCHEDULED_PROMPT_PUBLIC_ACTION_ERROR,
    );
    assert_eq!(
        service
            .commit_message_edit(BridgeThreadQueueEditCommitRequest {
                thread_id: "thread".to_string(),
                item_id: "scheduled".to_string(),
                content: "replacement".to_string(),
            })
            .await
            .expect_err("scheduled edit commit is private"),
        SCHEDULED_PROMPT_PUBLIC_ACTION_ERROR,
    );
    assert_eq!(
        service
            .cancel_message_edit(edit)
            .await
            .expect_err("scheduled edit cancellation is private"),
        SCHEDULED_PROMPT_PUBLIC_ACTION_ERROR,
    );
    assert_eq!(
        service
            .steer_message(BridgeThreadQueueSteerRequest {
                thread_id: "thread".to_string(),
                item_id: "scheduled".to_string(),
            })
            .await
            .expect_err("scheduled steering is private"),
        SCHEDULED_PROMPT_PUBLIC_ACTION_ERROR,
    );
    assert_eq!(
        service
            .cancel_message(BridgeThreadQueueCancelRequest {
                thread_id: "thread".to_string(),
                item_id: "scheduled".to_string(),
            })
            .await
            .expect_err("scheduled queue cancellation is private"),
        SCHEDULED_PROMPT_PUBLIC_ACTION_ERROR,
    );

    assert_eq!(
        service
            .cancel_submission(
                "thread",
                &format!("{SCHEDULED_PROMPT_SUBMISSION_PREFIX}scheduled"),
            )
            .await
            .expect("scheduler cancellation remains available"),
        QueueSubmissionCancelOutcome::Cancelled,
    );
    assert_eq!(
        service
            .cancel_submission(
                "thread",
                &format!("{SCHEDULED_PROMPT_SUBMISSION_PREFIX}scheduled-steer"),
            )
            .await
            .expect("scheduler can cancel a pending scheduled steer"),
        QueueSubmissionCancelOutcome::Cancelled,
    );
    let snapshot = service.read_queue("thread").await;
    assert_eq!(snapshot.items[0].id, "ordinary");
    assert_eq!(snapshot.pending_steers[0].id, "ordinary-steer");
}

#[tokio::test]
async fn hidden_scheduled_queue_entries_still_dispatch_in_fifo_order() {
    let (service, mut calls) = service_with_runtime(&["scheduled", "ordinary"], &[]).await;
    service
        .threads
        .write()
        .await
        .get_mut("thread")
        .expect("runtime")
        .items[0] = scheduled("scheduled");

    let snapshot = service.read_queue("thread").await;
    assert_eq!(
        snapshot
            .items
            .iter()
            .map(|item| item.id.as_str())
            .collect::<Vec<_>>(),
        ["ordinary"],
    );
    assert_eq!(service.status().await.depth, 2);

    service
        .handle_canonical_event(finish_event("turn", 7, 73))
        .await;
    let turn_start = calls
        .turn_start
        .recv()
        .await
        .expect("hidden scheduled entry dispatches");
    assert_eq!(turn_start.turn_start["input"][0]["text"], "text-scheduled");
    turn_start
        .response
        .send(Ok("scheduled-turn".to_string()))
        .expect("scheduled turn starts");
}

#[tokio::test]
async fn direct_scheduled_dispatch_error_is_private_but_ordinary_error_remains_public() {
    let (backend, mut calls) = fake_dispatcher();
    {
        let mut snapshot = backend.snapshot.lock().expect("snapshot lock");
        snapshot.session.active_run_id = None;
        snapshot.session.active_source_turn_id = None;
        snapshot.session.active_generation = None;
    }
    let service = BridgeQueueService::new(backend, Arc::new(ClientHub::new()));
    let scheduled_submission =
        format!("{SCHEDULED_PROMPT_SUBMISSION_PREFIX}direct-dispatch-failure");
    let scheduled_send = tokio::spawn({
        let service = service.clone();
        async move {
            service
                .send_scheduled_prompt(send_request(
                    "thread",
                    &scheduled_submission,
                    "scheduled work",
                ))
                .await
        }
    });
    calls
        .turn_start
        .recv()
        .await
        .expect("scheduled prompt reaches dispatcher")
        .response
        .send(Err("scheduled dispatch failed".to_string()))
        .expect("scheduled failure response");
    assert_eq!(
        scheduled_send
            .await
            .expect("scheduled send task")
            .expect_err("scheduled dispatch fails"),
        "scheduled dispatch failed",
    );
    assert!(
        service.read_queue("thread").await.last_error.is_none(),
        "scheduler-owned item IDs must not leak through the public queue error",
    );
    {
        let threads = service.threads.read().await;
        let runtime = threads.get("thread").expect("scheduled runtime");
        assert!(runtime.last_error.is_some());
        assert!(runtime
            .last_error_submission_id
            .as_deref()
            .is_some_and(|submission_id| {
                submission_id.starts_with(SCHEDULED_PROMPT_SUBMISSION_PREFIX)
            }));
    }

    let ordinary_send = tokio::spawn({
        let service = service.clone();
        async move {
            service
                .send_message(send_request(
                    "thread",
                    "ordinary-dispatch-failure",
                    "ordinary work",
                ))
                .await
        }
    });
    calls
        .turn_start
        .recv()
        .await
        .expect("ordinary prompt reaches dispatcher")
        .response
        .send(Err("ordinary dispatch failed".to_string()))
        .expect("ordinary failure response");
    assert_eq!(
        ordinary_send
            .await
            .expect("ordinary send task")
            .expect_err("ordinary dispatch fails"),
        "ordinary dispatch failed",
    );
    let error = service
        .read_queue("thread")
        .await
        .last_error
        .expect("ordinary queue error remains visible");
    assert_eq!(error.message, "ordinary dispatch failed");
    assert_eq!(error.operation, "dispatch");
    assert!(error
        .item_id
        .as_deref()
        .is_some_and(|item_id| item_id.starts_with("queue-")));
}

#[tokio::test]
async fn ordinary_dispatch_reports_interrupted_definitive_persistence_settlement() {
    let directory = std::env::current_dir()
        .expect("current directory")
        .join("target")
        .join(format!(
            "queue-definitive-client-settlement-{}",
            uuid::Uuid::new_v4(),
        ));
    std::fs::create_dir_all(&directory).unwrap();
    let path = directory.join("queue.json");
    let (backend, mut calls) = fake_dispatcher();
    {
        let mut snapshot = backend.snapshot.lock().expect("snapshot lock");
        snapshot.session.active_run_id = None;
        snapshot.session.active_source_turn_id = None;
        snapshot.session.active_generation = None;
    }
    let service = BridgeQueueService::with_submission_store(
        backend,
        Arc::new(ClientHub::new()),
        Some(path.clone()),
        DurableQueueSubmissions::default(),
    );
    let send = tokio::spawn({
        let service = service.clone();
        async move {
            service
                .send_message(send_request(
                    "thread",
                    "ordinary-settlement-failure",
                    "ordinary work",
                ))
                .await
        }
    });
    let dispatch = calls
        .turn_start
        .recv()
        .await
        .expect("ordinary prompt reaches dispatcher");
    service
        .fail_all_submission_persists
        .store(true, Ordering::Release);
    dispatch
        .response
        .send(Err("ordinary backend failure".to_string()))
        .unwrap();
    tokio::time::timeout(Duration::from_secs(1), async {
        loop {
            if service.submission_dirty.load(Ordering::Acquire)
                && service
                    .definitive_settlements_active
                    .load(Ordering::Acquire)
                    == 1
            {
                break;
            }
            tokio::task::yield_now().await;
        }
    })
    .await
    .expect("ordinary failure owns persistence settlement");
    service.begin_definitive_settlement_shutdown();
    let error = tokio::time::timeout(Duration::from_secs(1), send)
        .await
        .expect("ordinary settlement interruption is bounded")
        .expect("ordinary send task")
        .expect_err("ordinary send surfaces settlement failure");
    assert!(definitive_settlement_was_interrupted(&error));
    assert!(error.contains("ordinary backend failure"));
    assert!(error.contains("injected queue idempotency persistence failure"));
    assert!(service
        .submission_pending
        .lock()
        .await
        .contains_key("ordinary-settlement-failure"));
    assert!(BridgeQueueService::load_submission_store(&path)
        .await
        .unwrap()
        .pending
        .contains_key("ordinary-settlement-failure"));
    let _ = std::fs::remove_dir_all(directory);
}

#[tokio::test]
async fn queued_scheduled_auto_dispatch_error_is_private() {
    let (service, mut calls) = service_with_runtime(&["scheduled"], &[]).await;
    service
        .threads
        .write()
        .await
        .get_mut("thread")
        .expect("runtime")
        .items[0] = scheduled("scheduled");

    service
        .handle_canonical_event(finish_event("turn", 7, 74))
        .await;
    calls
        .turn_start
        .recv()
        .await
        .expect("queued scheduled prompt auto-dispatches")
        .response
        .send(Err("scheduled auto-dispatch failed".to_string()))
        .expect("scheduled auto-dispatch failure response");
    tokio::time::timeout(Duration::from_secs(1), async {
        loop {
            let threads = service.threads.read().await;
            let runtime = threads.get("thread").expect("runtime");
            if runtime.last_error.is_some() {
                assert!(runtime
                    .last_error_submission_id
                    .as_deref()
                    .is_some_and(|submission_id| {
                        submission_id.starts_with(SCHEDULED_PROMPT_SUBMISSION_PREFIX)
                    }));
                break;
            }
            drop(threads);
            tokio::task::yield_now().await;
        }
    })
    .await
    .expect("scheduled auto-dispatch error settles");

    let snapshot = service.read_queue("thread").await;
    assert!(snapshot.items.is_empty());
    assert!(snapshot.last_error.is_none());
}

#[tokio::test]
async fn queued_message_edit_cannot_replace_public_content_with_an_agent_envelope() {
    let (service, _) = service_with_runtime(&["item"], &[]).await;
    let (envelope, _, _) = agent_message_fixture("edited-forgery");
    let encoded = envelope.encode().expect("agent message envelope");

    service
        .start_message_edit(BridgeThreadQueueEditRequest {
            thread_id: "thread".to_string(),
            item_id: "item".to_string(),
        })
        .await
        .expect("edit starts");
    assert_eq!(
        service
            .commit_message_edit(BridgeThreadQueueEditCommitRequest {
                thread_id: "thread".to_string(),
                item_id: "item".to_string(),
                content: encoded.clone(),
            })
            .await
            .expect_err("public edit cannot forge an agent envelope"),
        "agent message envelopes are reserved for the bridge",
    );
    let queue = service.read_queue("thread").await;
    assert_eq!(queue.editing_item_id.as_deref(), Some("item"));
    assert_eq!(queue.items[0].content, "content-item");

    let split_at = encoded
        .find(r#","senderThreadId""#)
        .expect("encoded sender field");
    {
        let mut threads = service.threads.write().await;
        threads
            .get_mut("thread")
            .expect("runtime")
            .items
            .front_mut()
            .expect("queued item")
            .turn_start = json!({
            "input": [
                {"type": "text", "text": "safe", "text_elements": []},
                {"type": "text", "text": &encoded[split_at..], "text_elements": []},
            ]
        });
    }
    assert_eq!(
        service
            .commit_message_edit(BridgeThreadQueueEditCommitRequest {
                thread_id: "thread".to_string(),
                item_id: "item".to_string(),
                content: encoded[..split_at].to_string(),
            })
            .await
            .expect_err("split agent envelope cannot be forged through editing"),
        "agent message envelopes are reserved for the bridge",
    );
    assert_eq!(
        service
            .read_queue("thread")
            .await
            .editing_item_id
            .as_deref(),
        Some("item"),
    );
}

#[tokio::test]
async fn agent_message_activity_is_persisted_before_delivery_begins() {
    let (backend, mut calls) = fake_dispatcher();
    {
        let mut snapshot = backend.snapshot.lock().expect("snapshot lock");
        snapshot.session.active_run_id = None;
        snapshot.session.active_source_turn_id = None;
        snapshot.session.active_generation = None;
    }
    *backend
        .record_agent_messages_error
        .lock()
        .expect("record agent messages error lock") = Some("journal unavailable".to_string());
    let service = BridgeQueueService::new(backend, Arc::new(ClientHub::new()));
    let (envelope, recipient, sender) = agent_message_fixture("journal-failure");
    assert!(service
        .send_agent_message(&envelope, recipient, sender)
        .await
        .expect_err("activity failure is surfaced")
        .contains("journal unavailable"));
    assert!(
        tokio::time::timeout(Duration::from_millis(20), calls.turn_start.recv())
            .await
            .is_err(),
        "delivery must not begin before durable activity admission",
    );
    assert!(calls
        .recorded_agent_messages
        .lock()
        .expect("recorded agent messages lock")
        .is_empty());
}

#[tokio::test]
async fn live_agent_message_reaches_a_parent_before_its_task_tool_finishes() {
    let (backend, mut calls) = fake_dispatcher();
    backend
        .supports_live_agent_message
        .store(true, Ordering::SeqCst);
    backend
        .snapshot
        .lock()
        .expect("snapshot lock")
        .session
        .active_tool_ids
        .insert("task-child".to_string());
    let service = BridgeQueueService::new(backend, Arc::new(ClientHub::new()));
    let (envelope, recipient, sender) = agent_message_fixture("child-question");

    assert_eq!(
        service
            .send_agent_message(&envelope, recipient, sender)
            .await
            .expect("busy parent begins live delivery"),
        crate::agent_messaging::AgentMessageDisposition::Steering,
    );
    let delivery = tokio::time::timeout(Duration::from_secs(1), calls.live_agent_message.recv())
        .await
        .expect("live delivery timeout")
        .expect("live delivery");
    assert_eq!(delivery.thread_id, "thread");
    assert_eq!(delivery.expected_run_id, "run");
    assert_eq!(delivery.expected_source_turn_id, "turn");
    assert_eq!(delivery.prompt_generation, 7);
    let ContentBlock::Text(prompt) = &delivery.prompt[0] else {
        panic!("expected text agent-message envelope");
    };
    assert_eq!(
        crate::agent_messaging::AgentMessageEnvelope::decode(&prompt.text)
            .expect("exact envelope")
            .message_id,
        "child-question",
    );
    assert!(
        service
            .threads
            .read()
            .await
            .get("thread")
            .expect("recipient runtime")
            .active_tool_call_ids
            .contains("task-child"),
        "delivery must not wait for the parent task to finish",
    );
    assert!(calls.steer.try_recv().is_err());

    delivery
        .response
        .send(Ok(
            crate::acp::harness::HarnessAgentMessageOutcome::Delivered,
        ))
        .expect("live delivery response");
    tokio::time::timeout(Duration::from_secs(1), async {
        loop {
            if service.read_queue("thread").await.pending_steers.is_empty()
                && calls
                    .updated_agent_message_dispositions
                    .lock()
                    .expect("updated dispositions lock")
                    .last()
                    .is_some_and(|(message_id, disposition)| {
                        message_id == "child-question"
                            && *disposition == crate::agent_messaging::AgentMessageDisposition::Sent
                    })
            {
                break;
            }
            tokio::task::yield_now().await;
        }
    })
    .await
    .expect("live delivery settles before task completion");
}

#[tokio::test]
async fn live_agent_message_defers_without_resolving_the_parent_permission() {
    let (backend, mut calls) = fake_dispatcher();
    backend
        .supports_live_agent_message
        .store(true, Ordering::SeqCst);
    {
        let mut snapshot = backend.snapshot.lock().expect("snapshot lock");
        snapshot
            .session
            .active_tool_ids
            .insert("task-child".to_string());
        snapshot
            .pending_approval_ids
            .insert("approval-parent".to_string());
    }
    let service = BridgeQueueService::new(backend, Arc::new(ClientHub::new()));
    let (envelope, recipient, sender) = agent_message_fixture("child-question");

    assert_eq!(
        service
            .send_agent_message(&envelope, recipient, sender)
            .await
            .expect("busy parent accepts message"),
        crate::agent_messaging::AgentMessageDisposition::Steering,
    );
    tokio::task::yield_now().await;
    assert!(calls.prepare.try_recv().is_err());
    assert!(calls.live_agent_message.try_recv().is_err());
    assert!(service
        .threads
        .read()
        .await
        .get("thread")
        .expect("recipient runtime")
        .pending_approval_ids
        .contains("approval-parent"));

    service
        .handle_canonical_event(CanonicalHubEvent {
            event_id: 91,
            foreground_mobile_present: false,
            event: CanonicalEvent::PermissionResolved {
                agent_id: "agent".to_string(),
                thread_id: "thread".to_string(),
                request_id: "approval-parent".to_string(),
                outcome: "approved".to_string(),
            },
        })
        .await;
    let delivery = tokio::time::timeout(Duration::from_secs(1), calls.live_agent_message.recv())
        .await
        .expect("live delivery timeout")
        .expect("live delivery");
    assert!(calls.prepare.try_recv().is_err());
    delivery
        .response
        .send(Ok(
            crate::acp::harness::HarnessAgentMessageOutcome::Delivered,
        ))
        .expect("live delivery response");
}

#[tokio::test]
async fn live_agent_message_defers_without_resolving_the_parent_elicitation() {
    let (backend, mut calls) = fake_dispatcher();
    backend
        .supports_live_agent_message
        .store(true, Ordering::SeqCst);
    {
        let mut snapshot = backend.snapshot.lock().expect("snapshot lock");
        snapshot
            .session
            .active_tool_ids
            .insert("task-child".to_string());
        snapshot
            .pending_user_input_ids
            .insert("elicitation-parent".to_string());
    }
    let service = BridgeQueueService::new(backend, Arc::new(ClientHub::new()));
    let (envelope, recipient, sender) = agent_message_fixture("child-question");

    service
        .send_agent_message(&envelope, recipient, sender)
        .await
        .expect("busy parent accepts message");
    tokio::task::yield_now().await;
    assert!(calls.prepare.try_recv().is_err());
    assert!(calls.live_agent_message.try_recv().is_err());
    assert!(service
        .threads
        .read()
        .await
        .get("thread")
        .expect("recipient runtime")
        .pending_user_input_ids
        .contains("elicitation-parent"));

    service
        .handle_canonical_event(CanonicalHubEvent {
            event_id: 93,
            foreground_mobile_present: false,
            event: CanonicalEvent::ElicitationResolved {
                agent_id: "agent".to_string(),
                thread_id: "thread".to_string(),
                request_id: "elicitation-parent".to_string(),
                action: "submitted".to_string(),
            },
        })
        .await;
    let delivery = tokio::time::timeout(Duration::from_secs(1), calls.live_agent_message.recv())
        .await
        .expect("live delivery timeout")
        .expect("live delivery");
    assert!(calls.prepare.try_recv().is_err());
    delivery
        .response
        .send(Ok(
            crate::acp::harness::HarnessAgentMessageOutcome::Delivered,
        ))
        .expect("live delivery response");
}

#[tokio::test]
async fn live_agent_message_deferral_stays_pending_without_a_queue_error() {
    let (backend, mut calls) = fake_dispatcher();
    backend
        .supports_live_agent_message
        .store(true, Ordering::SeqCst);
    backend
        .snapshot
        .lock()
        .expect("snapshot lock")
        .session
        .active_tool_ids
        .insert("task-child".to_string());
    let service = BridgeQueueService::new(backend, Arc::new(ClientHub::new()));
    let (envelope, recipient, sender) = agent_message_fixture("child-question");

    service
        .send_agent_message(&envelope, recipient, sender)
        .await
        .expect("busy parent accepts message");
    let delivery = tokio::time::timeout(Duration::from_secs(1), calls.live_agent_message.recv())
        .await
        .expect("live delivery timeout")
        .expect("live delivery");
    delivery
        .response
        .send(Ok(
            crate::acp::harness::HarnessAgentMessageOutcome::Deferred,
        ))
        .expect("deferred delivery response");

    tokio::time::timeout(Duration::from_secs(1), async {
        loop {
            let queue = service.read_queue("thread").await;
            if queue.pending_steer_count == 1 && !queue.steering_in_flight {
                assert!(queue.last_error.is_none());
                break;
            }
            tokio::task::yield_now().await;
        }
    })
    .await
    .expect("deferred delivery returns to pending state");
    assert!(
        tokio::time::timeout(Duration::from_millis(20), calls.live_agent_message.recv())
            .await
            .is_err(),
        "deferred delivery must not spin",
    );
}

#[tokio::test]
async fn live_agent_message_deferral_after_completion_rejoins_turn_queue() {
    let (backend, mut calls) = fake_dispatcher();
    backend
        .supports_live_agent_message
        .store(true, Ordering::SeqCst);
    backend
        .snapshot
        .lock()
        .expect("snapshot lock")
        .session
        .active_tool_ids
        .insert("task-child".to_string());
    let service = BridgeQueueService::new(backend, Arc::new(ClientHub::new()));
    let (envelope, recipient, sender) = agent_message_fixture("child-question");

    service
        .send_agent_message(&envelope, recipient, sender)
        .await
        .expect("busy parent accepts message");
    let delivery = tokio::time::timeout(Duration::from_secs(1), calls.live_agent_message.recv())
        .await
        .expect("live delivery timeout")
        .expect("live delivery");
    service
        .handle_canonical_event(finish_event("turn", 7, 92))
        .await;
    delivery
        .response
        .send(Ok(
            crate::acp::harness::HarnessAgentMessageOutcome::Deferred,
        ))
        .expect("deferred delivery response");

    let turn_start = tokio::time::timeout(Duration::from_secs(1), calls.turn_start.recv())
        .await
        .expect("deferred message dispatch timeout")
        .expect("deferred message starts a new turn");
    let prompt = crate::runtime_backend::bridge_prompt(&turn_start.turn_start)
        .expect("agent-message prompt");
    let ContentBlock::Text(prompt) = &prompt[0] else {
        panic!("expected text agent-message envelope");
    };
    assert_eq!(
        crate::agent_messaging::AgentMessageEnvelope::decode(&prompt.text)
            .expect("exact envelope")
            .message_id,
        "child-question",
    );
    turn_start
        .response
        .send(Ok("turn-after-task".to_string()))
        .expect("turn response");
    tokio::time::timeout(Duration::from_secs(1), async {
        loop {
            if calls
                .updated_agent_message_dispositions
                .lock()
                .expect("updated dispositions lock")
                .last()
                .is_some_and(|(message_id, disposition)| {
                    message_id == "child-question"
                        && *disposition == crate::agent_messaging::AgentMessageDisposition::Sent
                })
            {
                break;
            }
            tokio::task::yield_now().await;
        }
    })
    .await
    .expect("deferred message settles after queued dispatch");
    let queue = service.read_queue("thread").await;
    assert!(queue.items.is_empty());
    assert!(queue.pending_steers.is_empty());
    assert!(queue.last_error.is_none());
}

#[tokio::test]
async fn indeterminate_live_agent_message_is_cancelled_without_retry() {
    let (backend, mut calls) = fake_dispatcher();
    backend
        .supports_live_agent_message
        .store(true, Ordering::SeqCst);
    backend
        .snapshot
        .lock()
        .expect("snapshot lock")
        .session
        .active_tool_ids
        .insert("task-child".to_string());
    let service = BridgeQueueService::new(backend, Arc::new(ClientHub::new()));
    let (envelope, recipient, sender) = agent_message_fixture("ambiguous-question");

    service
        .send_agent_message(&envelope, recipient, sender)
        .await
        .expect("busy parent accepts message");
    let delivery = tokio::time::timeout(Duration::from_secs(1), calls.live_agent_message.recv())
        .await
        .expect("live delivery timeout")
        .expect("live delivery");
    delivery
        .response
        .send(Err(format!(
            "{INDETERMINATE_OPERATION_PREFIX}prompt response timed out",
        )))
        .expect("indeterminate delivery response");

    tokio::time::timeout(Duration::from_secs(1), async {
        loop {
            if calls
                .updated_agent_message_dispositions
                .lock()
                .expect("updated dispositions lock")
                .last()
                .is_some_and(|(message_id, disposition)| {
                    message_id == "ambiguous-question"
                        && *disposition
                            == crate::agent_messaging::AgentMessageDisposition::Cancelled
                })
            {
                break;
            }
            tokio::task::yield_now().await;
        }
    })
    .await
    .expect("indeterminate delivery settles as cancelled");
    let queue = service.read_queue("thread").await;
    assert!(queue.items.is_empty());
    assert!(queue.pending_steers.is_empty());
    assert!(
        tokio::time::timeout(Duration::from_millis(20), calls.live_agent_message.recv())
            .await
            .is_err(),
        "ambiguous prompt must not be retried",
    );
}

#[tokio::test]
async fn definitive_live_agent_message_failure_retries_after_parent_turn() {
    let (backend, mut calls) = fake_dispatcher();
    backend
        .supports_live_agent_message
        .store(true, Ordering::SeqCst);
    backend
        .snapshot
        .lock()
        .expect("snapshot lock")
        .session
        .active_tool_ids
        .insert("task-child".to_string());
    let service = BridgeQueueService::new(backend, Arc::new(ClientHub::new()));
    let (envelope, recipient, sender) = agent_message_fixture("retry-question");

    service
        .send_agent_message(&envelope, recipient, sender)
        .await
        .expect("busy parent accepts message");
    let delivery = tokio::time::timeout(Duration::from_secs(1), calls.live_agent_message.recv())
        .await
        .expect("live delivery timeout")
        .expect("live delivery");
    delivery
        .response
        .send(Err("OpenCode promotion returned HTTP 500".to_string()))
        .expect("definitive delivery response");

    tokio::time::timeout(Duration::from_secs(1), async {
        loop {
            let queue = service.read_queue("thread").await;
            if queue.pending_steer_count == 1 && !queue.steering_in_flight {
                assert_eq!(
                    queue
                        .last_error
                        .as_ref()
                        .map(|error| error.operation.as_str()),
                    Some("steer"),
                );
                break;
            }
            tokio::task::yield_now().await;
        }
    })
    .await
    .expect("definitive failure returns to pending");

    service
        .handle_canonical_event(finish_event("turn", 7, 94))
        .await;
    let turn_start = tokio::time::timeout(Duration::from_secs(1), calls.turn_start.recv())
        .await
        .expect("queued retry timeout")
        .expect("queued retry");
    turn_start
        .response
        .send(Ok("turn-after-retry".to_string()))
        .expect("turn response");
    tokio::time::timeout(Duration::from_secs(1), async {
        loop {
            if calls
                .updated_agent_message_dispositions
                .lock()
                .expect("updated dispositions lock")
                .last()
                .is_some_and(|(message_id, disposition)| {
                    message_id == "retry-question"
                        && *disposition == crate::agent_messaging::AgentMessageDisposition::Sent
                })
            {
                break;
            }
            tokio::task::yield_now().await;
        }
    })
    .await
    .expect("definitive failure retries after the turn");
    assert!(
        tokio::time::timeout(Duration::from_millis(20), calls.live_agent_message.recv())
            .await
            .is_err(),
        "failed live submission must retry through the normal turn queue",
    );
}

#[tokio::test]
async fn agent_message_delivery_reports_and_records_sent_steering_and_queued_dispositions() {
    let (backend, mut calls) = fake_dispatcher();
    {
        let mut snapshot = backend.snapshot.lock().expect("snapshot lock");
        snapshot.session.active_run_id = None;
        snapshot.session.active_source_turn_id = None;
        snapshot.session.active_generation = None;
    }
    let service = BridgeQueueService::new(backend, Arc::new(ClientHub::new()));
    let (envelope, recipient, sender) = agent_message_fixture("sent-message");
    let send = tokio::spawn({
        let service = service.clone();
        async move {
            service
                .send_agent_message(&envelope, recipient, sender)
                .await
        }
    });
    let turn_start = calls.turn_start.recv().await.expect("agent turn start");
    let prompt = crate::runtime_backend::bridge_prompt(&turn_start.turn_start)
        .expect("agent-message prompt");
    let ContentBlock::Text(prompt) = &prompt[0] else {
        panic!("expected text agent-message envelope");
    };
    assert_eq!(
        crate::agent_messaging::AgentMessageEnvelope::decode(&prompt.text)
            .expect("exact envelope")
            .message_id,
        "sent-message",
    );
    turn_start
        .response
        .send(Ok("turn-agent-message".to_string()))
        .expect("turn response");
    assert_eq!(
        send.await
            .expect("send task")
            .expect("idle agent message succeeds"),
        crate::agent_messaging::AgentMessageDisposition::Sent,
    );
    assert_recorded_agent_message_disposition(
        &calls,
        crate::agent_messaging::AgentMessageDisposition::Queued,
    );
    assert_eq!(
        calls
            .updated_agent_message_dispositions
            .lock()
            .expect("updated agent message dispositions lock")
            .as_slice(),
        [(
            "sent-message".to_string(),
            crate::agent_messaging::AgentMessageDisposition::Sent,
        )],
    );

    let (backend, mut calls) = fake_dispatcher();
    backend.supports_steer.store(false, Ordering::SeqCst);
    let service = BridgeQueueService::new(backend.clone(), Arc::new(ClientHub::new()));
    let (envelope, recipient, sender) = agent_message_fixture("queued-message");
    assert_eq!(
        service
            .send_agent_message(&envelope, recipient, sender)
            .await
            .expect("busy unsupported agent queues"),
        crate::agent_messaging::AgentMessageDisposition::Queued,
    );
    let queue = service.read_queue("thread").await;
    assert_eq!(queue.items.len(), 1);
    assert_eq!(
        queue.items[0]
            .agent_message
            .as_ref()
            .expect("typed queued agent message")
            .disposition,
        crate::agent_messaging::AgentMessageDisposition::Queued,
    );
    assert_recorded_agent_message_disposition(
        &calls,
        crate::agent_messaging::AgentMessageDisposition::Queued,
    );
    assert_eq!(
        calls
            .published_agent_message_ids
            .lock()
            .expect("published agent message ids lock")
            .as_slice(),
        ["queued-message"],
    );
    {
        let mut threads = service.threads.write().await;
        let runtime = threads.get_mut("thread").expect("recipient runtime");
        runtime.thread_running = false;
        runtime.active_turn_id = None;
        runtime.active_run_id = None;
        runtime.active_prompt_generation = None;
    }
    backend
        .update_agent_message_failures
        .store(1, Ordering::SeqCst);
    let dispatch = tokio::spawn({
        let service = service.clone();
        async move {
            service.drain_thread_queue("thread".to_string()).await;
        }
    });
    calls
        .turn_start
        .recv()
        .await
        .expect("queued agent message dispatch")
        .response
        .send(Ok("dispatched-agent-message".to_string()))
        .expect("dispatch response");
    dispatch.await.expect("dispatch task");
    assert_eq!(
        calls
            .updated_agent_message_dispositions
            .lock()
            .expect("updated agent message dispositions lock")
            .as_slice(),
        [
            (
                "queued-message".to_string(),
                crate::agent_messaging::AgentMessageDisposition::Sent,
            ),
            (
                "queued-message".to_string(),
                crate::agent_messaging::AgentMessageDisposition::Sent,
            ),
        ],
    );

    let (backend, mut calls) = fake_dispatcher();
    let service = BridgeQueueService::new(backend, Arc::new(ClientHub::new()));
    let (envelope, recipient, sender) = agent_message_fixture("steering-message");
    let send = tokio::spawn({
        let service = service.clone();
        async move {
            service
                .send_agent_message(&envelope, recipient, sender)
                .await
        }
    });
    let steer = tokio::time::timeout(Duration::from_secs(1), calls.steer.recv())
        .await
        .expect("agent steer timeout")
        .expect("agent steer");
    assert_eq!(steer.thread_id, "thread");
    assert_recorded_agent_message_disposition(
        &calls,
        crate::agent_messaging::AgentMessageDisposition::Queued,
    );
    assert_eq!(
        calls
            .updated_agent_message_dispositions
            .lock()
            .expect("updated agent message dispositions lock")
            .as_slice(),
        [(
            "steering-message".to_string(),
            crate::agent_messaging::AgentMessageDisposition::Steering,
        )],
    );
    steer.response.send(Ok(())).expect("steer response");
    assert_eq!(
        send.await
            .expect("send task")
            .expect("busy steer-capable agent steers"),
        crate::agent_messaging::AgentMessageDisposition::Steering,
    );
    tokio::time::timeout(Duration::from_secs(1), async {
        loop {
            if calls
                .updated_agent_message_dispositions
                .lock()
                .expect("updated agent message dispositions lock")
                .last()
                .is_some_and(|(_, disposition)| {
                    *disposition == crate::agent_messaging::AgentMessageDisposition::Sent
                })
            {
                break;
            }
            tokio::task::yield_now().await;
        }
    })
    .await
    .expect("successful steer settles the durable activity");
    assert_eq!(
        calls
            .updated_agent_message_dispositions
            .lock()
            .expect("updated agent message dispositions lock")
            .as_slice(),
        [
            (
                "steering-message".to_string(),
                crate::agent_messaging::AgentMessageDisposition::Steering,
            ),
            (
                "steering-message".to_string(),
                crate::agent_messaging::AgentMessageDisposition::Sent,
            ),
        ],
    );
    assert!(matches!(
        service
            .submission_results
            .lock()
            .await
            .get("agent-message:steering-message")
            .map(|response| response.disposition.clone()),
        Some(BridgeThreadQueueDisposition::Sent)
    ));
}

#[tokio::test]
async fn run_completion_requeues_pending_agent_steers_with_queued_journal_state() {
    let (service, calls) = service_with_runtime(&[], &[]).await;
    let mut entry = queued("agent-steer");
    entry.agent_message = Some(crate::agent_messaging::AgentMessageOrigin {
        message_id: "agent-steer-message".to_string(),
        direction: crate::agent_messaging::AgentMessageDirection::Received,
        related_thread_id: "parent".to_string(),
        related_title: Some("Parent".to_string()),
        relation: crate::agent_messaging::AgentRelationKind::Parent,
        disposition: crate::agent_messaging::AgentMessageDisposition::Steering,
        body: "Wait for the next turn.".to_string(),
    });
    {
        let mut threads = service.threads.write().await;
        let runtime = threads.get_mut("thread").expect("runtime");
        runtime.pending_steers.push_back(entry);
        runtime.editing_item_id = Some("paused-edit".to_string());
    }

    service
        .handle_canonical_event(finish_event("turn", 7, 43))
        .await;

    let queue = service.read_queue("thread").await;
    assert!(queue.pending_steers.is_empty());
    assert_eq!(queue.items.len(), 1);
    assert_eq!(
        queue.items[0]
            .agent_message
            .as_ref()
            .expect("agent message")
            .disposition,
        crate::agent_messaging::AgentMessageDisposition::Queued,
    );
    tokio::time::timeout(Duration::from_secs(1), async {
        loop {
            if calls
                .updated_agent_message_dispositions
                .lock()
                .expect("updated agent message dispositions lock")
                .as_slice()
                == [(
                    "agent-steer-message".to_string(),
                    crate::agent_messaging::AgentMessageDisposition::Queued,
                )]
            {
                break;
            }
            tokio::task::yield_now().await;
        }
    })
    .await
    .expect("queued disposition is persisted off the event-consumer loop");
}

#[tokio::test]
async fn auto_dispatch_releases_the_actor_before_agent_message_journal_updates() {
    let (backend, mut calls) = fake_dispatcher();
    calls
        .manual_disposition_update
        .store(true, Ordering::SeqCst);
    let service = BridgeQueueService::new(backend, Arc::new(ClientHub::new()));
    let mut entry = queued("agent-dispatch");
    entry.agent_message = Some(crate::agent_messaging::AgentMessageOrigin {
        message_id: "journal-lock-order".to_string(),
        direction: crate::agent_messaging::AgentMessageDirection::Received,
        related_thread_id: "parent".to_string(),
        related_title: Some("Parent".to_string()),
        relation: crate::agent_messaging::AgentRelationKind::Parent,
        disposition: crate::agent_messaging::AgentMessageDisposition::Queued,
        body: "Dispatch without holding the actor.".to_string(),
    });
    service.threads.write().await.insert(
        "thread".to_string(),
        BridgeThreadQueueRuntime {
            items: VecDeque::from([entry]),
            ..BridgeThreadQueueRuntime::default()
        },
    );
    let drain = tokio::spawn({
        let service = service.clone();
        async move { service.drain_thread_queue("thread".to_string()).await }
    });
    let turn_start = calls.turn_start.recv().await.expect("turn start");
    turn_start
        .response
        .send(Ok("agent-turn".to_string()))
        .expect("turn starts");
    let update = calls
        .disposition_update
        .recv()
        .await
        .expect("journal update");
    assert_eq!(update.message_id, "journal-lock-order");
    assert_eq!(
        update.disposition,
        crate::agent_messaging::AgentMessageDisposition::Sent,
    );

    let actor = service.thread_actor("thread").await;
    let actor_guard = tokio::time::timeout(Duration::from_secs(1), actor.lock())
        .await
        .expect("actor is released before the journal update");
    drop(actor_guard);
    update
        .response
        .send(Ok(()))
        .expect("journal update settles");
    drain.await.expect("auto dispatch completes");
}

#[tokio::test]
async fn retirement_started_before_background_dispatch_blocks_queue_and_steer_paths() {
    let (backend, mut calls) = fake_dispatcher();
    let service = BridgeQueueService::new(backend, Arc::new(ClientHub::new()));
    service.threads.write().await.insert(
        "queued".to_string(),
        BridgeThreadQueueRuntime {
            items: VecDeque::from([queued("fenced-queue")]),
            ..BridgeThreadQueueRuntime::default()
        },
    );
    service.threads.write().await.insert(
        "steered".to_string(),
        BridgeThreadQueueRuntime {
            pending_steers: VecDeque::from([queued("fenced-steer")]),
            active_turn_id: Some("turn".to_string()),
            active_run_id: Some("run".to_string()),
            active_prompt_generation: Some(1),
            live_generation_known: true,
            thread_running: true,
            ..BridgeThreadQueueRuntime::default()
        },
    );

    let queue_fence = service
        .begin_retirement_fence(&["queued".to_string()])
        .await
        .unwrap();
    let queue_dispatch = tokio::spawn({
        let service = service.clone();
        async move { service.drain_thread_queue("queued".to_string()).await }
    });
    queue_dispatch.await.expect("fenced queue dispatch exits");
    assert!(calls.turn_start.try_recv().is_err());
    queue_fence.finish().await;

    let steer_fence = service
        .begin_retirement_fence(&["steered".to_string()])
        .await
        .unwrap();
    let steer_dispatch = tokio::spawn({
        let service = service.clone();
        async move { service.drain_pending_steers("steered".to_string()).await }
    });
    steer_dispatch.await.expect("fenced steer dispatch exits");
    assert!(calls.steer.try_recv().is_err());
    steer_fence.finish().await;
}

#[tokio::test]
async fn delayed_run_started_after_successful_deletion_cannot_recreate_queue_runtime_or_actor() {
    let (backend, _) = fake_dispatcher();
    let service = BridgeQueueService::new(backend, Arc::new(ClientHub::new()));
    let thread_id = crate::acp::identity::AgentSessionId::new("agent", "deleted-event")
        .unwrap()
        .encode();
    let release_event = Arc::new(Notify::new());
    let event_waiting = Arc::new(Notify::new());
    let delayed_event = tokio::spawn({
        let service = service.clone();
        let thread_id = thread_id.clone();
        let release_event = release_event.clone();
        let event_waiting = event_waiting.clone();
        async move {
            event_waiting.notify_one();
            release_event.notified().await;
            service
                .handle_canonical_event(CanonicalHubEvent {
                    event_id: 500,
                    foreground_mobile_present: false,
                    event: CanonicalEvent::RunStarted {
                        agent_id: "agent".to_string(),
                        thread_id,
                        run_id: "delayed-run".to_string(),
                        source_turn_id: "delayed-turn".to_string(),
                        generation: 1,
                    },
                })
                .await;
        }
    });
    event_waiting.notified().await;

    let retirement = crate::runtime_backend::ThreadStateRetirement::begin(
        service.clone(),
        crate::scheduled_prompts::ScheduledPromptService::inert_for_test(),
        std::slice::from_ref(&thread_id),
    )
    .await
    .expect("begin authoritative retirement");
    retirement
        .finish_delete(Ok(vec![thread_id.clone()]))
        .await
        .expect("complete deletion");
    release_event.notify_one();
    delayed_event.await.expect("delayed event task");

    assert!(!service.threads.read().await.contains_key(&thread_id));
    assert!(!service.thread_actors.read().await.contains_key(&thread_id));
    assert_eq!(
        service
            .retirement_fence
            .admit(&thread_id)
            .await
            .unwrap_err(),
        "thread is being deleted",
    );
}

#[tokio::test]
async fn retained_queue_task_after_successful_deletion_cannot_recreate_queue_runtime_or_actor() {
    let (backend, mut calls) = fake_dispatcher();
    let service = BridgeQueueService::new(backend, Arc::new(ClientHub::new()));
    let thread_id = crate::acp::identity::AgentSessionId::new("agent", "deleted-queue-task")
        .unwrap()
        .encode();
    service.threads.write().await.insert(
        thread_id.clone(),
        BridgeThreadQueueRuntime {
            items: VecDeque::from([queued("deleted-queue-task")]),
            ..BridgeThreadQueueRuntime::default()
        },
    );
    let release_task = Arc::new(Notify::new());
    let task_waiting = Arc::new(Notify::new());
    let retained_task = tokio::spawn({
        let service = service.clone();
        let thread_id = thread_id.clone();
        let release_task = release_task.clone();
        let task_waiting = task_waiting.clone();
        async move {
            task_waiting.notify_one();
            release_task.notified().await;
            service.drain_thread_queue(thread_id).await;
        }
    });
    task_waiting.notified().await;

    let retirement = crate::runtime_backend::ThreadStateRetirement::begin(
        service.clone(),
        crate::scheduled_prompts::ScheduledPromptService::inert_for_test(),
        std::slice::from_ref(&thread_id),
    )
    .await
    .expect("begin authoritative retirement");
    retirement
        .finish_delete(Ok(vec![thread_id.clone()]))
        .await
        .expect("complete deletion");
    release_task.notify_one();
    retained_task.await.expect("retained queue task");

    assert!(calls.turn_start.try_recv().is_err());
    assert!(!service.threads.read().await.contains_key(&thread_id));
    assert!(!service.thread_actors.read().await.contains_key(&thread_id));
}

#[tokio::test]
async fn failed_deletion_removes_retiring_state_and_allows_canonical_activity_again() {
    let (backend, _) = fake_dispatcher();
    let service = BridgeQueueService::new(backend, Arc::new(ClientHub::new()));
    let thread_id = crate::acp::identity::AgentSessionId::new("agent", "failed-delete")
        .unwrap()
        .encode();
    let retirement = crate::runtime_backend::ThreadStateRetirement::begin(
        service.clone(),
        crate::scheduled_prompts::ScheduledPromptService::inert_for_test(),
        std::slice::from_ref(&thread_id),
    )
    .await
    .expect("begin authoritative retirement");
    assert_eq!(
        retirement
            .finish_delete(Err("delete failed".to_string()))
            .await
            .unwrap_err(),
        "delete failed",
    );

    service
        .handle_canonical_event(CanonicalHubEvent {
            event_id: 501,
            foreground_mobile_present: false,
            event: CanonicalEvent::RunStarted {
                agent_id: "agent".to_string(),
                thread_id: thread_id.clone(),
                run_id: "restored-run".to_string(),
                source_turn_id: "restored-turn".to_string(),
                generation: 1,
            },
        })
        .await;
    let threads = service.threads.read().await;
    let runtime = threads
        .get(&thread_id)
        .expect("failed deletion permits runtime activity again");
    assert_eq!(runtime.active_run_id.as_deref(), Some("restored-run"));
}

#[tokio::test]
async fn queued_dispatch_holds_actor_and_retirement_admission_until_sent_receipt_is_durable() {
    let directory = std::env::current_dir()
        .unwrap()
        .join("target")
        .join(format!("queue-receipt-race-{}", uuid::Uuid::new_v4()));
    std::fs::create_dir_all(&directory).unwrap();
    let receipt_path = directory.join("queue.json");
    let (backend, mut calls) = fake_dispatcher();
    let service = BridgeQueueService::with_submission_store(
        backend,
        Arc::new(ClientHub::new()),
        Some(receipt_path.clone()),
        DurableQueueSubmissions::default(),
    );
    service.threads.write().await.insert(
        "thread".to_string(),
        BridgeThreadQueueRuntime {
            items: VecDeque::from([queued("receipt-race")]),
            ..BridgeThreadQueueRuntime::default()
        },
    );
    let dispatch = tokio::spawn({
        let service = service.clone();
        async move { service.drain_thread_queue("thread".to_string()).await }
    });
    let turn_start = calls.turn_start.recv().await.expect("queued dispatch");

    let persist_reached = Arc::new(Notify::new());
    let release_persist = Arc::new(Notify::new());
    *service
        .submission_persist_barrier
        .lock()
        .unwrap_or_else(|error| error.into_inner()) =
        Some((persist_reached.clone(), release_persist.clone()));
    let retirement_started = Arc::new(Notify::new());
    *service
        .retirement_fence
        .begin_attempted
        .lock()
        .unwrap_or_else(|error| error.into_inner()) = Some(retirement_started.clone());
    let retirement = tokio::spawn({
        let service = service.clone();
        async move {
            service
                .begin_retirement_fence(&["thread".to_string()])
                .await
                .unwrap()
        }
    });
    tokio::time::timeout(Duration::from_secs(1), retirement_started.notified())
        .await
        .expect("retirement waits behind dispatch admission");

    turn_start
        .response
        .send(Ok("delivered-turn".to_string()))
        .unwrap();
    tokio::time::timeout(Duration::from_secs(1), persist_reached.notified())
        .await
        .expect("sent receipt reaches durable persistence");
    let cancellation = tokio::spawn({
        let service = service.clone();
        async move {
            service
                .cancel_submission("thread", "submission-receipt-race")
                .await
        }
    });
    tokio::task::yield_now().await;
    assert!(!cancellation.is_finished());
    assert!(!retirement.is_finished());

    release_persist.notify_one();
    dispatch.await.expect("dispatch settles");
    assert_eq!(
        cancellation.await.unwrap().unwrap(),
        QueueSubmissionCancelOutcome::Sent,
    );
    let fence = retirement.await.expect("retirement acquires after receipt");
    let durable = BridgeQueueService::load_submission_store(&receipt_path)
        .await
        .unwrap();
    assert!(matches!(
        durable
            .results
            .get("submission-receipt-race")
            .map(|receipt| &receipt.disposition),
        Some(BridgeThreadQueueDisposition::Sent)
    ));
    fence.finish().await;
    let _ = std::fs::remove_dir_all(directory);
}

#[tokio::test]
async fn steer_dispatch_holds_retirement_admission_through_sent_receipt_persistence() {
    let (service, mut calls) = service_with_runtime(&["retirement-steer"], &[]).await;
    calls
        .manual_disposition_update
        .store(true, Ordering::SeqCst);
    {
        let mut threads = service.threads.write().await;
        let runtime = threads.get_mut("thread").unwrap();
        let mut entry = runtime.items.pop_front().unwrap();
        entry.agent_message = Some(crate::agent_messaging::AgentMessageOrigin {
            message_id: "retirement-steer-message".to_string(),
            direction: crate::agent_messaging::AgentMessageDirection::Received,
            related_thread_id: "parent".to_string(),
            related_title: Some("Parent".to_string()),
            relation: crate::agent_messaging::AgentRelationKind::Parent,
            disposition: crate::agent_messaging::AgentMessageDisposition::Steering,
            body: "Retirement waits for durable disposition.".to_string(),
        });
        runtime.pending_steers.push_back(entry);
    }
    let dispatch = tokio::spawn({
        let service = service.clone();
        async move { service.drain_pending_steers("thread".to_string()).await }
    });
    let steer = calls.steer.recv().await.expect("steer dispatch");

    let persist_reached = Arc::new(Notify::new());
    let release_persist = Arc::new(Notify::new());
    *service
        .submission_persist_barrier
        .lock()
        .unwrap_or_else(|error| error.into_inner()) =
        Some((persist_reached.clone(), release_persist.clone()));
    let retirement_started = Arc::new(Notify::new());
    *service
        .retirement_fence
        .begin_attempted
        .lock()
        .unwrap_or_else(|error| error.into_inner()) = Some(retirement_started.clone());
    let retirement = tokio::spawn({
        let service = service.clone();
        async move {
            service
                .begin_retirement_fence(&["thread".to_string()])
                .await
                .unwrap()
        }
    });
    tokio::time::timeout(Duration::from_secs(1), retirement_started.notified())
        .await
        .expect("retirement waits behind steer admission");

    steer.response.send(Ok(())).unwrap();
    tokio::time::timeout(Duration::from_secs(1), persist_reached.notified())
        .await
        .expect("steer receipt reaches persistence");
    assert!(!retirement.is_finished());
    release_persist.notify_one();
    let disposition = calls
        .disposition_update
        .recv()
        .await
        .expect("agent-message disposition reaches durable settlement");
    assert_eq!(disposition.message_id, "retirement-steer-message");
    assert_eq!(
        disposition.disposition,
        crate::agent_messaging::AgentMessageDisposition::Sent,
    );
    assert!(
        !retirement.is_finished(),
        "retirement admission remains held through disposition settlement",
    );
    disposition.response.send(Ok(())).unwrap();
    dispatch.await.expect("steer dispatch settles");
    let fence = retirement
        .await
        .expect("retirement acquires after steer receipt");
    assert!(matches!(
        service
            .submission_results
            .lock()
            .await
            .get("submission-retirement-steer")
            .map(|receipt| &receipt.disposition),
        Some(BridgeThreadQueueDisposition::Sent)
    ));
    fence.finish().await;
}

#[tokio::test]
async fn determinate_steer_failure_after_completion_requeues_with_queued_state() {
    let (service, mut calls) = service_with_runtime(&["agent-steer"], &[]).await;
    {
        let mut threads = service.threads.write().await;
        let runtime = threads.get_mut("thread").expect("runtime");
        let mut entry = runtime.items.pop_front().expect("queued steer");
        entry.agent_message = Some(crate::agent_messaging::AgentMessageOrigin {
            message_id: "crossed-boundary".to_string(),
            direction: crate::agent_messaging::AgentMessageDirection::Received,
            related_thread_id: "parent".to_string(),
            related_title: Some("Parent".to_string()),
            relation: crate::agent_messaging::AgentRelationKind::Parent,
            disposition: crate::agent_messaging::AgentMessageDisposition::Steering,
            body: "Retry this after the active turn.".to_string(),
        });
        runtime.pending_steers.push_back(entry);
    }
    service.spawn_steer_dispatch("thread".to_string());
    let steer = calls.steer.recv().await.expect("steer dispatch");

    service
        .handle_canonical_event(finish_event("turn", 7, 44))
        .await;
    service
        .threads
        .write()
        .await
        .get_mut("thread")
        .expect("runtime")
        .editing_item_id = Some("paused-edit".to_string());
    steer
        .response
        .send(Err("active turn already ended".to_string()))
        .expect("steer failure");

    tokio::time::timeout(Duration::from_secs(1), async {
        loop {
            let queue = service.read_queue("thread").await;
            let queued = queue
                .items
                .first()
                .and_then(|item| item.agent_message.as_ref());
            let persisted = calls
                .updated_agent_message_dispositions
                .lock()
                .expect("updated agent message dispositions lock")
                .contains(&(
                    "crossed-boundary".to_string(),
                    crate::agent_messaging::AgentMessageDisposition::Queued,
                ));
            if queued.is_some_and(|message| {
                message.disposition == crate::agent_messaging::AgentMessageDisposition::Queued
            }) && persisted
            {
                break;
            }
            tokio::task::yield_now().await;
        }
    })
    .await
    .expect("determinate failure returns the activity to queued");
}

#[tokio::test]
async fn rejected_agent_message_delivery_removes_its_provisional_journal_entries() {
    let (backend, mut calls) = fake_dispatcher();
    {
        let mut snapshot = backend.snapshot.lock().expect("snapshot lock");
        snapshot.session.active_run_id = None;
        snapshot.session.active_source_turn_id = None;
        snapshot.session.active_generation = None;
    }
    let service = BridgeQueueService::new(backend, Arc::new(ClientHub::new()));
    let (envelope, recipient, sender) = agent_message_fixture("rejected-message");
    let send = tokio::spawn({
        let service = service.clone();
        async move {
            service
                .send_agent_message(&envelope, recipient, sender)
                .await
        }
    });
    calls
        .turn_start
        .recv()
        .await
        .expect("agent turn start")
        .response
        .send(Err("recipient rejected the turn".to_string()))
        .expect("turn response");

    assert_eq!(
        send.await.expect("send task"),
        Err("recipient rejected the turn".to_string()),
    );
    assert!(calls
        .recorded_agent_messages
        .lock()
        .expect("recorded agent messages lock")
        .is_empty());
    assert_eq!(
        calls
            .removed_agent_message_ids
            .lock()
            .expect("removed agent message ids lock")
            .as_slice(),
        ["rejected-message"],
    );
    assert!(calls
        .published_agent_message_ids
        .lock()
        .expect("published agent message ids lock")
        .is_empty());
}

#[tokio::test]
async fn indeterminate_immediate_agent_message_keeps_terminal_journal_evidence() {
    let (backend, mut calls) = fake_dispatcher();
    {
        let mut snapshot = backend.snapshot.lock().expect("snapshot lock");
        snapshot.session.active_run_id = None;
        snapshot.session.active_source_turn_id = None;
        snapshot.session.active_generation = None;
    }
    let service = BridgeQueueService::new(backend, Arc::new(ClientHub::new()));
    let (envelope, recipient, sender) = agent_message_fixture("indeterminate-immediate");
    let send = tokio::spawn({
        let service = service.clone();
        async move {
            service
                .send_agent_message(&envelope, recipient, sender)
                .await
        }
    });
    calls
        .turn_start
        .recv()
        .await
        .expect("agent turn start")
        .response
        .send(Err(format!(
            "{INDETERMINATE_OPERATION_PREFIX}connection closed",
        )))
        .expect("turn response");

    assert!(send
        .await
        .expect("send task")
        .expect_err("indeterminate delivery fails")
        .starts_with(INDETERMINATE_OPERATION_PREFIX));
    assert_eq!(
        calls
            .recorded_agent_messages
            .lock()
            .expect("recorded agent messages lock")
            .len(),
        2,
    );
    assert!(calls
        .removed_agent_message_ids
        .lock()
        .expect("removed agent message ids lock")
        .is_empty());
    assert_eq!(
        calls
            .updated_agent_message_dispositions
            .lock()
            .expect("updated agent message dispositions lock")
            .as_slice(),
        [(
            "indeterminate-immediate".to_string(),
            crate::agent_messaging::AgentMessageDisposition::Cancelled,
        )],
    );
}

#[tokio::test]
async fn indeterminate_agent_message_auto_dispatch_settles_after_dropping_the_item() {
    let (backend, mut calls) = fake_dispatcher();
    backend.supports_steer.store(false, Ordering::SeqCst);
    let service = BridgeQueueService::new(backend, Arc::new(ClientHub::new()));
    let (envelope, recipient, sender) = agent_message_fixture("indeterminate-dispatch");
    assert_eq!(
        service
            .send_agent_message(&envelope, recipient, sender)
            .await
            .expect("busy agent message queues"),
        crate::agent_messaging::AgentMessageDisposition::Queued,
    );
    {
        let mut threads = service.threads.write().await;
        let runtime = threads.get_mut("thread").expect("recipient runtime");
        runtime.thread_running = false;
        runtime.active_turn_id = None;
        runtime.active_run_id = None;
        runtime.active_prompt_generation = None;
    }
    let dispatch = tokio::spawn({
        let service = service.clone();
        async move {
            service.drain_thread_queue("thread".to_string()).await;
        }
    });
    calls
        .turn_start
        .recv()
        .await
        .expect("queued agent message dispatch")
        .response
        .send(Err(format!(
            "{INDETERMINATE_OPERATION_PREFIX}response dropped",
        )))
        .expect("dispatch response");
    dispatch.await.expect("dispatch task");

    assert!(service.read_queue("thread").await.items.is_empty());
    assert_eq!(
        calls
            .updated_agent_message_dispositions
            .lock()
            .expect("updated agent message dispositions lock")
            .as_slice(),
        [(
            "indeterminate-dispatch".to_string(),
            crate::agent_messaging::AgentMessageDisposition::Cancelled,
        )],
    );
}

#[tokio::test]
async fn indeterminate_agent_message_steer_is_not_replayed() {
    let (backend, mut calls) = fake_dispatcher();
    let service = BridgeQueueService::new(backend, Arc::new(ClientHub::new()));
    let (envelope, recipient, sender) = agent_message_fixture("indeterminate-steer");
    assert_eq!(
        service
            .send_agent_message(&envelope, recipient, sender)
            .await
            .expect("busy steer-capable agent begins steering"),
        crate::agent_messaging::AgentMessageDisposition::Steering,
    );
    calls
        .steer
        .recv()
        .await
        .expect("agent steer")
        .response
        .send(Err(format!(
            "{INDETERMINATE_OPERATION_PREFIX}connection closed",
        )))
        .expect("steer response");
    tokio::time::timeout(Duration::from_secs(1), async {
        loop {
            if calls
                .updated_agent_message_dispositions
                .lock()
                .expect("updated agent message dispositions lock")
                .last()
                .is_some_and(|(_, disposition)| {
                    *disposition == crate::agent_messaging::AgentMessageDisposition::Cancelled
                })
            {
                break;
            }
            tokio::task::yield_now().await;
        }
    })
    .await
    .expect("indeterminate steer settles the durable activity");

    let queue = service.read_queue("thread").await;
    assert!(queue.items.is_empty());
    assert!(queue.pending_steers.is_empty());
    assert!(calls.steer.try_recv().is_err());
    assert_eq!(
        calls
            .updated_agent_message_dispositions
            .lock()
            .expect("updated agent message dispositions lock")
            .as_slice(),
        [
            (
                "indeterminate-steer".to_string(),
                crate::agent_messaging::AgentMessageDisposition::Steering,
            ),
            (
                "indeterminate-steer".to_string(),
                crate::agent_messaging::AgentMessageDisposition::Cancelled,
            ),
        ],
    );
}

#[tokio::test]
async fn cancelling_an_agent_message_persists_a_terminal_disposition() {
    let (backend, calls) = fake_dispatcher();
    backend.supports_steer.store(false, Ordering::SeqCst);
    let service = BridgeQueueService::new(backend, Arc::new(ClientHub::new()));
    let (envelope, recipient, sender) = agent_message_fixture("cancelled-message");
    service
        .send_agent_message(&envelope, recipient, sender)
        .await
        .expect("busy agent message queues");
    let item_id = service.read_queue("thread").await.items[0].id.clone();

    service
        .cancel_message(BridgeThreadQueueCancelRequest {
            thread_id: "thread".to_string(),
            item_id,
        })
        .await
        .expect("agent message cancellation succeeds");

    assert_eq!(
        calls
            .updated_agent_message_dispositions
            .lock()
            .expect("updated agent message dispositions lock")
            .as_slice(),
        [(
            "cancelled-message".to_string(),
            crate::agent_messaging::AgentMessageDisposition::Cancelled,
        )],
    );
    assert!(service.read_queue("thread").await.items.is_empty());
}

#[tokio::test]
async fn queue_send_validates_limits_idempotency_and_dispatch_outcomes() {
    let (backend, mut calls) = fake_dispatcher();
    {
        let mut snapshot = backend.snapshot.lock().unwrap();
        snapshot.session.active_run_id = None;
        snapshot.session.active_source_turn_id = None;
        snapshot.session.active_generation = None;
    }
    let service = BridgeQueueService::new(backend, Arc::new(ClientHub::new()));
    for (thread_id, submission_id, content, expected) in [
        (" ", "submission", "content", "threadId"),
        ("thread", "submission", " ", "content"),
        ("thread", " ", "content", "submissionId"),
    ] {
        let error = service
            .send_message(send_request(thread_id, submission_id, content))
            .await
            .expect_err("invalid request");
        assert!(error.contains(expected));
    }
    let error = service
        .send_message(send_request(
            "thread",
            "large-content",
            &"x".repeat(QUEUE_MAX_CONTENT_BYTES + 1),
        ))
        .await
        .expect_err("content limit");
    assert!(error.contains("queue content exceeds"));
    let mut oversized = send_request("thread", "large-item", "content");
    oversized.turn_start = json!({"payload": "x".repeat(QUEUE_MAX_ITEM_BYTES)});
    assert!(service
        .send_message(oversized)
        .await
        .expect_err("item limit")
        .contains("queue item exceeds"));

    let sent = tokio::spawn({
        let service = service.clone();
        async move {
            service
                .send_message(send_request("thread", "sent", "first"))
                .await
        }
    });
    let call = calls.turn_start.recv().await.expect("initial turn start");
    call.response
        .send(Ok("turn-1".to_string()))
        .expect("turn response");
    let sent = sent.await.expect("send task").expect("send succeeds");
    assert!(matches!(
        sent.disposition,
        BridgeThreadQueueDisposition::Sent
    ));
    assert_eq!(sent.turn_id.as_deref(), Some("turn-1"));
    let duplicate = service
        .send_message(send_request("thread", "sent", "ignored"))
        .await
        .expect("idempotent result");
    assert_eq!(duplicate.turn_id.as_deref(), Some("turn-1"));
    assert!(service
        .send_message(send_request("other-thread", "sent", "conflict"))
        .await
        .expect_err("submission conflict")
        .contains("another thread"));

    let queued = service
        .send_message(send_request("thread", "queued", "second"))
        .await
        .expect("busy thread queues");
    assert!(matches!(
        queued.disposition,
        BridgeThreadQueueDisposition::Queued
    ));
    let queued_item_id = queued.queue.items[0].id.clone();
    service
        .cancel_message(BridgeThreadQueueCancelRequest {
            thread_id: "thread".to_string(),
            item_id: queued_item_id,
        })
        .await
        .expect("queued item cancels");
    let retried_queue = service
        .send_message(send_request("thread", "queued", "replacement"))
        .await
        .expect("cancelled submission id can be reused");
    assert!(matches!(
        retried_queue.disposition,
        BridgeThreadQueueDisposition::Queued
    ));
    assert_eq!(retried_queue.queue.items.len(), 1);
    assert_eq!(retried_queue.queue.items[0].content, "replacement");

    let (backend, mut calls) = fake_dispatcher();
    {
        let mut snapshot = backend.snapshot.lock().unwrap();
        snapshot.session.active_run_id = None;
        snapshot.session.active_source_turn_id = None;
        snapshot.session.active_generation = None;
    }
    let failed_service = BridgeQueueService::new(backend, Arc::new(ClientHub::new()));
    let failed = tokio::spawn({
        let service = failed_service.clone();
        async move {
            service
                .send_message(send_request("failure", "failed", "content"))
                .await
        }
    });
    calls
        .turn_start
        .recv()
        .await
        .expect("failed turn call")
        .response
        .send(Err("dispatch failed".to_string()))
        .expect("failure response");
    assert_eq!(
        failed
            .await
            .expect("failed task")
            .expect_err("dispatch fails"),
        "dispatch failed",
    );
    assert!(
        !failed_service
            .threads
            .read()
            .await
            .get("failure")
            .unwrap()
            .turn_start_in_flight,
    );
    assert!(!failed_service
        .submission_pending
        .lock()
        .await
        .contains_key("failed"));
    let retried = tokio::spawn({
        let service = failed_service.clone();
        async move {
            service
                .send_message(send_request("failure", "failed", "retry"))
                .await
        }
    });
    calls
        .turn_start
        .recv()
        .await
        .expect("retried turn call")
        .response
        .send(Ok("turn-retry".to_string()))
        .expect("retry response");
    assert_eq!(
        retried
            .await
            .expect("retry task")
            .expect("same submission retries after definitive failure")
            .turn_id
            .as_deref(),
        Some("turn-retry"),
    );
}

#[tokio::test]
async fn queue_enforces_thread_item_and_byte_limits_and_submission_eviction() {
    let (service, _) = service_with_runtime(&[], &[]).await;
    {
        let mut threads = service.threads.write().await;
        let runtime = threads.get_mut("thread").unwrap();
        runtime.items = (0..QUEUE_MAX_ITEMS_PER_THREAD)
            .map(|index| queued(&format!("item-{index}")))
            .collect();
    }
    assert!(service
        .send_message(send_request("thread", "item-limit", "content"))
        .await
        .expect_err("item limit")
        .contains("queue limit"));

    {
        let mut threads = service.threads.write().await;
        let runtime = threads.get_mut("thread").unwrap();
        runtime.items.clear();
        runtime.items.push_back(BridgeQueuedMessageEntry {
            id: "large".to_string(),
            submission_id: "submission-large".to_string(),
            created_at: "now".to_string(),
            content: "x".repeat(QUEUE_MAX_BYTES_PER_THREAD),
            turn_start: json!({}),
            agent_message: None,
        });
    }
    assert!(service
        .send_message(send_request("thread", "byte-limit", "content"))
        .await
        .expect_err("byte limit")
        .contains("resource_limit"));

    for index in 0..=SUBMISSION_DEDUPE_LIMIT {
        service
            .remember_submission_result(BridgeThreadQueueSendResponse {
                submission_id: format!("submission-{index}"),
                disposition: BridgeThreadQueueDisposition::Queued,
                queue: BridgeQueueService::snapshot_for_thread("thread", None),
                turn_id: None,
            })
            .await
            .unwrap();
    }
    let results = service.submission_results.lock().await;
    assert_eq!(results.len(), SUBMISSION_DEDUPE_LIMIT);
    assert!(!results.contains_key("submission-0"));
}

#[tokio::test]
async fn queue_hydration_reconcile_and_action_guards_cover_failures() {
    let (backend, _) = fake_dispatcher();
    *backend.snapshot_error.lock().unwrap() = Some("snapshot unavailable".to_string());
    let service = BridgeQueueService::new(backend.clone(), Arc::new(ClientHub::new()));
    assert_eq!(
        service.ensure_thread_runtime(" ").await,
        Err("threadId must not be empty".to_string()),
    );
    assert_eq!(
        service.ensure_thread_runtime("thread").await,
        Err("snapshot unavailable".to_string()),
    );

    *backend.snapshot_error.lock().unwrap() = None;
    service.ensure_thread_runtime("thread").await.unwrap();
    service.ensure_thread_runtime("thread").await.unwrap();
    *backend.snapshot_error.lock().unwrap() = Some("reconcile failed".to_string());
    service.reconcile_all_threads().await;
    {
        let threads = service.threads.read().await;
        let runtime = threads.get("thread").unwrap();
        assert!(runtime.thread_running);
        assert!(!runtime.live_generation_known);
        assert_eq!(runtime.last_error.as_ref().unwrap().operation, "reconcile");
    }

    backend.supports_steer.store(false, Ordering::SeqCst);
    assert!(service
        .steer_message(BridgeThreadQueueSteerRequest {
            thread_id: "thread".to_string(),
            item_id: "item".to_string(),
        })
        .await
        .expect_err("unsupported steer")
        .contains("not negotiated"));
    backend.supports_steer.store(true, Ordering::SeqCst);
    *backend.supports_steer_error.lock().unwrap() = Some("capability failed".to_string());
    assert_eq!(
        service
            .steer_message(BridgeThreadQueueSteerRequest {
                thread_id: "thread".to_string(),
                item_id: "item".to_string(),
            })
            .await
            .expect_err("capability read fails"),
        "capability failed",
    );

    for request in [
        BridgeThreadQueueCancelRequest {
            thread_id: " ".to_string(),
            item_id: "item".to_string(),
        },
        BridgeThreadQueueCancelRequest {
            thread_id: "thread".to_string(),
            item_id: " ".to_string(),
        },
    ] {
        assert!(service.cancel_message(request).await.is_err());
    }
    assert!(service
        .cancel_message(BridgeThreadQueueCancelRequest {
            thread_id: "thread".to_string(),
            item_id: "missing".to_string(),
        })
        .await
        .expect_err("missing item")
        .contains("not found"));
    let actors_before = service.thread_actors.read().await.len();
    let threads_before = service.threads.read().await.len();
    assert!(service
        .cancel_message(BridgeThreadQueueCancelRequest {
            thread_id: "x".repeat(QUEUE_IDENTIFIER_MAX_BYTES + 1),
            item_id: "missing".to_string(),
        })
        .await
        .expect_err("oversized thread id")
        .contains("at most"));
    assert!(service
        .cancel_message(BridgeThreadQueueCancelRequest {
            thread_id: "unknown-thread".to_string(),
            item_id: "missing".to_string(),
        })
        .await
        .expect_err("unknown thread")
        .contains("not found"));
    assert_eq!(service.thread_actors.read().await.len(), actors_before);
    assert_eq!(service.threads.read().await.len(), threads_before);

    assert!(service
        .steer_message(BridgeThreadQueueSteerRequest {
            thread_id: " ".to_string(),
            item_id: "item".to_string(),
        })
        .await
        .is_err());
    assert!(service
        .steer_message(BridgeThreadQueueSteerRequest {
            thread_id: "thread".to_string(),
            item_id: " ".to_string(),
        })
        .await
        .is_err());
}

#[tokio::test]
async fn queue_canonical_interactions_update_runtime() {
    let (service, _) = service_with_runtime(&["item"], &[]).await;
    for event in [
        CanonicalEvent::PermissionRequested {
            approval: PendingApproval {
                request_id: "permission".to_string(),
                agent_id: "agent".to_string(),
                kind: "fileChange".to_string(),
                thread_id: "thread".to_string(),
                turn_id: "turn".to_string(),
                item_id: "tool".to_string(),
                title: "Permission".to_string(),
                message: "Permission".to_string(),
                requested_at: "2026-07-20T00:00:00Z".to_string(),
                reason: None,
                command: None,
                cwd: None,
                grant_root: None,
                proposed_execpolicy_amendment: None,
                options: vec![],
            },
        },
        CanonicalEvent::ElicitationRequested {
            request: PendingUserInputRequest {
                request_id: "elicitation".to_string(),
                agent_id: Some("agent".to_string()),
                thread_id: "thread".to_string(),
                turn_id: "turn".to_string(),
                item_id: "elicitation".to_string(),
                message: "Input".to_string(),
                requested_at: "2026-07-20T00:00:01Z".to_string(),
                questions: vec![],
            },
        },
    ] {
        service
            .handle_canonical_event(CanonicalHubEvent {
                event_id: 20,
                foreground_mobile_present: false,
                event,
            })
            .await;
    }
    {
        let threads = service.threads.read().await;
        let runtime = threads.get("thread").unwrap();
        assert!(runtime.pending_approval_ids.contains("permission"));
        assert!(runtime.pending_user_input_ids.contains("elicitation"));
    }
    for event in [
        CanonicalEvent::PermissionResolved {
            agent_id: "agent".to_string(),
            thread_id: "thread".to_string(),
            request_id: "permission".to_string(),
            outcome: "rejected".to_string(),
        },
        CanonicalEvent::ElicitationResolved {
            agent_id: "agent".to_string(),
            thread_id: "thread".to_string(),
            request_id: "elicitation".to_string(),
            action: "cancelled".to_string(),
        },
    ] {
        service
            .handle_canonical_event(CanonicalHubEvent {
                event_id: 21,
                foreground_mobile_present: false,
                event,
            })
            .await;
    }
    service
        .handle_canonical_event(CanonicalHubEvent {
            event_id: 22,
            foreground_mobile_present: false,
            event: CanonicalEvent::Ignored {
                agent_id: "agent".to_string(),
                thread_id: None,
                kind: "global".to_string(),
            },
        })
        .await;
}

#[tokio::test]
async fn saturated_hub_delivers_resolution_then_terminal_and_queue_converges() {
    let hub = Arc::new(ClientHub::new());
    let mut observer = hub.subscribe_canonical_events();
    let (backend, _) = fake_dispatcher();
    let service = BridgeQueueService::new(backend, hub.clone());
    {
        let mut runtime = active_runtime(&[], &[]);
        runtime
            .pending_approval_ids
            .insert("permission".to_string());
        service
            .threads
            .write()
            .await
            .insert("thread".to_string(), runtime);
    }
    for index in 0..INTERNAL_NOTIFICATION_CHANNEL_CAPACITY {
        hub.broadcast_canonical_event(&CanonicalEvent::Ignored {
            agent_id: "agent".to_string(),
            thread_id: Some("thread".to_string()),
            kind: format!("filler-{index}"),
        })
        .await;
    }
    let producer = {
        let hub = hub.clone();
        tokio::spawn(async move {
            hub.broadcast_canonical_event(&CanonicalEvent::PermissionResolved {
                agent_id: "agent".to_string(),
                thread_id: "thread".to_string(),
                request_id: "permission".to_string(),
                outcome: "cancelled".to_string(),
            })
            .await;
            hub.broadcast_canonical_event(&CanonicalEvent::RunFinished {
                agent_id: "agent".to_string(),
                thread_id: "thread".to_string(),
                run_id: "run".to_string(),
                source_turn_id: "turn".to_string(),
                generation: 7,
                stop_reason: StopReason::EndTurn,
            })
            .await;
        })
    };
    tokio::task::yield_now().await;
    assert!(!producer.is_finished());
    for _ in 0..INTERNAL_NOTIFICATION_CHANNEL_CAPACITY {
        observer.recv().await.expect("filler event");
    }
    producer.await.expect("canonical producer");
    let resolved = observer.recv().await.expect("resolution event");
    let finished = observer.recv().await.expect("terminal event");
    assert!(resolved.event_id < finished.event_id);
    assert!(matches!(
        resolved.event,
        CanonicalEvent::PermissionResolved { .. }
    ));
    assert!(matches!(finished.event, CanonicalEvent::RunFinished { .. }));

    loop {
        let queue = service.read_queue("thread").await;
        if !queue.waiting_for_tool_calls && queue.pending_steer_count == 0 {
            let threads = service.threads.read().await;
            let runtime = threads.get("thread").expect("tracked runtime");
            if runtime.pending_approval_ids.is_empty() && !runtime.thread_running {
                break;
            }
        }
        tokio::task::yield_now().await;
    }
}

#[tokio::test]
async fn queue_auto_dispatch_records_continued_and_final_dispositions() {
    let (service, mut calls) = service_with_runtime(&[], &[]).await;
    {
        let mut threads = service.threads.write().await;
        let runtime = threads.get_mut("thread").unwrap();
        runtime.thread_running = false;
        runtime.live_generation_known = false;
        runtime.items.push_back(queued("success"));
        runtime.pending_completion_event_ids.push(30);
    }
    let dispatch = tokio::spawn({
        let service = service.clone();
        async move { service.drain_thread_queue("thread".to_string()).await }
    });
    calls
        .turn_start
        .recv()
        .await
        .expect("continued dispatch")
        .response
        .send(Ok("next".to_string()))
        .unwrap();
    dispatch.await.unwrap();
    assert_eq!(
        service.wait_for_completion_disposition(30).await,
        Some(QueueCompletionDisposition::Continued),
    );
    let result = service.submission_results.lock().await["submission-success"].clone();
    assert!(matches!(
        result.disposition,
        BridgeThreadQueueDisposition::Sent
    ));
    assert_eq!(result.turn_id.as_deref(), Some("next"));

    {
        let mut threads = service.threads.write().await;
        let runtime = threads.get_mut("thread").unwrap();
        runtime.thread_running = false;
        runtime.items.push_back(queued("failure"));
        runtime.pending_completion_event_ids.push(31);
    }
    let dispatch = tokio::spawn({
        let service = service.clone();
        async move { service.drain_thread_queue("thread".to_string()).await }
    });
    calls
        .turn_start
        .recv()
        .await
        .expect("final dispatch")
        .response
        .send(Err("failed".to_string()))
        .unwrap();
    dispatch.await.unwrap();
    assert_eq!(
        service.wait_for_completion_disposition(31).await,
        Some(QueueCompletionDisposition::Final),
    );
    assert_eq!(
        service
            .read_queue("thread")
            .await
            .last_error
            .unwrap()
            .operation,
        "dispatch",
    );

    service
        .record_completion_disposition(32, QueueCompletionDisposition::Final)
        .await;
    assert_eq!(
        service.wait_for_completion_disposition(32).await,
        Some(QueueCompletionDisposition::Final),
    );

    {
        let mut threads = service.threads.write().await;
        let runtime = threads.get_mut("thread").unwrap();
        runtime.thread_running = false;
        runtime.items.clear();
        runtime.pending_completion_event_ids.push(33);
    }
    service.drain_thread_queue("thread".to_string()).await;
    assert_eq!(
        service.wait_for_completion_disposition(33).await,
        Some(QueueCompletionDisposition::Final),
    );
    assert_eq!(service.wait_for_completion_disposition(999).await, None);
    service.drain_thread_queue("missing".to_string()).await;
}

#[tokio::test]
async fn queued_message_edit_pauses_completion_and_preserves_turn_metadata() {
    let (service, mut calls) = service_with_runtime(&["item"], &[]).await;
    let started = service
        .start_message_edit(BridgeThreadQueueEditRequest {
            thread_id: "thread".to_string(),
            item_id: "item".to_string(),
        })
        .await
        .expect("edit starts");
    assert_eq!(started.queue.editing_item_id.as_deref(), Some("item"));

    service
        .handle_canonical_event(finish_event("turn", 7, 40))
        .await;
    assert!(
        tokio::time::timeout(Duration::from_millis(20), calls.turn_start.recv())
            .await
            .is_err(),
    );
    assert_eq!(
        service
            .read_queue("thread")
            .await
            .editing_item_id
            .as_deref(),
        Some("item"),
    );

    let committed = service
        .commit_message_edit(BridgeThreadQueueEditCommitRequest {
            thread_id: "thread".to_string(),
            item_id: "item".to_string(),
            content: "edited content".to_string(),
        })
        .await
        .expect("edit commits");
    assert!(committed.queue.editing_item_id.is_none());
    assert_eq!(committed.queue.items[0].content, "edited content");

    let turn_start = calls.turn_start.recv().await.expect("edited queue resumes");
    assert_eq!(turn_start.turn_start["input"][0]["text"], "edited content");
    assert_eq!(turn_start.turn_start["input"][1]["type"], "mention");
    assert_eq!(turn_start.turn_start["input"][1]["path"], "/repo/source.rs");
    assert_eq!(turn_start.turn_start["input"][2]["type"], "localImage");
    turn_start
        .response
        .send(Ok("edited-turn".to_string()))
        .expect("turn starts");
    assert_eq!(
        service.wait_for_completion_disposition(40).await,
        Some(QueueCompletionDisposition::Final),
    );
}

#[tokio::test]
async fn canceling_queued_message_edit_resumes_original_content() {
    let (service, mut calls) = service_with_runtime(&["item"], &[]).await;
    service
        .start_message_edit(BridgeThreadQueueEditRequest {
            thread_id: "thread".to_string(),
            item_id: "item".to_string(),
        })
        .await
        .expect("edit starts");
    service
        .handle_canonical_event(finish_event("turn", 7, 41))
        .await;
    assert!(
        tokio::time::timeout(Duration::from_millis(20), calls.turn_start.recv())
            .await
            .is_err(),
    );

    service
        .cancel_message_edit(BridgeThreadQueueEditRequest {
            thread_id: "thread".to_string(),
            item_id: "item".to_string(),
        })
        .await
        .expect("edit cancels");
    let turn_start = calls
        .turn_start
        .recv()
        .await
        .expect("original queue resumes");
    assert_eq!(turn_start.turn_start["input"][0]["text"], "text-item");
    turn_start
        .response
        .send(Ok("original-turn".to_string()))
        .expect("turn starts");
}

#[tokio::test]
async fn queued_message_edit_rejects_dispatch_and_steer_races() {
    let (service, mut calls) = service_with_runtime(&["item"], &[]).await;
    service
        .handle_canonical_event(finish_event("turn", 7, 42))
        .await;
    let turn_start = calls
        .turn_start
        .recv()
        .await
        .expect("queue dispatch starts first");
    let edit = tokio::spawn({
        let service = service.clone();
        async move {
            service
                .start_message_edit(BridgeThreadQueueEditRequest {
                    thread_id: "thread".to_string(),
                    item_id: "item".to_string(),
                })
                .await
        }
    });
    tokio::task::yield_now().await;
    assert!(!edit.is_finished());
    turn_start
        .response
        .send(Ok("dispatched-turn".to_string()))
        .expect("turn starts");
    assert!(edit.await.expect("edit task completes").is_err());

    let (service, _) = service_with_runtime(&["item"], &[]).await;
    {
        let mut threads = service.threads.write().await;
        threads
            .get_mut("thread")
            .expect("runtime")
            .pending_steers
            .push_back(queued("steer"));
    }
    assert!(service
        .start_message_edit(BridgeThreadQueueEditRequest {
            thread_id: "thread".to_string(),
            item_id: "item".to_string(),
        })
        .await
        .is_err());
}

#[tokio::test]
async fn queued_message_edit_rejects_remaining_busy_and_non_front_states() {
    let edit_request = || BridgeThreadQueueEditRequest {
        thread_id: "thread".to_string(),
        item_id: "item".to_string(),
    };

    let (service, _) = service_with_runtime(&["item"], &[]).await;
    service
        .threads
        .write()
        .await
        .get_mut("thread")
        .unwrap()
        .turn_start_in_flight = true;
    assert!(service
        .start_message_edit(edit_request())
        .await
        .expect_err("an in-flight turn start blocks editing")
        .contains("busy"));

    let (service, _) = service_with_runtime(&["item"], &[]).await;
    service
        .threads
        .write()
        .await
        .get_mut("thread")
        .unwrap()
        .action_in_flight_item_id = Some("item".to_string());
    assert!(service
        .start_message_edit(edit_request())
        .await
        .expect_err("an in-flight queue action blocks editing")
        .contains("busy"));

    let (service, _) = service_with_runtime(&["item"], &[]).await;
    let (_, agent_message, _) = agent_message_fixture("readonly");
    service
        .threads
        .write()
        .await
        .get_mut("thread")
        .unwrap()
        .items
        .front_mut()
        .unwrap()
        .agent_message = Some(agent_message);
    assert!(service
        .start_message_edit(edit_request())
        .await
        .expect_err("agent messages are read-only")
        .contains("read-only"));

    let (service, _) = service_with_runtime(&["item"], &[]).await;
    service
        .threads
        .write()
        .await
        .get_mut("thread")
        .unwrap()
        .steer_prepare_in_flight = true;
    assert!(service
        .start_message_edit(edit_request())
        .await
        .expect_err("steer preparation blocks editing")
        .contains("steering"));

    let (service, _) = service_with_runtime(&["item"], &[]).await;
    service
        .threads
        .write()
        .await
        .get_mut("thread")
        .unwrap()
        .steer_dispatch_in_flight = Some(PendingSteerDispatch {
        entry: queued("steer"),
        expected_turn_id: "turn".to_string(),
        expected_run_id: "run".to_string(),
        prompt_generation: 7,
        crossed_completion_boundary: false,
    });
    assert!(service
        .start_message_edit(edit_request())
        .await
        .expect_err("steer dispatch blocks editing")
        .contains("steering"));

    let (service, _) = service_with_runtime(&["other", "item"], &[]).await;
    let other_edit = service
        .start_message_edit(BridgeThreadQueueEditRequest {
            thread_id: "thread".to_string(),
            item_id: "other".to_string(),
        })
        .await
        .expect("the first queue item starts editing");
    assert_eq!(other_edit.queue.editing_item_id.as_deref(), Some("other"));
    assert!(service
        .start_message_edit(edit_request())
        .await
        .expect_err("another item is being edited")
        .contains("another queued message"));
    assert_eq!(
        service
            .read_queue("thread")
            .await
            .editing_item_id
            .as_deref(),
        Some("other"),
    );

    let (service, _) = service_with_runtime(&["first", "item"], &[]).await;
    assert!(service
        .start_message_edit(edit_request())
        .await
        .expect_err("only the next queued message can be edited")
        .contains("only the next"));

    let (service, _) = service_with_runtime(&["item"], &[]).await;
    {
        let mut threads = service.threads.write().await;
        let runtime = threads.get_mut("thread").unwrap();
        runtime.editing_item_id = Some("item".to_string());
        runtime.last_error = Some(BridgeThreadQueueError {
            message: "preserved while editing".to_string(),
            operation: "dispatch".to_string(),
            at: "before edit".to_string(),
            item_id: Some("item".to_string()),
        });
    }
    let resumed = service
        .start_message_edit(edit_request())
        .await
        .expect("the same item can resume editing");
    assert_eq!(resumed.queue.editing_item_id.as_deref(), Some("item"));
    assert_eq!(
        resumed
            .queue
            .last_error
            .as_ref()
            .map(|error| error.message.as_str()),
        Some("preserved while editing"),
    );
}

#[tokio::test]
async fn queued_message_edit_enforces_thread_byte_budget() {
    let (service, _) = service_with_runtime(&["item", "other"], &[]).await;
    {
        let mut threads = service.threads.write().await;
        threads
            .get_mut("thread")
            .expect("runtime")
            .items
            .get_mut(1)
            .expect("other item")
            .content = "x".repeat(QUEUE_MAX_BYTES_PER_THREAD - (32 * 1024));
    }
    service
        .start_message_edit(BridgeThreadQueueEditRequest {
            thread_id: "thread".to_string(),
            item_id: "item".to_string(),
        })
        .await
        .expect("edit starts");
    let error = service
        .commit_message_edit(BridgeThreadQueueEditCommitRequest {
            thread_id: "thread".to_string(),
            item_id: "item".to_string(),
            content: "y".repeat(QUEUE_MAX_CONTENT_BYTES),
        })
        .await
        .expect_err("thread byte budget rejects edit");
    assert!(error.contains("resource_limit:queue_thread_bytes"));
    assert_eq!(
        service
            .read_queue("thread")
            .await
            .editing_item_id
            .as_deref(),
        Some("item"),
    );
}

#[tokio::test]
async fn queued_message_edit_rejects_invalid_content_and_turn_shapes() {
    let (service, _) = service_with_runtime(&["item"], &[]).await;
    let edit_request = || BridgeThreadQueueEditRequest {
        thread_id: "thread".to_string(),
        item_id: "item".to_string(),
    };
    let commit_request = |content: String| BridgeThreadQueueEditCommitRequest {
        thread_id: "thread".to_string(),
        item_id: "item".to_string(),
        content,
    };

    assert!(service
        .commit_message_edit(commit_request(" \n ".to_string()))
        .await
        .expect_err("empty edited content is rejected")
        .contains("must not be empty"));
    assert!(service
        .commit_message_edit(commit_request("x".repeat(QUEUE_MAX_CONTENT_BYTES + 1)))
        .await
        .expect_err("oversized edited content is rejected")
        .contains("exceeds"));
    assert!(service
        .commit_message_edit(commit_request("valid".to_string()))
        .await
        .expect_err("an edit must be started before committing")
        .contains("not being edited"));
    assert!(service
        .cancel_message_edit(edit_request())
        .await
        .expect_err("an edit must be started before cancelling")
        .contains("not being edited"));

    service
        .start_message_edit(edit_request())
        .await
        .expect("edit starts");
    for (turn_start, expected_error) in [
        (json!({"payload": "missing input"}), "input is unavailable"),
        (json!({"input": []}), "text input is unavailable"),
    ] {
        service
            .threads
            .write()
            .await
            .get_mut("thread")
            .unwrap()
            .items
            .front_mut()
            .unwrap()
            .turn_start = turn_start;
        assert!(service
            .commit_message_edit(commit_request("valid".to_string()))
            .await
            .expect_err("malformed turnStart is rejected")
            .contains(expected_error));
    }

    let original_content = "content-item";
    let replacement = "y".repeat(QUEUE_MAX_CONTENT_BYTES - 1);
    let empty_turn_start = json!({
        "input": [{"type": "text", "text": "old"}],
        "payload": "",
    });
    let empty_turn_start_bytes = serde_json::to_vec(&empty_turn_start)
        .expect("empty turnStart serializes")
        .len();
    let target_turn_start_bytes = QUEUE_MAX_ITEM_BYTES
        .saturating_sub(replacement.len())
        .saturating_sub(16);
    let payload_len = target_turn_start_bytes.saturating_sub(empty_turn_start_bytes);
    let turn_start = json!({
        "input": [{"type": "text", "text": "old"}],
        "payload": "x".repeat(payload_len),
    });
    let encoded_turn_start_bytes = serde_json::to_vec(&turn_start)
        .expect("turnStart serializes")
        .len();
    assert!(encoded_turn_start_bytes + original_content.len() <= QUEUE_MAX_ITEM_BYTES);
    assert!(replacement.len() < QUEUE_MAX_CONTENT_BYTES);
    assert!(encoded_turn_start_bytes + replacement.len() < QUEUE_MAX_ITEM_BYTES);
    let mut updated_turn_start = turn_start.clone();
    replace_turn_start_text(&mut updated_turn_start, replacement.as_str())
        .expect("valid turnStart accepts replacement text");
    let updated_turn_start_bytes = serde_json::to_vec(&updated_turn_start)
        .expect("updated turnStart serializes")
        .len();
    assert!(updated_turn_start_bytes + replacement.len() > QUEUE_MAX_ITEM_BYTES);

    service
        .threads
        .write()
        .await
        .get_mut("thread")
        .unwrap()
        .items
        .front_mut()
        .unwrap()
        .turn_start = turn_start;
    assert!(service
        .commit_message_edit(commit_request(replacement))
        .await
        .expect_err("oversized encoded queue item is rejected")
        .contains("queue item exceeds"));
    let queue = service.read_queue("thread").await;
    assert_eq!(queue.editing_item_id.as_deref(), Some("item"));
    assert_eq!(queue.items[0].content, "content-item");
}

#[tokio::test]
async fn queue_edit_actions_reject_missing_thread_state() {
    let (backend, _) = fake_dispatcher();
    let service = BridgeQueueService::new(backend, Arc::new(ClientHub::new()));

    assert_eq!(
        service
            .start_message_edit(BridgeThreadQueueEditRequest {
                thread_id: "missing".to_string(),
                item_id: "item".to_string(),
            })
            .await
            .expect_err("edit requires existing queue state"),
        "queue state unavailable",
    );
    assert_eq!(
        service
            .commit_message_edit(BridgeThreadQueueEditCommitRequest {
                thread_id: "missing".to_string(),
                item_id: "item".to_string(),
                content: "replacement".to_string(),
            })
            .await
            .expect_err("edit commit requires existing queue state"),
        "queue state unavailable",
    );
}

#[tokio::test]
async fn canceling_edited_item_resolves_a_previously_parked_completion() {
    let (service, _) = service_with_runtime(&["item"], &[]).await;
    {
        let mut threads = service.threads.write().await;
        let runtime = threads.get_mut("thread").expect("runtime");
        runtime.thread_running = false;
        runtime.active_turn_id = None;
        runtime.active_run_id = None;
        runtime.active_prompt_generation = None;
        runtime.live_generation_known = false;
        runtime.editing_item_id = Some("item".to_string());
        runtime.pending_completion_event_ids.push(43);
    }

    service
        .cancel_message(BridgeThreadQueueCancelRequest {
            thread_id: "thread".to_string(),
            item_id: "item".to_string(),
        })
        .await
        .expect("edited item cancels");
    assert_eq!(
        service.wait_for_completion_disposition(43).await,
        Some(QueueCompletionDisposition::Final),
    );
}

#[tokio::test]
async fn queue_completion_waits_for_in_flight_turn_start_continuation() {
    let (service, _) = service_with_runtime(&[], &[]).await;
    {
        let mut threads = service.threads.write().await;
        let runtime = threads.get_mut("thread").unwrap();
        runtime.turn_start_in_flight = true;
        runtime.items.clear();
    }

    let completion_event = CanonicalHubEvent {
        event_id: 34,
        foreground_mobile_present: false,
        event: CanonicalEvent::RunFinished {
            agent_id: "agent".to_string(),
            thread_id: "thread".to_string(),
            run_id: "run".to_string(),
            source_turn_id: "turn".to_string(),
            generation: 7,
            stop_reason: StopReason::EndTurn,
        },
    };
    service.handle_canonical_event(completion_event).await;

    assert!(!service
        .completion_dispositions
        .lock()
        .await
        .contains_key(&34));
    {
        let threads = service.threads.read().await;
        let runtime = threads.get("thread").expect("runtime remains");
        assert!(runtime.turn_start_in_flight);
        assert_eq!(runtime.pending_completion_event_ids, vec![34]);
        assert_eq!(runtime.active_turn_id.as_deref(), Some("turn"));
        assert_eq!(runtime.active_run_id.as_deref(), Some("run"));
        assert_eq!(runtime.active_prompt_generation, Some(7));
    }

    service
        .record_completion_disposition(34, QueueCompletionDisposition::Continued)
        .await;
    assert_eq!(
        service.wait_for_completion_disposition(34).await,
        Some(QueueCompletionDisposition::Continued),
    );
}

#[tokio::test]
async fn queue_reconcile_resumes_pending_steer_and_malformed_prompt_restores_it() {
    let (backend, mut calls) = fake_dispatcher();
    let service = BridgeQueueService::new(backend, Arc::new(ClientHub::new()));
    let mut runtime = active_runtime(&[], &[]);
    runtime.pending_steers.push_back(queued("reconciled"));
    service
        .threads
        .write()
        .await
        .insert("thread".to_string(), runtime);
    service.reconcile_all_threads().await;
    let steer = calls.steer.recv().await.expect("reconcile resumes steer");
    assert_eq!(steer.prompt_generation, 7);
    steer.response.send(Ok(())).unwrap();

    let mut runtime = active_runtime(&[], &[]);
    runtime.pending_steers.push_back(BridgeQueuedMessageEntry {
        id: "malformed".to_string(),
        submission_id: "submission-malformed".to_string(),
        created_at: "now".to_string(),
        content: "malformed".to_string(),
        turn_start: json!({"input": []}),
        agent_message: None,
    });
    service
        .threads
        .write()
        .await
        .insert("malformed-thread".to_string(), runtime);
    service
        .drain_pending_steers("malformed-thread".to_string())
        .await;
    let snapshot = service.read_queue("malformed-thread").await;
    assert_eq!(snapshot.pending_steer_count, 1);
    assert_eq!(snapshot.pending_steers[0].id, "malformed");
    assert_eq!(snapshot.last_error.unwrap().operation, "steer");
    assert!(calls.steer.try_recv().is_err());
}

#[tokio::test]
async fn queue_action_guards_and_normal_cancellation_preserve_state() {
    let (service, _) = service_with_runtime(&["item"], &[]).await;
    {
        let mut threads = service.threads.write().await;
        threads.get_mut("thread").unwrap().turn_start_in_flight = true;
    }
    assert!(service
        .steer_message(BridgeThreadQueueSteerRequest {
            thread_id: "thread".to_string(),
            item_id: "item".to_string(),
        })
        .await
        .expect_err("busy action")
        .contains("busy"));
    {
        let mut threads = service.threads.write().await;
        let runtime = threads.get_mut("thread").unwrap();
        runtime.turn_start_in_flight = false;
        runtime.live_generation_known = false;
    }
    assert!(service
        .steer_message(BridgeThreadQueueSteerRequest {
            thread_id: "thread".to_string(),
            item_id: "item".to_string(),
        })
        .await
        .expect_err("no live generation")
        .contains("no live"));
    {
        service
            .threads
            .write()
            .await
            .get_mut("thread")
            .unwrap()
            .live_generation_known = true;
    }
    assert!(service
        .steer_message(BridgeThreadQueueSteerRequest {
            thread_id: "thread".to_string(),
            item_id: "missing".to_string(),
        })
        .await
        .expect_err("missing queued item")
        .contains("not found"));

    {
        service
            .threads
            .write()
            .await
            .get_mut("thread")
            .unwrap()
            .action_in_flight_item_id = Some("item".to_string());
    }
    assert!(service
        .cancel_message(BridgeThreadQueueCancelRequest {
            thread_id: "thread".to_string(),
            item_id: "item".to_string(),
        })
        .await
        .expect_err("in-flight action")
        .contains("being processed"));
    {
        service
            .threads
            .write()
            .await
            .get_mut("thread")
            .unwrap()
            .action_in_flight_item_id = None;
    }
    let cancelled = service
        .cancel_message(BridgeThreadQueueCancelRequest {
            thread_id: "thread".to_string(),
            item_id: "item".to_string(),
        })
        .await
        .expect("normal item cancels");
    assert!(cancelled.queue.items.is_empty());
}

#[tokio::test]
async fn queue_run_start_and_correlation_guards_are_conservative() {
    let (service, mut calls) = service_with_runtime(&["item"], &[]).await;
    {
        let mut threads = service.threads.write().await;
        let runtime = threads.get_mut("thread").unwrap();
        runtime.turn_start_in_flight = true;
        runtime.last_error = Some(BridgeThreadQueueError {
            message: "old".to_string(),
            operation: "dispatch".to_string(),
            at: "now".to_string(),
            item_id: None,
        });
    }
    service
        .handle_canonical_event(CanonicalHubEvent {
            event_id: 40,
            foreground_mobile_present: false,
            event: CanonicalEvent::RunStarted {
                agent_id: "agent".to_string(),
                thread_id: "thread".to_string(),
                run_id: "new-run".to_string(),
                source_turn_id: "new-turn".to_string(),
                generation: 8,
            },
        })
        .await;
    {
        let threads = service.threads.read().await;
        let runtime = threads.get("thread").unwrap();
        assert_eq!(runtime.active_run_id.as_deref(), Some("new-run"));
        assert_eq!(runtime.active_turn_id.as_deref(), Some("new-turn"));
        assert_eq!(runtime.active_prompt_generation, Some(8));
        assert!(runtime.last_error.is_none());
    }

    let mut wrong_run = tool_event("tool", 8, ToolCallStatus::Pending);
    if let CanonicalEvent::Tool { run_id, .. } = &mut wrong_run.event {
        *run_id = Some("wrong".to_string());
    }
    service.handle_canonical_event(wrong_run).await;
    let mut wrong_turn = tool_event("tool", 8, ToolCallStatus::Pending);
    if let CanonicalEvent::Tool {
        run_id,
        source_turn_id,
        ..
    } = &mut wrong_turn.event
    {
        *run_id = Some("new-run".to_string());
        *source_turn_id = Some("wrong".to_string());
    }
    service.handle_canonical_event(wrong_turn).await;
    assert!(service
        .threads
        .read()
        .await
        .get("thread")
        .unwrap()
        .active_tool_call_ids
        .is_empty());

    service
        .handle_canonical_event(CanonicalHubEvent {
            event_id: 41,
            foreground_mobile_present: false,
            event: CanonicalEvent::PermissionResolved {
                agent_id: "agent".to_string(),
                thread_id: "missing".to_string(),
                request_id: "permission".to_string(),
                outcome: "cancelled".to_string(),
            },
        })
        .await;
    service
        .handle_canonical_event(CanonicalHubEvent {
            event_id: 42,
            foreground_mobile_present: false,
            event: CanonicalEvent::ElicitationResolved {
                agent_id: "agent".to_string(),
                thread_id: "missing".to_string(),
                request_id: "elicitation".to_string(),
                action: "cancelled".to_string(),
            },
        })
        .await;
    assert!(calls.steer.try_recv().is_err());
}

#[tokio::test]
async fn queue_capacity_status_and_dispatch_blocker_matrix_is_stable() {
    let (service, mut calls) = service_with_runtime(&["item"], &[]).await;
    assert!(Arc::ptr_eq(
        &service.thread_actor("thread").await,
        &service.thread_actor("thread").await
    ));
    assert_eq!(service.read_queue(" ").await.thread_id, "");
    service
        .threads
        .write()
        .await
        .insert("idle".to_string(), BridgeThreadQueueRuntime::default());
    let status = service.status().await;
    assert_eq!(status.tracked_threads, 2);
    assert_eq!(status.depth, 1);
    assert_eq!(status.busy_threads, 1);

    *service.completion_dispositions.lock().await = (0..QUEUE_COMPLETION_DISPOSITION_LIMIT as u64)
        .map(|event_id| (event_id, QueueCompletionDisposition::Final))
        .collect();
    service
        .record_completion_disposition(
            QUEUE_COMPLETION_DISPOSITION_LIMIT as u64,
            QueueCompletionDisposition::Continued,
        )
        .await;
    let dispositions = service.completion_dispositions.lock().await;
    assert_eq!(dispositions.len(), QUEUE_COMPLETION_DISPOSITION_LIMIT);
    assert!(!dispositions.contains_key(&0));
    drop(dispositions);

    {
        let mut threads = service.threads.write().await;
        let runtime = threads.get_mut("thread").unwrap();
        runtime.action_in_flight_item_id = Some("other".to_string());
    }
    assert!(service
        .steer_message(BridgeThreadQueueSteerRequest {
            thread_id: "thread".to_string(),
            item_id: "item".to_string(),
        })
        .await
        .is_err());

    {
        let mut threads = service.threads.write().await;
        let runtime = threads.get_mut("thread").unwrap();
        runtime.action_in_flight_item_id = None;
        runtime.active_turn_id = None;
    }
    assert!(service
        .steer_message(BridgeThreadQueueSteerRequest {
            thread_id: "thread".to_string(),
            item_id: "item".to_string(),
        })
        .await
        .is_err());
    {
        let mut threads = service.threads.write().await;
        let runtime = threads.get_mut("thread").unwrap();
        runtime.active_turn_id = Some("turn".to_string());
        runtime.active_run_id = None;
    }
    assert!(service
        .steer_message(BridgeThreadQueueSteerRequest {
            thread_id: "thread".to_string(),
            item_id: "item".to_string(),
        })
        .await
        .is_err());
    {
        let mut threads = service.threads.write().await;
        let runtime = threads.get_mut("thread").unwrap();
        runtime.active_run_id = Some("run".to_string());
        runtime.active_prompt_generation = None;
    }
    assert!(service
        .steer_message(BridgeThreadQueueSteerRequest {
            thread_id: "thread".to_string(),
            item_id: "item".to_string(),
        })
        .await
        .is_err());

    let reset = |runtime: &mut BridgeThreadQueueRuntime| {
        *runtime = active_runtime(&["item"], &[]);
        runtime.thread_running = false;
    };
    {
        let mut threads = service.threads.write().await;
        let runtime = threads.get_mut("thread").unwrap();
        reset(runtime);
        runtime.turn_start_in_flight = true;
    }
    service.drain_thread_queue("thread".to_string()).await;
    {
        let mut threads = service.threads.write().await;
        let runtime = threads.get_mut("thread").unwrap();
        reset(runtime);
        runtime.action_in_flight_item_id = Some("item".to_string());
    }
    service.drain_thread_queue("thread".to_string()).await;
    {
        let mut threads = service.threads.write().await;
        let runtime = threads.get_mut("thread").unwrap();
        reset(runtime);
        runtime.steer_prepare_in_flight = true;
    }
    service.drain_thread_queue("thread".to_string()).await;
    {
        let mut threads = service.threads.write().await;
        let runtime = threads.get_mut("thread").unwrap();
        reset(runtime);
        runtime.steer_dispatch_in_flight = Some(PendingSteerDispatch {
            entry: queued("steer"),
            expected_turn_id: "turn".to_string(),
            expected_run_id: "run".to_string(),
            prompt_generation: 7,
            crossed_completion_boundary: false,
        });
    }
    service.drain_thread_queue("thread".to_string()).await;
    {
        let mut threads = service.threads.write().await;
        let runtime = threads.get_mut("thread").unwrap();
        reset(runtime);
        runtime.pending_steers.push_back(queued("steer"));
    }
    service.drain_thread_queue("thread".to_string()).await;
    {
        let mut threads = service.threads.write().await;
        let runtime = threads.get_mut("thread").unwrap();
        reset(runtime);
        runtime.pending_approval_ids.insert("approval".to_string());
    }
    service.drain_thread_queue("thread".to_string()).await;
    {
        let mut threads = service.threads.write().await;
        let runtime = threads.get_mut("thread").unwrap();
        reset(runtime);
        runtime.pending_user_input_ids.insert("input".to_string());
    }
    service.drain_thread_queue("thread".to_string()).await;
    assert!(calls.turn_start.try_recv().is_err());

    {
        let mut threads = service.threads.write().await;
        let runtime = threads.get_mut("thread").unwrap();
        reset(runtime);
        runtime.thread_running = true;
        runtime
            .pending_steers
            .push_back(runtime.items.pop_front().unwrap());
        runtime.active_turn_id = None;
    }
    service.drain_pending_steers("thread".to_string()).await;
    {
        let mut threads = service.threads.write().await;
        let runtime = threads.get_mut("thread").unwrap();
        runtime.active_turn_id = Some("turn".to_string());
        runtime.active_run_id = None;
    }
    service.drain_pending_steers("thread".to_string()).await;
    {
        let mut threads = service.threads.write().await;
        let runtime = threads.get_mut("thread").unwrap();
        runtime.active_run_id = Some("run".to_string());
        runtime.active_prompt_generation = None;
    }
    service.drain_pending_steers("thread".to_string()).await;
    assert!(calls.steer.try_recv().is_err());
}

#[tokio::test]
async fn completion_waiters_and_submission_dedupe_preserve_bounded_state() {
    let (backend, _calls) = fake_dispatcher();
    let service = BridgeQueueService::new(backend, Arc::new(ClientHub::new()));

    let waiting_service = Arc::clone(&service);
    let waiter =
        tokio::spawn(async move { waiting_service.wait_for_completion_disposition(77).await });
    tokio::task::yield_now().await;
    service
        .record_completion_disposition(77, QueueCompletionDisposition::Continued)
        .await;
    assert_eq!(
        waiter.await.expect("completion waiter task"),
        Some(QueueCompletionDisposition::Continued),
    );

    let queue = service.read_queue("thread").await;
    for index in 0..=SUBMISSION_DEDUPE_LIMIT {
        service
            .remember_submission_result(BridgeThreadQueueSendResponse {
                submission_id: format!("submission-{index}"),
                disposition: BridgeThreadQueueDisposition::Queued,
                queue: queue.clone(),
                turn_id: None,
            })
            .await
            .unwrap();
    }
    let results = service.submission_results.lock().await;
    assert_eq!(results.len(), SUBMISSION_DEDUPE_LIMIT);
    assert!(!results.contains_key("submission-0"));
    drop(results);

    let retained_submission_id = format!("submission-{SUBMISSION_DEDUPE_LIMIT}");
    service
        .remember_submission_result(BridgeThreadQueueSendResponse {
            submission_id: retained_submission_id.clone(),
            disposition: BridgeThreadQueueDisposition::Sent,
            queue,
            turn_id: Some("turn".to_string()),
        })
        .await
        .unwrap();
    let order = service.submission_order.lock().await;
    assert_eq!(
        order
            .iter()
            .filter(|submission_id| *submission_id == &retained_submission_id)
            .count(),
        1,
    );
}

#[tokio::test]
async fn queue_noops_and_terminal_correlation_preserve_existing_runtime() {
    let (service, _calls) = service_with_runtime(&["item"], &[]).await;

    service.drain_pending_steers("missing".to_string()).await;
    service.drain_thread_queue("missing".to_string()).await;
    service
        .fail_steer_dispatch("missing", "item", "missing runtime".to_string())
        .await;

    for (source_turn_id, generation) in [("other-turn", 7), ("turn", 8)] {
        service
            .handle_canonical_event(CanonicalHubEvent {
                event_id: 88,
                foreground_mobile_present: false,
                event: CanonicalEvent::RunFinished {
                    agent_id: "agent".to_string(),
                    thread_id: "thread".to_string(),
                    run_id: "run".to_string(),
                    source_turn_id: source_turn_id.to_string(),
                    generation,
                    stop_reason: StopReason::EndTurn,
                },
            })
            .await;
    }
    {
        let threads = service.threads.read().await;
        let runtime = threads.get("thread").unwrap();
        assert!(runtime.thread_running);
        assert_eq!(runtime.active_turn_id.as_deref(), Some("turn"));
        assert_eq!(runtime.active_prompt_generation, Some(7));
    }

    {
        let mut threads = service.threads.write().await;
        threads.insert(
            "idle".to_string(),
            BridgeThreadQueueRuntime {
                pending_completion_event_ids: vec![89],
                ..BridgeThreadQueueRuntime::default()
            },
        );
    }
    service.drain_thread_queue("idle".to_string()).await;
    assert_eq!(
        service.wait_for_completion_disposition(89).await,
        Some(QueueCompletionDisposition::Final),
    );
}

#[tokio::test]
async fn resolved_interactions_resume_pending_steers() {
    let (service, mut calls) = service_with_runtime(&[], &[]).await;
    {
        let mut threads = service.threads.write().await;
        let runtime = threads.get_mut("thread").unwrap();
        runtime.pending_steers.push_back(queued("approval-steer"));
        runtime.pending_approval_ids.insert("approval".to_string());
    }

    service
        .handle_canonical_event(CanonicalHubEvent {
            event_id: 90,
            foreground_mobile_present: false,
            event: CanonicalEvent::PermissionResolved {
                agent_id: "agent".to_string(),
                thread_id: "thread".to_string(),
                request_id: "approval".to_string(),
                outcome: "approved".to_string(),
            },
        })
        .await;
    let approval_call = tokio::time::timeout(Duration::from_secs(1), calls.steer.recv())
        .await
        .expect("approval steer dispatch timeout")
        .expect("approval steer dispatch");
    approval_call.response.send(Ok(())).unwrap();

    {
        let mut threads = service.threads.write().await;
        let runtime = threads.get_mut("thread").unwrap();
        runtime
            .pending_steers
            .push_back(queued("elicitation-steer"));
        runtime
            .pending_user_input_ids
            .insert("elicitation".to_string());
    }
    service
        .handle_canonical_event(CanonicalHubEvent {
            event_id: 91,
            foreground_mobile_present: false,
            event: CanonicalEvent::ElicitationResolved {
                agent_id: "agent".to_string(),
                thread_id: "thread".to_string(),
                request_id: "elicitation".to_string(),
                action: "accepted".to_string(),
            },
        })
        .await;
    let elicitation_call = tokio::time::timeout(Duration::from_secs(1), calls.steer.recv())
        .await
        .expect("elicitation steer dispatch timeout")
        .expect("elicitation steer dispatch");
    elicitation_call.response.send(Ok(())).unwrap();
}

#[tokio::test]
async fn queue_submission_idempotency_survives_a_worker_restart() {
    let directory =
        std::env::temp_dir().join(format!("dappercode-queue-dedupe-{}", uuid::Uuid::new_v4()));
    std::fs::create_dir(&directory).unwrap();
    let path = directory.join("queue.json");
    let (backend, _) = fake_dispatcher();
    let service = BridgeQueueService::with_submission_store(
        backend,
        Arc::new(ClientHub::new()),
        Some(path.clone()),
        DurableQueueSubmissions::default(),
    );
    service.release_submission("missing").await.unwrap();
    service.submission_dirty.store(true, Ordering::Release);
    let _ = service.status().await;
    assert!(!service.submission_dirty.load(Ordering::Acquire));
    service
        .submission_pending
        .lock()
        .await
        .insert("submission-indeterminate".to_string(), "thread".to_string());
    service.persist_submission_store().await.unwrap();
    let queued = service
        .send_message(send_request(
            "thread",
            "submission-queued",
            "queued content",
        ))
        .await
        .unwrap();
    assert!(matches!(
        queued.disposition,
        BridgeThreadQueueDisposition::Queued
    ));
    service
        .remember_submission_result(BridgeThreadQueueSendResponse {
            submission_id: "submission-1".to_string(),
            disposition: BridgeThreadQueueDisposition::Sent,
            queue: BridgeQueueService::snapshot_for_thread("thread", None),
            turn_id: Some("turn-1".to_string()),
        })
        .await
        .unwrap();

    let restored = BridgeQueueService::load_submission_store(&path)
        .await
        .unwrap();
    assert_eq!(
        restored.results["submission-1"].turn_id.as_deref(),
        Some("turn-1"),
    );
    assert!(!restored.results.contains_key("submission-queued"));
    assert_eq!(restored.pending["submission-indeterminate"], "thread");
    assert!(!restored.pending.contains_key("submission-queued"));
    assert_eq!(restored.order, VecDeque::from(["submission-1".to_string()]));
    let (backend, _) = fake_dispatcher();
    let restarted = BridgeQueueService::with_submission_store(
        backend,
        Arc::new(ClientHub::new()),
        Some(path.clone()),
        restored,
    );
    assert_eq!(restarted.status().await.other_live_work, 0);
    let cached = tokio::time::timeout(
        Duration::from_secs(1),
        restarted.send_message(send_request("thread", "submission-1", "ignored duplicate")),
    )
    .await
    .expect("cached durable receipt must not deadlock")
    .expect("cached durable receipt");
    assert_eq!(cached.turn_id.as_deref(), Some("turn-1"));
    assert!(tokio::time::timeout(
        Duration::from_secs(1),
        restarted.reserve_submission("submission-1", "thread", true),
    )
    .await
    .expect("cached reservation lookup must not deadlock")
    .unwrap()
    .is_some());
    let retried = restarted
        .send_message(send_request(
            "thread",
            "submission-queued",
            "queued content",
        ))
        .await
        .expect("lost in-memory queue item is safely retryable after restart");
    assert!(matches!(
        retried.disposition,
        BridgeThreadQueueDisposition::Queued
    ));
    let queue = restarted.read_queue("thread").await;
    assert_eq!(queue.items.len(), 1);
    assert_eq!(queue.items[0].content, "queued content");
    let _ = std::fs::remove_dir_all(directory);
}

#[tokio::test]
async fn queue_submission_store_rejects_invalid_files_and_bounds_pending_state() {
    let directory =
        std::env::temp_dir().join(format!("dappercode-queue-bounds-{}", uuid::Uuid::new_v4()));
    std::fs::create_dir(&directory).unwrap();
    let path = directory.join("queue.json");

    assert!(BridgeQueueService::load_submission_store(&path)
        .await
        .unwrap()
        .pending
        .is_empty());
    std::fs::write(&path, b"{").unwrap();
    let error = match BridgeQueueService::load_submission_store(&path).await {
        Ok(_) => panic!("malformed store should fail"),
        Err(error) => error,
    };
    assert!(error.contains("invalid"));
    std::fs::write(&path, vec![b'x'; QUEUE_RECEIPT_STORE_MAX_BYTES + 1]).unwrap();
    let error = match BridgeQueueService::load_submission_store(&path).await {
        Ok(_) => panic!("oversized store should fail"),
        Err(error) => error,
    };
    assert!(error.contains("exceeds"));

    let mut pending = HashMap::new();
    for index in 0..=SUBMISSION_DEDUPE_LIMIT {
        pending.insert(format!("submission-{index:05}"), "thread".to_string());
    }
    std::fs::write(
        &path,
        serde_json::to_vec(&DurableQueueReceiptFile {
            pending,
            ..DurableQueueReceiptFile::default()
        })
        .unwrap(),
    )
    .unwrap();
    assert!(BridgeQueueService::load_submission_store(&path)
        .await
        .unwrap_err()
        .contains("durable pending state exceeds"));

    let receipts = (0..=SUBMISSION_DEDUPE_LIMIT)
        .map(|index| {
            (
                format!("receipt-{index:05}"),
                DurableQueueReceipt {
                    thread_id: "thread".to_string(),
                    turn_id: format!("turn-{index}"),
                },
            )
        })
        .collect();
    let order = (0..=SUBMISSION_DEDUPE_LIMIT)
        .map(|index| format!("receipt-{index:05}"))
        .collect();
    std::fs::write(
        &path,
        serde_json::to_vec(&DurableQueueReceiptFile {
            receipts,
            order,
            pending: HashMap::new(),
            pending_order: VecDeque::new(),
        })
        .unwrap(),
    )
    .unwrap();
    let bounded = BridgeQueueService::load_submission_store(&path)
        .await
        .unwrap();
    assert_eq!(bounded.results.len(), SUBMISSION_DEDUPE_LIMIT);
    assert!(!bounded.results.contains_key("receipt-00000"));

    let (backend, _) = fake_dispatcher();
    let service = BridgeQueueService::with_submission_store(
        backend,
        Arc::new(ClientHub::new()),
        Some(path.clone()),
        DurableQueueSubmissions::default(),
    );
    {
        let mut results = service.submission_results.lock().await;
        let mut order = service.submission_order.lock().await;
        for index in 0..300 {
            let id = format!("large-{index:03}");
            results.insert(
                id.clone(),
                BridgeQueueSubmissionReceipt {
                    submission_id: id.clone(),
                    thread_id: "x".repeat(QUEUE_IDENTIFIER_MAX_BYTES),
                    disposition: BridgeThreadQueueDisposition::Sent,
                    turn_id: Some(format!("turn-{index}")),
                },
            );
            order.push_back(id);
        }
    }
    service.persist_submission_store().await.unwrap();
    assert!(
        BridgeQueueService::load_submission_store(&path)
            .await
            .unwrap()
            .results
            .len()
            < 300,
    );

    service.submission_results.lock().await.clear();
    service.submission_order.lock().await.clear();
    service.submission_pending.lock().await.insert(
        "oversized".to_string(),
        "x".repeat(QUEUE_RECEIPT_STORE_MAX_BYTES),
    );
    assert!(service
        .persist_submission_store()
        .await
        .unwrap_err()
        .contains("durable pending state exceeds"));
    assert!(service
        .submission_pending
        .lock()
        .await
        .contains_key("oversized"));
    let _ = std::fs::remove_dir_all(directory);
}

#[tokio::test]
async fn receipt_compaction_rechecks_budget_before_evicting_pending_reservations() {
    let pending_fixture = |value_len: usize| {
        let pending = (0..SUBMISSION_DEDUPE_LIMIT)
            .map(|index| (format!("pending-{index:05}"), "x".repeat(value_len)))
            .collect::<HashMap<_, _>>();
        let pending_order = (0..SUBMISSION_DEDUPE_LIMIT)
            .map(|index| format!("pending-{index:05}"))
            .collect::<VecDeque<_>>();
        (pending, pending_order)
    };
    let (empty_pending, empty_order) = pending_fixture(0);
    let base_size = serde_json::to_vec(&DurableQueueReceiptFile {
        pending: empty_pending,
        pending_order: empty_order,
        ..DurableQueueReceiptFile::default()
    })
    .unwrap()
    .len();
    let target_size = QUEUE_RECEIPT_STORE_MAX_BYTES - 2_000;
    let value_len = target_size.saturating_sub(base_size) / SUBMISSION_DEDUPE_LIMIT;
    let (pending, pending_order) = pending_fixture(value_len);
    let receipt_id = "large-receipt".to_string();
    let receipt = DurableQueueReceipt {
        thread_id: "r".repeat(QUEUE_IDENTIFIER_MAX_BYTES),
        turn_id: "turn".to_string(),
    };
    let fixture = DurableQueueReceiptFile {
        receipts: HashMap::from([(receipt_id.clone(), receipt)]),
        order: VecDeque::from([receipt_id.clone()]),
        pending: pending.clone(),
        pending_order: pending_order.clone(),
    };
    let fixture_size = serde_json::to_vec(&fixture).unwrap().len();
    assert!(fixture_size > QUEUE_RECEIPT_STORE_MAX_BYTES);
    assert!(
        (SUBMISSION_DEDUPE_LIMIT + 1)
            .saturating_mul(fixture_size - QUEUE_RECEIPT_STORE_MAX_BYTES)
            .div_ceil(fixture_size)
            > 1,
    );

    let directory = std::env::temp_dir().join(format!(
        "dappercode-queue-compaction-boundary-{}",
        uuid::Uuid::new_v4(),
    ));
    std::fs::create_dir(&directory).unwrap();
    let path = directory.join("queue.json");
    let (backend, _) = fake_dispatcher();
    let service = BridgeQueueService::with_submission_store(
        backend,
        Arc::new(ClientHub::new()),
        Some(path.clone()),
        DurableQueueSubmissions {
            results: HashMap::from([(
                receipt_id.clone(),
                BridgeQueueSubmissionReceipt {
                    submission_id: receipt_id.clone(),
                    thread_id: "r".repeat(QUEUE_IDENTIFIER_MAX_BYTES),
                    disposition: BridgeThreadQueueDisposition::Sent,
                    turn_id: Some("turn".to_string()),
                },
            )]),
            order: VecDeque::from([receipt_id]),
            pending,
            pending_order,
        },
    );

    service.persist_submission_store().await.unwrap();
    let restored = BridgeQueueService::load_submission_store(&path)
        .await
        .unwrap();
    assert!(restored.results.is_empty());
    assert_eq!(restored.pending.len(), SUBMISSION_DEDUPE_LIMIT);
    let _ = std::fs::remove_dir_all(directory);
}

#[tokio::test]
async fn automatic_queue_dispatch_persists_indeterminate_then_sent_receipts() {
    let directory = std::env::temp_dir().join(format!(
        "dappercode-queue-dispatch-dedupe-{}",
        uuid::Uuid::new_v4(),
    ));
    std::fs::create_dir(&directory).unwrap();
    let path = directory.join("queue.json");
    let (backend, mut calls) = fake_dispatcher();
    let service = BridgeQueueService::with_submission_store(
        backend,
        Arc::new(ClientHub::new()),
        Some(path.clone()),
        DurableQueueSubmissions::default(),
    );
    let queued = service
        .send_message(send_request("thread", "dispatch-submission", "queued"))
        .await
        .unwrap();
    assert!(matches!(
        queued.disposition,
        BridgeThreadQueueDisposition::Queued
    ));
    {
        let mut threads = service.threads.write().await;
        let runtime = threads.get_mut("thread").unwrap();
        runtime.thread_running = false;
        runtime.active_turn_id = None;
    }

    let drain = tokio::spawn({
        let service = service.clone();
        async move { service.drain_thread_queue("thread".to_string()).await }
    });
    let call = calls
        .turn_start
        .recv()
        .await
        .expect("queued turn dispatched");
    let pending = BridgeQueueService::load_submission_store(&path)
        .await
        .unwrap();
    assert_eq!(
        pending
            .pending
            .get("dispatch-submission")
            .map(String::as_str),
        Some("thread"),
    );
    call.response
        .send(Ok("turn-dispatched".to_string()))
        .unwrap();
    drain.await.unwrap();

    let completed = BridgeQueueService::load_submission_store(&path)
        .await
        .unwrap();
    assert!(!completed.pending.contains_key("dispatch-submission"));
    assert_eq!(
        completed.results["dispatch-submission"].turn_id.as_deref(),
        Some("turn-dispatched"),
    );
    let _ = std::fs::remove_dir_all(directory);
}

#[tokio::test]
async fn failed_dispatch_reservation_persistence_rolls_back_before_requeue() {
    let directory = std::env::temp_dir().join(format!(
        "dappercode-queue-dispatch-persist-failure-{}",
        uuid::Uuid::new_v4(),
    ));
    std::fs::create_dir(&directory).unwrap();
    let path = directory.join("queue.json");
    std::fs::create_dir(&path).unwrap();
    let (backend, _) = fake_dispatcher();
    let service = BridgeQueueService::with_submission_store(
        backend,
        Arc::new(ClientHub::new()),
        Some(path),
        DurableQueueSubmissions::default(),
    );

    assert!(service
        .mark_submission_dispatch_pending("submission", "thread")
        .await
        .expect_err("directory destination rejects persistence")
        .contains("failed to persist"));
    assert!(!service
        .submission_pending
        .lock()
        .await
        .contains_key("submission"));
    let _ = std::fs::remove_dir_all(directory);
}

#[tokio::test]
async fn retirement_persistence_failure_keeps_recoverable_runtime_and_idempotency_order() {
    let target = "retirement-target".to_string();
    let other = "other-thread".to_string();
    let target_result = "target-result".to_string();
    let other_result = "other-result".to_string();
    let target_pending = "target-pending".to_string();
    let other_pending = "other-pending".to_string();
    let (backend, _) = fake_dispatcher();
    let service = BridgeQueueService::with_submission_store(
        backend,
        Arc::new(ClientHub::new()),
        None,
        DurableQueueSubmissions {
            results: HashMap::from([
                (
                    target_result.clone(),
                    BridgeQueueSubmissionReceipt {
                        submission_id: target_result.clone(),
                        thread_id: target.clone(),
                        disposition: BridgeThreadQueueDisposition::Sent,
                        turn_id: Some("target-turn".to_string()),
                    },
                ),
                (
                    other_result.clone(),
                    BridgeQueueSubmissionReceipt {
                        submission_id: other_result.clone(),
                        thread_id: other.clone(),
                        disposition: BridgeThreadQueueDisposition::Sent,
                        turn_id: Some("other-turn".to_string()),
                    },
                ),
            ]),
            order: VecDeque::from([other_result.clone(), target_result.clone()]),
            pending: HashMap::from([
                (target_pending.clone(), target.clone()),
                (other_pending.clone(), other.clone()),
            ]),
            pending_order: VecDeque::from([target_pending.clone(), other_pending.clone()]),
        },
    );
    service.threads.write().await.insert(
        target.clone(),
        BridgeThreadQueueRuntime {
            items: VecDeque::from([queued("before-retirement")]),
            editing_item_id: Some("before-retirement".to_string()),
            ..BridgeThreadQueueRuntime::default()
        },
    );
    service
        .fail_next_submission_persist
        .store(true, Ordering::Release);

    let error = service
        .retire_threads(std::slice::from_ref(&target))
        .await
        .expect_err("injected persistence failure must reject retirement");
    assert!(error.contains("injected queue idempotency persistence failure"));

    let runtime = service.read_queue(&target).await;
    assert_eq!(runtime.items.len(), 1);
    assert_eq!(runtime.items[0].id, "before-retirement");
    assert_eq!(
        runtime.editing_item_id.as_deref(),
        Some("before-retirement"),
    );
    assert_eq!(
        *service.submission_order.lock().await,
        VecDeque::from([other_result.clone(), target_result.clone()]),
    );
    assert_eq!(
        *service.submission_pending_order.lock().await,
        VecDeque::from([target_pending.clone(), other_pending.clone()]),
    );
    assert_eq!(
        *service.submission_pending.lock().await,
        HashMap::from([
            (target_pending, target.clone()),
            (other_pending, other.clone())
        ]),
    );
    let results = service.submission_results.lock().await;
    assert_eq!(results.len(), 2);
    assert_eq!(
        results
            .get(&target_result)
            .and_then(|receipt| receipt.turn_id.as_deref()),
        Some("target-turn"),
    );
    assert_eq!(
        results
            .get(&other_result)
            .and_then(|receipt| receipt.turn_id.as_deref()),
        Some("other-turn"),
    );
    drop(results);
    assert!(
        service.submission_dirty.load(Ordering::Acquire),
        "failed cleanup remains marked for recovery",
    );
    drop(
        service
            .retirement_fence
            .admit(&target)
            .await
            .expect("failed retirement releases admission fence"),
    );
}

#[tokio::test]
async fn pending_dispatch_reservations_reject_new_work_without_evicting_oldest() {
    let (backend, mut calls) = fake_dispatcher();
    {
        let mut snapshot = backend.snapshot.lock().unwrap();
        snapshot.session.active_run_id = None;
        snapshot.session.active_source_turn_id = None;
        snapshot.session.active_generation = None;
    }
    let service = BridgeQueueService::new(backend, Arc::new(ClientHub::new()));

    for index in 0..SUBMISSION_DEDUPE_LIMIT {
        service
            .reserve_submission(&format!("pending-{index:05}"), "thread", true)
            .await
            .unwrap();
    }
    let rejected = format!("pending-{SUBMISSION_DEDUPE_LIMIT:05}");
    assert!(service
        .send_message(send_request("thread", &rejected, "must not dispatch"))
        .await
        .expect_err("count pressure rejects before dispatch")
        .contains("admission limit reached"));
    assert!(calls.turn_start.try_recv().is_err());

    let pending = service.submission_pending.lock().await;
    assert_eq!(pending.len(), SUBMISSION_DEDUPE_LIMIT);
    assert!(pending.contains_key("pending-00000"));
    assert!(!pending.contains_key(&rejected));
    drop(pending);
    assert_eq!(
        service
            .submission_pending_order
            .lock()
            .await
            .front()
            .map(String::as_str),
        Some("pending-00000"),
    );
    assert!(service
        .lookup_submission("pending-00000", "thread")
        .await
        .expect_err("oldest pending marker still prevents replay")
        .contains("indeterminate"));
}

#[tokio::test]
async fn pending_dispatch_byte_pressure_rejects_new_work_without_evicting_oldest() {
    let directory = std::env::current_dir()
        .expect("current directory")
        .join("target")
        .join(format!(
            "queue-pending-byte-pressure-{}",
            uuid::Uuid::new_v4(),
        ));
    std::fs::create_dir_all(&directory).unwrap();
    let path = directory.join("queue.json");
    let thread_id = "x".repeat(QUEUE_IDENTIFIER_MAX_BYTES);
    let pending_fixture = |count: usize| {
        let pending = (0..count)
            .map(|index| (format!("pending-{index:05}"), thread_id.clone()))
            .collect::<HashMap<_, _>>();
        let pending_order = (0..count)
            .map(|index| format!("pending-{index:05}"))
            .collect::<VecDeque<_>>();
        (pending, pending_order)
    };
    let mut low = 0;
    let mut high = SUBMISSION_DEDUPE_LIMIT;
    while low < high {
        let midpoint = (low + high).div_ceil(2);
        let (pending, pending_order) = pending_fixture(midpoint);
        let bytes = serde_json::to_vec(&DurableQueueReceiptFile {
            pending,
            pending_order,
            ..DurableQueueReceiptFile::default()
        })
        .unwrap();
        if bytes.len() <= QUEUE_RECEIPT_STORE_MAX_BYTES {
            low = midpoint;
        } else {
            high = midpoint - 1;
        }
    }
    assert!(low > 0 && low < SUBMISSION_DEDUPE_LIMIT);
    let (pending, pending_order) = pending_fixture(low);
    let (backend, mut calls) = fake_dispatcher();
    {
        let mut snapshot = backend.snapshot.lock().unwrap();
        snapshot.session.active_run_id = None;
        snapshot.session.active_source_turn_id = None;
        snapshot.session.active_generation = None;
    }
    let service = BridgeQueueService::with_submission_store(
        backend,
        Arc::new(ClientHub::new()),
        Some(path.clone()),
        DurableQueueSubmissions {
            pending,
            pending_order,
            ..DurableQueueSubmissions::default()
        },
    );
    service.persist_submission_store().await.unwrap();

    let rejected = format!("pending-{low:05}");
    assert!(service
        .send_message(send_request(
            &thread_id,
            &rejected,
            "must not dispatch under byte pressure",
        ))
        .await
        .expect_err("byte pressure rejects before dispatch")
        .contains("byte budget"));
    assert!(calls.turn_start.try_recv().is_err());
    let pending = service.submission_pending.lock().await;
    assert!(pending.contains_key("pending-00000"));
    assert!(!pending.contains_key(&rejected));
    drop(pending);
    let restored = BridgeQueueService::load_submission_store(&path)
        .await
        .unwrap();
    assert!(restored.pending.contains_key("pending-00000"));
    assert!(!restored.pending.contains_key(&rejected));
    assert!(service
        .lookup_submission("pending-00000", &thread_id)
        .await
        .expect_err("oldest pending marker still prevents replay")
        .contains("indeterminate"));
    let _ = std::fs::remove_dir_all(directory);
}

#[tokio::test]
async fn submission_reservation_guards_cover_conflicts_duplicates_and_store_errors() {
    let (backend, _) = fake_dispatcher();
    let service = BridgeQueueService::new(backend, Arc::new(ClientHub::new()));
    assert!(service
        .send_message(send_request(
            "thread",
            &"x".repeat(PUSH_ID_MAX_BYTES + 1),
            "content",
        ))
        .await
        .expect_err("oversized submission id")
        .contains("at most"));

    service
        .submission_pending
        .lock()
        .await
        .insert("pending".to_string(), "thread".to_string());
    assert!(service
        .lookup_submission("pending", "other")
        .await
        .expect_err("lookup conflict")
        .contains("another thread"));
    assert!(service
        .reserve_submission("pending", "thread", true)
        .await
        .expect_err("same-thread pending reservation")
        .contains("indeterminate"));
    assert!(service
        .reserve_submission("pending", "other", true)
        .await
        .expect_err("cross-thread pending reservation")
        .contains("another thread"));
    service.submission_pending.lock().await.clear();

    service.submission_results.lock().await.insert(
        "completed".to_string(),
        BridgeQueueSubmissionReceipt {
            submission_id: "completed".to_string(),
            thread_id: "thread".to_string(),
            disposition: BridgeThreadQueueDisposition::Sent,
            turn_id: Some("turn".to_string()),
        },
    );
    assert!(service
        .reserve_submission("completed", "other", true)
        .await
        .expect_err("cross-thread completed reservation")
        .contains("another thread"));

    service
        .mark_submission_dispatch_pending("dispatch", "thread")
        .await
        .unwrap();
    service
        .mark_submission_dispatch_pending("dispatch", "thread")
        .await
        .unwrap();

    let directory = std::env::temp_dir().join(format!(
        "dappercode-queue-read-directory-{}",
        uuid::Uuid::new_v4(),
    ));
    std::fs::create_dir(&directory).unwrap();
    let error = match BridgeQueueService::load_submission_store(&directory).await {
        Ok(_) => panic!("directory is not a receipt file"),
        Err(error) => error,
    };
    assert!(error.contains("failed to read"));
    let _ = std::fs::remove_dir_all(directory);
}

#[tokio::test]
async fn transient_dispatch_reservation_failure_retries_with_durable_admission() {
    let directory = std::env::temp_dir().join(format!(
        "dappercode-queue-dispatch-persist-retry-{}",
        uuid::Uuid::new_v4(),
    ));
    std::fs::create_dir(&directory).unwrap();
    let path = directory.join("queue.json");
    let (backend, mut calls) = fake_dispatcher();
    let service = BridgeQueueService::with_submission_store(
        backend,
        Arc::new(ClientHub::new()),
        Some(path.clone()),
        DurableQueueSubmissions::default(),
    );
    service
        .send_message(send_request("thread", "retry-persist", "queued"))
        .await
        .unwrap();
    {
        let mut threads = service.threads.write().await;
        let runtime = threads.get_mut("thread").unwrap();
        runtime.thread_running = false;
        runtime.active_turn_id = None;
    }
    std::fs::remove_file(&path).unwrap();
    std::fs::create_dir(&path).unwrap();

    service.drain_thread_queue("thread".to_string()).await;
    assert_eq!(
        service
            .threads
            .read()
            .await
            .get("thread")
            .unwrap()
            .items
            .len(),
        1,
    );
    assert!(!service
        .submission_pending
        .lock()
        .await
        .contains_key("retry-persist"));

    std::fs::remove_dir(&path).unwrap();
    let call = tokio::time::timeout(std::time::Duration::from_secs(2), calls.turn_start.recv())
        .await
        .expect("retry backoff elapsed")
        .expect("queued turn retried");
    let durable = BridgeQueueService::load_submission_store(&path)
        .await
        .unwrap();
    assert_eq!(
        durable.pending.get("retry-persist").map(String::as_str),
        Some("thread"),
    );
    call.response.send(Ok("turn-retried".to_string())).unwrap();
    tokio::time::timeout(std::time::Duration::from_secs(1), async {
        loop {
            if service
                .submission_results
                .lock()
                .await
                .get("retry-persist")
                .is_some_and(|receipt| {
                    matches!(receipt.disposition, BridgeThreadQueueDisposition::Sent)
                })
            {
                break;
            }
            tokio::task::yield_now().await;
        }
    })
    .await
    .expect("retried dispatch settles");
    let _ = std::fs::remove_dir_all(directory);
}

#[tokio::test]
async fn indeterminate_immediate_and_queued_dispatches_remain_reserved_without_replay() {
    let (backend, mut calls) = fake_dispatcher();
    {
        let mut snapshot = backend.snapshot.lock().unwrap();
        snapshot.session.active_run_id = None;
        snapshot.session.active_source_turn_id = None;
        snapshot.session.active_generation = None;
    }
    let service = BridgeQueueService::new(backend.clone(), Arc::new(ClientHub::new()));
    let immediate = tokio::spawn({
        let service = service.clone();
        async move {
            service
                .send_message(send_request("immediate", "ambiguous-now", "content"))
                .await
        }
    });
    calls
        .turn_start
        .recv()
        .await
        .expect("immediate dispatch")
        .response
        .send(Err(format!(
            "{INDETERMINATE_OPERATION_PREFIX}connection closed",
        )))
        .unwrap();
    assert!(immediate
        .await
        .unwrap()
        .expect_err("ambiguous dispatch fails")
        .starts_with(INDETERMINATE_OPERATION_PREFIX));
    assert!(service
        .send_message(send_request("immediate", "ambiguous-now", "retry"))
        .await
        .expect_err("same submission remains reserved")
        .contains("outcome is indeterminate"));
    assert!(calls.turn_start.try_recv().is_err());

    {
        let mut snapshot = backend.snapshot.lock().unwrap();
        snapshot.session.active_run_id = Some("run".to_string());
        snapshot.session.active_source_turn_id = Some("turn".to_string());
        snapshot.session.active_generation = Some(1);
    }
    let queued = service
        .send_message(send_request("queued", "ambiguous-later", "queued"))
        .await
        .unwrap();
    {
        let mut threads = service.threads.write().await;
        let runtime = threads.get_mut("queued").unwrap();
        runtime.thread_running = false;
        runtime.active_turn_id = None;
    }
    let drain = tokio::spawn({
        let service = service.clone();
        async move { service.drain_thread_queue("queued".to_string()).await }
    });
    calls
        .turn_start
        .recv()
        .await
        .expect("queued dispatch")
        .response
        .send(Err(format!(
            "{INDETERMINATE_OPERATION_PREFIX}response dropped",
        )))
        .unwrap();
    drain.await.unwrap();

    assert!(service
        .threads
        .read()
        .await
        .get("queued")
        .unwrap()
        .items
        .is_empty());
    assert!(service
        .send_message(send_request("queued", "ambiguous-later", "retry"))
        .await
        .expect_err("queued submission remains reserved")
        .contains("outcome is indeterminate"));
    assert!(calls.turn_start.try_recv().is_err());
    assert!(matches!(
        queued.disposition,
        BridgeThreadQueueDisposition::Queued
    ));
}

#[tokio::test]
async fn cancellation_persistence_failure_still_broadcasts_and_resumes_dispatch() {
    let directory = std::env::temp_dir().join(format!(
        "dappercode-queue-cancel-persist-failure-{}",
        uuid::Uuid::new_v4(),
    ));
    std::fs::create_dir(&directory).unwrap();
    let path = directory.join("queue.json");
    let (backend, mut calls) = fake_dispatcher();
    let service = BridgeQueueService::with_submission_store(
        backend,
        Arc::new(ClientHub::new()),
        Some(path.clone()),
        DurableQueueSubmissions::default(),
    );
    let first = service
        .send_message(send_request("thread", "cancel-first", "first"))
        .await
        .unwrap();
    service
        .send_message(send_request("thread", "dispatch-second", "second"))
        .await
        .unwrap();
    {
        let mut threads = service.threads.write().await;
        let runtime = threads.get_mut("thread").unwrap();
        runtime.thread_running = false;
        runtime.active_turn_id = None;
    }
    std::fs::remove_file(&path).unwrap();
    std::fs::create_dir(&path).unwrap();

    let cancelled = service
        .cancel_message(BridgeThreadQueueCancelRequest {
            thread_id: "thread".to_string(),
            item_id: first.queue.items[0].id.clone(),
        })
        .await
        .expect("runtime cancellation succeeds despite receipt persistence failure");
    assert_eq!(
        cancelled
            .queue
            .last_error
            .as_ref()
            .map(|error| error.operation.as_str()),
        Some("persist"),
    );
    assert_eq!(cancelled.queue.items.len(), 1);

    std::fs::remove_dir(&path).unwrap();
    let call = calls
        .turn_start
        .recv()
        .await
        .expect("remaining item dispatches after cancellation");
    call.response.send(Ok("turn-second".to_string())).unwrap();
    tokio::time::timeout(std::time::Duration::from_secs(1), async {
        loop {
            if service
                .submission_results
                .lock()
                .await
                .get("dispatch-second")
                .is_some_and(|receipt| {
                    matches!(receipt.disposition, BridgeThreadQueueDisposition::Sent)
                })
            {
                break;
            }
            tokio::task::yield_now().await;
        }
    })
    .await
    .expect("dispatch settles");
    let _ = std::fs::remove_dir_all(directory);
}

#[tokio::test]
async fn late_dispatch_blockers_keep_the_pending_steer_queued() {
    let (service, mut calls) = service_with_runtime(&[], &[]).await;

    assert_late_dispatch_blocker(&service, &mut calls, |runtime| {
        runtime.steer_dispatch_in_flight = Some(PendingSteerDispatch {
            entry: queued("other"),
            expected_turn_id: "turn".to_string(),
            expected_run_id: "run".to_string(),
            prompt_generation: 7,
            crossed_completion_boundary: false,
        });
    })
    .await;
    assert_late_dispatch_blocker(&service, &mut calls, |runtime| {
        runtime.turn_start_in_flight = true;
    })
    .await;
    assert_late_dispatch_blocker(&service, &mut calls, |runtime| {
        runtime.action_in_flight_item_id = Some("action".to_string());
    })
    .await;
    assert_late_dispatch_blocker(&service, &mut calls, |runtime| {
        runtime.active_tool_call_ids.insert("tool".to_string());
    })
    .await;
    assert_late_dispatch_blocker(&service, &mut calls, |runtime| {
        runtime.live_generation_known = false;
    })
    .await;
    assert_late_dispatch_blocker(&service, &mut calls, |runtime| {
        runtime.thread_running = false;
    })
    .await;
    assert_late_dispatch_blocker(&service, &mut calls, |runtime| {
        runtime.pending_approval_ids.insert("approval".to_string());
    })
    .await;
    assert_late_dispatch_blocker(&service, &mut calls, |runtime| {
        runtime
            .pending_user_input_ids
            .insert("elicitation".to_string());
    })
    .await;
}

#[tokio::test]
async fn scheduled_submission_guards_reject_reserved_content_and_unreserved_ids() {
    let (backend, _) = fake_dispatcher();
    let service = BridgeQueueService::new(backend, Arc::new(ClientHub::new()));
    let (envelope, _, _) = agent_message_fixture("scheduled-forgery");
    let encoded = envelope.encode().expect("agent message envelope");
    let scheduled_id = format!(
        "{SCHEDULED_PROMPT_SUBMISSION_PREFIX}{}",
        uuid::Uuid::new_v4(),
    );

    assert_eq!(
        service
            .send_scheduled_prompt(send_request("thread", &scheduled_id, &encoded))
            .await
            .unwrap_err(),
        "agent message envelopes are reserved for the bridge",
    );
    assert_eq!(
        service
            .send_scheduled_prompt(send_request("thread", "ordinary-id", "prompt"))
            .await
            .unwrap_err(),
        "scheduled prompt submission ID must use the reserved prefix",
    );

    let admission = service.retirement_fence.admit("thread").await.unwrap();
    assert_eq!(
        service
            .send_scheduled_prompt_admitted(
                send_request("thread", &scheduled_id, &encoded),
                &admission,
            )
            .await
            .unwrap_err(),
        "agent message envelopes are reserved for the bridge",
    );
    assert_eq!(
        service
            .send_scheduled_prompt_admitted(
                send_request("thread", "ordinary-id", "prompt"),
                &admission,
            )
            .await
            .unwrap_err(),
        "scheduled prompt submission ID must use the reserved prefix",
    );
}

#[tokio::test]
async fn deleted_fence_requires_confirmation_and_survives_later_rollback() {
    let fence = Arc::new(ThreadRetirementFence::default());
    let thread_ids = vec!["thread".to_string()];
    let cancelled = fence.begin(&thread_ids).await;
    assert!(!fence.is_deleted("thread"));
    drop(cancelled);
    assert!(!fence.is_deleted("thread"));
    fence.begin(&thread_ids).await.finish().await;
    assert!(!fence.is_deleted("thread"));
    let overlapping = fence.begin(&thread_ids).await;
    fence.begin(&thread_ids).await.finish_deleted().await;
    assert!(fence.is_deleted("thread"));
    drop(overlapping);
    assert!(fence.is_deleted("thread"));
    assert!(!fence.is_deleted("unrelated"));
}

#[tokio::test]
async fn volatile_and_durable_submission_ownership_is_bounded_and_thread_scoped() {
    let mut order = VecDeque::from([
        "duplicate".to_string(),
        "stale".to_string(),
        "duplicate".to_string(),
    ]);
    normalize_queue_pending(
        &HashMap::from([
            ("duplicate".to_string(), "thread".to_string()),
            ("missing".to_string(), "thread".to_string()),
        ]),
        &mut order,
    )
    .unwrap();
    assert_eq!(
        order,
        VecDeque::from(["duplicate".to_string(), "missing".to_string()]),
    );

    let (backend, _) = fake_dispatcher();
    let service = BridgeQueueService::new(backend, Arc::new(ClientHub::new()));
    let first_lease = service
        .retirement_fence
        .begin(&["thread".to_string()])
        .await;
    let second_lease = service
        .retirement_fence
        .begin(&["thread".to_string()])
        .await;
    first_lease.finish().await;
    assert_eq!(
        service.retirement_fence.admit("thread").await.unwrap_err(),
        "thread is being deleted",
    );
    second_lease.finish().await;
    drop(service.retirement_fence.admit("thread").await.unwrap());

    service
        .submission_volatile_pending
        .lock()
        .await
        .insert("volatile".to_string(), "thread".to_string());
    assert!(service
        .lookup_submission("volatile", "thread")
        .await
        .unwrap_err()
        .contains("already being queued"));
    assert!(service
        .lookup_submission("volatile", "other")
        .await
        .unwrap_err()
        .contains("another thread"));
    assert!(service
        .reserve_submission("volatile", "thread", false)
        .await
        .unwrap_err()
        .contains("already being queued"));
    assert!(service
        .reserve_submission("volatile", "other", false)
        .await
        .unwrap_err()
        .contains("another thread"));
    assert!(service
        .mark_submission_dispatch_pending("volatile", "other")
        .await
        .unwrap_err()
        .contains("another thread"));
    service.submission_volatile_pending.lock().await.clear();

    service
        .submission_pending
        .lock()
        .await
        .insert("dispatch".to_string(), "thread".to_string());
    assert!(service
        .mark_submission_dispatch_pending("dispatch", "other")
        .await
        .unwrap_err()
        .contains("another thread"));
    service.submission_pending.lock().await.clear();

    {
        let mut pending = service.submission_pending.lock().await;
        for index in 0..SUBMISSION_DEDUPE_LIMIT {
            pending.insert(format!("pending-{index}"), "thread".to_string());
        }
    }
    assert!(service
        .mark_submission_dispatch_pending("over-limit", "thread")
        .await
        .unwrap_err()
        .contains("admission limit"));
}

#[tokio::test]
async fn reconciliation_of_a_completed_submission_releases_the_receipt_lock() {
    let (backend, _) = fake_dispatcher();
    let service = BridgeQueueService::new(backend, Arc::new(ClientHub::new()));
    service.submission_results.lock().await.insert(
        "completed".to_string(),
        BridgeQueueSubmissionReceipt {
            submission_id: "completed".to_string(),
            thread_id: "owner".to_string(),
            disposition: BridgeThreadQueueDisposition::Sent,
            turn_id: Some("turn".to_string()),
        },
    );

    let result = tokio::time::timeout(
        Duration::from_secs(1),
        service.reconcile_indeterminate_submission("owner", "completed"),
    )
    .await
    .expect("reconciliation must not deadlock while persisting the receipt")
    .unwrap()
    .expect("the completed submission must be returned");
    assert_eq!(result.submission_id, "completed");
    assert!(matches!(
        result.disposition,
        BridgeThreadQueueDisposition::Sent
    ));
    assert_eq!(result.turn_id.as_deref(), Some("turn"));
    assert!(service.submission_results.try_lock().is_ok());
    assert!(service.submission_persist.try_lock().is_ok());
}

#[tokio::test]
async fn cancellation_and_reconciliation_reject_cross_thread_receipts_and_reservations() {
    let (backend, _) = fake_dispatcher();
    let service = BridgeQueueService::new(backend, Arc::new(ClientHub::new()));
    let receipt = |submission_id: &str| BridgeQueueSubmissionReceipt {
        submission_id: submission_id.to_string(),
        thread_id: "owner".to_string(),
        disposition: BridgeThreadQueueDisposition::Sent,
        turn_id: Some("turn".to_string()),
    };

    service
        .submission_results
        .lock()
        .await
        .insert("cancel-receipt".to_string(), receipt("cancel-receipt"));
    assert!(service
        .cancel_submission("other", "cancel-receipt")
        .await
        .unwrap_err()
        .contains("another thread"));
    service.submission_results.lock().await.clear();

    service
        .submission_pending
        .lock()
        .await
        .insert("cancel-pending".to_string(), "owner".to_string());
    assert!(service
        .cancel_submission("other", "cancel-pending")
        .await
        .unwrap_err()
        .contains("another thread"));
    assert_eq!(
        service
            .cancel_submission("owner", "cancel-pending")
            .await
            .unwrap(),
        QueueSubmissionCancelOutcome::Sent,
    );

    service.submission_results.lock().await.insert(
        "reconcile-receipt".to_string(),
        receipt("reconcile-receipt"),
    );
    assert!(service
        .reconcile_indeterminate_submission("other", "reconcile-receipt")
        .await
        .unwrap_err()
        .contains("another thread"));
    service.submission_results.lock().await.clear();

    service
        .submission_pending
        .lock()
        .await
        .insert("reconcile-pending".to_string(), "owner".to_string());
    assert!(service
        .reconcile_indeterminate_submission("other", "reconcile-pending")
        .await
        .unwrap_err()
        .contains("another thread"));

    service
        .submission_results
        .lock()
        .await
        .insert("not-sent".to_string(), receipt("not-sent"));
    assert!(!service
        .submission_was_sent("other", "not-sent")
        .await
        .unwrap());

    service
        .retire_threads(&["retired".to_string()])
        .await
        .unwrap();
}

#[tokio::test]
async fn definitive_settlement_shutdown_preserves_scheduled_failures_and_wakes_waiters() {
    let (backend, _) = fake_dispatcher();
    let service = BridgeQueueService::new(backend, Arc::new(ClientHub::new()));
    service
        .submission_pending
        .lock()
        .await
        .insert("owned".to_string(), "owner".to_string());
    assert!(service
        .settle_interrupted_definitive_failure("other", "owned", "failed")
        .await
        .unwrap_err()
        .contains("another thread"));

    let guard = service.track_definitive_settlement();
    let wait = tokio::spawn({
        let service = service.clone();
        async move { service.wait_for_definitive_settlements().await }
    });
    tokio::task::yield_now().await;
    assert!(!wait.is_finished());
    drop(guard);
    wait.await.unwrap();

    let directory = std::env::current_dir()
        .unwrap()
        .join("target")
        .join(format!(
            "queue-definitive-shutdown-{}",
            uuid::Uuid::new_v4(),
        ));
    let path = directory.join("queue.json");
    std::fs::create_dir_all(&path).unwrap();
    let (backend, _) = fake_dispatcher();
    let service = BridgeQueueService::with_submission_store(
        backend,
        Arc::new(ClientHub::new()),
        Some(path),
        DurableQueueSubmissions::default(),
    );
    let submission_id = format!(
        "{SCHEDULED_PROMPT_SUBMISSION_PREFIX}{}",
        uuid::Uuid::new_v4(),
    );
    service
        .submission_pending
        .lock()
        .await
        .insert(submission_id.clone(), "thread".to_string());
    service.begin_definitive_settlement_shutdown();
    assert!(service
        .settle_interrupted_definitive_failure("thread", &submission_id, "dispatch failed",)
        .await
        .unwrap_err()
        .contains(DEFINITIVE_SETTLEMENT_INTERRUPTED_PREFIX));
    assert!(service
        .interrupted_definitive_settlements()
        .await
        .contains_key(&submission_id));
    service
        .submission_pending
        .lock()
        .await
        .insert("ordinary-submission".to_string(), "thread".to_string());
    assert!(service
        .settle_interrupted_definitive_failure("thread", "ordinary-submission", "dispatch failed",)
        .await
        .unwrap_err()
        .contains("failed to persist queue idempotency state"));
    assert!(!service
        .interrupted_definitive_settlements()
        .await
        .contains_key("ordinary-submission"));
    let _ = std::fs::remove_dir_all(directory);
}
