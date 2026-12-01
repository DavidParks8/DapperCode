import type {
  BridgeQueuedMessage,
  BridgeThreadQueueActionResponse,
  BridgeThreadQueueError,
  BridgeThreadQueueSendResponse,
  BridgeThreadQueueState,
} from '@bridge/types/types';
import type { LocalThread } from '../runtime/types';
import { failure, LOCAL_RPC_ERROR, LocalRpcError } from './errors';
import type { LocalNotification } from './events';
import { readInputText, readParam, readRecord, type RpcParams } from './params';
import type { LocalAgentPort } from './port';
import { startLocalTurn } from './turnStart';

const MAX_QUEUED_ITEMS_PER_THREAD = 64;
const MAX_QUEUED_CONTENT_CHARS = 100_000;

export const LOCAL_QUEUE_METHODS = [
  'bridge/thread/queue/send',
  'bridge/thread/queue/read',
  'bridge/thread/queue/steer',
  'bridge/thread/queue/cancel',
  'bridge/thread/queue/edit/start',
  'bridge/thread/queue/edit/commit',
  'bridge/thread/queue/edit/cancel',
] as const;

export function createLocalQueueHandlers(
  queue: LocalThreadQueue,
  requireThread: (params: RpcParams) => LocalThread,
): Record<(typeof LOCAL_QUEUE_METHODS)[number], (params: RpcParams) => unknown> {
  return {
    'bridge/thread/queue/send': (params) => {
      const thread = requireThread(params);
      const submissionId = readParam(params, 'submissionId') ?? `queue-${Date.now().toString(36)}`;
      const turnStart = readRecord(params['turnStart']);
      const content =
        typeof params['content'] === 'string' ? params['content'] : readInputText(turnStart);
      return queue.send(thread, content, submissionId, turnStart);
    },
    'bridge/thread/queue/read': (params) => queue.read(readParam(params, 'threadId') ?? ''),
    'bridge/thread/queue/steer': (params) =>
      queue.steer(requireThread(params), readParam(params, 'itemId') ?? ''),
    'bridge/thread/queue/cancel': (params) =>
      queue.cancel(requireThread(params), readParam(params, 'itemId') ?? ''),
    'bridge/thread/queue/edit/start': (params) =>
      queue.startEdit(requireThread(params), readParam(params, 'itemId') ?? ''),
    'bridge/thread/queue/edit/commit': (params) =>
      queue.commitEdit(
        requireThread(params),
        readParam(params, 'itemId') ?? '',
        typeof params['content'] === 'string' ? params['content'] : '',
      ),
    'bridge/thread/queue/edit/cancel': (params) =>
      queue.cancelEdit(requireThread(params), readParam(params, 'itemId') ?? ''),
  };
}

interface LocalQueuedEntry {
  id: string;
  submissionId: string;
  createdAt: string;
  content: string;
  turnStart: RpcParams;
}

interface ThreadQueueRuntime {
  items: LocalQueuedEntry[];
  pendingSteers: LocalQueuedEntry[];
  editingItemId: string | null;
  steeringInFlight: boolean;
  inFlightSteerId: string | null;
  dispatching: boolean;
  lastError: BridgeThreadQueueError | null;
}

const emptyRuntime = (): ThreadQueueRuntime => ({
  items: [],
  pendingSteers: [],
  editingItemId: null,
  steeringInFlight: false,
  inFlightSteerId: null,
  dispatching: false,
  lastError: null,
});

const toPublicItem = ({ id, createdAt, content }: LocalQueuedEntry): BridgeQueuedMessage => ({
  id,
  createdAt,
  content,
});

const errorMessage = (error: unknown): string =>
  error instanceof Error ? error.message : String(error);

function invalidQueueParam(message: string): LocalRpcError {
  return new LocalRpcError(LOCAL_RPC_ERROR.invalidParams, message, { error: 'on_device_failed' });
}

function requireQueueContent(content: string): string {
  const trimmed = content.trim();
  if (!trimmed) {
    throw invalidQueueParam('Enter a message.');
  }
  if (trimmed.length > MAX_QUEUED_CONTENT_CHARS) {
    throw invalidQueueParam(
      `Enter a message of at most ${String(MAX_QUEUED_CONTENT_CHARS)} characters.`,
    );
  }
  return trimmed;
}

function busyOtherChatError(threadId: string | null): LocalRpcError {
  return new LocalRpcError(
    LOCAL_RPC_ERROR.serverError,
    'Another chat is running on this iPhone. Stop it or wait for it to finish.',
    { error: 'on_device_busy', threadId },
  );
}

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
    const items = state ? state.items.map(toPublicItem) : [];
    const pendingSteers = state ? state.pendingSteers.map(toPublicItem) : [];
    return {
      threadId: normalized,
      items,
      pendingSteers,
      pendingSteerCount: pendingSteers.length,
      editingItemId: state?.editingItemId ?? null,
      waitingForToolCalls: pendingSteers.length > 0 && inToolPhase,
      steeringInFlight: Boolean(state?.steeringInFlight) && !inToolPhase,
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
    const latest = this.port.thread(thread.id) ?? thread;
    const duplicate = this.findDuplicateSubmission(latest, state, submissionId);
    if (duplicate) {
      return duplicate;
    }

    const run = this.port.run();
    if (run.phase !== 'idle' && run.threadId !== thread.id) {
      throw busyOtherChatError(run.threadId);
    }
    if (this.isThreadOccupied(latest, state, run)) {
      return this.enqueueItem(thread.id, state, submissionId, trimmed, turnStart);
    }

    state.dispatching = true;
    try {
      await this.applyTurnSettings(latest, turnStart);
      const turnId = await startLocalTurn(
        this.port,
        this.port.thread(thread.id) ?? latest,
        content,
        submissionId,
      );
      state.lastError = null;
      return { submissionId, disposition: 'sent', turnId, queue: this.read(thread.id) };
    } finally {
      state.dispatching = false;
    }
  }

  steer(thread: LocalThread, itemId: string): BridgeThreadQueueActionResponse {
    const normalizedItemId = itemId.trim();
    const state = this.queues.get(thread.id);
    if (!state || !normalizedItemId) {
      throw invalidQueueParam('Queued message not found.');
    }
    if (state.editingItemId !== null) {
      throw invalidQueueParam('Finish editing the queued message before steering.');
    }
    const index = state.items.findIndex((entry) => entry.id === normalizedItemId);
    if (index < 0) {
      throw invalidQueueParam('Queued message not found.');
    }
    const run = this.port.run();
    if (run.phase !== 'idle' && run.threadId !== thread.id) {
      throw busyOtherChatError(run.threadId);
    }
    const [item] = state.items.splice(index, 1);
    if (!item) {
      throw invalidQueueParam('Queued message not found.');
    }
    state.lastError = null;
    const runningHere =
      run.threadId === thread.id &&
      run.phase !== 'idle' &&
      run.phase !== 'stopping' &&
      run.phase !== 'persisting';
    if (runningHere) {
      state.pendingSteers.push(item);
      const queue = this.broadcast(thread.id);
      void this.drainSteers(thread.id);
      return { ok: true, queue };
    }
    // If the turn already settled while the message stayed queued, start it as the next turn.
    state.items.unshift(item);
    const queue = this.broadcast(thread.id);
    void this.dispatchNext(thread.id);
    return { ok: true, queue };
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
      this.removeById(state.items, normalizedItemId) ||
      this.removeById(state.pendingSteers, normalizedItemId);
    if (!removed) {
      throw invalidQueueParam('Queued message not found.');
    }
    if (state.editingItemId === normalizedItemId) {
      state.editingItemId = null;
    }
    state.lastError = null;
    const queue = this.broadcast(thread.id);
    this.maybeAutoDispatch(thread.id);
    return { ok: true, queue };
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
    state.lastError = null;
    const queue = this.broadcast(thread.id);
    this.maybeAutoDispatch(thread.id, true);
    return { ok: true, queue };
  }

  cancelEdit(thread: LocalThread, itemId: string): BridgeThreadQueueActionResponse {
    const normalizedItemId = itemId.trim();
    const state = this.queues.get(thread.id);
    if (!state || state.editingItemId !== normalizedItemId) {
      throw invalidQueueParam('This queued message is no longer being edited.');
    }
    state.editingItemId = null;
    state.lastError = null;
    const queue = this.broadcast(thread.id);
    this.maybeAutoDispatch(thread.id);
    return { ok: true, queue };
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
        if (state.pendingSteers.length > 0) {
          this.broadcastIfChanged(threadId);
          if (!state.steeringInFlight) {
            void this.drainSteers(threadId);
          }
        }
        continue;
      }
      if (run.phase === 'idle') {
        if (!state.steeringInFlight && state.pendingSteers.length > 0) {
          state.items.unshift(...state.pendingSteers.splice(0));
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

  private isThreadOccupied(
    thread: LocalThread,
    state: ThreadQueueRuntime,
    run: ReturnType<LocalAgentPort['run']>,
  ): boolean {
    return (
      (run.phase !== 'idle' && run.threadId === thread.id) ||
      thread.status === 'running' ||
      state.dispatching ||
      state.items.length > 0 ||
      state.pendingSteers.length > 0 ||
      state.editingItemId !== null
    );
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
      state = emptyRuntime();
      this.queues.set(threadId, state);
    }
    return state;
  }

  private removeById(list: LocalQueuedEntry[], itemId: string): boolean {
    const index = list.findIndex((entry) => entry.id === itemId);
    if (index < 0) {
      return false;
    }
    list.splice(index, 1);
    return true;
  }

  private maybeAutoDispatch(threadId: string, allowAfterInterrupt = false): void {
    const state = this.queues.get(threadId);
    const thread = this.port.thread(threadId);
    if (
      !state ||
      !thread ||
      this.port.run().phase !== 'idle' ||
      state.editingItemId !== null ||
      state.dispatching ||
      state.steeringInFlight ||
      state.items.length === 0
    ) {
      return;
    }
    if (
      thread.status === 'complete' ||
      thread.status === 'idle' ||
      (allowAfterInterrupt && thread.status === 'interrupted')
    ) {
      void this.dispatchNext(threadId);
    }
  }

  private async drainSteers(threadId: string): Promise<void> {
    const state = this.queues.get(threadId);
    if (!state || state.steeringInFlight) {
      return;
    }
    while (state.pendingSteers.length > 0) {
      const thread = this.port.thread(threadId);
      const run = this.port.run();
      if (!thread) {
        this.clear(threadId);
        return;
      }
      if (
        run.threadId !== threadId ||
        run.phase === 'idle' ||
        run.phase === 'stopping' ||
        run.phase === 'persisting'
      ) {
        return;
      }
      if (thread.status !== 'running' || run.phase === 'approval' || run.phase === 'input') {
        this.broadcastIfChanged(threadId);
        return;
      }
      const item = state.pendingSteers[0];
      if (!item) {
        return;
      }
      state.steeringInFlight = true;
      state.inFlightSteerId = item.id;
      this.broadcast(threadId);
      try {
        const delivered = await this.port.steer(threadId, item.content, item.submissionId);
        state.steeringInFlight = false;
        state.inFlightSteerId = null;
        this.removeById(state.pendingSteers, item.id);
        if (delivered) {
          state.lastError = null;
          this.broadcast(threadId);
          continue;
        }
        state.items.unshift(item);
        this.broadcast(threadId);
        this.maybeAutoDispatch(threadId);
        return;
      } catch (error) {
        state.steeringInFlight = false;
        state.inFlightSteerId = null;
        this.removeById(state.pendingSteers, item.id);
        state.items.unshift(item);
        state.lastError = {
          message: errorMessage(failure(error)),
          operation: 'steer',
          at: new Date().toISOString(),
          itemId: item.id,
        };
        this.broadcast(threadId);
        return;
      }
    }
  }

  private async dispatchNext(threadId: string): Promise<void> {
    const state = this.queues.get(threadId);
    const thread = this.port.thread(threadId);
    if (
      !state ||
      !thread ||
      this.port.run().phase !== 'idle' ||
      state.dispatching ||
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
    state.lastError = null;
    this.broadcast(threadId);
    try {
      await this.applyTurnSettings(thread, item.turnStart);
      this.onQueuedDispatch?.(item.submissionId);
      await startLocalTurn(
        this.port,
        this.port.thread(threadId) ?? thread,
        item.content,
        item.submissionId,
      );
    } catch (error) {
      state.items.unshift(item);
      state.lastError = {
        message: errorMessage(failure(error)),
        operation: 'send',
        at: new Date().toISOString(),
        itemId: item.id,
      };
      this.broadcast(threadId);
    } finally {
      state.dispatching = false;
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
