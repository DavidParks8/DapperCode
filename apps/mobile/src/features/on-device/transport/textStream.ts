import { EventType } from '@ag-ui/core';

export interface StreamTrack {
  wireId: string;
  sent: string;
  revisions: number;
}

export interface StreamState {
  openText: Set<string>;
  openReasoning: Set<string>;
  streams: Map<string, StreamTrack>;
}

export type StreamKind = 'text' | 'reasoning';
export type StreamEmitter = (event: Record<string, unknown>) => void;

function emitStartStream(
  emit: StreamEmitter,
  messageId: string,
  kind: StreamKind,
  replacesMessageId?: string,
): void {
  emit({
    ...(kind === 'text'
      ? { type: EventType.TEXT_MESSAGE_START, messageId, role: 'assistant' }
      : { type: EventType.REASONING_MESSAGE_START, messageId, role: 'reasoning' }),
    ...(replacesMessageId ? { replacesMessageId } : {}),
  });
}

function emitDelta(emit: StreamEmitter, messageId: string, kind: StreamKind, delta: string): void {
  emit({
    type: kind === 'text' ? EventType.TEXT_MESSAGE_CONTENT : EventType.REASONING_MESSAGE_CONTENT,
    messageId,
    delta,
  });
}

function emitEndStream(emit: StreamEmitter, messageId: string, kind: StreamKind): void {
  emit({
    type: kind === 'text' ? EventType.TEXT_MESSAGE_END : EventType.REASONING_MESSAGE_END,
    messageId,
  });
}

export function closeOpenReasoning(state: StreamState, emit: StreamEmitter): void {
  for (const reasoning of state.openReasoning) {
    emitEndStream(emit, reasoning, 'reasoning');
  }
  state.openReasoning.clear();
}

/**
 * Closes any empty text placeholder opened before a newer reasoning stream so that when answer
 * text later arrives, it opens a replacement wire ID positioned after the reasoning block.
 */
function supersedeEmptyTextPlaceholders(state: StreamState, emit: StreamEmitter): void {
  for (const [key, track] of state.streams) {
    if (key.startsWith('text:') && track.sent.length === 0 && state.openText.delete(track.wireId)) {
      emitEndStream(emit, track.wireId, 'text');
    }
  }
}

export function closeOpenMessages(state: StreamState, emit: StreamEmitter): void {
  closeOpenReasoning(state, emit);
  for (const messageId of state.openText) {
    emitEndStream(emit, messageId, 'text');
  }
  state.openText.clear();
}

function appendStream(
  state: StreamState,
  emit: StreamEmitter,
  key: string,
  wireId: string,
  sent: string,
  after: string,
  revisions: number,
  kind: StreamKind,
): void {
  if (after.length === sent.length) {
    return;
  }
  const open = kind === 'text' ? state.openText : state.openReasoning;
  if (kind === 'text' && (!open.has(wireId) || sent.length === 0)) {
    closeOpenReasoning(state, emit);
  }
  if (!open.has(wireId)) {
    if (kind === 'reasoning') {
      supersedeEmptyTextPlaceholders(state, emit);
    }
    open.add(wireId);
    emitStartStream(emit, wireId, kind);
  }
  emitDelta(emit, wireId, kind, after.slice(sent.length));
  state.streams.set(key, { wireId, sent: after, revisions });
}

function replaceStream(
  state: StreamState,
  emit: StreamEmitter,
  key: string,
  baseId: string,
  previousWireId: string,
  revisions: number,
  after: string,
  kind: StreamKind,
): void {
  const open = kind === 'text' ? state.openText : state.openReasoning;
  if (open.delete(previousWireId)) {
    emitEndStream(emit, previousWireId, kind);
  }
  const nextWireId = `${baseId}:retry-${String(revisions)}`;
  if (kind === 'text' && after.length > 0) {
    closeOpenReasoning(state, emit);
  } else if (kind === 'reasoning') {
    supersedeEmptyTextPlaceholders(state, emit);
  }
  open.add(nextWireId);
  emitStartStream(emit, nextWireId, kind, previousWireId);
  if (after.length > 0) {
    emitDelta(emit, nextWireId, kind, after);
  }
  state.streams.set(key, { wireId: nextWireId, sent: after, revisions });
}

export function projectTextStream(
  state: StreamState,
  emit: StreamEmitter,
  messageId: string,
  before: string,
  after: string,
  kind: StreamKind,
): void {
  const key = `${kind}:${messageId}`;
  const existing = state.streams.get(key);
  const sent = existing?.sent ?? before;
  if (after === sent) {
    return;
  }
  const wireId = existing?.wireId ?? messageId;
  const revisions = existing?.revisions ?? 0;
  const open = kind === 'text' ? state.openText : state.openReasoning;
  if (after.startsWith(sent) && (!existing || open.has(wireId))) {
    appendStream(state, emit, key, wireId, sent, after, revisions, kind);
    return;
  }
  replaceStream(state, emit, key, messageId, wireId, revisions + 1, after, kind);
}
