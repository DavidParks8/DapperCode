import { randomUUID } from 'expo-crypto';
import type { ApprovalPolicy, ChatToolKind } from '@bridge/types/types';
import type { LocalModelReply } from '../models/engine';
import { LocalModelInterrupted } from '../models/session';
import type { LocalModelSession } from '../models/session';
import { FILE_TOOL_DEFINITIONS } from '../workspaces/fileToolDefinitions';
import { localToolApproval } from './localTools';
import {
  LocalAgentLoop,
  localConversationTitle,
  REPEATED_TOOL_CALL_LIMIT,
  repeatedToolCallError,
  type LocalRunSnapshot,
  type LocalToolExecutor,
  type LocalToolApprovalPolicy,
} from './agentLoop';
import { LocalThreadRepository, type LocalDocumentPort } from './threads';
import { LOCAL_RESEARCH_GUIDANCE, localAgentSystemPrompt } from './systemPrompt';
import { storedLocalThread } from './testing';
import {
  LOCAL_INTERRUPTED_DETAIL,
  LOCAL_UNADMITTED_INTERRUPTED_DETAIL,
  recoverLocalThread,
  threadDocument,
} from './threadCodec';
import { STOPPED_BEFORE_APPROVAL, STOPPED_BEFORE_EXECUTION } from './toolRunner';
import { utf8Bytes } from './threadJournal';

jest.mock('expo-crypto', () => ({ randomUUID: jest.fn() }));
jest.mock('expo/fetch', () => ({ fetch: jest.fn() }));

beforeEach(() => {
  let sequence = 0;
  jest
    .mocked(randomUUID)
    .mockImplementation(() => `00000000-0000-4000-8000-${String(++sequence).padStart(12, '0')}`);
});

test('output storage failure records a completed mutation and retry continues without replay', async () => {
  const h = await harness();
  h.model.generate.mockResolvedValueOnce(response('', ['write_file']));
  h.execute.mockResolvedValueOnce({ revision: 'a'.repeat(64), content: 'evidence'.repeat(1000) });
  const write = h.storage.writeRuntimeDocument.getMockImplementation()!;
  h.storage.writeRuntimeDocument.mockImplementation((name, value) =>
    name.startsWith('toolartifact-') ? Promise.reject(new Error('disk full')) : write(name, value),
  );
  await expect(h.loop.send(h.thread.id, 'Write the file.', 'storage-failure')).rejects.toThrow(
    'Tool completed',
  );
  const failed = h.threads.get(h.thread.id);
  expect(failed.status).toBe('failed');
  expect(failed.messages.find((message) => message.role === 'tool')).toMatchObject({
    tool: { status: 'completed' },
    content: expect.stringContaining('Do not replay'),
  });
  expect(failed.messages[0]?.content).toBe('Write the file.');
  await h.loop.retry(h.thread.id);
  expect(h.execute).toHaveBeenCalledTimes(1);
  expect(h.loop.snapshot().phase).toBe('idle');
});

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((accept, decline) => {
    resolve = accept;
    reject = decline;
  });
  return { promise, resolve, reject };
}

test('offloaded evidence is durably associated with the conversation before the next model round', async () => {
  const h = await harness();
  h.execute.mockResolvedValueOnce({ path: 'file.ts', content: 'evidence'.repeat(1000) });
  h.model.generate.mockResolvedValueOnce(response('', ['read_file'])).mockImplementationOnce(() => {
    const durable = storedLocalThread(h.contents, h.thread.id);
    expect(durable?.messages.find((message) => message.role === 'tool')).toMatchObject({
      tool: { status: 'completed' },
      content: expect.stringContaining('"offloaded":true'),
    });
    return Promise.resolve(response('Evidence retained.'));
  });
  await h.loop.send(h.thread.id, 'Read the file.', 'durable-output');
  expect(h.execute).toHaveBeenCalledTimes(1);
});

function response(content: string, names: string[] = []): LocalModelReply {
  return {
    content,
    reasoning_content: '',
    interrupted: false,
    truncated: false,
    stopped_limit: 0,
    stopped_eos: true,
    stopped_word: '',
    context_full: false,
    tokens_predicted: 5,
    tokens_evaluated: 10,
    tool_calls: names.map((name) => ({
      id: 'provider-reused-id',
      type: 'function',
      function: { name, arguments: JSON.stringify({ path: 'main.txt' }) },
    })),
  };
}

async function harness(
  contents = new Map<string, string>(),
  approval: LocalToolApprovalPolicy = () => null,
  today?: () => Date,
) {
  const storage = {
    readRuntimeDocument: jest.fn(async (name: string) => contents.get(name) ?? null),
    writeRuntimeDocument: jest.fn(async (name: string, value: string) => {
      contents.set(name, value);
    }),
    listRuntimeDocuments: jest.fn(async (prefix: string) =>
      [...contents.keys()].filter((key) => key.startsWith(prefix)),
    ),
    removeRuntimeDocument: jest.fn(async (name: string) => {
      contents.delete(name);
    }),
  } satisfies LocalDocumentPort;
  const threads = new LocalThreadRepository(storage, jest.fn());
  await threads.initialize();
  const thread = await threads.create('workspace-fixed', 'qwen3-1.7b-q4-k-m');
  const model = {
    snapshot: jest.fn(() => ({
      phase: 'ready' as const,
      modelId: thread.modelId,
      progress: 100,
      promptProgress: null,
      error: null,
      contextTokens: 8192,
    })),
    load: jest.fn(async () => undefined),
    needsReload: jest.fn(() => false),
    generate: jest.fn<
      ReturnType<LocalModelSession['generate']>,
      Parameters<LocalModelSession['generate']>
    >(async () => response('Finished.')),
    stop: jest.fn(async () => undefined),
  } satisfies Pick<LocalModelSession, 'snapshot' | 'load' | 'generate' | 'stop' | 'needsReload'>;
  const execute = jest.fn<ReturnType<LocalToolExecutor>, Parameters<LocalToolExecutor>>(
    async () => ({ path: 'main.txt', content: 'actual contents' }),
  );
  const events: LocalRunSnapshot[] = [];
  const loop = new LocalAgentLoop(
    threads,
    model,
    FILE_TOOL_DEFINITIONS.map((tool) => tool.definition),
    execute,
    (state) => events.push(state),
    approval,
    today,
  );
  return { contents, storage, threads, thread, model, execute, events, loop };
}

test('every round tells the running model to verify unfamiliar things, worded for its family', async () => {
  const today = new Date(2026, 10, 8, 14, 11);
  const h = await harness(
    new Map(),
    () => null,
    () => today,
  );
  const recommended = await h.threads.create('workspace-fixed', 'qwen35-2b-q4-k-m');
  h.model.generate.mockResolvedValueOnce(response('', ['read_file']));
  await h.loop.send(h.thread.id, 'How do I use the new Expo Glass API?', 'legacy-family');
  await h.loop.send(recommended.id, 'Is there an iPhone Air?', 'recommended-family');
  const prompts = h.model.generate.mock.calls.map(([messages]) => messages[0]);
  expect(prompts).toEqual([
    { role: 'system', content: localAgentSystemPrompt('qwen3-1.7b-q4-k-m', today) },
    { role: 'system', content: localAgentSystemPrompt('qwen3-1.7b-q4-k-m', today) },
    { role: 'system', content: localAgentSystemPrompt('qwen35-2b-q4-k-m', today) },
  ]);
  expect(prompts[0]?.content).toContain(LOCAL_RESEARCH_GUIDANCE.access.text);
  expect(prompts[2]?.content).toContain(LOCAL_RESEARCH_GUIDANCE.reminder.text);
  for (const prompt of prompts) {
    expect(prompt?.content.endsWith("Today's date: Sun Nov 08 2026.")).toBe(true);
  }
});

test('unavailable commands are not offered as file-tool substitutes in model context', async () => {
  const h = await harness();
  await h.loop.send(
    h.thread.id,
    'Run a shell command. Do not write a file as a substitute.',
    'no-shell',
  );
  expect(h.model.generate.mock.calls[0]![0][0]).toMatchObject({
    role: 'system',
    content: expect.stringContaining('Never emulate unavailable commands'),
  });
  expect(h.execute).not.toHaveBeenCalled();
});

test('unsupported Git initialization requests receive the real app action in model context', async () => {
  const h = await harness();
  await h.loop.send(h.thread.id, 'Initialize Git here.', 'init-guide');
  expect(h.model.generate.mock.calls[0]![0][0]).toMatchObject({
    role: 'system',
    content: expect.stringContaining('Git > Initialize Git'),
  });
  expect(h.execute).not.toHaveBeenCalled();
});

test('a repeated current-file request is distinguished from historical observations without rewriting saved chat', async () => {
  const h = await harness();
  const request = 'Use read_file to read main.txt and tell me its contents.';
  h.model.generate.mockResolvedValueOnce(response('', ['read_file']));
  await h.loop.send(h.thread.id, request, 'first-read');
  const history = structuredClone(h.threads.get(h.thread.id).messages);
  h.model.generate.mockResolvedValueOnce(response('', ['read_file']));
  await h.loop.send(h.thread.id, request, 'second-read');
  const input = h.model.generate.mock.calls[2]![0];
  const userMessages = input.filter((message) => message.role === 'user');
  expect(userMessages[0]?.content).toBe(request);
  expect(userMessages[1]?.content).toBe(
    '[Current request. Earlier workspace observations are historical snapshots; read files again when current contents are requested.]\n\n' +
      request,
  );
  const saved = h.threads.get(h.thread.id).messages;
  expect(saved.slice(0, history.length)).toEqual(history);
  expect(
    saved.filter((message) => message.role === 'user').map((message) => message.content),
  ).toEqual([request, request]);
  expect(h.execute).toHaveBeenCalledTimes(2);
});

test('real run ordering persists user input and tool intent before executing and consumes JSON results', async () => {
  const h = await harness();
  h.model.generate.mockResolvedValueOnce(response('', ['read_file']));
  h.execute.mockImplementation(async () => {
    const durable = storedLocalThread(h.contents, h.thread.id);
    expect(durable).toMatchObject({
      status: 'running',
      messages: expect.arrayContaining([
        expect.objectContaining({
          role: 'tool',
          tool: expect.objectContaining({ status: 'pending' }),
        }),
      ]),
    });
    return { path: 'main.txt', content: 'actual contents' };
  });
  const accepted = jest.fn();
  const finished = await h.loop.send(h.thread.id, 'Read main.txt', 'request-one', accepted);
  expect(accepted).toHaveBeenCalledTimes(1);
  expect(h.execute).toHaveBeenCalledWith(
    'workspace-fixed',
    'read_file',
    { path: 'main.txt' },
    expect.any(AbortSignal),
    expect.any(Function),
  );
  expect(finished.status).toBe('complete');
  expect(finished.activeTurnId).toBeNull();
  expect(finished.messages.map((message) => message.role)).toEqual([
    'user',
    'assistant',
    'tool',
    'assistant',
  ]);
  expect(finished.messages[2]).toMatchObject({
    content: JSON.stringify({ path: 'main.txt', content: 'actual contents' }),
    tool: { status: 'completed' },
  });
  expect(h.model.generate.mock.calls[0]?.[0].at(-1)).toMatchObject({
    role: 'user',
    content: 'Read main.txt',
  });
  expect(h.model.generate.mock.calls[1]?.[0]).toEqual(
    expect.arrayContaining([
      expect.objectContaining({
        role: 'tool',
        content: JSON.stringify({ path: 'main.txt', content: 'actual contents' }),
      }),
    ]),
  );
  expect(h.events.map((state) => state.phase)).toEqual([
    'preparing',
    'generating',
    'tool',
    'preparing',
    'generating',
    'persisting',
    'idle',
  ]);
});

test('round 2 and compaction exit transition to preparing before completion starts', async () => {
  const h = await harness();
  const secondRound = deferred<LocalModelReply>();
  h.model.generate
    .mockResolvedValueOnce(response('', ['read_file']))
    .mockImplementationOnce((_messages, _tools, _update, options) => {
      // Tool finished and next round is preparing (not stuck on 'tool') before onStart fires.
      expect(h.loop.snapshot().phase).toBe('preparing');
      options?.checkpoint?.started();
      expect(h.loop.snapshot().phase).toBe('compacting');
      options?.checkpoint?.failed();
      // Compaction failure returns to 'preparing' (not stuck on 'compacting' or flashing 'generating').
      expect(h.loop.snapshot().phase).toBe('preparing');
      options?.onStart?.();
      expect(h.loop.snapshot().phase).toBe('generating');
      return secondRound.promise;
    });
  const pending = h.loop.send(h.thread.id, 'Inspect main.txt.', 'phase-cleanup');
  secondRound.resolve(response('Done.'));
  await pending;
  expect(h.loop.snapshot().phase).toBe('idle');
});

test('stopping an in-flight edit waits for its result, preserves the completed edit, and starts no next model round', async () => {
  const h = await harness();
  h.model.generate.mockResolvedValueOnce(response('', ['edit_file']));
  const started = deferred<void>();
  const tool = deferred<unknown>();
  h.execute.mockImplementation(() => {
    started.resolve();
    return tool.promise;
  });
  const running = h.loop.send(h.thread.id, 'Edit the file', 'request-one');
  await started.promise;
  const stopped = h.loop.stop();
  expect(h.loop.snapshot().phase).toBe('stopping');
  expect(h.threads.get(h.thread.id).status).toBe('running');
  tool.resolve({ revision: 'updated' });
  await stopped;
  const settled = await running;
  expect(settled.status).toBe('interrupted');
  expect(settled.activeTurnId).toBeNull();
  expect(settled.messages.find((message) => message.role === 'tool')).toMatchObject({
    tool: { status: 'completed' },
    content: JSON.stringify({ revision: 'updated' }),
  });
  expect(h.model.generate).toHaveBeenCalledTimes(1);
  expect(h.loop.snapshot().phase).toBe('idle');
});

test('stop during generation preserves partial output and fences callbacks after settlement', async () => {
  const h = await harness();
  const generated = deferred<LocalModelReply>();
  const started = deferred<void>();
  let update: Parameters<LocalModelSession['generate']>[2] | undefined;
  h.model.generate.mockImplementation((_messages, _tools, callback) => {
    update = callback;
    callback({ content: 'Partial response', reasoning: '' });
    started.resolve();
    return generated.promise;
  });
  h.model.stop.mockImplementation(async () => {
    generated.reject(new LocalModelInterrupted());
  });
  const running = h.loop.send(h.thread.id, 'Explain', 'request-one');
  await started.promise;
  await h.loop.stop();
  const settled = await running;
  expect(settled.status).toBe('interrupted');
  expect(settled.messages.at(-1)?.content).toBe('Partial response');
  update?.({ content: 'Late response', reasoning: '' });
  expect(h.threads.get(h.thread.id).messages.at(-1)?.content).toBe('Partial response');
  expect(h.loop.snapshot().phase).toBe('idle');
});

test('recovery never replays pending edits and supplies results for unadmitted tool calls', async () => {
  const h = await harness();
  const workspaceFiles = new Map([['main.txt', 'before']]);
  h.model.generate.mockResolvedValueOnce(response('', ['write_file', 'read_file']));
  const started = deferred<void>();
  const pending = deferred<unknown>();
  h.execute.mockImplementation(() => {
    workspaceFiles.set('main.txt', 'changed before acknowledgment');
    started.resolve();
    return pending.promise;
  });
  const running = h.loop.send(h.thread.id, 'Change files', 'request-one');
  await started.promise;
  expect(workspaceFiles.get('main.txt')).toBe('changed before acknowledgment');
  const snapshot = new Map(h.contents);
  // The intent is durable as journal segments after the base, not as a rewritten conversation.
  expect([...snapshot.keys()].filter((name) => name.startsWith('threadseg-'))).not.toEqual([]);
  const recoveredStorage = {
    ...h.storage,
    readRuntimeDocument: async (name: string) => snapshot.get(name) ?? null,
    writeRuntimeDocument: async (name: string, value: string) => {
      snapshot.set(name, value);
    },
    listRuntimeDocuments: async (prefix: string) =>
      [...snapshot.keys()].filter((key) => key.startsWith(prefix)),
  };
  const restored = new LocalThreadRepository(recoveredStorage, jest.fn());
  await restored.initialize();
  const recovered = restored.get(h.thread.id);
  expect(recovered.status).toBe('interrupted');
  expect(recovered.activeTurnId).toBeNull();
  const recoveredTools = recovered.messages.filter((message) => message.role === 'tool');
  expect(recoveredTools).toHaveLength(2);
  expect(recoveredTools.every((message) => message.tool?.status === 'interrupted')).toBe(true);
  // The admitted pending edit keeps the cautious workspace warning; the unadmitted sibling never ran.
  expect(JSON.parse(recoveredTools[0]!.content)).toEqual({ error: LOCAL_INTERRUPTED_DETAIL });
  expect(JSON.parse(recoveredTools[1]!.content)).toEqual({
    error: LOCAL_UNADMITTED_INTERRUPTED_DETAIL,
  });
  expect(recoveredTools[1]?.tool?.completedAt).toBe(recoveredTools[1]?.tool?.startedAt);
  expect(h.execute).toHaveBeenCalledTimes(1);
  const stopping = h.loop.stop();
  pending.resolve({ result: 'settled after test snapshot' });
  await stopping;
  await running;
  const retry = new LocalAgentLoop(
    restored,
    h.model,
    FILE_TOOL_DEFINITIONS.map((tool) => tool.definition),
    h.execute,
    jest.fn(),
    () => null,
  );
  const settled = await retry.retry(recovered.id);
  expect(settled.status).toBe('complete');
  expect(h.execute).toHaveBeenCalledTimes(1);
  expect(workspaceFiles.get('main.txt')).toBe('changed before acknowledgment');
  expect(settled.messages.filter((message) => message.role === 'user')).toHaveLength(1);
});

test('a tool turn appends journal segments whose size does not grow with the conversation', async () => {
  const turn = async (history: number) => {
    const h = await harness();
    h.threads.change(h.thread.id, (thread) => ({
      ...thread,
      messages: Array.from({ length: history }, (_, index) => ({
        id: `history-${String(index).padStart(4, '0')}`,
        role: 'user' as const,
        content: 'x'.repeat(1024),
        createdAt: thread.createdAt,
      })),
    }));
    await h.threads.save(h.thread.id);
    await h.threads.flush();
    const historyBytes = utf8Bytes(h.contents.get(threadDocument(h.thread.id)) ?? '');
    h.storage.writeRuntimeDocument.mockClear();
    h.model.generate.mockResolvedValueOnce(response('', ['read_file']));
    const finished = await h.loop.send(h.thread.id, 'Read main.txt', 'request-one');
    await h.threads.flush();
    const writes = h.storage.writeRuntimeDocument.mock.calls.map(([name, value]) => ({
      name,
      bytes: utf8Bytes(value),
    }));
    expect(storedLocalThread(h.contents, h.thread.id)).toEqual(finished);
    return {
      historyBytes,
      segments: writes.filter((write) => write.name.startsWith('threadseg-')),
      bases: writes.filter((write) => write.name === threadDocument(h.thread.id)),
    };
  };
  const small = await turn(1);
  const large = await turn(300);
  expect(large.historyBytes).toBeGreaterThan(300 * 1024);
  // User turn, tool-call intent, and tool invocation each append one segment before execution;
  // the tool result, final answer, and settlement are coalesced into one more.
  expect(large.segments).toHaveLength(4);
  const total = (writes: { bytes: number }[]) =>
    writes.reduce((sum, write) => sum + write.bytes, 0);
  const journaled = total(large.segments);
  // Only timestamps that happen to change within the same millisecond may differ.
  expect(Math.abs(journaled - total(small.segments))).toBeLessThan(128);
  expect(journaled).toBeLessThan(4 * 1024);
  // Previously each of those saves rewrote the whole conversation, and later settlement compacted
  // it once per run; now the base is never rewritten during a turn.
  expect(large.bases).toHaveLength(0);
  expect(journaled * 50).toBeLessThan(large.historyBytes);
});

test('old duplicate submissions remain idempotent after newer successful messages', async () => {
  const h = await harness();
  await h.loop.send(h.thread.id, 'First', 'request-one');
  await h.loop.send(h.thread.id, 'Second', 'request-two');
  await h.loop.send(h.thread.id, 'First', 'request-one');
  expect(
    h.threads.get(h.thread.id).messages.filter((message) => message.role === 'user'),
  ).toHaveLength(2);
  expect(h.model.generate).toHaveBeenCalledTimes(2);
});

test('a tool cannot execute if its durable intent write fails', async () => {
  const h = await harness();
  h.model.generate.mockResolvedValueOnce(response('', ['write_file']));
  h.storage.writeRuntimeDocument.mockImplementation(async (name, value) => {
    if (value.includes('"status":"pending"')) {
      throw new Error('Intent persistence failed.');
    }
    h.contents.set(name, value);
  });
  await expect(h.loop.send(h.thread.id, 'Write', 'request-one')).rejects.toThrow(
    'Intent persistence failed.',
  );
  expect(h.execute).not.toHaveBeenCalled();
  expect(h.threads.get(h.thread.id).status).toBe('failed');
  const tool = h.threads.get(h.thread.id).messages.find((message) => message.role === 'tool');
  expect(tool?.tool?.status).toBe('interrupted');
  expect(JSON.parse(tool!.content)).toEqual({ error: 'Not run: Intent persistence failed.' });
  expect(h.loop.snapshot().phase).toBe('idle');
});

test('tool budgets settle visibly and give every unexecuted call an interrupted result', async () => {
  const h = await harness();
  h.model.generate.mockResolvedValueOnce({
    ...response(''),
    tool_calls: Array.from({ length: 33 }, (_, index) => ({
      id: 'provider-reused-id',
      type: 'function' as const,
      function: { name: 'read_file', arguments: JSON.stringify({ path: `file-${index}.txt` }) },
    })),
  });
  const settled = await h.loop.send(h.thread.id, 'Inspect', 'request-one');
  expect(h.execute).toHaveBeenCalledTimes(32);
  expect(settled.status).toBe('interrupted');
  expect(settled.lastError).toContain('tool limit');
  const results = settled.messages.filter((message) => message.role === 'tool');
  expect(results).toHaveLength(33);
  const unexecuted = results.filter((message) => message.tool?.status === 'interrupted');
  expect(unexecuted).toHaveLength(1);
  expect(JSON.parse(unexecuted[0]!.content)).toEqual({
    error: `Not run: ${settled.lastError!}`,
  });
  expect(unexecuted[0]?.tool?.completedAt).toBe(unexecuted[0]?.tool?.startedAt);
  expect(new Set(results.map((message) => message.tool?.callId)).size).toBe(33);
});

test('a third identical tool call in a row is not run, and the model is told to change course', async () => {
  const h = await harness();
  h.model.generate
    .mockResolvedValueOnce(call('search_files', { query: 'handleSubmit' }))
    .mockResolvedValueOnce(call('search_files', { query: 'handleSubmit' }))
    .mockResolvedValueOnce(call('search_files', { query: 'handleSubmit' }))
    .mockResolvedValueOnce(call('read_file', { path: 'main.txt' }))
    .mockResolvedValueOnce(call('search_files', { query: 'handleSubmit' }))
    .mockResolvedValueOnce(response('handleSubmit is not defined in this project.'));
  const settled = await h.loop.send(h.thread.id, 'Where is handleSubmit?', 'repeat-once');

  expect(h.execute.mock.calls.map(([, name]) => name)).toEqual([
    'search_files',
    'search_files',
    'read_file',
    'search_files',
  ]);
  const results = settled.messages.filter((message) => message.role === 'tool');
  expect(results.map((message) => message.tool?.status)).toEqual([
    'completed',
    'completed',
    'failed',
    'completed',
    'completed',
  ]);
  expect(JSON.parse(results[2]!.content)).toEqual({
    error: repeatedToolCallError('search_files'),
  });
  const nextRound = h.model.generate.mock.calls[3]![0];
  expect(nextRound.filter((message) => message.role === 'tool').at(-1)?.content).toBe(
    results[2]!.content,
  );
  expect(settled).toMatchObject({ status: 'complete', activeTurnId: null, lastError: null });
  expect(settled.messages.at(-1)?.content).toBe('handleSubmit is not defined in this project.');
});

test('a model that keeps repeating one tool call stops visibly instead of spending the tool limit', async () => {
  const h = await harness();
  h.model.generate.mockResolvedValue(call('search_files', { query: 'handleSubmit' }));
  const settled = await h.loop.send(h.thread.id, 'Where is handleSubmit?', 'repeat-forever');

  expect(h.model.generate).toHaveBeenCalledTimes(REPEATED_TOOL_CALL_LIMIT + 1);
  expect(h.execute).toHaveBeenCalledTimes(REPEATED_TOOL_CALL_LIMIT - 1);
  expect(settled).toMatchObject({ status: 'interrupted', activeTurnId: null });
  expect(settled.lastError).toBe(
    'The local model kept repeating the same search_files call. Review the conversation, then continue or rephrase the request.',
  );
  const toolMessages = settled.messages.filter((message) => message.role === 'tool');
  expect(toolMessages.map((message) => message.tool?.status)).toEqual([
    'completed',
    'completed',
    'failed',
    'interrupted',
  ]);
  // The fourth call never ran; it must record the repeat limit, not the crash-recovery edit warning.
  expect(JSON.parse(toolMessages[3]!.content)).toEqual({
    error: `Not run: ${settled.lastError!}`,
  });
  expect(toolMessages[3]?.tool?.completedAt).toBe(toolMessages[3]?.tool?.startedAt);
  expect(h.loop.snapshot()).toMatchObject({ phase: 'idle', threadId: null, approval: null });
  const reopened = new LocalThreadRepository(h.storage, jest.fn());
  await reopened.initialize();
  expect(reopened.get(h.thread.id)).toMatchObject({
    status: 'interrupted',
    activeTurnId: null,
    lastError: settled.lastError,
  });
});

test('titles a conversation from its first message without cutting a word in half', async () => {
  const h = await harness();
  const settled = await h.loop.send(
    h.thread.id,
    'Refactor the math utilities into a class with tests and documentation for every method',
    'request-one',
  );
  expect(settled.title).toBe('Refactor the math utilities into a class with tests and…');
  expect(localConversationTitle('  Fix the build\nThen run tests  ')).toBe('Fix the build');
  expect(localConversationTitle('x'.repeat(80))).toBe(`${'x'.repeat(59)}…`);
});

test('a thread cannot change the workspace captured by an active run', async () => {
  const h = await harness();
  h.model.generate.mockImplementationOnce(async () => {
    h.threads.change(h.thread.id, (thread) => ({ ...thread, workspaceId: 'different-workspace' }));
    return response('', ['read_file']);
  });
  await h.loop.send(h.thread.id, 'Inspect', 'request-one');
  expect(h.execute.mock.calls[0]?.[0]).toBe('workspace-fixed');
});

function call(name: string, args: unknown): LocalModelReply {
  return {
    ...response(''),
    tool_calls: [
      { id: 'provider', type: 'function', function: { name, arguments: JSON.stringify(args) } },
    ],
  };
}

function unloaded(h: Awaited<ReturnType<typeof harness>>) {
  h.model.snapshot.mockReturnValue({
    phase: 'empty',
    modelId: null,
    progress: 0,
    error: null,
    contextTokens: null,
  } as never);
}

test('a model load failure keeps the unsent draft and leaves history untouched for a resend', async () => {
  const h = await harness();
  await h.loop.send(h.thread.id, 'Earlier', 'request-zero');
  unloaded(h);
  h.model.load.mockRejectedValueOnce(new Error('Download and verify this catalog model first.'));
  const accepted = jest.fn();
  await expect(h.loop.send(h.thread.id, 'Unsent', 'request-one', accepted)).rejects.toThrow(
    'Download and verify',
  );
  expect(accepted).not.toHaveBeenCalled();
  const failed = h.threads.get(h.thread.id);
  expect(failed.messages.filter((message) => message.role === 'user')).toHaveLength(1);
  expect(failed).toMatchObject({
    status: 'complete',
    lastError: expect.stringContaining('verify'),
  });
  expect(h.loop.snapshot().phase).toBe('idle');
  const resent = await h.loop.send(h.thread.id, 'Unsent', 'request-one', accepted);
  expect(accepted).toHaveBeenCalledTimes(1);
  expect(resent).toMatchObject({ status: 'complete', lastError: null });
  expect(resent.messages.filter((message) => message.role === 'user').at(-1)?.content).toBe(
    'Unsent',
  );
});

test('stop during a model load settles promptly without starting the turn or clearing the draft', async () => {
  const h = await harness();
  unloaded(h);
  const loading = deferred<undefined>();
  h.model.load.mockReturnValueOnce(loading.promise);
  const accepted = jest.fn();
  const running = h.loop.send(h.thread.id, 'Hello', 'request-one', accepted);
  expect(h.loop.snapshot()).toMatchObject({ phase: 'preparing', threadId: h.thread.id });
  await h.loop.stop();
  const settled = await running;
  expect(h.model.stop).toHaveBeenCalledTimes(1);
  expect(accepted).not.toHaveBeenCalled();
  expect(settled.messages).toHaveLength(0);
  expect(settled.status).toBe('idle');
  expect(h.loop.snapshot().phase).toBe('idle');
  expect(h.model.generate).not.toHaveBeenCalled();
  loading.resolve(undefined);
});

test('model configuration is checked and reloaded once per top-level turn, not each tool round', async () => {
  const h = await harness();
  h.model.needsReload.mockReturnValue(true);
  h.model.generate.mockResolvedValueOnce(call('read_file', { path: 'a.txt' }));
  await h.loop.send(h.thread.id, 'Read a.txt', 'first');
  expect(h.model.needsReload).toHaveBeenCalledTimes(1);
  expect(h.model.needsReload).toHaveBeenCalledWith(h.thread.modelId);
  expect(h.model.load).toHaveBeenCalledTimes(1);
  await h.loop.send(h.thread.id, 'Next turn', 'second');
  expect(h.model.needsReload).toHaveBeenCalledTimes(2);
  expect(h.model.load).toHaveBeenCalledTimes(2);
});

test('retry regenerates a failed answer without duplicating the user message', async () => {
  const h = await harness();
  h.model.generate.mockRejectedValueOnce(new Error('Decode failed'));
  await expect(h.loop.send(h.thread.id, 'Explain', 'request-one')).rejects.toThrow('Decode');
  const failed = h.threads.get(h.thread.id);
  expect(failed.status).toBe('failed');
  expect(failed.messages.map((message) => message.role)).toEqual(['user']);
  const retried = await h.loop.retry(h.thread.id);
  expect(retried).toMatchObject({ status: 'complete', lastError: null });
  expect(retried.messages.map((message) => message.role)).toEqual(['user', 'assistant']);
  expect(h.model.generate.mock.calls[1]?.[0].at(-1)).toMatchObject({
    role: 'user',
    content: 'Explain',
  });
  await expect(h.loop.retry(h.thread.id)).rejects.toThrow('no failed or stopped turn');
});

test('retry continues after completed tools and never replays them', async () => {
  const h = await harness();
  h.model.generate
    .mockResolvedValueOnce(call('write_file', { path: 'a.txt', content: 'new' }))
    .mockRejectedValueOnce(new Error('Decode failed'));
  await expect(h.loop.send(h.thread.id, 'Write a.txt', 'request-one')).rejects.toThrow('Decode');
  expect(h.execute).toHaveBeenCalledTimes(1);
  await h.loop.retry(h.thread.id);
  expect(h.execute).toHaveBeenCalledTimes(1);
  const continued = h.model.generate.mock.calls[2]?.[0] ?? [];
  expect(continued.at(-2)).toMatchObject({ role: 'tool', name: 'write_file' });
  expect(continued.at(-1)).toEqual({ role: 'assistant', content: '' });
  expect(continued.filter((message) => message.role === 'user')).toHaveLength(1);
});

test.each(['lfm3-1.7b-q4-k-m', 'nanbeige43-3b-q4-k-m', 'dory20-4b-q4-k-m'])(
  '%s retries a tool result without a synthetic completed assistant turn',
  async (modelId) => {
    const h = await harness();
    h.threads.change(h.thread.id, (thread) => ({ ...thread, modelId }));
    h.model.generate
      .mockResolvedValueOnce(call('read_file', { path: 'a.txt' }))
      .mockRejectedValueOnce(new Error('Decode failed'));
    await expect(h.loop.send(h.thread.id, 'Read a.txt', `${modelId}-read`)).rejects.toThrow(
      'Decode',
    );
    await h.loop.retry(h.thread.id);
    expect(h.execute).toHaveBeenCalledTimes(1);
    const continued = h.model.generate.mock.calls[2]?.[0] ?? [];
    expect(continued.at(-1)).toMatchObject({ role: 'tool', name: 'read_file' });
    expect(continued.filter((message) => message.role === 'user')).toHaveLength(1);
    expect(h.threads.get(h.thread.id)).toMatchObject({ status: 'complete', lastError: null });
    expect(h.loop.snapshot().phase).toBe('idle');
  },
);

test('retry after stopping a partial answer that followed a tool regenerates only that answer', async () => {
  const h = await harness();
  const answer = deferred<LocalModelReply>();
  const streaming = deferred<void>();
  h.model.generate
    .mockResolvedValueOnce(call('read_file', { path: 'a.txt' }))
    .mockImplementationOnce((_messages, _tools, update) => {
      update({ content: 'Partial ans', reasoning: '' });
      streaming.resolve();
      return answer.promise;
    })
    .mockResolvedValueOnce(response('Complete answer.'));
  h.model.stop.mockImplementation(async () => {
    answer.reject(new LocalModelInterrupted());
  });
  const running = h.loop.send(h.thread.id, 'Read a.txt', 'request-one');
  await streaming.promise;
  await h.loop.stop();
  const stopped = await running;
  expect(stopped.status).toBe('interrupted');
  expect(stopped.messages.at(-1)).toMatchObject({ role: 'assistant', content: 'Partial ans' });
  const retried = await h.loop.retry(h.thread.id);
  expect(h.execute).toHaveBeenCalledTimes(1);
  expect(h.model.generate.mock.calls[2]?.[0].at(-2)).toMatchObject({
    role: 'tool',
    name: 'read_file',
  });
  expect(h.model.generate.mock.calls[2]?.[0].at(-1)).toEqual({ role: 'assistant', content: '' });
  expect(retried.messages.map((message) => message.role)).toEqual([
    'user',
    'assistant',
    'tool',
    'assistant',
  ]);
  expect(retried.messages.at(-1)?.content).toBe('Complete answer.');
});

test('retry after an output-limited answer that followed a tool does not keep the truncated text', async () => {
  const h = await harness();
  h.model.generate
    .mockResolvedValueOnce(call('read_file', { path: 'a.txt' }))
    .mockResolvedValueOnce({ ...response('<tool_call>{"name": "write_fi'), stopped_limit: 1 })
    .mockResolvedValueOnce(response('Complete answer.'));
  const limited = await h.loop.send(h.thread.id, 'Read a.txt', 'request-one');
  expect(limited).toMatchObject({ status: 'interrupted' });
  const retried = await h.loop.retry(h.thread.id);
  expect(h.model.generate.mock.calls[2]?.[0].at(-2)).toMatchObject({ role: 'tool' });
  expect(h.model.generate.mock.calls[2]?.[0].at(-1)).toEqual({ role: 'assistant', content: '' });
  expect(JSON.stringify(h.model.generate.mock.calls[2]?.[0])).not.toContain('write_fi');
  expect(retried.messages.filter((message) => message.role === 'assistant')).toHaveLength(2);
  expect(retried.messages.at(-1)?.content).toBe('Complete answer.');
});

test('long write_file payloads reach the tool intact', async () => {
  const h = await harness();
  const content = 'const value = 1;\n'.repeat(2000);
  h.model.generate.mockResolvedValueOnce(call('write_file', { path: 'big.ts', content }));
  await h.loop.send(h.thread.id, 'Write big.ts', 'request-one');
  expect(h.execute).toHaveBeenCalledWith(
    'workspace-fixed',
    'write_file',
    {
      path: 'big.ts',
      content,
    },
    expect.any(AbortSignal),
    expect.any(Function),
  );
});

describe('metadata-driven tool approval', () => {
  test.each([
    ['untrusted', 'web_search', 'search', true],
    ['untrusted', 'web_fetch', 'fetch', true],
    ['untrusted', 'git_push', 'other', true],
    ['on-request', 'web_search', 'search', false],
    ['on-request', 'web_fetch', 'fetch', true],
    ['on-request', 'git_push', 'other', true],
    ['never', 'web_search', 'search', false],
    ['never', 'web_fetch', 'fetch', false],
    ['never', 'git_push', 'other', false],
    ['on-failure', 'web_search', 'search', true],
    ['on-request', 'custom_reader', 'read', false],
    ['on-request', 'custom_searcher', 'search', false],
    ['on-request', 'custom_reasoner', 'think', false],
    ['on-request', 'custom_editor', 'edit', true],
    ['on-request', 'custom_command', 'execute', true],
    ['on-request', 'web_search', 'execute', true],
    ['untrusted', 'custom_reader', 'read', true],
    ['never', 'custom_command', 'execute', false],
  ] satisfies [ApprovalPolicy, string, ChatToolKind, boolean][])(
    '%s policy gates %s by its %s category (%s)',
    async (policy, name, kind, requiresApproval) => {
      const h = await harness(new Map(), () => ({
        kind,
        summary: 'Permission-sensitive operation',
      }));
      h.loop.setApprovalPolicy(policy);
      h.model.generate.mockResolvedValueOnce(call(name, {}));
      const running = h.loop.send(h.thread.id, 'Use the tool', 'policy-turn');
      await waitFor(
        () => h.loop.snapshot().phase === 'approval' || h.execute.mock.calls.length > 0,
      );
      if (requiresApproval) {
        expect(h.execute).not.toHaveBeenCalled();
        h.loop.resolveApproval(h.loop.snapshot().approval!.callId, true);
      }
      const result = await running;
      expect(h.execute).toHaveBeenCalledTimes(1);
      expect(h.events.some((state) => state.phase === 'approval')).toBe(requiresApproval);
      expect(result).toMatchObject({ status: 'complete', activeTurnId: null });
      expect(h.loop.snapshot()).toMatchObject({ phase: 'idle', approval: null });
    },
  );

  test.each(['git_push', 'web_fetch', 'web_search'])(
    'enabling bypass releases a pending %s approval exactly once',
    async (name) => {
      const h = await harness(new Map(), () => ({ kind: 'other', summary: 'Network operation' }));
      h.model.generate.mockResolvedValueOnce(call(name, {}));
      const running = h.loop.send(h.thread.id, 'Use the tool', 'pending-policy');
      await waitFor(() => h.loop.snapshot().phase === 'approval');
      expect(h.execute).not.toHaveBeenCalled();
      const callId = h.loop.snapshot().approval!.callId;
      h.loop.setApprovalPolicy('never');
      const result = await running;
      expect(result.status).toBe('complete');
      expect(h.execute).toHaveBeenCalledTimes(1);
      expect(h.loop.snapshot()).toMatchObject({ phase: 'idle', approval: null });
      expect(() => h.loop.resolveApproval(callId, true)).toThrow('no longer pending');
    },
  );

  test.each(['read', 'search', 'think'] satisfies ChatToolKind[])(
    'switching to some approvals releases a custom %s request based on metadata',
    async (kind) => {
      const h = await harness(new Map(), () => ({ kind, summary: 'Custom operation' }));
      h.model.generate.mockResolvedValueOnce(call('not_a_builtin_tool', {}));
      const running = h.loop.send(h.thread.id, 'Use a custom tool', 'custom-policy');
      await waitFor(() => h.loop.snapshot().phase === 'approval');
      expect(h.execute).not.toHaveBeenCalled();
      expect(h.loop.snapshot().approval).toMatchObject({ kind, toolName: 'not_a_builtin_tool' });
      h.loop.setApprovalPolicy('on-request');
      expect((await running).status).toBe('complete');
      expect(h.execute).toHaveBeenCalledTimes(1);
      expect(h.loop.snapshot()).toMatchObject({ phase: 'idle', approval: null });
    },
  );

  test('tightening the policy during a turn gates its next tool instead of keeping stale bypass', async () => {
    const h = await harness(new Map(), localToolApproval);
    h.loop.setApprovalPolicy('never');
    h.model.generate
      .mockResolvedValueOnce(call('git_push', {}))
      .mockResolvedValueOnce(call('git_push', {}));
    h.execute.mockImplementationOnce(async () => {
      h.loop.setApprovalPolicy('untrusted');
      return { pushed: true };
    });
    const running = h.loop.send(h.thread.id, 'Push twice', 'tighten-policy');
    await waitFor(() => h.loop.snapshot().phase === 'approval');
    expect(h.execute).toHaveBeenCalledTimes(1);
    h.loop.resolveApproval(h.loop.snapshot().approval!.callId, false);
    const result = await running;
    expect(h.execute).toHaveBeenCalledTimes(1);
    expect(
      result.messages
        .filter((message) => message.role === 'tool')
        .map((message) => message.tool?.status),
    ).toEqual(['completed', 'failed']);
    expect(h.loop.snapshot().phase).toBe('idle');
  });

  test('a policy approval queued before tightening cannot execute after bypass is disabled', async () => {
    const h = await harness(new Map(), localToolApproval);
    h.model.generate.mockResolvedValueOnce(call('git_push', {}));
    const running = h.loop.send(h.thread.id, 'Push', 'rapid-policy');
    await waitFor(() => h.loop.snapshot().phase === 'approval');
    h.loop.setApprovalPolicy('never');
    h.loop.setApprovalPolicy('untrusted');
    await waitFor(() => h.events.filter((state) => state.phase === 'approval').length === 2);
    expect(h.execute).not.toHaveBeenCalled();
    h.loop.resolveApproval(h.loop.snapshot().approval!.callId, false);
    await running;
    expect(h.execute).not.toHaveBeenCalled();
  });

  test('Stop fences a pending approval just released by bypass', async () => {
    const h = await harness(new Map(), localToolApproval);
    h.model.generate.mockResolvedValueOnce(call('git_push', {}));
    const running = h.loop.send(h.thread.id, 'Push', 'stop-policy');
    await waitFor(() => h.loop.snapshot().phase === 'approval');
    h.loop.setApprovalPolicy('never');
    await h.loop.stop();
    expect((await running).status).toBe('interrupted');
    expect(h.execute).not.toHaveBeenCalled();
    expect(h.loop.snapshot()).toMatchObject({ phase: 'idle', approval: null });
  });

  test('push waits for approval, and a decline returns a tool error to the model', async () => {
    const h = await harness(new Map(), localToolApproval);
    h.model.generate.mockResolvedValueOnce(call('git_push', {}));
    const running = h.loop.send(h.thread.id, 'Push it', 'request-one');
    await waitFor(() => h.loop.snapshot().phase === 'approval');
    const approval = h.loop.snapshot().approval;
    expect(approval).toMatchObject({
      threadId: h.thread.id,
      toolName: 'git_push',
      summary: 'Push the current branch to its remote',
    });
    expect(h.execute).not.toHaveBeenCalled();
    expect(() => h.loop.resolveApproval('other-call', true)).toThrow('no longer pending');
    h.loop.resolveApproval(approval!.callId, false);
    const settled = await running;
    expect(h.execute).not.toHaveBeenCalled();
    expect(settled.messages.find((message) => message.role === 'tool')).toMatchObject({
      tool: { name: 'git_push', status: 'failed' },
      content: expect.stringContaining('declined'),
    });
    expect(h.model.generate.mock.calls[1]?.[0].at(-2)).toMatchObject({
      role: 'tool',
      content: expect.stringContaining('declined'),
    });
    expect(h.model.generate.mock.calls[1]?.[0].at(-1)).toEqual({ role: 'assistant', content: '' });
  });

  test('an approved push runs exactly once', async () => {
    const h = await harness(new Map(), localToolApproval);
    h.model.generate.mockResolvedValueOnce(call('git_push', {}));
    h.execute.mockResolvedValueOnce({ pushed: true });
    const running = h.loop.send(h.thread.id, 'Push it', 'request-one');
    await waitFor(() => h.loop.snapshot().phase === 'approval');
    h.loop.resolveApproval(h.loop.snapshot().approval!.callId, true);
    await running;
    expect(h.execute).toHaveBeenCalledTimes(1);
    expect(h.execute).toHaveBeenCalledWith(
      'workspace-fixed',
      'git_push',
      {},
      expect.any(AbortSignal),
      expect.any(Function),
    );
  });

  test.each(['qwen3-1.7b-q4-k-m', 'lfm3-1.7b-q4-k-m', 'nanbeige43-3b-q4-k-m', 'dory20-4b-q4-k-m'])(
    'a new %s tool turn after Stop uses its template boundary without replaying prior work',
    async (modelId) => {
      const h = await harness(new Map(), localToolApproval);
      h.threads.change(h.thread.id, (thread) => ({ ...thread, modelId }));
      h.model.generate.mockResolvedValueOnce(call('git_push', {}));
      const running = h.loop.send(h.thread.id, 'Push it', 'stopped-push');
      await waitFor(() => h.loop.snapshot().phase === 'approval');
      await h.loop.stop();
      await running;
      const history = structuredClone(h.threads.get(h.thread.id).messages);
      h.model.generate.mockResolvedValueOnce(call('read_file', { path: 'main.txt' }));
      await h.loop.send(h.thread.id, 'Read main.txt instead.', 'next-read');
      const input = h.model.generate.mock.calls[2]![0];
      const omitsSyntheticAssistant =
        modelId.startsWith('lfm3-') ||
        modelId.startsWith('nanbeige43-') ||
        modelId.startsWith('dory20-');
      const tail = [
        expect.objectContaining({
          role: 'tool',
          name: 'read_file',
          content: expect.stringContaining('actual contents'),
        }),
        ...(omitsSyntheticAssistant ? [] : [{ role: 'assistant', content: '' }]),
      ];
      expect(input.slice(-tail.length)).toEqual(tail);
      expect(input.filter((message) => message.role === 'user')).toHaveLength(2);
      expect(h.threads.get(h.thread.id).messages.slice(0, history.length)).toEqual(history);
      expect(h.execute).toHaveBeenCalledTimes(1);
      expect(h.execute.mock.calls[0]?.[1]).toBe('read_file');
      expect(h.threads.get(h.thread.id).status).toBe('complete');
    },
  );

  test('stop while persisting tool intent marks the unstarted tool as stopped before execution', async () => {
    const h = await harness();
    h.model.generate.mockResolvedValueOnce(call('write_file', { path: 'a.txt', content: 'next' }));
    const savingPending = deferred<void>();
    const releaseSave = deferred<void>();
    const write = h.storage.writeRuntimeDocument.getMockImplementation()!;
    h.storage.writeRuntimeDocument.mockImplementation(async (name, value) => {
      await write(name, value);
      if (value.includes('"status":"pending"')) {
        savingPending.resolve();
        await releaseSave.promise;
      }
    });
    const running = h.loop.send(h.thread.id, 'Write a.txt', 'stop-before-dispatch');
    await savingPending.promise;
    const stopping = h.loop.stop();
    releaseSave.resolve();
    await stopping;
    const settled = await running;
    expect(h.execute).not.toHaveBeenCalled();
    expect(settled.status).toBe('interrupted');
    const tool = settled.messages.find((message) => message.role === 'tool');
    expect(tool?.tool?.status).toBe('interrupted');
    expect(JSON.parse(tool!.content)).toEqual({ error: STOPPED_BEFORE_EXECUTION });
    expect(tool?.tool?.completedAt).toBeDefined();
  });

  test('stop with an explicit reason before dispatch preserves that reason on the unstarted tool', async () => {
    const h = await harness();
    h.model.generate.mockResolvedValueOnce(call('write_file', { path: 'a.txt', content: 'next' }));
    const savingPending = deferred<void>();
    const releaseSave = deferred<void>();
    const write = h.storage.writeRuntimeDocument.getMockImplementation()!;
    h.storage.writeRuntimeDocument.mockImplementation(async (name, value) => {
      await write(name, value);
      if (value.includes('"status":"pending"')) {
        savingPending.resolve();
        await releaseSave.promise;
      }
    });
    const reason = 'iOS ended background time for this turn.';
    const running = h.loop.send(h.thread.id, 'Write a.txt', 'stop-reason-before-dispatch');
    await savingPending.promise;
    const stopping = h.loop.stop(reason);
    releaseSave.resolve();
    await stopping;
    const settled = await running;
    expect(h.execute).not.toHaveBeenCalled();
    const tool = settled.messages.find((message) => message.role === 'tool');
    expect(tool?.tool?.status).toBe('interrupted');
    expect(JSON.parse(tool!.content)).toEqual({ error: `Not run: ${reason}` });
  });

  test('a persistence failure when saving a repeated tool call fails the turn without overwriting its error', async () => {
    const h = await harness();
    h.model.generate
      .mockResolvedValueOnce(call('search_files', { query: 'handleSubmit' }))
      .mockResolvedValueOnce(call('search_files', { query: 'handleSubmit' }))
      .mockResolvedValueOnce(call('search_files', { query: 'handleSubmit' }));
    const save = h.threads.save.bind(h.threads);
    let failedOnce = false;
    jest.spyOn(h.threads, 'save').mockImplementation(async (id) => {
      const repeated = h.threads
        .get(id)
        .messages.find((message) => message.tool?.status === 'failed');
      if (!failedOnce && repeated) {
        failedOnce = true;
        throw new Error('Disk full');
      }
      return save(id);
    });
    await expect(h.loop.send(h.thread.id, 'Search', 'repeat-save-fail')).rejects.toThrow(
      'Disk full',
    );
    const thread = h.threads.get(h.thread.id);
    expect(thread.status).toBe('failed');
    const repeatedTool = thread.messages.filter((message) => message.role === 'tool')[2];
    expect(JSON.parse(repeatedTool!.content)).toEqual({
      error: repeatedToolCallError('search_files'),
    });
  });

  test('recoverLocalThread clamps completedAt so a pending tool never ends before startedAt', async () => {
    const h = await harness();
    const base = h.threads.get(h.thread.id);
    const recovered = recoverLocalThread({
      ...base,
      status: 'running',
      activeTurnId: 'turn-1',
      updatedAt: '2026-01-01T00:00:04.000Z',
      messages: [
        {
          id: 'tool-1',
          role: 'tool',
          content: '',
          createdAt: '2026-01-01T00:00:05.000Z',
          tool: {
            callId: 'call-1',
            name: 'write_file',
            status: 'pending',
            startedAt: '2026-01-01T00:00:05.000Z',
          },
        },
      ],
    });
    expect(recovered.messages[0]?.tool?.completedAt).toBe('2026-01-01T00:00:05.000Z');
  });

  test('a persistence failure after declining or stopping approval preserves the recorded reason', async () => {
    const h = await harness(new Map(), localToolApproval);
    h.model.generate.mockResolvedValueOnce(call('git_push', {}));
    const save = h.threads.save.bind(h.threads);
    let failDecline = true;
    jest.spyOn(h.threads, 'save').mockImplementation(async (id) => {
      const declined = h.threads
        .get(id)
        .messages.find(
          (message) => message.tool?.status === 'failed' && message.content.includes('declined'),
        );
      if (failDecline && declined) {
        failDecline = false;
        throw new Error('Disk full');
      }
      return save(id);
    });
    const declinedRun = h.loop.send(h.thread.id, 'Push it', 'decline-save-fail');
    await waitFor(() => h.loop.snapshot().phase === 'approval');
    h.loop.resolveApproval(h.loop.snapshot().approval!.callId, false);
    await expect(declinedRun).rejects.toThrow('Disk full');
    const declinedTool = h.threads
      .get(h.thread.id)
      .messages.find((message) => message.role === 'tool');
    expect(declinedTool?.tool?.status).toBe('failed');
    expect(declinedTool?.content).toContain('declined');
    expect(declinedTool?.content).toContain('Do not retry it unless the user asks.');

    const h2 = await harness(new Map(), localToolApproval);
    h2.model.generate.mockResolvedValueOnce(call('git_push', {}));
    const save2 = h2.threads.save.bind(h2.threads);
    let failStop = true;
    jest.spyOn(h2.threads, 'save').mockImplementation(async (id) => {
      const stopped = h2.threads
        .get(id)
        .messages.find(
          (message) =>
            message.tool?.status === 'interrupted' &&
            message.content.includes(STOPPED_BEFORE_APPROVAL),
        );
      if (failStop && stopped) {
        failStop = false;
        throw new Error('Disk full');
      }
      return save2(id);
    });
    const stoppedRun = h2.loop.send(h2.thread.id, 'Push again', 'stop-approval-save-fail');
    await waitFor(() => h2.loop.snapshot().phase === 'approval');
    await h2.loop.stop();
    const settled = await stoppedRun;
    const stoppedTool = settled.messages.find((message) => message.role === 'tool');
    expect(stoppedTool?.tool?.status).toBe('interrupted');
    expect(JSON.parse(stoppedTool!.content)).toEqual({ error: STOPPED_BEFORE_APPROVAL });
  });

  test('stop while awaiting approval interrupts without pushing', async () => {
    const h = await harness(new Map(), localToolApproval);
    h.model.generate.mockResolvedValueOnce(call('git_push', {}));
    const running = h.loop.send(h.thread.id, 'Push it', 'request-one');
    await waitFor(() => h.loop.snapshot().phase === 'approval');
    await h.loop.stop();
    const settled = await running;
    expect(settled.status).toBe('interrupted');
    expect(h.execute).not.toHaveBeenCalled();
    expect(settled.messages.find((message) => message.role === 'tool')).toMatchObject({
      tool: { status: 'interrupted' },
      content: expect.stringContaining('did not run'),
    });
    // Without this, LFM3 re-issued the stopped push on the next turn instead of answering.
    expect(settled.messages.find((message) => message.role === 'tool')?.content).toContain(
      'Do not retry it unless the user asks.',
    );
  });

  test('mid-generation steer interrupts inference, preserves partial text, injects user text, and finishes in one turn', async () => {
    const h = await harness();
    const firstGen = deferred<LocalModelReply>();
    const firstStarted = deferred<void>();
    h.model.generate
      .mockImplementationOnce((_messages, _tools, update, options) => {
        options?.onStart?.();
        update({ content: 'Starting with Python', reasoning: '' });
        firstStarted.resolve();
        return firstGen.promise;
      })
      .mockImplementationOnce((messages) => {
        expect(messages.some((message) => message.content.includes('Use TypeScript instead'))).toBe(
          true,
        );
        return Promise.resolve(response('Switched to TypeScript.'));
      });
    h.model.stop.mockImplementationOnce(async () => {
      firstGen.reject(new LocalModelInterrupted());
    });

    const running = h.loop.send(h.thread.id, 'Write a helper script', 'turn-1');
    await firstStarted.promise;

    const steered = await h.loop.steer(h.thread.id, 'Use TypeScript instead', 'steer-1');
    expect(steered).toBe(true);

    const settled = await running;
    expect(settled.status).toBe('complete');
    expect(settled.messages.map((m) => `${m.role}:${m.content}`)).toEqual([
      'user:Write a helper script',
      'assistant:Starting with Python',
      'user:Use TypeScript instead',
      'assistant:Switched to TypeScript.',
    ]);
  });

  test('mid-generation steer before any visible text drops empty draft and injects steered user turn', async () => {
    const h = await harness();
    const firstGen = deferred<LocalModelReply>();
    const firstStarted = deferred<void>();
    h.model.generate
      .mockImplementationOnce((_messages, _tools, _update, options) => {
        options?.onStart?.();
        firstStarted.resolve();
        return firstGen.promise;
      })
      .mockImplementationOnce((messages) => {
        expect(messages.filter((message) => message.role === 'assistant')).toHaveLength(0);
        expect(messages.filter((message) => message.role === 'user').map((m) => m.content)).toEqual(
          ['Original request', 'Actually do B'],
        );
        return Promise.resolve(response('Did B.'));
      });
    h.model.stop.mockImplementationOnce(async () => {
      firstGen.reject(new LocalModelInterrupted());
    });

    const running = h.loop.send(h.thread.id, 'Original request', 'turn-empty');
    await firstStarted.promise;
    await expect(h.loop.steer(h.thread.id, 'Actually do B', 'steer-empty')).resolves.toBe(true);
    const settled = await running;
    expect(settled.status).toBe('complete');
    expect(settled.messages.map((m) => `${m.role}:${m.content}`)).toEqual([
      'user:Original request',
      'user:Actually do B',
      'assistant:Did B.',
    ]);
  });

  test('mid-tool steer lets the running tool finish, skips unstarted calls in the batch, and continues', async () => {
    const h = await harness();
    const firstTool = deferred<{ ok: true }>();
    const firstToolStarted = deferred<void>();
    h.execute.mockImplementationOnce(async () => {
      firstToolStarted.resolve();
      return firstTool.promise;
    });
    h.model.generate
      .mockResolvedValueOnce(response('', ['write_file', 'delete_path']))
      .mockResolvedValueOnce(response('Stopped deleting after steering.'));
    h.loop.setApprovalPolicy('never');

    const running = h.loop.send(h.thread.id, 'Edit and delete', 'turn-tool');
    await firstToolStarted.promise;

    const steerPromise = h.loop.steer(h.thread.id, 'Do not delete the file', 'steer-tool');
    expect(h.model.stop).not.toHaveBeenCalled();

    firstTool.resolve({ ok: true });
    await expect(steerPromise).resolves.toBe(true);

    const settled = await running;
    expect(settled.status).toBe('complete');
    expect(h.execute).toHaveBeenCalledTimes(1);
    const toolMessages = settled.messages.filter((m) => m.role === 'tool');
    expect(toolMessages).toHaveLength(2);
    expect(toolMessages[0]?.tool?.status).toBe('completed');
    expect(toolMessages[1]?.tool?.status).toBe('interrupted');
    expect(toolMessages[1]?.content).toContain('steered');
    expect(settled.messages.at(-1)?.content).toBe('Stopped deleting after steering.');
  });

  test('explicit stop wins over an in-flight steer and resolves undelivered steers as false', async () => {
    const h = await harness();
    const firstGen = deferred<LocalModelReply>();
    const firstStarted = deferred<void>();
    const stopGate = deferred<void>();
    h.model.generate.mockImplementationOnce((_messages, _tools, _update, options) => {
      options?.onStart?.();
      firstStarted.resolve();
      return firstGen.promise;
    });
    h.model.stop.mockImplementation(async () => {
      await stopGate.promise;
      firstGen.reject(new LocalModelInterrupted());
    });

    const running = h.loop.send(h.thread.id, 'Start long run', 'turn-stop-wins');
    await firstStarted.promise;

    const steerPromise = h.loop.steer(h.thread.id, 'Steer text', 'steer-loses');
    const stopping = h.loop.stop();
    stopGate.resolve();

    await stopping;
    const settled = await running;
    expect(settled.status).toBe('interrupted');
    await expect(steerPromise).resolves.toBe(false);
    expect(settled.messages.some((m) => m.content === 'Steer text')).toBe(false);
  });

  test('back-to-back steers delivered during drain do not leave a stale steerInterrupt', async () => {
    const h = await harness();
    const firstGen = deferred<LocalModelReply>();
    const firstStarted = deferred<void>();
    h.model.generate
      .mockImplementationOnce((_messages, _tools, _update, options) => {
        options?.onStart?.();
        firstStarted.resolve();
        return firstGen.promise;
      })
      .mockImplementationOnce((messages) => {
        const users = messages.filter((m) => m.role === 'user').map((m) => m.content);
        expect(users).toEqual(['First request', 'Steer 1', 'Steer 2']);
        return Promise.resolve(response('Handled both steers.'));
      });
    h.model.stop.mockImplementationOnce(async () => {
      firstGen.reject(new LocalModelInterrupted());
    });

    const running = h.loop.send(h.thread.id, 'First request', 'turn-b2b');
    await firstStarted.promise;

    const firstSteer = h.loop.steer(h.thread.id, 'Steer 1', 'steer-b2b-1');
    // Immediately enqueue a second steer on the microtask after steer 1 resolves (mirrors
    // LocalThreadQueue.drainSteers waking up while phase is still 'generating').
    const secondSteer = firstSteer.then(() => h.loop.steer(h.thread.id, 'Steer 2', 'steer-b2b-2'));
    await expect(firstSteer).resolves.toBe(true);
    await expect(secondSteer).resolves.toBe(true);

    const settled = await running;
    expect(settled.status).toBe('complete');
    expect(settled.messages.at(-1)?.content).toBe('Handled both steers.');
  });

  test('reloads the model on the next round if steering interrupted relocation and left the session empty', async () => {
    const h = await harness();
    const firstGen = deferred<LocalModelReply>();
    const firstStarted = deferred<void>();
    let loaded = true;
    h.model.snapshot.mockImplementation(
      () =>
        ({
          phase: loaded ? 'ready' : 'empty',
          modelId: loaded ? h.thread.modelId : null,
          progress: loaded ? 100 : 0,
          promptProgress: null,
          error: null,
          contextTokens: loaded ? 8192 : null,
        }) as never,
    );
    h.model.load.mockImplementation(async () => {
      loaded = true;
    });
    h.model.generate
      .mockImplementationOnce((_messages, _tools, _update, options) => {
        options?.onStart?.();
        firstStarted.resolve();
        return firstGen.promise;
      })
      .mockImplementationOnce(() => {
        expect(loaded).toBe(true);
        return Promise.resolve(response('Reloaded and answered steer.'));
      });
    h.model.stop.mockImplementationOnce(async () => {
      loaded = false;
      firstGen.reject(new LocalModelInterrupted());
    });

    const running = h.loop.send(h.thread.id, 'Start before relocate', 'turn-relocate');
    await firstStarted.promise;
    await expect(
      h.loop.steer(h.thread.id, 'Steer during relocate', 'steer-relocate'),
    ).resolves.toBe(true);

    const settled = await running;
    expect(settled.status).toBe('complete');
    expect(h.model.load).toHaveBeenCalledWith(h.thread.modelId);
    expect(settled.messages.at(-1)?.content).toBe('Reloaded and answered steer.');
  });

  test('declining tool approval transitions phase out of approval so a queued steer skips remaining tools', async () => {
    const h = await harness();
    h.model.generate
      .mockResolvedValueOnce(response('', ['write_file', 'delete_path']))
      .mockResolvedValueOnce(response('Followed steer after decline.'));
    const phases: LocalRunSnapshot['phase'][] = [];
    const seenApproval = deferred<string>();
    const loop = new LocalAgentLoop(
      h.threads,
      h.model,
      FILE_TOOL_DEFINITIONS.map((tool) => tool.definition),
      h.execute,
      (snapshot) => {
        phases.push(snapshot.phase);
        if (snapshot.phase === 'approval' && snapshot.approval) {
          seenApproval.resolve(snapshot.approval.callId);
        }
      },
      () => ({ kind: 'edit', summary: 'Permission-sensitive operation' }),
    );
    const running = loop.send(h.thread.id, 'Write then delete', 'turn-decline-steer');
    const callId = await seenApproval.promise;

    let steerDelivered: Promise<boolean> | null = null;
    // Mirror LocalThreadQueue waiting until phase leaves 'approval' before delivering a steer.
    const onApprovalResolved = () => {
      if (loop.snapshot().phase !== 'approval' && !steerDelivered) {
        steerDelivered = loop.steer(h.thread.id, 'Skip deleting', 'steer-after-decline');
      }
    };
    loop.resolveApproval(callId, false);
    onApprovalResolved();

    expect(loop.snapshot().phase).toBe('preparing');
    expect(steerDelivered).not.toBeNull();
    await expect(steerDelivered).resolves.toBe(true);

    const settled = await running;
    expect(settled.status).toBe('complete');
    expect(h.execute).not.toHaveBeenCalled();
    const tools = settled.messages.filter((m) => m.role === 'tool');
    expect(tools).toHaveLength(2);
    expect(tools[0]?.tool?.status).toBe('failed');
    expect(tools[1]?.tool?.status).toBe('interrupted');
    expect(tools[1]?.content).toContain('steered');
    expect(phases).toContain('approval');
  });

  test('settles steer promise instead of hanging when saving a steered user message fails', async () => {
    const h = await harness();
    const firstGen = deferred<LocalModelReply>();
    const firstStarted = deferred<void>();
    h.model.generate.mockImplementationOnce((_messages, _tools, _update, options) => {
      options?.onStart?.();
      firstStarted.resolve();
      return firstGen.promise;
    });
    h.model.stop.mockImplementationOnce(async () => {
      firstGen.reject(new LocalModelInterrupted());
    });

    const running = h.loop.send(h.thread.id, 'Initial prompt', 'turn-save-fail');
    await firstStarted.promise;

    h.storage.writeRuntimeDocument.mockRejectedValue(new Error('Disk full'));
    const steerPromise = h.loop.steer(h.thread.id, 'Steer that fails save', 'steer-save-fail');
    await expect(running).rejects.toThrow('Disk full');
    await expect(steerPromise).resolves.toBe(false);
  });

  test('steer arriving during scheduler handoff aborts before model.generate runs the stale round', async () => {
    const h = await harness();
    const firstRound = deferred<LocalModelReply>();
    const firstStarted = deferred<void>();
    const steerCalls: Promise<boolean>[] = [];
    h.model.generate
      .mockImplementationOnce((_messages, _tools, _update, options) => {
        options?.onStart?.();
        firstStarted.resolve();
        return firstRound.promise;
      })
      .mockImplementationOnce((_messages, _tools, _update, options) => {
        // Trigger steer synchronously during onStart: must throw LocalModelInterrupted and skip
        // running the stale round.
        steerCalls.push(h.loop.steer(h.thread.id, 'Steer during handoff', 'steer-handoff'));
        options?.onStart?.();
        return Promise.resolve(response('Stale reply that should never be used'));
      })
      .mockImplementationOnce((messages) => {
        expect(messages.some((m) => m.content.includes('Steer during handoff'))).toBe(true);
        return Promise.resolve(response('Answered handoff steer.'));
      });

    h.loop.setApprovalPolicy('never');
    const run = h.loop.send(h.thread.id, 'Start', 'turn-handoff');
    await firstStarted.promise;
    firstRound.resolve(response('', ['read_file']));

    const settled = await run;
    await expect(steerCalls[0]).resolves.toBe(true);
    expect(settled.status).toBe('complete');
    expect(settled.messages.at(-1)?.content).toBe('Answered handoff steer.');
  });

  test('stop during persisting keeps phase persisting instead of downgrading to stopping', async () => {
    const h = await harness();
    const saveGate = deferred<void>();
    const persistEntered = deferred<void>();
    const phases: LocalRunSnapshot['phase'][] = [];
    const loop = new LocalAgentLoop(
      h.threads,
      h.model,
      FILE_TOOL_DEFINITIONS.map((tool) => tool.definition),
      h.execute,
      (snapshot) => phases.push(snapshot.phase),
      () => null,
    );
    const realSave = h.threads.save.bind(h.threads);
    jest.spyOn(h.threads, 'save').mockImplementation(async (id) => {
      if (loop.snapshot().phase === 'persisting') {
        persistEntered.resolve();
        await saveGate.promise;
      }
      return realSave(id);
    });
    h.model.generate.mockResolvedValueOnce(response('Done.'));

    const running = loop.send(h.thread.id, 'Quick answer', 'turn-persist-stop');
    await persistEntered.promise;
    expect(loop.snapshot().phase).toBe('persisting');

    const stopping = loop.stop();
    expect(loop.snapshot().phase).toBe('persisting');
    expect(phases).not.toContain('stopping');

    saveGate.resolve();
    await stopping;
    const settled = await running;
    expect(settled.status).toBe('complete');
    expect(loop.snapshot().phase).toBe('idle');
  });

  test('stop resolves cleanly when invoked while a failing turn is persisting', async () => {
    const h = await harness();
    const saveGate = deferred<void>();
    const persistEntered = deferred<void>();
    const loop = new LocalAgentLoop(
      h.threads,
      h.model,
      FILE_TOOL_DEFINITIONS.map((tool) => tool.definition),
      h.execute,
      () => undefined,
      () => null,
    );
    const realSave = h.threads.save.bind(h.threads);
    jest.spyOn(h.threads, 'save').mockImplementation(async (id) => {
      if (loop.snapshot().phase === 'persisting') {
        persistEntered.resolve();
        await saveGate.promise;
      }
      return realSave(id);
    });
    h.model.generate.mockRejectedValueOnce(new Error('Decode failed'));

    const running = loop.send(h.thread.id, 'Trigger failure', 'turn-persist-fail-stop');
    await persistEntered.promise;
    expect(loop.snapshot().phase).toBe('persisting');

    const stopping = loop.stop();
    saveGate.resolve();
    await expect(stopping).resolves.toBeUndefined();
    await expect(running).rejects.toThrow('Decode failed');
    expect(h.threads.get(h.thread.id).status).toBe('failed');
    expect(loop.snapshot().phase).toBe('idle');
  });
});

async function waitFor(condition: () => boolean): Promise<void> {
  for (let attempt = 0; attempt < 100; attempt += 1) {
    if (condition()) {
      return;
    }
    await new Promise((resolve) => setTimeout(resolve, 0));
  }
  throw new Error('Condition was not reached.');
}
