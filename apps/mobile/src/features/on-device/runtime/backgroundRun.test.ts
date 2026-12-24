import { randomUUID } from 'expo-crypto';
import { loadNativeModelContext, type LocalModelContext } from '../models/engine';
import type { NativeLocalRunActivityKind } from '../native/services.types';
import { OnDeviceRuntime } from './runtime';
import { LOCAL_RUN_EXPIRED_MESSAGE } from './runActivity';
import { localAgentStatus } from './status';
import { createFakeOnDeviceNative, FakeLlama, storedLocalThread } from './testing';

jest.mock('expo-crypto', () => ({ randomUUID: jest.fn() }));
jest.mock('expo/fetch', () => ({ fetch: jest.fn() }));
jest.mock('../models/engine', () => ({ loadNativeModelContext: jest.fn() }));

const modelId = 'qwen3-0.6b-q4-0';

beforeEach(() => {
  let sequence = 0;
  jest
    .mocked(randomUUID)
    .mockImplementation(() => `00000000-0000-4000-8000-${String(++sequence).padStart(12, '0')}`);
});

async function until(predicate: () => boolean): Promise<void> {
  for (let attempt = 0; attempt < 300; attempt += 1) {
    if (predicate()) {
      return;
    }
    await new Promise<void>((resolve) => setTimeout(resolve, 1));
  }
  throw new Error('Timed out waiting for the controlled lifecycle boundary.');
}

async function harness(kind: NativeLocalRunActivityKind, id = modelId) {
  const llama = new FakeLlama();
  const fake = createFakeOnDeviceNative(llama, {
    downloaded: [id],
    files: { 'ws-one:a.txt': 'alpha' },
    localRunActivity: kind,
  });
  jest.mocked(loadNativeModelContext).mockImplementation(llama.loader);
  const runtime = new OnDeviceRuntime(fake.native, { emitIntervalMs: 0, threadProgressDelayMs: 0 });
  await runtime.initialize();
  const thread = await runtime.threads.create('ws-one', id);
  const residentAtEnd: number[] = [];
  const end = fake.native.endLocalRunActivity;
  jest.spyOn(fake.native, 'endLocalRunActivity').mockImplementation((id, success) => {
    residentAtEnd.push(llama.resident.size);
    end(id, success);
  });
  const controls = () => {
    const run = runtime.loop.snapshot();
    const current = runtime.threads.get(thread.id);
    const status = localAgentStatus({
      run,
      model: runtime.models.snapshot(),
      thread: current,
      modelId: id,
    });
    return {
      isLoading: run.phase !== 'idle',
      isStopping: run.phase === 'stopping',
      showStopButton: run.threadId === thread.id,
      submitDisabled: runtime.workspaceBusy(),
      status: status.label,
      detail: status.detail,
    };
  };
  const activity = () => [...fake.localRuns.values()].at(-1);
  const backends = () => llama.loads.map((load) => load.backend);
  const answer = () =>
    runtime.threads
      .get(thread.id)
      .messages.filter((message) => message.role === 'assistant')
      .at(-1)?.content;
  const send = (text: string) => runtime.sendMessage(thread.id, text, randomUUID(), jest.fn());
  return {
    llama,
    fake,
    runtime,
    thread,
    controls,
    activity,
    backends,
    answer,
    send,
    residentAtEnd,
  };
}

const settled = {
  isLoading: false,
  isStopping: false,
  showStopButton: false,
  submitDisabled: false,
};

test('Stop during a model-loop reload cancels preparation without starting or clearing the draft', async () => {
  const dory = 'dory20-4b-q4-k-m';
  const h = await harness('continued', dory);
  await h.runtime.selectModel(dory);
  await h.runtime.setModelLoopCount(dory, 4);
  h.llama.holdLoads = true;
  const accepted = jest.fn();
  const sending = h.runtime.sendMessage(h.thread.id, 'Unsent', 'reload-stop', accepted);
  await until(() => h.llama.loadPending);
  expect(h.runtime.loop.snapshot()).toMatchObject({ phase: 'preparing', threadId: h.thread.id });
  expect(h.controls()).toMatchObject({
    isLoading: true,
    isStopping: false,
    showStopButton: true,
    submitDisabled: true,
    status: expect.stringContaining('Loading Dory 2.0 4B Q4_K_M'),
  });
  expect(h.activity()?.ended).toBeNull();

  await h.runtime.stop();
  await expect(sending).resolves.toMatchObject({ status: 'idle', messages: [], lastError: null });
  expect(accepted).not.toHaveBeenCalled();
  expect(h.llama.executions).toHaveLength(0);
  expect(h.controls()).toMatchObject(settled);
  expect(h.activity()?.ended).toBe(false);
  h.llama.finishLoad();
  await until(
    () =>
      h.llama.resourceEvents.filter((event) => event.type === 'ready').length === 2 &&
      h.llama.resident.size === 0 &&
      h.runtime.models.snapshot().phase === 'empty',
  );
  expect(h.controls()).toMatchObject({
    ...settled,
    status: 'Dory 2.0 4B Q4_K_M · loads when you send',
    detail: null,
  });
  expect(h.llama.loads.map((load) => load.loopCount)).toEqual([2, 4]);
  await h.runtime.dispose();
});

test('foreground activity expiry during a retry reload cancels preparation and preserves retry state', async () => {
  const dory = 'dory20-4b-q4-k-m';
  const h = await harness('continued', dory);
  await h.runtime.selectModel(dory);
  h.llama.reply({ fail: 'Decode failed' });
  await expect(h.send('Initial')).rejects.toThrow('Decode failed');
  await h.runtime.setModelLoopCount(dory, 4);
  h.llama.holdLoads = true;
  const retrying = h.runtime.retryTurn(h.thread.id);
  await until(() => h.llama.loadPending);
  expect(h.controls()).toMatchObject({
    isLoading: true,
    showStopButton: true,
    submitDisabled: true,
    status: expect.stringContaining('Loading Dory 2.0 4B Q4_K_M'),
  });

  h.fake.expireLocalRun();
  await expect(retrying).rejects.toThrow(LOCAL_RUN_EXPIRED_MESSAGE);
  expect(h.runtime.threads.get(h.thread.id)).toMatchObject({
    status: 'failed',
    lastError: LOCAL_RUN_EXPIRED_MESSAGE,
  });
  expect(h.llama.executions).toHaveLength(1);
  expect(h.controls()).toMatchObject(settled);
  expect(h.activity()?.ended).toBe(false);
  h.llama.finishLoad();
  await until(
    () =>
      h.llama.resourceEvents.filter((event) => event.type === 'ready').length === 2 &&
      h.llama.resident.size === 0 &&
      h.runtime.models.snapshot().phase === 'empty',
  );
  expect(h.controls()).toMatchObject({
    ...settled,
    status: 'Local turn failed',
    detail: LOCAL_RUN_EXPIRED_MESSAGE,
  });
  expect(h.llama.loads.map((load) => load.loopCount)).toEqual([2, 4]);
  await h.runtime.dispose();
});

test('a turn keeps generating after the phone locks, finishes on the CPU after iOS refuses the GPU, then releases the model before its activity', async () => {
  const h = await harness('continued');
  h.llama.holdCompletions = true;
  h.llama.reply({ content: 'Finished while locked.' });
  const running = h.send('Explain the workspace');
  await until(() => h.llama.completionPending);
  h.llama.stream('Finished');
  expect(h.controls()).toMatchObject({
    isLoading: true,
    showStopButton: true,
    submitDisabled: true,
    status: 'Generating on this iPhone',
  });

  await h.runtime.background();
  expect(h.runtime.loop.snapshot().phase).toBe('generating');
  expect(h.controls()).toMatchObject({
    isLoading: true,
    isStopping: false,
    showStopButton: true,
    status: 'Generating on this iPhone',
  });
  expect(h.llama.stops).toBe(0);
  expect(h.llama.releases).toBe(0);
  expect(h.activity()?.ended).toBeNull();

  // Metal refuses command buffers from a background app; the in-flight decode fails.
  h.llama.refuseGpu = true;
  h.llama.holdCompletions = false;
  h.llama.finishCompletion();
  const thread = await running;
  expect(thread).toMatchObject({ status: 'complete', lastError: null });
  expect(h.answer()).toBe('Finished while locked.');
  expect(h.llama.decodeFailures).toBe(1);
  expect(h.backends()).toEqual(['gpu', 'cpu']);
  expect(h.controls()).toMatchObject({ ...settled, status: expect.stringContaining('Qwen3') });

  await until(() => h.activity()?.ended !== null);
  expect(h.activity()).toMatchObject({ kind: 'continued', ended: true });
  expect(h.activity()?.subtitles).toContain('Generating on this iPhone');
  expect(h.residentAtEnd).toEqual([0]);
  expect(storedLocalThread(h.fake.documents, h.thread.id)?.status).toBe('complete');

  // Returning warms the model again on the GPU without replaying the turn.
  h.llama.refuseGpu = false;
  await h.runtime.foreground();
  expect(h.backends()).toEqual(['gpu', 'cpu', 'gpu']);
  expect(h.llama.executions).toHaveLength(2);
  await h.runtime.dispose();
});

test.each(['continued', 'background'] as const)(
  'when iOS ends %s time the turn stops with an explanation, unloads, and can be retried',
  async (kind) => {
    const h = await harness(kind);
    h.llama.holdCompletions = true;
    h.llama.reply({ content: 'Never finished.' });
    const running = h.send('Keep working');
    await until(() => h.llama.completionPending);
    await h.runtime.background();
    expect(h.controls()).toMatchObject({ isLoading: true, isStopping: false });

    h.fake.expireLocalRun();
    expect(h.controls()).toMatchObject({ isLoading: true, isStopping: true, showStopButton: true });
    const thread = await running;
    expect(thread).toMatchObject({ status: 'interrupted', lastError: LOCAL_RUN_EXPIRED_MESSAGE });
    await until(() => h.activity()?.ended !== null);
    expect(h.activity()?.ended).toBe(false);
    expect(h.residentAtEnd).toEqual([0]);
    expect(h.llama.stops).toBeGreaterThan(0);
    expect(h.controls()).toEqual({
      ...settled,
      status: 'Stopped · completed edits are preserved',
      detail: LOCAL_RUN_EXPIRED_MESSAGE,
    });
    expect(storedLocalThread(h.fake.documents, h.thread.id)).toMatchObject({
      status: 'interrupted',
      lastError: LOCAL_RUN_EXPIRED_MESSAGE,
    });

    h.llama.holdCompletions = false;
    h.llama.reply({ content: 'Finished on retry.' });
    await h.runtime.foreground();
    await expect(h.runtime.retryTurn(h.thread.id)).resolves.toMatchObject({
      status: 'complete',
    });
    expect(h.answer()).toBe('Finished on retry.');
    expect(h.activity()?.ended).toBe(true);
    await h.runtime.dispose();
  },
);

test('returning mid-turn moves generation back to the GPU and keeps the model after it settles', async () => {
  const h = await harness('continued');
  h.llama.holdCompletions = true;
  h.llama.reply(
    { content: 'Interrupted on CPU.' },
    { toolCalls: [{ name: 'read_file', arguments: { path: 'a.txt' } }] },
    { content: 'The file says alpha.' },
  );
  const running = h.send('Read a.txt');
  await until(() => h.llama.completionPending);
  await h.runtime.background();
  h.llama.refuseGpu = true;
  h.llama.finishCompletion();
  await until(() => h.llama.completionPending && h.backends().length === 2);
  expect(h.backends()).toEqual(['gpu', 'cpu']);

  // Returning to the foreground immediately interrupts the in-flight CPU completion and moves
  // the current round back to the GPU without waiting for CPU completion to finish.
  h.llama.refuseGpu = false;
  h.llama.holdCompletions = false;
  await h.runtime.foreground();
  expect(h.llama.stops).toBe(1);
  await expect(running).resolves.toMatchObject({ status: 'complete' });
  expect(h.answer()).toBe('The file says alpha.');
  expect(h.backends()).toEqual(['gpu', 'cpu', 'gpu']);
  expect(h.llama.resident.size).toBe(1);
  expect(h.runtime.models.snapshot()).toMatchObject({ phase: 'ready', modelId });
  expect(h.activity()).toMatchObject({ ended: true });
  expect(h.activity()?.subtitles).toContain('Running read_file');
  expect(h.residentAtEnd).toEqual([1]);
  expect(h.controls()).toMatchObject(settled);
  await h.runtime.dispose();
});

test('locking while streaming and immediately unlocking aborts CPU prompt processing, clears stale text, and finishes on GPU', async () => {
  const h = await harness('continued');
  h.llama.holdCompletions = true;
  h.llama.reply({ content: 'Slow CPU attempt.' }, { content: 'Clean recovered GPU answer.' });
  const running = h.send('Summarize exploration');
  await until(() => h.llama.completionPending);
  h.llama.stream('Agents could solve solve');
  expect(h.answer()).toBe('Agents could solve solve');

  // Lock while streaming: Metal refuses GPU, CPU reloads and begins prompt processing at 4%.
  await h.runtime.background();
  h.llama.refuseGpu = true;
  h.llama.finishCompletion();
  await until(() => h.llama.completionPending && h.backends().length === 2);
  expect(h.answer()).toBe('');
  h.llama.promptProgress(4);
  expect(h.controls()).toMatchObject({
    isLoading: true,
    isStopping: false,
    showStopButton: true,
    status: 'Processing prompt · 4%',
  });

  // Immediately unlock: CPU prompt processing is interrupted right away and resumed on GPU.
  h.llama.refuseGpu = false;
  h.llama.holdCompletions = false;
  await h.runtime.foreground();
  expect(h.llama.stops).toBe(1);
  await expect(running).resolves.toMatchObject({ status: 'complete', lastError: null });
  expect(h.answer()).toBe('Clean recovered GPU answer.');
  expect(h.backends()).toEqual(['gpu', 'cpu', 'gpu']);
  expect(h.llama.resident.size).toBe(1);
  expect(h.runtime.models.snapshot()).toMatchObject({
    phase: 'ready',
    modelId,
    promptProgress: null,
  });
  expect(h.controls()).toMatchObject({ ...settled, status: expect.stringContaining('Qwen3') });
  await h.runtime.dispose();
});

test('a turn waiting for approval stays pending in the background and continues after the answer', async () => {
  const h = await harness('continued');
  h.llama.reply({ toolCalls: [{ name: 'git_push', arguments: {} }] }, { content: 'Not pushed.' });
  const running = h.send('Push my work');
  await until(() => h.runtime.loop.snapshot().phase === 'approval');
  await h.runtime.background();
  expect(h.runtime.loop.snapshot().phase).toBe('approval');
  expect(h.activity()?.subtitles.at(-1)).toBe('Waiting for your approval');
  expect(h.controls()).toMatchObject({ isLoading: true, showStopButton: true });

  await h.runtime.foreground();
  h.runtime.loop.resolveApproval(h.runtime.loop.snapshot().approval!.callId, false);
  await expect(running).resolves.toMatchObject({ status: 'complete' });
  expect(h.fake.calls).not.toContain('pushWorkspaceGit:["ws-one",null]');
  expect(h.answer()).toBe('Not pushed.');
  expect(h.activity()?.ended).toBe(true);
  expect(h.controls()).toMatchObject(settled);
  await h.runtime.dispose();
});

test('a memory warning still stops a background turn and returns its time', async () => {
  const h = await harness('continued');
  h.llama.holdCompletions = true;
  const running = h.send('Keep working');
  await until(() => h.llama.completionPending);
  await h.runtime.background();
  await h.runtime.relieveMemory();
  await expect(running).resolves.toMatchObject({
    status: 'interrupted',
    lastError: 'Stopped. Completed edits are preserved.',
  });
  await until(() => h.activity()?.ended !== null);
  expect(h.activity()?.ended).toBe(false);
  expect(h.llama.resident.size).toBe(0);
  expect(h.controls()).toMatchObject(settled);
  await h.runtime.dispose();
});

test('without background time, leaving the app stops the turn and holds nothing', async () => {
  const h = await harness('none');
  h.llama.holdCompletions = true;
  const running = h.send('Keep working');
  await until(() => h.llama.completionPending);
  await h.runtime.background();
  await expect(running).resolves.toMatchObject({
    status: 'interrupted',
    lastError: 'Stopped. Completed edits are preserved.',
  });
  expect(h.fake.calls).toContain('beginLocalRunActivity:["none"]');
  expect(h.fake.calls.some((call) => call.startsWith('endLocalRunActivity'))).toBe(false);
  expect(h.llama.resident.size).toBe(0);
  expect(h.controls()).toMatchObject(settled);
  await h.runtime.dispose();
});

test('an activity granted to a turn that is not admitted is returned at once', async () => {
  const h = await harness('continued');
  const operation = h.runtime.workspaceTask('Pushing', () => new Promise<void>(() => undefined));
  void operation;
  await expect(h.send('Hello')).rejects.toThrow('settle');
  expect(h.activity()).toMatchObject({ ended: false });
  expect(h.llama.loads).toHaveLength(0);
});

test('a turn refused at admission after the phone locked still unloads the model before returning its time', async () => {
  const h = await harness('continued');
  h.llama.holdLoads = true;
  const loading = h.runtime.selectModel(modelId, h.thread.id);
  await until(() => h.llama.loadPending);
  const sending = h.send('Hello');
  await until(() => h.activity() !== undefined);
  let finishPush = (): void => undefined;
  const push = h.runtime.workspaceTask(
    'Pushing',
    () =>
      new Promise<void>((resolve) => {
        finishPush = resolve;
      }),
  );
  await h.runtime.background();
  h.llama.holdLoads = false;
  h.llama.finishLoad();
  await loading;
  await expect(sending).rejects.toThrow(/^Wait for/);
  expect(h.llama.executions).toHaveLength(0);
  // Backgrounding waits for the push; the activity keeps the app running until the model unloads.
  expect(h.activity()?.ended).toBeNull();
  finishPush();
  await push;
  await until(() => h.activity()?.ended !== null);
  expect(h.activity()?.ended).toBe(false);
  expect(h.residentAtEnd).toEqual([0]);
  expect(h.llama.resident.size).toBe(0);
  expect(h.controls()).toMatchObject(settled);
  await h.runtime.foreground();
  expect(h.llama.resident.size).toBe(1);
  await h.runtime.dispose();
});

test('background time expiring while loading a model settles cleanly without reporting a runtime issue', async () => {
  const h = await harness('continued');
  h.llama.holdLoads = true;
  const sending = h.send('Explain the workspace');
  await until(() => h.llama.loadPending);
  await h.runtime.background();

  h.fake.expireLocalRun();
  await expect(sending).rejects.toThrow(LOCAL_RUN_EXPIRED_MESSAGE);
  h.llama.finishLoad();
  await until(() => h.activity()?.ended !== null);

  expect(h.runtime.issues()).toEqual([]);
  expect(h.llama.resident.size).toBe(0);
  expect(h.runtime.threads.get(h.thread.id)).toMatchObject({
    status: 'idle',
    messages: [],
    lastError: LOCAL_RUN_EXPIRED_MESSAGE,
  });
  await h.runtime.dispose();
});

test('a memory warning during post-load prompt preparation stops as interrupted rather than a model-load error', async () => {
  const h = await harness('continued');
  await h.runtime.selectModel(modelId, h.thread.id);
  const [ctx] = [...h.llama.resident.keys()] as [LocalModelContext];
  let formattingStarted = false;
  let finishFormatting: (() => void) | null = null;
  const originalFormat = ctx.getFormattedChat;
  ctx.getFormattedChat = async (...args) => {
    formattingStarted = true;
    await new Promise<void>((resolve) => {
      finishFormatting = resolve;
    });
    return originalFormat(...args);
  };
  const running = h.send('Summarize the repo');
  await until(
    () =>
      formattingStarted &&
      h.runtime.loop.snapshot().phase === 'preparing' &&
      h.runtime.threads.get(h.thread.id).status === 'running',
  );

  const relieving = h.runtime.relieveMemory();
  finishFormatting!();
  await relieving;
  await expect(running).resolves.toMatchObject({
    status: 'interrupted',
    lastError: 'Stopped. Completed edits are preserved.',
  });
  expect(h.runtime.issues()).toEqual([]);
  await h.runtime.dispose();
});
