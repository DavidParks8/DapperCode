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
import { emptyLocalAnswer } from './modelHistory';
import { parallelLocalReads, LOCAL_FANOUT, type LocalThreadPort } from './delegation';
import { recoverLocalThread } from './threadCodec';
import { unstartedToolError } from './toolRunner';

export async function runLocalRounds(
  threads: LocalThreadPort,
  run: LocalAgentRun,
  limit: number,
  bindings: {
    check(): void;
    generate(assistantId: string): Promise<LocalModelReply>;
    tool(call: LocalToolCall, repeated: boolean): Promise<void>;
    approval: LocalToolApprovalPolicy;
  },
): Promise<void> {
  let steps = 0;
  let lastCall = '';
  let repeats = 0;
  for (let round = 0; round < limit; round += 1) {
    bindings.check();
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
    let reply: LocalModelReply;
    try {
      reply = await bindings.generate(assistant.id);
    } catch (error) {
      threads.change(run.threadId, (thread) => ({
        ...thread,
        messages: thread.messages.filter(
          (message) => message.id !== assistant.id || !emptyLocalAnswer(message),
        ),
      }));
      throw error;
    }
    bindings.check();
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
      requireLocalAnswer(reply);
      return;
    }
    for (let index = 0; index < calls.length; index += 1) {
      const call = calls[index];
      if (!call) {
        throw new Error('The local tool call is unavailable.');
      }
      bindings.check();
      if (steps === limit) {
        throw new LocalStepLimit(
          'The local tool limit was reached. Review the workspace before continuing.',
        );
      }
      const reads = parallelLocalReads(
        calls.slice(index, index + Math.min(LOCAL_FANOUT, limit - steps)),
        bindings.approval,
      );
      if (reads.length > 1) {
        steps += reads.length;
        const results = await Promise.allSettled(reads.map((entry) => bindings.tool(entry, false)));
        const failure = results.find((result) => result.status === 'rejected');
        if (failure?.status === 'rejected') {
          throw failure.reason;
        }
        index += reads.length - 1;
        lastCall = '';
        repeats = 0;
        continue;
      }
      steps += 1;
      const key = `${call.function.name} ${call.function.arguments}`;
      repeats = key === lastCall ? repeats + 1 : 1;
      lastCall = key;
      if (repeats > REPEATED_TOOL_CALL_LIMIT) {
        throw new LocalStepLimit(
          `The local model kept repeating the same ${call.function.name} call. Review the conversation, then continue or rephrase the request.`,
        );
      }
      await bindings.tool(call, repeats === REPEATED_TOOL_CALL_LIMIT);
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

export async function awaitStoppedRun(
  promise: Promise<LocalThread> | null,
  reason: string | undefined,
): Promise<void> {
  if (!promise) {
    return;
  }
  try {
    await promise;
  } catch (error) {
    if (!reason || !(error instanceof Error) || error.message !== reason) {
      throw error;
    }
  }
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
