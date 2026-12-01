import type {
  BridgeThreadQueueActionResponse,
  BridgeThreadQueueSendResponse,
  BridgeThreadQueueState,
} from '@bridge/types/types';
import type { LocalThread } from '../runtime/types';
import { failure, LOCAL_RPC_ERROR, LocalRpcError } from './errors';
import type { LocalNotification } from './events';
import type { RpcParams } from './params';
import type { LocalAgentPort } from './port';
import {
  busyOtherChatError,
  canAutoDispatchQueue,
  emptyQueueRuntime,
  findOtherDispatchingThread,
  hasAnyQueueDispatchInFlight,
  invalidQueueParam,
  isQueueThreadOccupied,
  MAX_QUEUED_ITEMS_PER_THREAD,
  queueErrorMessage,
  removeQueuedEntryById,
  requeueUnsettledSteers,
  requireQueueContent,
  STEER_WAIT_PHASES,
  takeQueuedEntryById,
  toPublicQueueItem,
  WINDING_DOWN_PHASES,
  type LocalQueuedEntry,
  type ThreadQueueRuntime,
} from './queueHandlers';
import { startLocalTurn } from './turnStart';

/**
 * In-process message queue and mid-turn steering coordinator for the on-device transport.
 * Mirrors the Rust bridge's `bridge/thread/queue/*` contract so the shared mobile composer and
 * steer card work identically on device.
 */
export class LocalThreadQueue {
  private readonly queues = new Map<string, ThreadQueueRuntime>();
  private readonly lastPublished = new Map<string, string>();
  private nextId = 0;

  constructor(
    private readonly port: LocalAgentPort,
    private readonly applyTurnSettings: (
      thread: LocalThread,
      turnStart: RpcParams,
    ) => Promise<void>,
    private readonly publish: (notification: LocalNotification) => void,
    private readonly onQueuedDispatch?: (submissionId: string) => void,
  ) {}

  read(threadId: string): BridgeThreadQueueState {
    const normalized = threadId.trim();
    const state = normalized ? this.queues.get(normalized) : undefined;
    const run = this.port.run();
    const inToolPhase = Boolean(normalized) && run.threadId === normalized && run.phase === 'tool';
    const items = state ? state.items.map(toPublicQueueItem) : [];
    const pendingSteers = state ? state.pendingSteers.map(toPublicQueueItem) : [];
    return {
      threadId: normalized,
      items,
      pendingSteers,
      pendingSteerCount: pendingSteers.length,
      editingItemId: state?.editingItemId ?? null,
      waitingForToolCalls: pendingSteers.length > 0 && inToolPhase,
      steeringInFlight: Boolean(state?.steeringInFlight),
      lastError: state?.lastError ?? null,
    };
  }

  async send(
    thread: LocalThread,
    content: string,
    submissionId: string,
    turnStart: RpcParams,
  ): Promise<BridgeThreadQueueSendResponse> {
    const trimmed = requireQueueContent(content);
    const state = this.stateFor(thread.id);
    if (
      state.dispatching &&
      state.dispatchingSubmissionId === submissionId &&
      state.dispatchingPromise
    ) {
      return state.dispatchingPromise;
    }
    const latest = this.port.thread(thread.id) ?? thread;
    const duplicate = this.findDuplicateSubmission(latest, state, submissionId);
    if (duplicate) {
      return duplicate;
    }

    const run = this.requireNoOtherThreadBusy(thread.id);
    if (isQueueThreadOccupied(latest, state, run)) {
      return this.enqueueItem(thread.id, state, submissionId, trimmed, turnStart);
    }

    const task = this.dispatchImmediate(thread.id, latest, state, trimmed, submissionId, turnStart);
    state.dispatchingPromise = task;
    return task;
  }

  private requireNoOtherThreadBusy(threadId: string) {
    const run = this.port.run();
    if (run.phase !== 'idle' && run.threadId !== threadId) {
      throw busyOtherChatError(run.threadId);
    }
    const otherDispatch = findOtherDispatchingThread(this.queues, threadId);
    if (otherDispatch) {
      throw busyOtherChatError(otherDispatch);
    }
    return run;
  }

  private async dispatchImmediate(
    threadId: string,
    latest: LocalThread,
    state: ThreadQueueRuntime,
    content: string,
    submissionId: string,
    turnStart: RpcParams,
  ): Promise<BridgeThreadQueueSendResponse> {
    state.dispatching = true;
    state.dispatchingSubmissionId = submissionId;
    let finished = false;
    try {
      await this.applyTurnSettings(latest, turnStart);
      if (!this.isCurrent(threadId, state)) {
        throw new LocalRpcError(LOCAL_RPC_ERROR.notFound, 'Thread not found', {
          error: 'thread_not_found',
          threadId,
        });
      }
      const turnId = await startLocalTurn(
        this.port,
        this.port.thread(threadId) ?? latest,
        content,
        submissionId,
      );
      state.lastError = null;
      finished = true;
      this.finishDispatch(threadId, state, true);
      return { submissionId, disposition: 'sent', turnId, queue: this.read(threadId) };
    } finally {
      if (!finished) {
        this.finishDispatch(threadId, state, false);
      }
    }
  }

  steer(thread: LocalThread, itemId: string): BridgeThreadQueueActionResponse {
    const state = this.queues.get(thread.id);
    if (!state) {
      throw invalidQueueParam('Queued message not found.');
    }
    if (state.editingItemId !== null) {
      throw invalidQueueParam('Finish editing the queued message before steering.');
    }
    const run = this.requireNoOtherThreadBusy(thread.id);
    const item = takeQueuedEntryById(state, itemId.trim());
    state.lastError = null;
    const sameThread = run.threadId === thread.id;
    if (sameThread && WINDING_DOWN_PHASES.has(run.phase)) {
      state.items.unshift(item);
      state.forceDispatchItemId = item.id;
      return { ok: true, queue: this.broadcast(thread.id) };
    }
    if ((sameThread && run.phase !== 'idle') || state.dispatching) {
      state.pendingSteers.push(item);
      void this.drainSteers(thread.id);
      this.broadcastIfChanged(thread.id);
      return { ok: true, queue: this.read(thread.id) };
    }
    state.items.unshift(item);
    if (state.steeringInFlight) {
      state.forceDispatchItemId = item.id;
      return { ok: true, queue: this.broadcast(thread.id) };
    }
    void this.dispatchNext(thread.id);
    this.broadcastIfChanged(thread.id);
    return { ok: true, queue: this.read(thread.id) };
  }

  cancel(thread: LocalThread, itemId: string): BridgeThreadQueueActionResponse {
    const normalizedItemId = itemId.trim();
    const state = this.queues.get(thread.id);
    if (!state || !normalizedItemId) {
      throw invalidQueueParam('Queued message not found.');
    }
    if (state.inFlightSteerId === normalizedItemId) {
      throw invalidQueueParam('Cannot cancel a steer already dispatched to the agent.');
    }
    const removed =
      removeQueuedEntryById(state.items, normalizedItemId) ||
      removeQueuedEntryById(state.pendingSteers, normalizedItemId);
    if (!removed) {
      throw invalidQueueParam('Queued message not found.');
    }
    if (state.editingItemId === normalizedItemId) {
      state.editingItemId = null;
    }
    if (state.forceDispatchItemId === normalizedItemId) {
      state.forceDispatchItemId = null;
    }
    if (state.items.length === 0 && state.pendingSteers.length === 0) {
      state.autoDispatchPaused = false;
    }
    state.lastError = null;
    this.maybeAutoDispatch(thread.id);
    this.broadcastIfChanged(thread.id);
    return { ok: true, queue: this.read(thread.id) };
  }

  startEdit(thread: LocalThread, itemId: string): BridgeThreadQueueActionResponse {
    const normalizedItemId = itemId.trim();
    const state = this.queues.get(thread.id);
    if (
      !state ||
      !normalizedItemId ||
      !state.items.some((entry) => entry.id === normalizedItemId)
    ) {
      throw invalidQueueParam('Queued message not found.');
    }
    if (state.steeringInFlight) {
      throw invalidQueueParam('Wait for steering to finish before editing.');
    }
    if (state.editingItemId !== null && state.editingItemId !== normalizedItemId) {
      throw invalidQueueParam('Finish editing the current queued message first.');
    }
    state.editingItemId = normalizedItemId;
    if (state.forceDispatchItemId === normalizedItemId) {
      state.forceDispatchItemId = null;
    }
    state.lastError = null;
    return { ok: true, queue: this.broadcast(thread.id) };
  }

  commitEdit(
    thread: LocalThread,
    itemId: string,
    content: string,
  ): BridgeThreadQueueActionResponse {
    const normalizedItemId = itemId.trim();
    const trimmed = requireQueueContent(content);
    const state = this.queues.get(thread.id);
    const item = state?.items.find((entry) => entry.id === normalizedItemId);
    if (!state || !item || state.editingItemId !== normalizedItemId) {
      throw invalidQueueParam('This queued message is no longer being edited.');
    }
    item.content = trimmed;
    state.editingItemId = null;
    state.autoDispatchPaused = false;
    state.lastError = null;
    this.maybeAutoDispatch(thread.id, true);
    this.broadcastIfChanged(thread.id);
    return { ok: true, queue: this.read(thread.id) };
  }

  cancelEdit(thread: LocalThread, itemId: string): BridgeThreadQueueActionResponse {
    const normalizedItemId = itemId.trim();
    const state = this.queues.get(thread.id);
    if (!state || state.editingItemId !== normalizedItemId) {
      throw invalidQueueParam('This queued message is no longer being edited.');
    }
    state.editingItemId = null;
    state.lastError = null;
    this.maybeAutoDispatch(thread.id);
    this.broadcastIfChanged(thread.id);
    return { ok: true, queue: this.read(thread.id) };
  }

  pauseAutoDispatch(threadId: string): void {
    const state = this.queues.get(threadId);
    if (state && (state.items.length > 0 || state.pendingSteers.length > 0)) {
      state.autoDispatchPaused = true;
    }
  }

  clear(threadId: string): void {
    this.queues.delete(threadId);
    this.lastPublished.delete(threadId);
  }

  /** Syncs queue state with runtime transitions (tool barrier, interactions, run settlement). */
  onRuntimeChanged(): void {
    const run = this.port.run();
    for (const [threadId, state] of [...this.queues]) {
      const thread = this.port.thread(threadId);
      if (!thread) {
        this.clear(threadId);
        continue;
      }
      if (run.threadId === threadId && run.phase !== 'idle') {
        if (thread.status === 'running' && !WINDING_DOWN_PHASES.has(run.phase)) {
          state.autoDispatchPaused = false;
        }
        if (state.pendingSteers.length > 0) {
          this.broadcastIfChanged(threadId);
          if (!state.steeringInFlight) {
            void this.drainSteers(threadId);
          }
        }
        continue;
      }
      if (run.phase === 'idle') {
        if (!state.dispatching && !state.steeringInFlight && state.pendingSteers.length > 0) {
          requeueUnsettledSteers(state, state.pendingSteers.splice(0));
          this.broadcast(threadId);
        }
        this.maybeAutoDispatch(threadId);
      }
    }
  }

  private findDuplicateSubmission(
    thread: LocalThread,
    state: ThreadQueueRuntime,
    submissionId: string,
  ): BridgeThreadQueueSendResponse | null {
    const inQueue =
      state.dispatchingSubmissionId === submissionId ||
      state.items.some((entry) => entry.submissionId === submissionId) ||
      state.pendingSteers.some((entry) => entry.submissionId === submissionId);
    if (inQueue) {
      return { submissionId, disposition: 'queued', turnId: null, queue: this.read(thread.id) };
    }
    if (thread.messages.some((message) => message.id === `user-${submissionId}`)) {
      return {
        submissionId,
        disposition: 'sent',
        turnId: thread.activeTurnId ?? `submission-${thread.lastSubmissionId ?? submissionId}`,
        queue: this.read(thread.id),
      };
    }
    return null;
  }

  private enqueueItem(
    threadId: string,
    state: ThreadQueueRuntime,
    submissionId: string,
    content: string,
    turnStart: RpcParams,
  ): BridgeThreadQueueSendResponse {
    if (state.items.length >= MAX_QUEUED_ITEMS_PER_THREAD) {
      throw new LocalRpcError(
        LOCAL_RPC_ERROR.serverError,
        `Queue limit reached for this chat (max ${String(MAX_QUEUED_ITEMS_PER_THREAD)}).`,
        { error: 'on_device_failed' },
      );
    }
    state.items.push({
      id: `local-queue-${String(++this.nextId)}`,
      submissionId,
      createdAt: new Date().toISOString(),
      content,
      turnStart,
    });
    state.lastError = null;
    return { submissionId, disposition: 'queued', turnId: null, queue: this.broadcast(threadId) };
  }

  private stateFor(threadId: string): ThreadQueueRuntime {
    let state = this.queues.get(threadId);
    if (!state) {
      state = emptyQueueRuntime();
      this.queues.set(threadId, state);
    }
    return state;
  }

  private isCurrent(threadId: string, state: ThreadQueueRuntime): boolean {
    return this.queues.get(threadId) === state && this.port.thread(threadId) !== null;
  }

  private finishDispatch(threadId: string, state: ThreadQueueRuntime, autoDispatch = true): void {
    state.dispatching = false;
    state.dispatchingSubmissionId = null;
    state.dispatchingPromise = null;
    if (!this.isCurrent(threadId, state)) {
      return;
    }
    const hasQueued = state.items.length > 0 || state.pendingSteers.length > 0;
    state.autoDispatchPaused = !autoDispatch && hasQueued;
    const run = this.port.run();
    if (run.phase === 'idle') {
      if (!state.steeringInFlight && state.pendingSteers.length > 0) {
        requeueUnsettledSteers(state, state.pendingSteers.splice(0));
        this.broadcast(threadId);
      }
      this.maybeAutoDispatch(threadId);
    } else if (
      run.threadId === threadId &&
      !state.steeringInFlight &&
      state.pendingSteers.length > 0
    ) {
      void this.drainSteers(threadId);
    }
  }

  private maybeAutoDispatch(threadId: string, allowAfterInterrupt = false): void {
    const state = this.queues.get(threadId);
    const thread = this.port.thread(threadId);
    if (
      !state ||
      !thread ||
      this.port.run().phase !== 'idle' ||
      hasAnyQueueDispatchInFlight(this.queues) ||
      !canAutoDispatchQueue(state, thread, allowAfterInterrupt)
    ) {
      return;
    }
    state.forceDispatchItemId = null;
    void this.dispatchNext(threadId);
  }

  private canDeliverSteer(threadId: string): 'ready' | 'wait' | 'stop' {
    const thread = this.port.thread(threadId);
    if (!thread) {
      this.clear(threadId);
      return 'stop';
    }
    const run = this.port.run();
    if (run.threadId !== threadId || run.phase === 'idle' || WINDING_DOWN_PHASES.has(run.phase)) {
      return 'stop';
    }
    return thread.status !== 'running' || STEER_WAIT_PHASES.has(run.phase) ? 'wait' : 'ready';
  }

  private async drainSteers(threadId: string): Promise<void> {
    const state = this.queues.get(threadId);
    if (!state || state.steeringInFlight) {
      return;
    }
    try {
      while (state.pendingSteers.length > 0) {
        const readiness = this.canDeliverSteer(threadId);
        if (readiness !== 'ready') {
          if (readiness === 'wait') {
            this.broadcastIfChanged(threadId);
          }
          return;
        }
        const item = state.pendingSteers[0];
        if (!item || !(await this.deliverOneSteer(threadId, state, item))) {
          return;
        }
      }
    } finally {
      if (
        this.isCurrent(threadId, state) &&
        this.port.run().phase === 'idle' &&
        !state.dispatching &&
        !state.steeringInFlight
      ) {
        if (state.pendingSteers.length > 0) {
          requeueUnsettledSteers(state, state.pendingSteers.splice(0));
          this.broadcast(threadId);
        }
        this.maybeAutoDispatch(threadId);
      }
    }
  }

  private async deliverOneSteer(
    threadId: string,
    state: ThreadQueueRuntime,
    item: LocalQueuedEntry,
  ): Promise<boolean> {
    state.steeringInFlight = true;
    state.inFlightSteerId = item.id;
    this.broadcast(threadId);
    try {
      this.onQueuedDispatch?.(item.submissionId);
      const delivered = await this.port.steer(threadId, item.content, item.submissionId);
      state.steeringInFlight = false;
      state.inFlightSteerId = null;
      if (!this.isCurrent(threadId, state)) {
        return false;
      }
      removeQueuedEntryById(state.pendingSteers, item.id);
      if (delivered) {
        state.lastError = null;
        this.broadcast(threadId);
        return true;
      }
      requeueUnsettledSteers(state, [item, ...state.pendingSteers.splice(0)]);
      this.broadcast(threadId);
      this.maybeAutoDispatch(threadId);
      return false;
    } catch (error) {
      state.steeringInFlight = false;
      state.inFlightSteerId = null;
      if (!this.isCurrent(threadId, state)) {
        return false;
      }
      removeQueuedEntryById(state.pendingSteers, item.id);
      const remaining = this.port.run().phase === 'idle' ? state.pendingSteers.splice(0) : [];
      requeueUnsettledSteers(state, [item, ...remaining]);
      state.lastError = {
        message: queueErrorMessage(failure(error)),
        operation: 'steer',
        at: new Date().toISOString(),
        itemId: item.id,
      };
      this.broadcast(threadId);
      return false;
    }
  }

  private async dispatchNext(threadId: string): Promise<void> {
    const state = this.queues.get(threadId);
    const thread = this.port.thread(threadId);
    if (
      !state ||
      !thread ||
      this.port.run().phase !== 'idle' ||
      hasAnyQueueDispatchInFlight(this.queues) ||
      state.steeringInFlight ||
      state.editingItemId !== null ||
      state.items.length === 0
    ) {
      return;
    }
    const item = state.items.shift();
    if (!item) {
      return;
    }
    state.dispatching = true;
    state.dispatchingSubmissionId = item.submissionId;
    state.autoDispatchPaused = false;
    state.forceDispatchItemId = null;
    state.lastError = null;
    this.broadcast(threadId);
    let finished = false;
    try {
      await this.applyTurnSettings(thread, item.turnStart);
      if (!this.isCurrent(threadId, state)) {
        return;
      }
      const latest = this.port.thread(threadId);
      if (!latest) {
        return;
      }
      this.onQueuedDispatch?.(item.submissionId);
      await startLocalTurn(this.port, latest, item.content, item.submissionId);
      finished = true;
    } catch (error) {
      if (!this.isCurrent(threadId, state)) {
        return;
      }
      state.items.unshift(item);
      state.lastError = {
        message: queueErrorMessage(failure(error)),
        operation: 'send',
        at: new Date().toISOString(),
        itemId: item.id,
      };
      this.broadcast(threadId);
    } finally {
      this.finishDispatch(threadId, state, finished);
    }
  }

  private broadcast(threadId: string): BridgeThreadQueueState {
    const snapshot = this.read(threadId);
    this.lastPublished.set(threadId, JSON.stringify(snapshot));
    this.publish({ method: 'bridge/thread/queue/updated', params: { ...snapshot } });
    return snapshot;
  }

  private broadcastIfChanged(threadId: string): void {
    const snapshot = this.read(threadId);
    const serialized = JSON.stringify(snapshot);
    if (this.lastPublished.get(threadId) === serialized) {
      return;
    }
    this.lastPublished.set(threadId, serialized);
    this.publish({ method: 'bridge/thread/queue/updated', params: { ...snapshot } });
  }
}
