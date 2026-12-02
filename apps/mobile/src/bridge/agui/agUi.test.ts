import { requireTestValue } from '@shared/testing/requireTestValue';
import { EventType, type AGUIEvent } from '@ag-ui/core';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { EventSchema } from '@ag-ui/core/schemas';
import { SUPPORTED_AG_UI_EVENT_TYPES } from '@bridge/agui/agUiMessages';

import {
  type AgUiEventEnvelope,
  type AgUiLiveAssistantMessages,
  createAgUiThreadMessageState,
  parseAgUiEventNotification,
  renderAgUiCustomContent,
  updateAgUiLiveAssistantMessages,
} from '@bridge/agui/agUi';
import { toToolStatus } from '@bridge/toolMeta';
import type { RpcNotification } from '@bridge/types/types';

interface ContractManifest {
  fixtures: {
    agUiEvents: unknown[];
    toolRevisionEvents: unknown[];
    toolMetaStatuses: string[];
    interruptedToolMeta: unknown;
  };
}

const notification = {
  method: 'bridge/agui.event',
  protocolVersion: 2,
  streamId: 'stream',
  eventId: 8,
  params: {
    threadId: 'agent-alpha:thread-1',
    runId: 'agent-alpha:thread-1::turn::turn-1',
    event: {
      type: EventType.TEXT_MESSAGE_CONTENT,
      messageId: 'agent-alpha:thread-1::item::message-1',
      delta: 'Hello',
      timestamp: 1784371200000,
    },
  },
};

function messages(state: AgUiLiveAssistantMessages, threadId = 'thread') {
  return state[threadId]?.messages ?? [];
}

function reduceEvents(events: AGUIEvent[]): AgUiLiveAssistantMessages {
  return events.reduce(
    (state, event) =>
      updateAgUiLiveAssistantMessages(state, {
        threadId: 'thread',
        runId: 'run',
        event,
      }),
    {} as AgUiLiveAssistantMessages,
  );
}

describe('AG-UI bridge notifications', () => {
  it('preserves legacy optional-null envelopes and bridge replacement metadata', () => {
    const parsed = parseAgUiEventNotification({
      method: 'bridge/agui.event',
      params: {
        threadId: 'thread',
        runId: 'run',
        event: {
          type: EventType.TEXT_MESSAGE_START,
          messageId: 'replacement',
          role: null,
          rawEvent: null,
          replacesMessageId: 'draft',
        },
      },
    });
    expect(parsed).not.toBeNull();
    if (!parsed) {
      throw new Error('Expected the compatible bridge envelope.');
    }
    const state = updateAgUiLiveAssistantMessages({}, parsed);
    expect(state['thread']?.messages[0]).toMatchObject({
      id: 'replacement',
      role: 'assistant',
    });
    expect(state['thread']?.replacesMessageIdByMessageId).toEqual({ replacement: 'draft' });

    const parsedReasoning = parseAgUiEventNotification({
      method: 'bridge/agui.event',
      params: {
        threadId: 'thread',
        runId: 'run',
        event: {
          type: EventType.REASONING_MESSAGE_START,
          messageId: 'reasoning-replacement',
          role: 'reasoning',
          replacesMessageId: 'reasoning-draft',
        },
      },
    });
    expect(parsedReasoning).not.toBeNull();
    const reasoningState = updateAgUiLiveAssistantMessages({}, parsedReasoning!);
    expect(reasoningState['thread']?.replacesMessageIdByMessageId).toEqual({
      'reasoning-replacement': 'reasoning-draft',
    });
  });

  it('projects AG-UI multipart tool text without changing existing string tool output', () => {
    const parsed = parseAgUiEventNotification({
      method: 'bridge/agui.event',
      params: {
        threadId: 'thread',
        runId: 'run',
        event: {
          type: EventType.TOOL_CALL_RESULT,
          messageId: 'result',
          toolCallId: 'tool',
          content: [{ type: 'text', text: 'actual tool result' }],
        },
      },
    });
    expect(parsed).not.toBeNull();
    if (!parsed) {
      throw new Error('Expected a multipart tool result.');
    }
    const state = updateAgUiLiveAssistantMessages({}, parsed);
    expect(state['thread']?.messages).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ role: 'tool', content: 'actual tool result' }),
      ]),
    );
  });

  it('validates AG-UI fixture events and applies tool revision updates in order', () => {
    const manifest = JSON.parse(
      readFileSync(
        path.resolve(__dirname, '../../../../../contracts/bridge-rpc/v2/manifest.json'),
        'utf8',
      ),
    ) as ContractManifest;

    expect(manifest.fixtures.agUiEvents).toHaveLength(15);
    for (const event of manifest.fixtures.agUiEvents) {
      expect(EventSchema.safeParse(event).success).toBe(true);
    }

    const toolRevisionEvents = manifest.fixtures.toolRevisionEvents.map((event) =>
      EventSchema.parse(event),
    );
    const toolState = toolRevisionEvents.reduce(
      (state, event) =>
        updateAgUiLiveAssistantMessages(state, {
          threadId: 'thread',
          runId: 'run',
          event,
        }),
      {} as AgUiLiveAssistantMessages,
    );

    const toolMessages = toolState['thread']?.messages ?? [];
    const toolResult = toolMessages.find((message) => message.role === 'tool');
    expect(toolMessages).toHaveLength(2);
    expect(toolResult).toMatchObject({
      role: 'tool',
      toolCallId: 'tool-revision',
    });
    expect(toolState['thread']?.terminalMessageIds).toContain('tool-call:tool-revision');
    expect(toolState['thread']?.structuredRevisionByCallId['tool-revision']).toBe(
      'sha256:structured-two',
    );
    expect(toolResult?.content).toContain('terminal-2');
    expect(toolResult?.content).not.toContain('firstsecond');
    expect(toolResult?.content).not.toContain('terminal-1');
  });

  it('reads interrupted tools from a flag that keeps installed clients on failed', () => {
    const manifest = JSON.parse(
      readFileSync(
        path.resolve(__dirname, '../../../../../contracts/bridge-rpc/v2/manifest.json'),
        'utf8',
      ),
    ) as ContractManifest;

    expect(manifest.fixtures.toolMetaStatuses).not.toContain('interrupted');
    for (const status of manifest.fixtures.toolMetaStatuses) {
      expect(toToolStatus(status)).toBe(status);
    }

    // The parser shipped before `interrupted` existed: unknown statuses fall back to `pending`,
    // which would leave a cancelled call "Waiting to run" forever.
    const installedParser = (value: unknown) =>
      ['pending', 'in_progress', 'completed', 'failed'].find((status) => status === value) ??
      'pending';
    const fixture = manifest.fixtures.interruptedToolMeta as {
      value: { status: unknown; interrupted: unknown };
    };
    expect(installedParser(fixture.value.status)).toBe('failed');
    expect(fixture.value.interrupted).toBe(true);

    const event = EventSchema.parse(manifest.fixtures.interruptedToolMeta);
    const state = updateAgUiLiveAssistantMessages({}, { threadId: 'thread', runId: 'run', event });
    expect(state['thread']?.toolMetaByCallId['tool-interrupted']).toMatchObject({
      status: 'interrupted',
      title: 'pnpm test',
    });
    expect(state['thread']?.messages).toHaveLength(1);
    expect(state['thread']?.messages[0]?.toolMeta?.status).toBe('interrupted');
  });

  it('handles current AG-UI event types and rejects deprecated thinking events', () => {
    const deprecated = new Set([
      'THINKING_START',
      'THINKING_END',
      'THINKING_TEXT_MESSAGE_START',
      'THINKING_TEXT_MESSAGE_CONTENT',
      'THINKING_TEXT_MESSAGE_END',
    ]);
    const current = new Set(
      Object.values(EventType).filter(
        (eventType) =>
          !deprecated.has(eventType) &&
          ![
            EventType.SUBAGENT_STARTED,
            EventType.SUBAGENT_FINISHED,
            EventType.SUBAGENT_ERROR,
          ].includes(eventType),
      ),
    );
    expect(SUPPORTED_AG_UI_EVENT_TYPES).toEqual(current);
    for (const eventType of deprecated) {
      expect(Array.from(SUPPORTED_AG_UI_EVENT_TYPES)).not.toContain(eventType);
      expect(
        parseAgUiEventNotification({
          method: 'bridge/agui.event',
          params: {
            threadId: 'thread',
            runId: 'run',
            event:
              eventType === 'THINKING_START'
                ? { type: eventType, title: 'legacy' }
                : eventType === 'THINKING_TEXT_MESSAGE_CONTENT'
                  ? { type: eventType, delta: 'legacy' }
                  : { type: eventType },
          },
        }),
      ).toBeNull();
    }
  });
  it('parses canonical text events and projects them to the migration reducer', () => {
    expect(parseAgUiEventNotification(notification)).toEqual(notification.params);
  });

  it('preserves official user message role across start and chunk events', () => {
    let state = updateAgUiLiveAssistantMessages(
      {},
      {
        threadId: 'thread',
        runId: 'run',
        event: { type: EventType.TEXT_MESSAGE_START, messageId: 'user', role: 'user' },
      },
    );
    state = updateAgUiLiveAssistantMessages(state, {
      threadId: 'thread',
      runId: 'run',
      event: { type: EventType.TEXT_MESSAGE_CONTENT, messageId: 'user', delta: 'hello' },
    });
    expect(messages(state)).toEqual([
      expect.objectContaining({ id: 'user', role: 'user', content: 'hello' }),
    ]);
  });

  it('preserves ordered live text and structured message parts', () => {
    const events: AGUIEvent[] = [
      { type: EventType.TEXT_MESSAGE_CONTENT, messageId: 'message', delta: 'A' },
      {
        type: EventType.CUSTOM,
        name: 'dappercode.dev/message-content',
        value: {
          messageId: 'message',
          role: 'agent',
          content: { type: 'image', url: 'image.png' },
        },
      },
      { type: EventType.TEXT_MESSAGE_CONTENT, messageId: 'message', delta: 'B' },
      {
        type: EventType.CUSTOM,
        name: 'dappercode.dev/message-content',
        value: {
          messageId: 'message',
          role: 'agent',
          content: { type: 'resource', resource: { uri: 'file:///result', text: 'result' } },
        },
      },
      {
        type: EventType.CUSTOM,
        name: 'dappercode.dev/message-content',
        value: {
          messageId: 'message',
          role: 'agent',
          content: { type: 'audio', mimeType: 'audio/wav', data: 'YQ==' },
        },
      },
    ];
    const state = events.reduce(
      (current, event) =>
        updateAgUiLiveAssistantMessages(current, {
          threadId: 'thread',
          runId: 'run',
          event,
        }),
      {} as AgUiLiveAssistantMessages,
    );
    expect(messages(state)[0]?.parts).toEqual([
      { type: 'text', text: 'A' },
      { type: 'image', url: 'image.png' },
      { type: 'text', text: 'B' },
      { type: 'resource', resource: { uri: 'file:///result', text: 'result' } },
      { type: 'audio', mimeType: 'audio/wav', data: 'YQ==' },
    ]);
    expect(messages(state)[0]?.content).toMatch(
      /A[\s\S]*image\.png[\s\S]*B[\s\S]*result[\s\S]*audio\/wav/,
    );
  });

  it('keeps first-seen canonical order when tools and reasoning receive later updates', () => {
    const events: AGUIEvent[] = [
      { type: EventType.TEXT_MESSAGE_START, messageId: 'message-a', role: 'assistant' },
      { type: EventType.TEXT_MESSAGE_CONTENT, messageId: 'message-a', delta: 'A' },
      { type: EventType.TOOL_CALL_START, toolCallId: 'tool-t', toolCallName: 'T' },
      { type: EventType.TEXT_MESSAGE_START, messageId: 'message-b', role: 'assistant' },
      { type: EventType.TEXT_MESSAGE_CONTENT, messageId: 'message-b', delta: 'B' },
      { type: EventType.REASONING_MESSAGE_START, messageId: 'reasoning-r', role: 'reasoning' },
      { type: EventType.REASONING_MESSAGE_CONTENT, messageId: 'reasoning-r', delta: 'R' },
      {
        type: EventType.CUSTOM,
        name: 'dappercode.dev/tool-text',
        value: { toolCallId: 'tool-t', revision: 'updated', content: 'updated' },
      },
    ];
    const state = events.reduce(
      (current, event) =>
        updateAgUiLiveAssistantMessages(current, {
          threadId: 'thread',
          runId: 'run',
          event,
        }),
      {} as AgUiLiveAssistantMessages,
    );
    expect(messages(state).map((message) => message.id)).toEqual([
      'message-a',
      'tool-call:tool-t',
      'message-b',
      'reasoning-r',
      'tool-result:tool-t',
    ]);
  });

  it('validates every oversized chunk and reconstructs exact structured bytes', () => {
    const text = 'a🙂界'.repeat(12_000);
    const textChunks = [text.slice(0, 20_000), text.slice(20_000)];
    for (const delta of textChunks) {
      expect(
        parseAgUiEventNotification({
          method: 'bridge/agui.event',
          params: {
            threadId: 'thread',
            runId: 'run',
            event: { type: EventType.TEXT_MESSAGE_CONTENT, messageId: 'message', delta },
          },
        }),
      ).not.toBeNull();
    }
    expect(textChunks.join('')).toBe(text);

    const serialized = JSON.stringify({
      toolCallId: 'tool',
      revision: 'payload',
      content: [{ type: 'terminal', output: text }],
      locations: [],
    });
    const structuredChunks = [serialized.slice(0, 16_000), serialized.slice(16_000)];
    let state: AgUiLiveAssistantMessages = {};
    structuredChunks.forEach((data, index) => {
      const parsed = parseAgUiEventNotification({
        method: 'bridge/agui.event',
        params: {
          threadId: 'thread',
          runId: 'run',
          event: {
            type: EventType.CUSTOM,
            name: 'dappercode.dev/tool-content-chunk',
            value: {
              canonicalId: 'tool',
              revision: 'sha256:fixture',
              index,
              count: structuredChunks.length,
              data,
              retrieval: { method: 'thread/read', threadId: 'thread', canonicalId: 'tool' },
            },
          },
        },
      });
      expect(parsed).not.toBeNull();
      state = updateAgUiLiveAssistantMessages(state, parsed!);
    });
    expect(structuredChunks.join('')).toBe(serialized);
    expect(messages(state)[0]?.content).toContain(text);
  });

  it('validates lifecycle routing and accepts official custom events', () => {
    expect(
      parseAgUiEventNotification({
        method: 'bridge/agui.event',
        params: {
          threadId: 'thread',
          runId: 'run',
          event: { type: EventType.RUN_STARTED, threadId: 'other', runId: 'run' },
        },
      }),
    ).toBeNull();
    expect(
      parseAgUiEventNotification({
        method: 'bridge/agui.event',
        params: {
          threadId: 'thread',
          runId: 'run',
          event: { type: EventType.CUSTOM, name: 'dappercode.dev/plan', value: { entries: [] } },
        },
      })?.event,
    ).toMatchObject({ type: EventType.CUSTOM, name: 'dappercode.dev/plan' });
    expect(
      parseAgUiEventNotification({
        method: 'bridge/agui.event',
        params: {
          threadId: 'thread',
          runId: 'run',
          event: {
            type: EventType.CUSTOM,
            name: 'dappercode.dev/tool-content',
            value: {
              toolCallId: 'tool',
              content: [
                {
                  type: 'content',
                  content: { type: 'image', data: 'aW1hZ2U=', mimeType: 'image/png' },
                },
                { type: 'diff', path: '/tmp/file', oldText: 'old', newText: 'new' },
                { type: 'terminal', terminalId: 'terminal-1' },
              ],
              locations: [{ path: '/tmp/file', line: 7 }],
            },
          },
        },
      })?.event,
    ).toMatchObject({
      type: EventType.CUSTOM,
      name: 'dappercode.dev/tool-content',
    });
  });

  it('reduces reasoning, tools, results, and custom content into bounded live projection state', () => {
    const events = [
      { type: EventType.REASONING_MESSAGE_START, messageId: 'reasoning', role: 'reasoning' },
      { type: EventType.REASONING_MESSAGE_CONTENT, messageId: 'reasoning', delta: 'thinking' },
      { type: EventType.REASONING_MESSAGE_END, messageId: 'reasoning' },
      { type: EventType.TOOL_CALL_START, toolCallId: 'tool', toolCallName: 'read' },
      { type: EventType.TOOL_CALL_ARGS, toolCallId: 'tool', delta: '{}' },
      { type: EventType.TOOL_CALL_END, toolCallId: 'tool' },
      {
        type: EventType.TOOL_CALL_RESULT,
        messageId: 'tool-result',
        toolCallId: 'tool',
        role: 'tool',
        content: 'done',
      },
    ];
    let state: AgUiLiveAssistantMessages = {};
    for (const event of events) {
      const parsed = parseAgUiEventNotification({
        method: 'bridge/agui.event',
        params: { threadId: 'thread', runId: 'run', event },
      });
      expect(parsed?.event.type).toBe(event.type);
      state = updateAgUiLiveAssistantMessages(state, parsed!);
    }
    state = updateAgUiLiveAssistantMessages(state, {
      threadId: 'thread',
      runId: 'run',
      event: {
        type: EventType.CUSTOM,
        name: 'dappercode.dev/message-content',
        value: {
          messageId: 'image',
          role: 'agent',
          content: { type: 'image', mimeType: 'image/png', data: 'redacted-fixture' },
        },
      },
    });
    state = updateAgUiLiveAssistantMessages(state, {
      threadId: 'thread',
      runId: 'run',
      event: {
        type: EventType.CUSTOM,
        name: 'dappercode.dev/usage',
        value: { used: 10, size: 100 },
      },
    });
    expect(messages(state)).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ id: 'reasoning', role: 'reasoning', content: 'thinking' }),
        expect.objectContaining({
          id: 'tool-result',
          role: 'tool',
          toolCallId: 'tool',
          content: expect.stringContaining('done'),
        }),
        expect.objectContaining({ id: 'image', role: 'assistant' }),
      ]),
    );
    expect(state['thread']?.customMetadata['dappercode.dev/usage']).toEqual({
      used: 10,
      size: 100,
    });
    expect(state['thread']?.terminalMessageIds).toEqual(
      expect.arrayContaining(['reasoning', 'tool-call:tool']),
    );

    for (let index = 0; index < 140; index += 1) {
      state = updateAgUiLiveAssistantMessages(state, {
        threadId: 'thread',
        runId: 'run',
        event: { type: EventType.CUSTOM, name: `dappercode.dev/config-${index}`, value: { index } },
      });
    }
    expect(messages(state).length).toBeLessThanOrEqual(128);
    expect(state['thread']?.customMetadataOrder).toHaveLength(128);
  });

  it('rejects malformed typed fields', () => {
    expect(
      parseAgUiEventNotification({
        method: 'bridge/agui.event',
        params: {
          threadId: 'thread',
          runId: 'run',
          event: { type: EventType.TEXT_MESSAGE_START, messageId: 'message', role: 3 },
        },
      }),
    ).toBeNull();
    expect(
      parseAgUiEventNotification({
        method: 'bridge/agui.event',
        params: {
          threadId: 'thread',
          runId: 'run',
          event: { type: EventType.RUN_ERROR, message: 'boom', timestamp: 'now' },
        },
      }),
    ).toBeNull();
  });

  it('stores duplicate command metadata without rendering transcript rows', () => {
    const commandEvent: AGUIEvent = {
      type: EventType.CUSTOM,
      name: 'dappercode.dev/commands',
      value: { commands: [{ name: 'review', description: 'Review changes', hint: '[focus]' }] },
    };
    let state: AgUiLiveAssistantMessages = {};
    state = updateAgUiLiveAssistantMessages(state, {
      threadId: 'thread',
      runId: 'run',
      event: commandEvent,
    });
    state = updateAgUiLiveAssistantMessages(state, {
      threadId: 'thread',
      runId: 'run',
      event: commandEvent,
    });

    expect(messages(state)).toEqual([]);
    expect(state['thread']?.customMetadata['dappercode.dev/commands']).toEqual(commandEvent.value);
    expect(state['thread']?.customMetadataOrder).toEqual(['dappercode.dev/commands']);
  });

  it('keeps live assistant messages isolated by thread and run', () => {
    const first = parseAgUiEventNotification(notification)!;
    const state = updateAgUiLiveAssistantMessages({}, first);
    const otherThread = updateAgUiLiveAssistantMessages(state, {
      threadId: 'thread:other',
      runId: 'other-run',
      event: {
        type: EventType.TEXT_MESSAGE_CONTENT,
        messageId: 'other-message',
        delta: 'Other',
      },
    });
    expect(messages(otherThread, 'agent-alpha:thread-1')[0]?.content).toBe('Hello');
    expect(messages(otherThread, 'thread:other')[0]?.content).toBe('Other');

    const appended = updateAgUiLiveAssistantMessages(otherThread, {
      threadId: first.threadId,
      runId: first.runId,
      event: {
        type: EventType.TEXT_MESSAGE_CONTENT,
        messageId: 'agent-alpha:thread-1::item::message-1',
        delta: ' there',
      },
    });
    expect(messages(appended, 'agent-alpha:thread-1')[0]?.content).toBe('Hello there');

    const repeated = updateAgUiLiveAssistantMessages(appended, {
      threadId: first.threadId,
      runId: first.runId,
      event: {
        type: EventType.TEXT_MESSAGE_CONTENT,
        messageId: 'agent-alpha:thread-1::item::message-1',
        delta: ' there',
      },
    });
    expect(messages(repeated, 'agent-alpha:thread-1')[0]?.content).toBe('Hello there there');

    const secondMessage = updateAgUiLiveAssistantMessages(repeated, {
      threadId: first.threadId,
      runId: first.runId,
      event: {
        type: EventType.TEXT_MESSAGE_CONTENT,
        messageId: 'agent-alpha:thread-1::item::message-2',
        delta: 'Second message',
      },
    });
    expect(
      messages(secondMessage, 'agent-alpha:thread-1').map((message) => message.content),
    ).toEqual(['Hello there there', 'Second message']);

    const completed = updateAgUiLiveAssistantMessages(secondMessage, {
      threadId: first.threadId,
      runId: first.runId,
      event: { type: EventType.RUN_FINISHED, threadId: first.threadId, runId: first.runId },
    });
    expect(completed['agent-alpha:thread-1']?.terminalMessageIds).toEqual(
      messages(completed, 'agent-alpha:thread-1').map((message) => message.id),
    );
    expect(completed['thread:other']).toBeDefined();
    const nextRun = updateAgUiLiveAssistantMessages(completed, {
      threadId: first.threadId,
      runId: 'next-run',
      event: { type: EventType.RUN_STARTED, threadId: first.threadId, runId: 'next-run' },
    });
    expect(messages(nextRun, 'agent-alpha:thread-1')).toEqual([]);
    expect(nextRun['thread:other']).toBeDefined();
  });

  it('does not clear a newer live message for a stale terminal event', () => {
    const current = {
      'agent-alpha:thread-1': {
        ...createAgUiThreadMessageState(),
        messages: [
          { id: 'message', role: 'assistant' as const, content: 'current', createdAt: 'now' },
        ],
        runByMessageId: { message: 'new-run' },
      },
    };
    expect(
      updateAgUiLiveAssistantMessages(current, {
        threadId: 'agent-alpha:thread-1',
        runId: 'old-run',
        event: { type: EventType.RUN_ERROR, message: 'superseded' },
      }),
    ).toBe(current);
  });

  it('records explicit message replacement metadata', () => {
    const state = updateAgUiLiveAssistantMessages(
      {},
      {
        threadId: 'thread:active',
        runId: 'run',
        event: {
          type: EventType.TEXT_MESSAGE_START,
          messageId: 'final',
          role: 'assistant',
          replacesMessageId: 'draft',
        },
      },
    );

    expect(messages(state, 'thread:active')[0]).toMatchObject({ id: 'final' });
    expect(state['thread:active']?.replacesMessageIdByMessageId).toEqual({ final: 'draft' });
    const withContent = updateAgUiLiveAssistantMessages(state, {
      threadId: 'thread:active',
      runId: 'run',
      event: {
        type: EventType.TEXT_MESSAGE_CONTENT,
        messageId: 'final',
        delta: 'Corrected',
      },
    });
    expect(messages(withContent, 'thread:active')[0]).toMatchObject({ content: 'Corrected' });
  });

  it('reconciles reasoning and tools by canonical id in either snapshot order', () => {
    const snapshot = {
      type: EventType.MESSAGES_SNAPSHOT,
      messages: [
        { id: 'reasoning', role: 'reasoning' as const, content: 'snapshot reasoning' },
        {
          id: 'tool-call:tool',
          role: 'assistant' as const,
          content: '',
          toolCalls: [
            {
              id: 'tool',
              type: 'function' as const,
              function: { name: 'live tool', arguments: '{}' },
            },
          ],
        },
      ],
    };
    const liveEvents = [
      {
        type: EventType.REASONING_MESSAGE_START,
        messageId: 'reasoning',
        role: 'reasoning' as const,
      },
      {
        type: EventType.REASONING_MESSAGE_CONTENT,
        messageId: 'reasoning',
        delta: 'live reasoning',
      },
      { type: EventType.TOOL_CALL_START, toolCallId: 'tool', toolCallName: 'live tool' },
    ];
    const reduce = (events: AGUIEvent[]) =>
      events.reduce(
        (state, event) =>
          updateAgUiLiveAssistantMessages(state, {
            threadId: 'thread',
            runId: 'run',
            event,
          }),
        {} as AgUiLiveAssistantMessages,
      );

    for (const events of [
      [...liveEvents, snapshot],
      [snapshot, ...liveEvents],
    ]) {
      const reduced = reduce(events as AGUIEvent[]);
      const reducedMessages = messages(reduced);
      expect(reducedMessages.filter((message) => message.id === 'reasoning')).toHaveLength(1);
      expect(reducedMessages.filter((message) => message.id === 'tool-call:tool')).toHaveLength(1);
      expect(reducedMessages.find((message) => message.id === 'reasoning')?.content).toBeTruthy();
    }
  });

  it('projects tool metadata into a row before any output exists', () => {
    const metaEvent = (status: string, title: string, completedAtMs?: number): AGUIEvent => ({
      type: EventType.CUSTOM,
      name: 'dappercode.dev/tool-meta',
      value: {
        toolCallId: 'tool',
        kind: 'execute',
        status,
        title,
        startedAtMs: 1_000,
        ...(completedAtMs === undefined ? {} : { completedAtMs }),
      },
    });
    let state = updateAgUiLiveAssistantMessages(
      {},
      { threadId: 'thread', runId: 'run', event: metaEvent('in_progress', 'npm test') },
    );
    expect(messages(state)).toHaveLength(1);
    expect(state['thread']?.toolMetaByCallId['tool']).toEqual({
      toolCallId: 'tool',
      kind: 'execute',
      status: 'in_progress',
      title: 'npm test',
      startedAtMs: 1_000,
    });
    expect(requireTestValue(messages(state)[0], 'indexed test value').toolMeta?.status).toBe(
      'in_progress',
    );

    state = updateAgUiLiveAssistantMessages(state, {
      threadId: 'thread',
      runId: 'run',
      event: metaEvent('completed', 'npm test', 2_500),
    });
    expect(requireTestValue(messages(state)[0], 'indexed test value').toolMeta?.status).toBe(
      'completed',
    );

    state = updateAgUiLiveAssistantMessages(state, {
      threadId: 'thread',
      runId: 'run',
      event: {
        type: EventType.CUSTOM,
        name: 'dappercode.dev/tool-content',
        value: {
          toolCallId: 'tool',
          revision: 'one',
          content: [{ type: 'terminal', terminalId: 'term-1' }],
          locations: [{ path: 'a.ts' }],
        },
      },
    });
    const result = messages(state).find((message) => message.role === 'tool');
    // Structured payloads must land next to the metadata without resetting it.
    expect(result?.toolMeta).toMatchObject({
      kind: 'execute',
      status: 'completed',
      startedAtMs: 1_000,
      completedAtMs: 2_500,
      content: [{ type: 'terminal', terminalId: 'term-1' }],
      locations: [{ path: 'a.ts' }],
    });

    const ignored = updateAgUiLiveAssistantMessages(state, {
      threadId: 'thread',
      runId: 'run',
      event: {
        type: EventType.CUSTOM,
        name: 'dappercode.dev/tool-meta',
        value: { kind: 'read' },
      },
    });
    expect(ignored['thread']?.toolMetaByCallId).toEqual(state['thread']?.toolMetaByCallId);
  });

  it('folds snapshot tool activity messages into metadata instead of rendering them', () => {
    const state = reduceEvents([
      {
        type: EventType.MESSAGES_SNAPSHOT,
        messages: [
          {
            id: 'tool-meta:tool',
            role: 'activity',
            activityType: 'dappercode.tool',
            content: {
              toolCallId: 'tool',
              kind: 'edit',
              status: 'failed',
              title: 'Edit a.ts',
              startedAtMs: 1_000,
              completedAtMs: 2_500,
              truncated: true,
            },
          },
          {
            id: 'tool-call:tool',
            role: 'assistant',
            content: '',
            toolCalls: [
              { id: 'tool', type: 'function', function: { name: 'edit', arguments: '{}' } },
            ],
          },
          { id: 'tool-result:tool', role: 'tool', toolCallId: 'tool', content: 'boom' },
        ],
      } as unknown as AGUIEvent,
    ]);

    expect(messages(state).map((message) => message.id)).toEqual([
      'tool-call:tool',
      'tool-result:tool',
    ]);
    expect(requireTestValue(messages(state)[1], 'indexed test value').toolMeta).toMatchObject({
      kind: 'edit',
      status: 'failed',
      title: 'Edit a.ts',
      startedAtMs: 1_000,
      completedAtMs: 2_500,
      truncated: true,
    });
  });

  it('upserts repeated structured terminal payloads by revision', () => {
    let state = updateAgUiLiveAssistantMessages(
      {},
      {
        threadId: 'thread',
        runId: 'run',
        event: { type: EventType.TOOL_CALL_START, toolCallId: 'tool', toolCallName: 'terminal' },
      },
    );
    const structured = (revision: string, terminalId: string): AGUIEvent => ({
      type: EventType.CUSTOM,
      name: 'dappercode.dev/tool-content',
      value: {
        toolCallId: 'tool',
        revision,
        content: [{ type: 'terminal', terminalId }],
        locations: [],
      },
    });
    state = updateAgUiLiveAssistantMessages(state, {
      threadId: 'thread',
      runId: 'run',
      event: structured('one', 'terminal-1'),
    });
    const repeated = updateAgUiLiveAssistantMessages(state, {
      threadId: 'thread',
      runId: 'run',
      event: structured('one', 'terminal-1'),
    });
    expect(repeated).toBe(state);
    const replaced = updateAgUiLiveAssistantMessages(repeated, {
      threadId: 'thread',
      runId: 'run',
      event: structured('two', 'terminal-2'),
    });
    expect(messages(replaced)).toHaveLength(2);
    expect(messages(replaced).find((message) => message.role === 'tool')?.content).toContain(
      'terminal-2',
    );
    expect(messages(replaced).find((message) => message.role === 'tool')?.content).not.toContain(
      'terminal-1',
    );
    const cleared = updateAgUiLiveAssistantMessages(replaced, {
      threadId: 'thread',
      runId: 'run',
      event: {
        type: EventType.CUSTOM,
        name: 'dappercode.dev/tool-content',
        value: { toolCallId: 'tool', revision: 'empty', content: [], locations: [] },
      },
    });
    expect(messages(cleared).find((message) => message.role === 'tool')?.content).not.toContain(
      'terminal-2',
    );
    expect(cleared['thread']?.structuredTextByCallId['tool']).toBe('');
  });

  it('replaces revisioned tool text and only appends official suffix deltas', () => {
    let state = updateAgUiLiveAssistantMessages(
      {},
      {
        threadId: 'thread',
        runId: 'run',
        event: { type: EventType.TOOL_CALL_START, toolCallId: 'tool', toolCallName: 'terminal' },
      },
    );
    const replacement = (revision: string, content: string): AGUIEvent => ({
      type: EventType.CUSTOM,
      name: 'dappercode.dev/tool-text',
      value: { toolCallId: 'tool', revision, content },
    });
    state = updateAgUiLiveAssistantMessages(state, {
      threadId: 'thread',
      runId: 'run',
      event: replacement('one', 'first'),
    });
    const duplicate = updateAgUiLiveAssistantMessages(state, {
      threadId: 'thread',
      runId: 'run',
      event: replacement('one', 'first'),
    });
    expect(duplicate).toBe(state);
    state = updateAgUiLiveAssistantMessages(duplicate, {
      threadId: 'thread',
      runId: 'run',
      event: replacement('two', 'second'),
    });
    expect(messages(state).find((message) => message.role === 'tool')?.content).toContain('second');
    expect(messages(state).find((message) => message.role === 'tool')?.content).not.toContain(
      'first',
    );
    state = updateAgUiLiveAssistantMessages(state, {
      threadId: 'thread',
      runId: 'run',
      event: {
        type: EventType.TOOL_CALL_RESULT,
        messageId: 'result',
        toolCallId: 'tool',
        role: 'tool',
        content: '!',
      },
    });
    expect(messages(state).find((message) => message.role === 'tool')?.content).toContain(
      'second!',
    );
    expect(messages(state).find((message) => message.role === 'tool')?.content).not.toContain(
      'firstsecond',
    );
    state = updateAgUiLiveAssistantMessages(state, {
      threadId: 'thread',
      runId: 'run',
      event: replacement('empty', ''),
    });
    expect(messages(state).find((message) => message.role === 'tool')?.content).not.toContain(
      'second!',
    );
  });

  it('replaces a generic task tool row with one typed subagent card', () => {
    let state = updateAgUiLiveAssistantMessages(
      {},
      {
        threadId: 'parent',
        runId: 'run',
        event: { type: EventType.TOOL_CALL_START, toolCallId: 'task-1', toolCallName: 'task' },
      },
    );
    const subagent: AGUIEvent = {
      type: EventType.ACTIVITY_SNAPSHOT,
      messageId: 'subagent:task-1',
      activityType: 'dappercode.subagent',
      replace: true,
      content: {
        text: '• Spawning sub-agent\n  Thread: child\n  Status: running\n  Result: Inspected README.',
        subAgent: {
          toolCallId: 'task-1',
          tool: 'spawnAgent',
          senderThreadId: 'parent',
          receiverThreadIds: ['child'],
          agentStatus: 'running',
        },
      },
    };
    state = updateAgUiLiveAssistantMessages(state, {
      threadId: 'parent',
      runId: 'run',
      event: subagent,
    });
    expect(messages(state, 'parent')).toHaveLength(1);
    const message = requireTestValue(messages(state, 'parent')[0], 'indexed test value');
    expect(message).toMatchObject({
      id: 'subagent:task-1',
      role: 'activity',
      activityType: 'dappercode.subagent',
    });
    expect(message.role).toBe('activity');
    if (message.role !== 'activity') {
      throw new Error('Expected activity message');
    }
    expect(message.content.subAgent).toEqual({
      toolCallId: 'task-1',
      tool: 'spawnAgent',
      senderThreadId: 'parent',
      receiverThreadIds: ['child'],
      agentStatus: 'running',
    });
    expect(message.content.text).toContain('Result: Inspected README.');
    const repeated = updateAgUiLiveAssistantMessages(state, {
      threadId: 'parent',
      runId: 'run',
      event: subagent,
    });
    expect(messages(repeated, 'parent')).toHaveLength(1);

    for (const event of [
      { type: EventType.TOOL_CALL_START, toolCallId: 'task-1', toolCallName: 'task' },
      { type: EventType.TOOL_CALL_ARGS, toolCallId: 'task-1', delta: '{}' },
      {
        type: EventType.TOOL_CALL_RESULT,
        messageId: 'late-result',
        toolCallId: 'task-1',
        role: 'tool',
        content: 'late result',
      },
      {
        type: EventType.CUSTOM,
        name: 'dappercode.dev/tool-text',
        value: { toolCallId: 'task-1', revision: 'late-text', content: 'late text' },
      },
      {
        type: EventType.CUSTOM,
        name: 'dappercode.dev/tool-content',
        value: { toolCallId: 'task-1', revision: 'late-content', content: [], locations: [] },
      },
    ] as AGUIEvent[]) {
      state = updateAgUiLiveAssistantMessages(state, {
        threadId: 'parent',
        runId: 'run',
        event,
      });
    }
    expect(messages(state, 'parent')).toHaveLength(1);
    expect(messages(state, 'parent')[0]).toMatchObject({ id: 'subagent:task-1' });
  });

  it('keeps a running subagent openable across later unlinked activity snapshots', () => {
    const activity = (
      text: string,
      receiverThreadIds: string[],
    ): Extract<AGUIEvent, { type: EventType.ACTIVITY_SNAPSHOT }> => ({
      type: EventType.ACTIVITY_SNAPSHOT,
      messageId: 'subagent:task-1',
      activityType: 'dappercode.subagent',
      replace: true,
      content: {
        text,
        subAgent: {
          toolCallId: 'task-1',
          senderThreadId: 'parent',
          receiverThreadIds,
          agentStatus: 'running',
        },
      },
    });
    let state = updateAgUiLiveAssistantMessages(
      {},
      {
        threadId: 'parent',
        runId: 'run',
        event: activity('• Sub-agent working\n  Status: running', ['child']),
      },
    );
    state = updateAgUiLiveAssistantMessages(state, {
      threadId: 'parent',
      runId: 'run',
      event: activity('• Sub-agent working\n  Status: running\n  Latest: Reading files', []),
    });

    const afterActivity = requireTestValue(
      messages(state, 'parent')[0],
      'subagent after activity snapshot',
    );
    expect(afterActivity.role).toBe('activity');
    if (afterActivity.role !== 'activity') {
      throw new Error('Expected activity message');
    }
    expect(afterActivity.content.text).toContain('Latest: Reading files');
    expect(afterActivity.content.subAgent?.receiverThreadIds).toEqual(['child']);

    state = updateAgUiLiveAssistantMessages(state, {
      threadId: 'parent',
      runId: 'run',
      event: {
        type: EventType.MESSAGES_SNAPSHOT,
        messages: [
          {
            id: 'subagent:task-1',
            role: 'activity',
            activityType: 'dappercode.subagent',
            content: activity('• Sub-agent working\n  Status: running\n  Latest: Running tests', [])
              .content,
          },
        ],
      },
    });

    const afterMessagesSnapshot = requireTestValue(
      messages(state, 'parent')[0],
      'subagent after messages snapshot',
    );
    expect(afterMessagesSnapshot.role).toBe('activity');
    if (afterMessagesSnapshot.role !== 'activity') {
      throw new Error('Expected activity message');
    }
    expect(afterMessagesSnapshot.content.text).toContain('Latest: Running tests');
    expect(afterMessagesSnapshot.content.subAgent?.receiverThreadIds).toEqual(['child']);
  });

  it('preserves agent-message origin metadata from live activity snapshots', () => {
    const agentMessage = {
      messageId: 'agent-message-1',
      direction: 'received',
      relatedThreadId: 'parent',
      relatedTitle: 'Lead agent',
      relation: 'parent',
      disposition: 'steering',
      body: 'Please inspect the queue lifecycle.',
    };
    const state = updateAgUiLiveAssistantMessages(
      {},
      {
        threadId: 'child',
        runId: 'run',
        event: {
          type: EventType.ACTIVITY_SNAPSHOT,
          messageId: 'agent-message:agent-message-1',
          activityType: 'dappercode.agent_message',
          replace: true,
          content: {
            text: agentMessage.body,
            agentMessage,
          },
        },
      },
    );

    const message = requireTestValue(messages(state, 'child')[0], 'agent message activity');
    expect(message).toMatchObject({
      id: 'agent-message:agent-message-1',
      role: 'activity',
      activityType: 'dappercode.agent_message',
      content: {
        text: agentMessage.body,
        agentMessage,
      },
    });
  });

  describe('AG-UI validation and fallback behavior', () => {
    it('rejects wrong routing and malformed envelopes and accepts optional source turns', () => {
      const invalid = [
        { method: 'other', params: {} },
        { method: 'bridge/agui.event', params: [] },
        { method: 'bridge/agui.event', params: { threadId: '', runId: 'run', event: {} } },
        { method: 'bridge/agui.event', params: { threadId: 'thread', runId: '', event: {} } },
        { method: 'bridge/agui.event', params: { threadId: 'thread', runId: 'run', event: {} } },
        {
          method: 'bridge/agui.event',
          params: {
            threadId: 'thread',
            runId: 'run',
            event: { type: EventType.RUN_FINISHED, threadId: 'thread', runId: 'other' },
          },
        },
      ];
      invalid.forEach((item) =>
        expect(parseAgUiEventNotification(item as unknown as RpcNotification)).toBeNull(),
      );
      expect(
        parseAgUiEventNotification({
          method: 'bridge/agui.event',
          params: {
            threadId: 'thread',
            runId: 'run',
            sourceTurnId: 'turn',
            event: { type: EventType.RUN_STARTED, threadId: 'thread', runId: 'run' },
          },
        })?.sourceTurnId,
      ).toBe('turn');
    });

    it('covers reducer no-ops, implicit starts, terminal marking, and snapshots', () => {
      const existing: AgUiLiveAssistantMessages = {
        thread: {
          ...createAgUiThreadMessageState(),
          messages: [{ id: 'same', role: 'assistant', content: 'old', createdAt: 'now' }],
          runByMessageId: { same: 'run' },
        },
      };
      expect(
        updateAgUiLiveAssistantMessages(
          {},
          {
            threadId: 'missing',
            runId: 'run',
            event: { type: EventType.RUN_STARTED, threadId: 'missing', runId: 'run' },
          },
        )['missing'],
      ).toEqual(createAgUiThreadMessageState());
      const withSystem = updateAgUiLiveAssistantMessages(existing, {
        threadId: 'thread',
        runId: 'run',
        event: { type: EventType.TEXT_MESSAGE_START, messageId: 'bad', role: 'system' },
      });
      expect(withSystem['thread']?.messages).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ id: 'bad', role: 'system', content: '' }),
        ]),
      );
      expect(
        updateAgUiLiveAssistantMessages(existing, {
          threadId: 'thread',
          runId: 'run',
          event: { type: EventType.TEXT_MESSAGE_START, messageId: 'same', role: 'assistant' },
        }),
      ).toBe(existing);

      const state = reduceEvents([
        { type: EventType.TEXT_MESSAGE_CONTENT, messageId: 'implicit', delta: '' },
        { type: EventType.TEXT_MESSAGE_CONTENT, messageId: 'implicit', delta: 'A' },
        { type: EventType.TEXT_MESSAGE_END, messageId: 'implicit' },
        { type: EventType.REASONING_MESSAGE_CONTENT, messageId: 'reason', delta: 'R' },
        { type: EventType.REASONING_MESSAGE_END, messageId: 'reason' },
        { type: EventType.TOOL_CALL_ARGS, toolCallId: 'tool', delta: '{}' },
        { type: EventType.TOOL_CALL_END, toolCallId: 'tool' },
        {
          type: EventType.MESSAGES_SNAPSHOT,
          messages: [
            { id: 'implicit', role: 'assistant', content: [{ type: 'text', text: 'snapshot' }] },
            { id: 'reason', role: 'reasoning', content: 'thought' },
            { id: 'ignored', role: 'user', content: 'user' },
          ],
        } as unknown as AGUIEvent,
        { type: EventType.RUN_ERROR, message: 'done' },
      ]);
      expect(state['thread']?.messages.map((message) => message.id)).toEqual([
        'implicit',
        'reason',
        'ignored',
      ]);
      expect(state['thread']?.terminalMessageIds).toEqual(
        expect.arrayContaining(['implicit', 'reason', 'ignored']),
      );
    });

    it('validates chunk metadata and handles reset, parse failure, and completed assemblies', () => {
      const chunk = (value: Record<string, unknown>): AgUiEventEnvelope => ({
        threadId: 'thread',
        runId: 'run',
        event: { type: EventType.CUSTOM, name: 'dappercode.dev/message-content-chunk', value },
      });
      const previous: AgUiLiveAssistantMessages = {};
      [
        {},
        { canonicalId: 'message', revision: 'r', index: -1, count: 1, data: '{}' },
        { canonicalId: 'message', revision: 'r', index: 1, count: 1, data: '{}' },
        { canonicalId: 'message', revision: 'r', index: 0, count: 1, data: '' },
      ].forEach((value) =>
        expect(updateAgUiLiveAssistantMessages(previous, chunk(value))).toBe(previous),
      );

      let state = updateAgUiLiveAssistantMessages(
        {},
        chunk({
          canonicalId: 'message',
          revision: 'r',
          index: 0,
          count: 2,
          data: '{',
        }),
      );
      state = updateAgUiLiveAssistantMessages(
        state,
        chunk({
          canonicalId: 'message',
          revision: 'r',
          index: 1,
          count: 3,
          data: 'bad',
        }),
      );
      expect(state['thread']?.chunkAssemblies).toBeDefined();
      const pending = updateAgUiLiveAssistantMessages(
        {},
        chunk({
          canonicalId: 'message',
          revision: 'bad-json',
          index: 0,
          count: 1,
          data: '{',
        }),
      );
      expect(pending['thread']?.chunkAssemblies).toBeDefined();

      const payload = JSON.stringify({
        messageId: 'message',
        role: 'thought',
        content: { type: 'text', text: 'complete' },
      });
      const complete = updateAgUiLiveAssistantMessages(
        {},
        chunk({
          canonicalId: 'message',
          revision: 'complete',
          index: 0,
          count: 1,
          data: payload,
        }),
      );
      expect(complete['thread']?.messages[0]).toMatchObject({
        content: 'complete',
        role: 'reasoning',
      });
      expect(complete['thread']?.chunkAssemblies).toEqual({});
    });

    it('covers custom tool fallbacks, duplicate revisions, and generic custom events', () => {
      let state: AgUiLiveAssistantMessages = {};
      const customEvents: AGUIEvent[] = [
        {
          type: EventType.CUSTOM,
          name: 'dappercode.dev/message-content',
          value: { role: 'other', content: { type: 'resourceLink', uri: 'file:///a' } },
        },
        {
          type: EventType.CUSTOM,
          name: 'dappercode.dev/tool-content',
          value: { content: [{ type: 'text', text: 'structured' }], locations: [] },
        },
        { type: EventType.CUSTOM, name: 'dappercode.dev/tool-text', value: {} },
        {
          type: EventType.CUSTOM,
          name: 'dappercode.dev/tool-text',
          value: { toolCallId: 'tool', revision: 'one', content: 'first' },
        },
        {
          type: EventType.CUSTOM,
          name: 'dappercode.dev/tool-text',
          value: { toolCallId: 'tool', revision: 'one', content: 'first' },
        },
        { type: EventType.CUSTOM, name: 'dappercode.dev/plan', value: { entries: [] } },
        { type: EventType.CUSTOM, name: 'dappercode.dev/unknown', value: 'value' },
      ];
      customEvents.forEach((event) => {
        state = updateAgUiLiveAssistantMessages(state, { threadId: 'thread', runId: 'run', event });
      });
      expect(state['thread']?.messages).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ id: 'run:content', role: 'assistant' }),
          expect.objectContaining({ id: 'tool-result:unknown', role: 'tool' }),
        ]),
      );
      expect(state['thread']?.customMetadata).toEqual(
        expect.objectContaining({
          'dappercode.dev/plan': { entries: [] },
          'dappercode.dev/unknown': 'value',
        }),
      );
    });

    it('renders every structured content fallback without copied rendering logic', () => {
      const circular: { self?: unknown } = {};
      circular.self = circular;
      const cases: Array<[unknown, string]> = [
        [null, 'null'],
        [42, '42'],
        [circular, '[content unavailable]'],
        [{ type: 'text', text: '' }, '{"type":"text","text":""}'],
        [{ type: 'image' }, '[image]'],
        [{ type: 'image', image_url: 'image.png' }, '[image: image.png]'],
        [
          { type: 'image', data: 'YQ==', mime_type: 'image/png' },
          '[image: data:image/png;base64,YQ==]',
        ],
        [{ type: 'audio' }, '[audio]'],
        [{ type: 'audio', mime_type: 'audio/wav' }, '[audio: audio/wav]'],
        [{ type: 'resourceLink', uri: 'file:///a', name: 'A' }, '[file: file:///a] A'],
        [{ type: 'resourceLink', uri: 'file:///a', name: 'file:///a' }, '[file: file:///a]'],
        [{ type: 'resource', resource: {} }, '[resource]'],
        [{ type: 'content', content: { type: 'text', text: 'nested' } }, 'nested'],
        [{ type: 'diff', oldText: 'old', newText: 'new' }, '[diff: file]\nold\nnew'],
        [{ type: 'terminal', terminal_id: 'term', content: 'done' }, '[terminal: term]\ndone'],
        [{ structured_content: [{ type: 'text', text: 'nested' }] }, 'nested'],
        [{ path: 'a.ts', line: 0 }, '[location: a.ts]'],
        [{ path: 'a.ts', line: 2 }, '[location: a.ts:2]'],
      ];
      cases.forEach(([value, expected]) => expect(renderAgUiCustomContent(value)).toBe(expected));
      expect(renderAgUiCustomContent([[[[[[{ type: 'text', text: 'too deep' }]]]]]])).toBe(
        '[[[[[[{"type":"text","text":"too deep"}]]]]]]',
      );
    });
  });
});
