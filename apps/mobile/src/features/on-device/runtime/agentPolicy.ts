import type { LocalModelReply } from '../models/engine';
import { LocalModelInterrupted } from '../models/session';
import { randomUUID } from 'expo-crypto';
import type {
  LocalAgentRun,
  LocalMessage,
  LocalThread,
  LocalToolApprovalPolicy,
  LocalToolCall,
} from './types';
import type { LocalSkillRun } from './skillTool';
import { emptyLocalAnswer } from './modelHistory';
import { parallelLocalReads, LOCAL_FANOUT, type LocalThreadPort } from './delegation';
import { recoverLocalThread } from './threadCodec';
import { unstartedToolError } from './toolRunner';

const STEERED_SKIPPED_TOOL =
  'Skipped because the user steered the conversation. Follow the newer user instruction.';

export interface LocalSteerBindings {
  pending(): boolean;
  consumeInterrupt(): boolean;
  drain(): Promise<boolean>;
}

interface LocalRoundBindings {
  check(): void;
  generate(assistantId: string): Promise<LocalModelReply>;
  tool(call: LocalToolCall, repeated: boolean): Promise<void>;
  approval: LocalToolApprovalPolicy;
  steer?: LocalSteerBindings;
}

interface RoundLoopState {
  steps: number;
  lastCall: string;
  repeats: number;
  steers: number;
}

export function createLocalAgentRun(
  thread: LocalThread,
  submissionId: string | null,
  skills?: LocalSkillRun,
): LocalAgentRun {
  let signalStop: () => void = () => undefined;
  const interrupt = new Promise<never>((_resolve, reject) => {
    signalStop = () => reject(new LocalModelInterrupted());
  });
  interrupt.catch(() => undefined);
  return {
    threadId: thread.id,
    workspaceId: thread.workspaceId,
    modelId: thread.modelId,
    turnId: randomUUID(),
    submissionId,
    started: false,
    modelConfigurationChecked: false,
    generating: false,
    activeTools: 0,
    stopped: false,
    steerInterrupt: false,
    pendingSteers: [],
    promise: null,
    interrupt,
    signalStop,
    controller: new AbortController(),
    approval: null,
    guidance: { directories: new Set(['']), rules: '' },
    childAdmissions: 0,
    input: null,
    skills: skills ?? { preApproved: new Set(), userSkills: new Set() },
  };
}

export async function ensureLocalRunModelReady(
  model: {
    snapshot(): { modelId: string | null; phase: string };
    load(id: string): Promise<void>;
    needsReload?(id: string): boolean;
  },
  run: LocalAgentRun,
  isChild: boolean,
): Promise<void> {
  const current = model.snapshot();
  if (isChild && current.modelId !== run.modelId) {
    throw new Error('The resident model changed; child work cannot switch models.');
  }
  const reload = !isChild && !run.modelConfigurationChecked && model.needsReload?.(run.modelId);
  if (!isChild && (current.modelId !== run.modelId || current.phase !== 'ready' || reload)) {
    await interruptLocalRun(run, model.load(run.modelId));
  }
  if (!isChild) {
    run.modelConfigurationChecked = true;
  }
}

export function localSteerBindings(
  threads: LocalThreadPort,
  run: LocalAgentRun,
  checkStopped: () => void,
  onInjected?: (text: string) => Promise<void>,
): LocalSteerBindings {
  return {
    pending: () => run.pendingSteers.length > 0,
    consumeInterrupt: () => {
      const hadInterrupt = run.steerInterrupt;
      run.steerInterrupt = false;
      return hadInterrupt && run.pendingSteers.length > 0;
    },
    drain: () => drainLocalSteers(threads, run, checkStopped, onInjected),
  };
}

/** Enqueues a mid-turn steer onto an active run, interrupting model generation when active. */
export function enqueueLocalSteer(
  threads: LocalThreadPort,
  run: LocalAgentRun | null,
  isChild: boolean,
  stopModel: () => Promise<void>,
  id: string,
  input: string,
  submissionId: string,
): Promise<boolean> {
  if (!input.trim() || input.length > 100_000 || !submissionId) {
    return Promise.reject(new Error('Enter a message of at most 100000 characters.'));
  }
  const thread = threads.get(id);
  if (thread.messages.some((m) => m.role === 'user' && m.id === `user-${submissionId}`)) {
    return Promise.resolve(true);
  }
  if (!run || run.threadId !== id || run.stopped) {
    return Promise.resolve(false);
  }
  return new Promise<boolean>((resolve) => {
    run.pendingSteers.push({ text: input, submissionId, resolve });
    if (run.started && !isChild && run.generating) {
      run.steerInterrupt = true;
      void stopModel().catch(() => undefined);
    }
  });
}

/** Drains queued mid-turn steers into the thread and activates any slash skill they name. */
export async function drainLocalSteers(
  threads: LocalThreadPort,
  run: LocalAgentRun,
  checkStopped: () => void,
  onInjected?: (text: string) => Promise<void>,
): Promise<boolean> {
  let drained = false;
  while (run.pendingSteers.length > 0) {
    checkStopped();
    const steer = run.pendingSteers[0];
    if (!steer) {
      break;
    }
    const userMessageId = `user-${steer.submissionId}`;
    const exists = threads
      .get(run.threadId)
      .messages.some((m) => m.role === 'user' && m.id === userMessageId);
    if (!exists) {
      const now = new Date().toISOString();
      threads.change(run.threadId, (current) => ({
        ...current,
        lastSubmissionId: steer.submissionId,
        updatedAt: now,
        messages: [
          ...current.messages,
          { id: userMessageId, role: 'user', content: steer.text, createdAt: now },
        ],
      }));
      await threads.save(run.threadId);
    }
    run.pendingSteers.shift();
    steer.resolve(true);
    drained = true;
    await onInjected?.(steer.text);
  }
  run.steerInterrupt = false;
  return drained;
}

function recordSkippedToolCalls(
  threads: LocalThreadPort,
  threadId: string,
  calls: readonly LocalToolCall[],
): void {
  if (!calls.length) {
    return;
  }
  const now = new Date().toISOString();
  const content = JSON.stringify({ error: STEERED_SKIPPED_TOOL });
  threads.change(threadId, (thread) => ({
    ...thread,
    updatedAt: now,
    messages: [
      ...thread.messages,
      ...calls.map((call): LocalMessage => ({
        id: randomUUID(),
        role: 'tool',
        content,
        createdAt: now,
        tool: {
          callId: call.id,
          name: call.function.name,
          status: 'interrupted',
          startedAt: now,
          completedAt: now,
        },
      })),
    ],
  }));
}

async function drainSteerAndReset(
  bindings: LocalRoundBindings,
  state: RoundLoopState,
): Promise<void> {
  await bindings.steer?.drain();
  bindings.check();
  state.lastCall = '';
  state.repeats = 0;
}

async function finalizeSteeredAssistant(
  threads: LocalThreadPort,
  threadId: string,
  assistantId: string,
  reply?: LocalModelReply,
): Promise<void> {
  const updated = threads.change(threadId, (thread) => ({
    ...thread,
    ...(reply ? { updatedAt: new Date().toISOString() } : {}),
    messages: thread.messages
      .map((message) =>
        reply && message.id === assistantId
          ? {
              ...message,
              content: reply.content ?? message.content,
              reasoning: reply.reasoning_content ?? message.reasoning,
            }
          : message,
      )
      .filter((message) => message.id !== assistantId || !emptyLocalAnswer(message)),
  }));
  if (updated.messages.some((message) => message.id === assistantId)) {
    await threads.save(threadId);
  }
}

async function generateRoundReply(
  threads: LocalThreadPort,
  run: LocalAgentRun,
  assistantId: string,
  bindings: LocalRoundBindings,
  state: RoundLoopState,
): Promise<LocalModelReply | null> {
  try {
    const reply = await bindings.generate(assistantId);
    bindings.check();
    if (bindings.steer?.consumeInterrupt()) {
      await finalizeSteeredAssistant(threads, run.threadId, assistantId, reply);
      await drainSteerAndReset(bindings, state);
      return null;
    }
    return reply;
  } catch (error) {
    await finalizeSteeredAssistant(threads, run.threadId, assistantId);
    if (
      error instanceof LocalModelInterrupted &&
      !run.stopped &&
      bindings.steer?.consumeInterrupt()
    ) {
      await drainSteerAndReset(bindings, state);
      return null;
    }
    throw error;
  }
}

async function runToolBatch(
  threads: LocalThreadPort,
  run: LocalAgentRun,
  calls: readonly LocalToolCall[],
  limit: number,
  bindings: LocalRoundBindings,
  state: RoundLoopState,
): Promise<boolean> {
  for (let index = 0; index < calls.length; index += 1) {
    const call = calls[index];
    if (!call) {
      throw new Error('The local tool call is unavailable.');
    }
    bindings.check();
    if (bindings.steer?.pending()) {
      recordSkippedToolCalls(threads, run.threadId, calls.slice(index));
      await threads.save(run.threadId);
      await drainSteerAndReset(bindings, state);
      return true;
    }
    if (state.steps === limit) {
      throw new LocalStepLimit(
        'The local tool limit was reached. Review the workspace before continuing.',
      );
    }
    const reads = parallelLocalReads(
      calls.slice(index, index + Math.min(LOCAL_FANOUT, limit - state.steps)),
      bindings.approval,
    );
    if (reads.length > 1) {
      state.steps += reads.length;
      const results = await Promise.allSettled(reads.map((entry) => bindings.tool(entry, false)));
      const failure = results.find((result) => result.status === 'rejected');
      if (failure?.status === 'rejected') {
        throw failure.reason;
      }
      index += reads.length - 1;
      state.lastCall = '';
      state.repeats = 0;
      continue;
    }
    state.steps += 1;
    const key = `${call.function.name} ${call.function.arguments}`;
    state.repeats = key === state.lastCall ? state.repeats + 1 : 1;
    state.lastCall = key;
    if (state.repeats > REPEATED_TOOL_CALL_LIMIT) {
      throw new LocalStepLimit(
        `The local model kept repeating the same ${call.function.name} call. Review the conversation, then continue or rephrase the request.`,
      );
    }
    await bindings.tool(call, state.repeats === REPEATED_TOOL_CALL_LIMIT);
  }
  if (bindings.steer?.pending()) {
    await drainSteerAndReset(bindings, state);
    return true;
  }
  return false;
}

export async function runLocalRounds(
  threads: LocalThreadPort,
  run: LocalAgentRun,
  limit: number,
  bindings: LocalRoundBindings,
): Promise<void> {
  const state: RoundLoopState = { steps: 0, lastCall: '', repeats: 0, steers: 0 };
  for (let round = 0; round < limit; round += 1) {
    bindings.check();
    if (bindings.steer?.pending()) {
      await drainSteerAndReset(bindings, state);
    }
    const assistant: LocalMessage = {
      id: randomUUID(),
      role: 'assistant',
      content: '',
      createdAt: new Date().toISOString(),
    };
    threads.change(run.threadId, (thread) => ({
      ...thread,
      messages: [...thread.messages, assistant],
    }));
    const reply = await generateRoundReply(threads, run, assistant.id, bindings, state);
    if (!reply) {
      if (state.steers < limit) {
        state.steers += 1;
        round -= 1;
      }
      continue;
    }
    const calls = localReplyToolCalls(reply);
    threads.change(run.threadId, (thread) => ({
      ...thread,
      updatedAt: new Date().toISOString(),
      messages: thread.messages.map((message) =>
        message.id === assistant.id
          ? {
              ...message,
              content: reply.content ?? '',
              reasoning: reply.reasoning_content ?? '',
              toolCalls: calls,
            }
          : message,
      ),
    }));
    await threads.save(run.threadId);
    if (!calls.length) {
      if (bindings.steer?.pending()) {
        await drainSteerAndReset(bindings, state);
        if (state.steers < limit) {
          state.steers += 1;
          round -= 1;
        }
        continue;
      }
      requireLocalAnswer(reply);
      return;
    }
    const steered = await runToolBatch(threads, run, calls, limit, bindings, state);
    if (steered && state.steers < limit) {
      state.steers += 1;
      round -= 1;
    }
  }
  throw new LocalStepLimit(
    'The local tool limit was reached. Review the workspace before continuing.',
  );
}

export class LocalStepLimit extends Error {}

export function interruptLocalRun<T>(run: LocalAgentRun, work: Promise<T>): Promise<T> {
  work.catch(() => undefined);
  return Promise.race([work, run.interrupt]);
}

/**
 * Settles a turn that failed or was stopped before recording the user message, preserving any
 * explicit stop reason (such as a low-memory warning or background-time expiration).
 */
export function abandonLocalRun(
  threads: LocalThreadPort,
  run: LocalAgentRun,
  error: unknown,
): LocalThread {
  if ((run.stopped || error instanceof LocalModelInterrupted) && !run.stopReason) {
    return threads.get(run.threadId);
  }
  const detail =
    run.stopReason ?? (error instanceof Error ? error.message : 'The local model could not start.');
  threads.change(run.threadId, (thread) => ({ ...thread, lastError: detail }));
  throw run.stopReason ? new Error(detail) : error;
}

export function localReplyToolCalls(reply: LocalModelReply): LocalToolCall[] {
  return (reply.tool_calls ?? []).map((call) => ({
    id: randomUUID(),
    type: 'function',
    function: { name: call.function.name, arguments: call.function.arguments },
  }));
}

export function requireLocalAnswer(reply: LocalModelReply): void {
  if (reply.truncated || reply.stopped_limit) {
    throw new LocalStepLimit(
      'The local model reached its output limit. Review the partial response and continue explicitly.',
    );
  }
  if (!reply.content?.trim()) {
    throw new Error('The model returned neither an answer nor a tool call.');
  }
}

/** Default message for a stop without a specific reason (manual stop or app/memory suspension). */
export const LOCAL_STOPPED_DEFAULT_MESSAGE = 'Stopped. Completed edits are preserved.';

/**
 * True when a top-level interrupted thread carries an explicit stop notice (doom-loop stop,
 * tool/output limit, background-time expiry, or crash recovery). Read-only child threads and
 * pre-start load failures on manually stopped threads are excluded.
 */
export function hasLocalInterruptionNotice(
  thread: Pick<LocalThread, 'status' | 'lastError' | 'parentThreadId' | 'interruptionNotice'>,
): boolean {
  return (
    !thread.parentThreadId &&
    thread.status === 'interrupted' &&
    thread.interruptionNotice === true &&
    Boolean(thread.lastError)
  );
}

export function interruptionNoticeField(
  thread: Pick<LocalThread, 'interruptionNotice' | 'parentThreadId'>,
  active: boolean,
): Pick<LocalThread, 'interruptionNotice'> {
  if (active && !thread.parentThreadId) {
    return { interruptionNotice: true };
  }
  return thread.interruptionNotice ? { interruptionNotice: false } : {};
}

export function clearLocalInterruptionNotice(
  thread: Pick<LocalThread, 'interruptionNotice'>,
): Pick<LocalThread, 'interruptionNotice'> {
  return thread.interruptionNotice ? { interruptionNotice: false } : {};
}

export interface LocalRunFailureSettlement {
  status: 'interrupted' | 'failed';
  error: string;
  unadmittedError: string;
  interruptionNotice: boolean;
  rethrow: boolean;
}

export async function settleLocalRunFailure(
  threads: LocalThreadPort,
  run: LocalAgentRun,
  started: boolean,
  error: unknown,
  settle: (outcome: LocalThreadSettlement) => Promise<LocalThread>,
): Promise<LocalThread> {
  if (!started) {
    return abandonLocalRun(threads, run, error);
  }
  const outcome = localRunFailureSettlement(run, error);
  const settled = await settle(outcome);
  if (outcome.rethrow) {
    throw error;
  }
  return settled;
}

export function localRunFailureSettlement(
  run: Pick<LocalAgentRun, 'stopped' | 'stopReason'>,
  error: unknown,
): LocalRunFailureSettlement {
  if (run.stopped || error instanceof LocalModelInterrupted) {
    return {
      status: 'interrupted',
      error: run.stopReason ?? LOCAL_STOPPED_DEFAULT_MESSAGE,
      unadmittedError: unstartedToolError(run.stopReason),
      interruptionNotice: Boolean(run.stopReason),
      rethrow: false,
    };
  }
  if (error instanceof LocalStepLimit) {
    return {
      status: 'interrupted',
      error: error.message,
      unadmittedError: `Not run: ${error.message}`,
      interruptionNotice: true,
      rethrow: false,
    };
  }
  const detail = error instanceof Error ? error.message : 'The local agent failed.';
  return {
    status: 'failed',
    error: detail,
    unadmittedError: `Not run: ${detail}`,
    interruptionNotice: false,
    rethrow: true,
  };
}

export interface LocalThreadSettlement {
  status: LocalThread['status'];
  error: string | null;
  unadmittedError?: string;
  interruptionNotice?: boolean;
}

export function settledLocalThread(
  thread: LocalThread,
  outcome: LocalThreadSettlement,
  now: string,
): LocalThread {
  const notice = Boolean(outcome.interruptionNotice) && !thread.parentThreadId;
  return {
    ...recoverLocalThread(thread, {
      ...(outcome.unadmittedError ? { unadmittedError: outcome.unadmittedError } : {}),
      settledAt: now,
      interruptionNotice: notice,
    }),
    status: outcome.status,
    activeTurnId: null,
    lastError: outcome.error,
    updatedAt: now,
    ...interruptionNoticeField(thread, notice),
  };
}

/** The third identical consecutive call is not run; a further repeat ends the turn. */
export const REPEATED_TOOL_CALL_LIMIT = 3;

export function repeatedToolCallError(name: string): string {
  return `Not run: this is the same ${name} call with the same arguments ${String(REPEATED_TOOL_CALL_LIMIT)} times in a row, so its result would not change. Use the earlier result, try a different tool or arguments, or answer.`;
}

const TITLE_LIMIT = 60;

/** The first message's first line, cut at a word boundary when longer than the drawer can show. */
export function localConversationTitle(input: string): string {
  const line = input.trim().split(/\r?\n/u)[0]?.replace(/\s+/gu, ' ').trim() ?? '';
  if (line.length <= TITLE_LIMIT) {
    return line || 'New local conversation';
  }
  const cut = line.slice(0, TITLE_LIMIT - 1);
  const boundary = cut.lastIndexOf(' ');
  const words = boundary >= TITLE_LIMIT / 2 ? cut.slice(0, boundary) : cut;
  return `${words.replace(/[\s.,;:!?-]+$/u, '')}…`;
}
