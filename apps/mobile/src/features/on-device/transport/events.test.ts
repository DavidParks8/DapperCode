import { EventType } from '@ag-ui/core';

import {
  parseAgUiEventNotification,
  updateAgUiLiveAssistantMessages,
  type AgUiLiveAssistantMessages,
} from '@bridge/agui/agUi';
import { TOOL_META_EVENT_NAME } from '@bridge/toolMeta';
import { mapChat, toRawThread } from '@bridge/mapping/chatMapping';
import { projectTranscript } from '../../chat/transcript/controllers/projectionController';
import type { LocalChild, LocalMessage, LocalThread, LocalToolCall } from '../runtime/types';
import { LocalEventProjector, type LocalNotification } from './events';
import { localThreadSnapshot, type LocalThreadProjectionContext } from './wire';

const MARKER = '/*whole-file-contents*/';
const TOOLS = 20;

const context = (): LocalThreadProjectionContext => ({
  workspaces: [{ id: 'ws-one', name: 'Demo', isRepository: true }],
  models: [],
  commands: () => [],
});

const at = (second: number) => new Date(Date.UTC(2026, 9, 1, 0, 0, second)).toISOString();

let toolCallReads = 0;
let parse: jest.SpyInstance;

beforeEach(() => {
  toolCallReads = 0;
  parse = jest.spyOn(JSON, 'parse');
});

afterEach(() => {
  parse.mockRestore();
});

/** JSON.parse calls of whole-file tool arguments since the last reset. */
function argumentParses(): number {
  return parse.mock.calls.filter(([text]) => typeof text === 'string' && text.includes(MARKER))
    .length;
}

function resetCounters(): void {
  toolCallReads = 0;
  parse.mockClear();
}

/** An assistant message whose tool calls count every read, i.e. every lookup that scans it. */
function assistantWithCall(id: string, call: LocalToolCall): LocalMessage {
  const message: LocalMessage = { id, role: 'assistant', content: '', createdAt: at(1) };
  const calls = [call];
  Object.defineProperty(message, 'toolCalls', {
    enumerable: true,
    get: () => {
      toolCallReads += 1;
      return calls;
    },
  });
  return message;
}

/** A running turn whose state is replaced immutably, the way the runtime publishes it. */
class Turn {
  private messages: LocalMessage[];
  private status: LocalThread['status'] = 'running';
  private activeTurnId: string | null;

  constructor(
    turnId: string,
    private previous: LocalMessage[] = [],
  ) {
    this.activeTurnId = turnId;
    this.messages = [
      ...previous,
      { id: `user-${turnId}`, role: 'user', content: 'Write the files', createdAt: at(0) },
    ];
  }

  thread(): LocalThread {
    return {
      version: 1,
      id: 'thread-1',
      title: 'Write the files',
      workspaceId: 'ws-one',
      modelId: 'qwen3-1.7b-q4-k-m',
      createdAt: at(0),
      updatedAt: at(this.messages.length),
      status: this.status,
      activeTurnId: this.activeTurnId,
      lastSubmissionId: null,
      lastError: null,
      messages: [...this.messages],
    };
  }

  history(): LocalMessage[] {
    return this.messages;
  }

  startTool(index: number, name = 'write_file'): void {
    const callId = `call-${String(index)}`;
    const args = JSON.stringify({
      path: `src/file-${String(index)}.ts`,
      content: `${MARKER}${'x'.repeat(10_000)}`,
    });
    this.messages = [
      ...this.messages,
      assistantWithCall(`assistant-${String(index)}`, {
        id: callId,
        type: 'function',
        function: { name, arguments: args },
      }),
      {
        id: `tool-${String(index)}`,
        role: 'tool',
        content: '',
        createdAt: at(index),
        tool: { callId, name, status: 'running', startedAt: at(index) },
      },
    ];
  }

  finishTool(index: number): void {
    this.updateTool(index, (message) =>
      message.tool
        ? {
            ...message,
            content: '{"ok":true}',
            tool: { ...message.tool, status: 'completed', completedAt: at(index + 1) },
          }
        : message,
    );
  }

  updateTool(index: number, update: (message: LocalMessage) => LocalMessage): void {
    this.messages = this.messages.map((message) =>
      message.id === `tool-${String(index)}` ? update(message) : message,
    );
  }

  stream(content: string, reasoning?: string): void {
    const answer: LocalMessage = {
      id: 'answer',
      role: 'assistant',
      content,
      ...(reasoning !== undefined ? { reasoning } : {}),
      createdAt: at(2),
    };
    const exists = this.messages.some((message) => message.id === 'answer');
    this.messages = exists
      ? this.messages.map((message) => (message.id === 'answer' ? answer : message))
      : [...this.messages, answer];
  }

  settle(): void {
    this.status = 'complete';
    this.activeTurnId = null;
  }
}

function eventsOf(notifications: LocalNotification[]): Record<string, unknown>[] {
  return notifications
    .filter((notification) => notification.method === 'bridge/agui.event')
    .map((notification) => notification.params['event'] as Record<string, unknown>);
}

function summarize(notifications: LocalNotification[]): string[] {
  return eventsOf(notifications).map((event) => {
    const type = event['type'] as EventType;
    if (type === EventType.CUSTOM && event['name'] === TOOL_META_EVENT_NAME) {
      const value = event['value'] as Record<string, unknown>;
      return `META ${String(value['toolCallId'])} ${String(value['status'])} ${String(value['title'])}`;
    }
    if (type === EventType.TOOL_CALL_START) {
      return `${type} ${String(event['toolCallId'])} ${String(event['toolCallName'])}`;
    }
    if (type === EventType.TOOL_CALL_ARGS) {
      return `${type} ${String(event['toolCallId'])} ${String((event['delta'] as string).length)}`;
    }
    if (type === EventType.TOOL_CALL_END || type === EventType.TOOL_CALL_RESULT) {
      return `${type} ${String(event['toolCallId'])}`;
    }
    if (type === EventType.TEXT_MESSAGE_CONTENT) {
      return `${type} ${String(event['messageId'])} ${String(event['delta'])}`;
    }
    return type;
  });
}

/** Runs a turn of `TOOLS` write_file calls, flushing after every change like the server does. */
function runTools(projector: LocalEventProjector, turn: Turn): LocalNotification[] {
  const out = [...projector.diff([turn.thread()])];
  for (let index = 1; index <= TOOLS; index += 1) {
    turn.startTool(index);
    out.push(...projector.diff([turn.thread()]));
    turn.finishTool(index);
    out.push(...projector.diff([turn.thread()]));
  }
  return out;
}

describe('LocalEventProjector', () => {
  it('parses each tool call once while its tool starts and completes', () => {
    const projector = new LocalEventProjector(context);
    projector.prime([]);
    const out = runTools(projector, new Turn('turn-1'));
    // Each call's whole-file arguments are parsed once, though it is described when it starts and
    // again when it completes.
    expect(argumentParses()).toBe(TOOLS);
    expect(
      eventsOf(out)
        .filter((event) => event['type'] === EventType.TOOL_CALL_RESULT)
        .map((event) => [event['toolCallId'], event['messageId']]),
    ).toEqual(
      Array.from({ length: TOOLS }, (_, index) => [
        `call-${String(index + 1)}`,
        `tool:call-${String(index + 1)}`,
      ]),
    );
    expect(summarize(out).filter((entry) => entry.startsWith('META'))).toEqual(
      Array.from({ length: TOOLS }, (_, offset) => {
        const title = `Write src/file-${String(offset + 1)}.ts`;
        return [
          `META call-${String(offset + 1)} in_progress ${title}`,
          `META call-${String(offset + 1)} completed ${title}`,
        ];
      }).flat(),
    );
  });

  it('streams text after many tools without re-describing or re-parsing their calls', () => {
    const projector = new LocalEventProjector(context);
    projector.prime([]);
    const turn = new Turn('turn-1');
    runTools(projector, turn);

    resetCounters();
    const streamed: LocalNotification[] = [];
    for (const text of ['Done', 'Done writing', 'Done writing the files.']) {
      turn.stream(text);
      streamed.push(...projector.diff([turn.thread()]));
    }
    expect(summarize(streamed)).toEqual([
      EventType.TEXT_MESSAGE_START,
      `${EventType.TEXT_MESSAGE_CONTENT} answer Done`,
      `${EventType.TEXT_MESSAGE_CONTENT} answer  writing`,
      `${EventType.TEXT_MESSAGE_CONTENT} answer  the files.`,
    ]);
    // Streaming-only flushes neither look up nor parse the arguments of unchanged tools.
    expect(toolCallReads).toBe(0);
    expect(argumentParses()).toBe(0);

    turn.settle();
    expect(summarize(projector.diff([turn.thread()]))).toEqual([
      EventType.TEXT_MESSAGE_END,
      EventType.RUN_FINISHED,
    ]);
    expect(toolCallReads).toBe(0);
    expect(argumentParses()).toBe(0);
  });

  it('projects a multi-tool, multi-turn thread into the same events', () => {
    const projector = new LocalEventProjector(context);
    projector.prime([]);
    const first = new Turn('turn-1');
    const out = [...projector.diff([first.thread()])];
    first.stream('Reading');
    out.push(...projector.diff([first.thread()]));
    first.startTool(1, 'read_file');
    out.push(...projector.diff([first.thread()]));
    first.startTool(2);
    out.push(...projector.diff([first.thread()]));
    first.finishTool(2);
    first.finishTool(1);
    out.push(...projector.diff([first.thread()]));
    first.settle();
    out.push(...projector.diff([first.thread()]));

    const second = new Turn('turn-2', first.history());
    out.push(...projector.diff([second.thread()]));
    second.startTool(3, 'edit_file');
    out.push(...projector.diff([second.thread()]));
    second.finishTool(3);
    second.settle();
    out.push(...projector.diff([second.thread()]));

    const args = String(first.history()[2]?.toolCalls?.[0]?.function.arguments.length);
    expect(summarize(out)).toEqual([
      EventType.RUN_STARTED,
      EventType.TEXT_MESSAGE_START,
      `${EventType.TEXT_MESSAGE_CONTENT} answer Reading`,
      EventType.TEXT_MESSAGE_END,
      `${EventType.TOOL_CALL_START} call-1 Read src/file-1.ts`,
      `${EventType.TOOL_CALL_ARGS} call-1 ${args}`,
      'META call-1 in_progress Read src/file-1.ts',
      `${EventType.TOOL_CALL_START} call-2 Write src/file-2.ts`,
      `${EventType.TOOL_CALL_ARGS} call-2 ${args}`,
      'META call-2 in_progress Write src/file-2.ts',
      'META call-1 completed Read src/file-1.ts',
      `${EventType.TOOL_CALL_END} call-1`,
      `${EventType.TOOL_CALL_RESULT} call-1`,
      'META call-2 completed Write src/file-2.ts',
      `${EventType.TOOL_CALL_END} call-2`,
      `${EventType.TOOL_CALL_RESULT} call-2`,
      EventType.RUN_FINISHED,
      // A new run reports only its own tools: the first turn's settled results are not re-sent
      // without their start and metadata, which would render them as raw-JSON rows.
      EventType.RUN_STARTED,
      `${EventType.TOOL_CALL_START} call-3 Edit src/file-3.ts`,
      `${EventType.TOOL_CALL_ARGS} call-3 ${args}`,
      'META call-3 in_progress Edit src/file-3.ts',
      'META call-3 completed Edit src/file-3.ts',
      `${EventType.TOOL_CALL_END} call-3`,
      `${EventType.TOOL_CALL_RESULT} call-3`,
      EventType.RUN_FINISHED,
    ]);
  });

  it('does not re-send tools that settled before the projector was primed', () => {
    const turn = new Turn('turn-1');
    turn.startTool(1);
    turn.finishTool(1);
    const projector = new LocalEventProjector(context);
    projector.prime([turn.thread()]);

    turn.stream('Done');
    turn.settle();
    expect(summarize(projector.diff([turn.thread()]))).toEqual([
      EventType.TEXT_MESSAGE_START,
      `${EventType.TEXT_MESSAGE_CONTENT} answer Done`,
      EventType.TEXT_MESSAGE_END,
      EventType.RUN_FINISHED,
    ]);
  });

  it('presents a task call by its children’s cards and never as a row of its own', () => {
    const projector = new LocalEventProjector(context);
    projector.prime([]);
    const turn = new Turn('turn-1');
    const out = [...projector.diff([turn.thread()])];
    turn.startTool(1, 'task');
    out.push(...projector.diff([turn.thread()]));
    turn.updateTool(1, (message) => ({ ...message, children: [child('running')] }));
    out.push(...projector.diff([turn.thread()]));
    turn.updateTool(1, (message) => settle(message, 'completed', [child('complete')]));
    turn.settle();
    out.push(...projector.diff([turn.thread()]));
    expect(summarize(out)).toEqual([
      EventType.RUN_STARTED,
      EventType.ACTIVITY_SNAPSHOT,
      EventType.ACTIVITY_SNAPSHOT,
      EventType.RUN_FINISHED,
    ]);
  });

  it('gives a task call that settled without starting a child a row once it settles', () => {
    const projector = new LocalEventProjector(context);
    projector.prime([]);
    const turn = new Turn('turn-1');
    const out = [...projector.diff([turn.thread()])];
    turn.startTool(1, 'task');
    out.push(...projector.diff([turn.thread()]));
    expect(summarize(out)).toEqual([EventType.RUN_STARTED]);
    turn.updateTool(1, (message) => settle(message, 'failed'));
    const args = String(turn.history()[1]?.toolCalls?.[0]?.function.arguments.length);
    expect(summarize(projector.diff([turn.thread()]))).toEqual([
      `${EventType.TOOL_CALL_START} call-1 Run sub-agents`,
      `${EventType.TOOL_CALL_ARGS} call-1 ${args}`,
      'META call-1 failed Run sub-agents',
      `${EventType.TOOL_CALL_END} call-1`,
      `${EventType.TOOL_CALL_RESULT} call-1`,
    ]);
  });

  it('replaces superseded streamed text and reasoning cleanly when a retry resets an in-flight draft', () => {
    const projector = new LocalEventProjector(context);
    projector.prime([]);
    const turn = new Turn('turn-1');
    const all: LocalNotification[] = [...projector.diff([turn.thread()])];

    turn.stream('', 'Thinking first');
    all.push(...projector.diff([turn.thread()]));
    turn.stream('Agents could solve solve', 'Thinking first');
    all.push(...projector.diff([turn.thread()]));

    // Retry resets the partial draft before prompt processing; stale text and reasoning are replaced.
    turn.stream('', '');
    const resetEvents = eventsOf(projector.diff([turn.thread()]));
    expect(resetEvents).toEqual([
      expect.objectContaining({
        type: EventType.REASONING_MESSAGE_START,
        messageId: 'answer::reasoning:retry-1',
        replacesMessageId: 'answer::reasoning',
      }),
      expect.objectContaining({ type: EventType.TEXT_MESSAGE_END, messageId: 'answer' }),
      expect.objectContaining({
        type: EventType.TEXT_MESSAGE_START,
        messageId: 'answer:retry-1',
        replacesMessageId: 'answer',
      }),
    ]);

    // Retried reasoning streams into the replacement reasoning id, then retried text closes it.
    turn.stream('', 'Thinking cleanly');
    const retryReasoning = eventsOf(projector.diff([turn.thread()]));
    expect(retryReasoning).toEqual([
      expect.objectContaining({
        type: EventType.REASONING_MESSAGE_CONTENT,
        messageId: 'answer::reasoning:retry-1',
        delta: 'Thinking cleanly',
      }),
    ]);

    turn.stream('Clean', 'Thinking cleanly');
    const firstRetryText = eventsOf(projector.diff([turn.thread()]));
    expect(firstRetryText).toEqual([
      expect.objectContaining({
        type: EventType.REASONING_MESSAGE_END,
        messageId: 'answer::reasoning:retry-1',
      }),
      expect.objectContaining({
        type: EventType.TEXT_MESSAGE_CONTENT,
        messageId: 'answer:retry-1',
        delta: 'Clean',
      }),
    ]);

    turn.stream('Clean answer.', 'Thinking cleanly');
    const secondRetryText = eventsOf(projector.diff([turn.thread()]));
    expect(secondRetryText).toEqual([
      expect.objectContaining({
        type: EventType.TEXT_MESSAGE_CONTENT,
        messageId: 'answer:retry-1',
        delta: ' answer.',
      }),
    ]);

    turn.settle();
    const settled = eventsOf(projector.diff([turn.thread()]));
    expect(settled).toEqual([
      expect.objectContaining({ type: EventType.TEXT_MESSAGE_END, messageId: 'answer:retry-1' }),
      expect.objectContaining({ type: EventType.RUN_FINISHED }),
    ]);
  });

  it('keeps reasoning ahead of the answer across a second reset after CPU reasoning starts', () => {
    const projector = new LocalEventProjector(context);
    projector.prime([]);
    const turn = new Turn('turn-1');
    let live: AgUiLiveAssistantMessages = {};
    const apply = (notifications: LocalNotification[]) => {
      for (const notification of notifications) {
        const parsed = parseAgUiEventNotification(notification);
        if (parsed) {
          live = updateAgUiLiveAssistantMessages(live, parsed);
        }
      }
    };
    const visibleOrder = () =>
      projectTranscript({
        chat: mapChat(toRawThread(localThreadSnapshot(turn.thread(), context()))),
        parentChat: null,
        showToolCalls: true,
        threadStatuses: new Map(),
        liveMessageState: live['thread-1'],
      }).messages.map((message) => [message.role, message.content]);

    apply(projector.diff([turn.thread()]));
    // Attempt 1 (GPU): streams reasoning + partial answer.
    turn.stream('', 'GPU thought 1');
    apply(projector.diff([turn.thread()]));
    turn.stream('GPU partial', 'GPU thought 1');
    apply(projector.diff([turn.thread()]));

    // Lock -> GPU decode fails -> reset #1 clears both reasoning and answer.
    turn.stream('', '');
    apply(projector.diff([turn.thread()]));
    expect(visibleOrder()).toEqual([['user', 'Write the files']]);

    // Attempt 2 (CPU): starts streaming reasoning while answer text is still empty.
    turn.stream('', 'CPU thought');
    apply(projector.diff([turn.thread()]));

    // Unlock -> CPU interrupted -> reset #2 supersedes the earlier empty text placeholder.
    turn.stream('', '');
    apply(projector.diff([turn.thread()]));
    expect(visibleOrder()).toEqual([['user', 'Write the files']]);

    // Attempt 3 (GPU): streams reasoning then answer; reasoning must stay ahead of the answer.
    turn.stream('', 'Clean GPU thought');
    apply(projector.diff([turn.thread()]));
    turn.stream('Clean GPU answer.', 'Clean GPU thought');
    apply(projector.diff([turn.thread()]));
    expect(visibleOrder()).toEqual([
      ['user', 'Write the files'],
      ['reasoning', 'Clean GPU thought'],
      ['assistant', 'Clean GPU answer.'],
    ]);
  });

  it('starts a replacement wire ID instead of reopening an already-ended reasoning stream', () => {
    const projector = new LocalEventProjector(context);
    projector.prime([]);
    const turn = new Turn('turn-1');
    projector.diff([turn.thread()]);

    // Attempt 1 streams reasoning then text (ending answer::reasoning).
    turn.stream('', 'Let me check');
    projector.diff([turn.thread()]);
    turn.stream('Partial', 'Let me check');
    projector.diff([turn.thread()]);

    // Reset #1 opens empty retry-1 placeholders; Attempt 2 streams text only (closing retry-1 reasoning).
    turn.stream('', '');
    projector.diff([turn.thread()]);
    turn.stream('CPU partial', '');
    projector.diff([turn.thread()]);

    // Reset #2 clears text; Attempt 3 streams reasoning and must mint retry-2 rather than reopen retry-1.
    turn.stream('', '');
    projector.diff([turn.thread()]);
    turn.stream('', 'GPU clean thought');
    const retryReasoning = eventsOf(projector.diff([turn.thread()]));
    expect(retryReasoning).toEqual([
      expect.objectContaining({ type: EventType.TEXT_MESSAGE_END, messageId: 'answer:retry-2' }),
      expect.objectContaining({
        type: EventType.REASONING_MESSAGE_START,
        messageId: 'answer::reasoning:retry-2',
        replacesMessageId: 'answer::reasoning:retry-1',
      }),
      expect.objectContaining({
        type: EventType.REASONING_MESSAGE_CONTENT,
        messageId: 'answer::reasoning:retry-2',
        delta: 'GPU clean thought',
      }),
    ]);

    // A coalesced prefix extension after reasoning has already ended also starts a fresh wire ID.
    turn.stream('Done', 'GPU clean thought');
    projector.diff([turn.thread()]);
    turn.stream('Done', 'GPU clean thought extended');
    const coalesced = eventsOf(projector.diff([turn.thread()]));
    expect(coalesced).toEqual([
      expect.objectContaining({
        type: EventType.REASONING_MESSAGE_START,
        messageId: 'answer::reasoning:retry-3',
        replacesMessageId: 'answer::reasoning:retry-2',
      }),
      expect.objectContaining({
        type: EventType.REASONING_MESSAGE_CONTENT,
        messageId: 'answer::reasoning:retry-3',
        delta: 'GPU clean thought extended',
      }),
    ]);
  });
});

function child(status: LocalChild['status']): LocalChild {
  return {
    id: 'child-1',
    agent: 'explore',
    workspaceId: 'ws-one',
    modelId: 'qwen3-1.7b-q4-k-m',
    status,
    messages: [{ id: 'child-user', role: 'user', content: 'List files', createdAt: at(1) }],
    lastError: null,
    updatedAt: at(2),
  };
}

function settle(
  message: LocalMessage,
  status: 'completed' | 'failed',
  children?: LocalChild[],
): LocalMessage {
  return {
    ...message,
    content: children ? '{"children":[]}' : '{"error":"task requires 1-3 independent tasks."}',
    tool: { ...message.tool!, status, completedAt: at(3) },
    ...(children ? { children } : {}),
  };
}

describe('localThreadSnapshot', () => {
  it('lists a task call only by its children unless it started none', () => {
    const turn = new Turn('turn-1');
    turn.startTool(1, 'task');
    turn.updateTool(1, (message) => settle(message, 'completed', [child('complete')]));
    turn.startTool(2, 'task');
    turn.updateTool(2, (message) => settle(message, 'failed'));
    const snapshot = localThreadSnapshot(turn.thread(), context());
    expect(
      snapshot.acpSnapshot?.tools.map((tool) => [tool.id, tool.status, tool.title, tool.subagent]),
    ).toEqual([
      ['child:thread-1:child-1', 'completed', 'explore child', true],
      ['call-2', 'failed', 'Run sub-agents', false],
    ]);
    // The refused call maps to a typed failed row, not an empty sub-agent card.
    expect(
      mapChat(toRawThread(snapshot)).messages.map((message) => [
        message.role,
        message.toolMeta?.title ?? null,
        message.toolMeta?.status ?? null,
      ]),
    ).toEqual([
      ['user', null, null],
      ['activity', null, null],
      ['tool', 'Run sub-agents', 'failed'],
    ]);
  });

  it('describes every tool of a thread with a single pass over its calls', () => {
    const turn = new Turn('turn-1');
    for (let index = 1; index <= TOOLS; index += 1) {
      turn.startTool(index);
      if (index < TOOLS) {
        turn.finishTool(index);
      }
    }
    const thread = turn.thread();

    resetCounters();
    const snapshot = localThreadSnapshot(thread, context());
    // One read per assistant message instead of a scan of the thread for each tool.
    expect(toolCallReads).toBe(TOOLS);
    expect(argumentParses()).toBe(TOOLS);
    const acp = snapshot.acpSnapshot!;
    expect(acp.tools.map((tool) => [tool.id, tool.kind, tool.status, tool.title])).toEqual(
      Array.from({ length: TOOLS }, (_, offset) => {
        const index = offset + 1;
        return [
          `call-${String(index)}`,
          'edit',
          index < TOOLS ? 'completed' : 'in_progress',
          `Write src/file-${String(index)}.ts`,
        ];
      }),
    );
    expect(acp.timeline?.map((entry) => [entry.kind, entry.canonicalId])).toEqual([
      ['message', 'user-turn-1'],
      ...Array.from({ length: TOOLS }, (_, offset) => ['tool', `call-${String(offset + 1)}`]),
    ]);
    expect(acp.active).toMatchObject({
      sourceTurnId: 'turn-1',
      toolIds: [`call-${String(TOOLS)}`],
    });

    // Reading the same thread again reuses each call's description instead of re-parsing it.
    resetCounters();
    expect(localThreadSnapshot(thread, context())).toEqual(snapshot);
    expect(argumentParses()).toBe(0);
  });
});
