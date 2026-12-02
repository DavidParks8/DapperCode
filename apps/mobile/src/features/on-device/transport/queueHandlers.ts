import type {
  BridgeQueuedMessage,
  BridgeThreadQueueError,
  BridgeThreadQueueSendResponse,
} from '@bridge/types/types';
import type { LocalThread } from '../runtime/types';
import { LOCAL_RPC_ERROR, LocalRpcError } from './errors';
import { readInputText, readParam, readRecord, type RpcParams } from './params';
import type { LocalThreadQueue } from './queue';

export const MAX_QUEUED_ITEMS_PER_THREAD = 64;
export const MAX_QUEUED_CONTENT_CHARS = 100_000;
export const WINDING_DOWN_PHASES = new Set(['stopping', 'persisting']);
export const STEER_WAIT_PHASES = new Set(['tool', 'approval', 'input']);

export interface LocalQueuedEntry {
  id: string;
  submissionId: string;
  createdAt: string;
  content: string;
  turnStart: RpcParams;
}

export interface ThreadQueueRuntime {
  items: LocalQueuedEntry[];
  pendingSteers: LocalQueuedEntry[];
  editingItemId: string | null;
  steeringInFlight: boolean;
  inFlightSteerId: string | null;
  dispatching: boolean;
  dispatchingSubmissionId: string | null;
  dispatchingPromise: Promise<BridgeThreadQueueSendResponse> | null;
  autoDispatchPaused: boolean;
  forceDispatchItemId: string | null;
  lastError: BridgeThreadQueueError | null;
}

export const emptyQueueRuntime = (): ThreadQueueRuntime => ({
  items: [],
  pendingSteers: [],
  editingItemId: null,
  steeringInFlight: false,
  inFlightSteerId: null,
  dispatching: false,
  dispatchingSubmissionId: null,
  dispatchingPromise: null,
  autoDispatchPaused: false,
  forceDispatchItemId: null,
  lastError: null,
});

export const toPublicQueueItem = ({
  id,
  createdAt,
  content,
}: LocalQueuedEntry): BridgeQueuedMessage => ({ id, createdAt, content });

export const queueErrorMessage = (error: unknown): string =>
  error instanceof Error ? error.message : String(error);

export function invalidQueueParam(message: string): LocalRpcError {
  return new LocalRpcError(LOCAL_RPC_ERROR.invalidParams, message, { error: 'on_device_failed' });
}

export function requireQueueContent(content: string): string {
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

export function busyOtherChatError(threadId: string | null): LocalRpcError {
  return new LocalRpcError(
    LOCAL_RPC_ERROR.serverError,
    'Another chat is running on this iPhone. Stop it or wait for it to finish.',
    { error: 'on_device_busy', threadId },
  );
}

export function isQueueThreadOccupied(
  thread: LocalThread,
  state: ThreadQueueRuntime,
  run: { phase: string; threadId: string | null },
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

export function removeQueuedEntryById(list: LocalQueuedEntry[], itemId: string): boolean {
  const index = list.findIndex((entry) => entry.id === itemId);
  if (index < 0) {
    return false;
  }
  list.splice(index, 1);
  return true;
}

export function canAutoDispatchQueue(
  state: ThreadQueueRuntime,
  thread: LocalThread,
  allowAfterInterrupt: boolean,
): boolean {
  if (
    state.editingItemId !== null ||
    state.steeringInFlight ||
    state.lastError !== null ||
    state.items.length === 0
  ) {
    return false;
  }
  const forced =
    state.forceDispatchItemId !== null && state.items[0]?.id === state.forceDispatchItemId;
  if (state.autoDispatchPaused && !forced && !allowAfterInterrupt) {
    return false;
  }
  return (
    forced ||
    thread.status === 'complete' ||
    thread.status === 'idle' ||
    (allowAfterInterrupt && thread.status === 'interrupted')
  );
}

/** Returns unsettled steers to the front of `items`, keeping an explicitly forced item at index 0. */
export function requeueUnsettledSteers(
  state: ThreadQueueRuntime,
  entries: readonly LocalQueuedEntry[],
): void {
  if (entries.length === 0) {
    return;
  }
  if (state.forceDispatchItemId !== null && state.items[0]?.id === state.forceDispatchItemId) {
    state.items.splice(1, 0, ...entries);
    return;
  }
  state.items.unshift(...entries);
}

export function findOtherDispatchingThread(
  queues: ReadonlyMap<string, ThreadQueueRuntime>,
  threadId: string,
): string | null {
  for (const [id, entry] of queues) {
    if (id !== threadId && entry.dispatching) {
      return id;
    }
  }
  return null;
}

export function hasAnyQueueDispatchInFlight(
  queues: ReadonlyMap<string, ThreadQueueRuntime>,
): boolean {
  for (const entry of queues.values()) {
    if (entry.dispatching) {
      return true;
    }
  }
  return false;
}

export function takeQueuedEntryById(state: ThreadQueueRuntime, itemId: string): LocalQueuedEntry {
  const index = itemId ? state.items.findIndex((entry) => entry.id === itemId) : -1;
  const [item] = index >= 0 ? state.items.splice(index, 1) : [];
  if (!item) {
    throw invalidQueueParam('Queued message not found.');
  }
  return item;
}

export function findDuplicateQueueSubmission(
  thread: LocalThread,
  state: ThreadQueueRuntime,
  submissionId: string,
  readQueue: () => BridgeThreadQueueSendResponse['queue'],
): BridgeThreadQueueSendResponse | null {
  const inQueue =
    state.dispatchingSubmissionId === submissionId ||
    state.items.some((entry) => entry.submissionId === submissionId) ||
    state.pendingSteers.some((entry) => entry.submissionId === submissionId);
  if (inQueue) {
    return { submissionId, disposition: 'queued', turnId: null, queue: readQueue() };
  }
  if (thread.messages.some((message) => message.id === `user-${submissionId}`)) {
    return {
      submissionId,
      disposition: 'sent',
      turnId: thread.activeTurnId ?? `submission-${thread.lastSubmissionId ?? submissionId}`,
      queue: readQueue(),
    };
  }
  return null;
}

export const LOCAL_QUEUE_METHODS = [
  'bridge/thread/queue/send',
  'bridge/thread/queue/read',
  'bridge/thread/queue/steer',
  'bridge/thread/queue/cancel',
  'bridge/thread/queue/edit/start',
  'bridge/thread/queue/edit/commit',
  'bridge/thread/queue/edit/cancel',
] as const;

let fallbackSubmissionSequence = 0;

export function createLocalQueueHandlers(
  queue: LocalThreadQueue,
  requireThread: (params: RpcParams) => LocalThread,
): Record<(typeof LOCAL_QUEUE_METHODS)[number], (params: RpcParams) => unknown> {
  return {
    'bridge/thread/queue/send': (params) => {
      const thread = requireThread(params);
      const submissionId =
        readParam(params, 'submissionId') ??
        `queue-${Date.now().toString(36)}-${String(++fallbackSubmissionSequence)}`;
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
