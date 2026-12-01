jest.mock('expo-router', () => jest.requireActual('@shared/testing/expoRouterMock'));
jest.mock('expo-router/react-navigation', () => ({ usePreventRemove: jest.fn() }));
jest.mock('@expo/vector-icons', () => ({
  Ionicons: Object.assign(() => null, { glyphMap: {} }),
}));
jest.mock('react-native-reanimated', () => jest.requireActual('@shared/testing/reanimatedMock'));
jest.mock('react-native-markdown-display', () => 'Markdown');
jest.mock('../../features/chat/message/ChatMessage', () => ({
  ChatMessage: ({ message }: { message: { content: string | { text: string } } }) =>
    typeof message.content === 'string' ? message.content : message.content.text,
  ToolInvocationRow: ({ invocation }: { invocation: { title: string } }) =>
    `tool:${invocation.title}`,
}));
jest.mock('../../features/chat/screen/AtomGlyph', () => ({ AtomGlyph: () => null }));
jest.mock('expo-crypto', () => {
  let counter = 0;
  return {
    randomUUID: () => `00000000-0000-4000-8000-${String(++counter).padStart(12, '0')}`,
  };
});

// The real runtime, provider, transport, and shell run over in-memory native services and a
// scripted model, so lifecycle, memory compaction, patching, and code tools flow end to end.
let mockLlama: FakeLlama;
let mockNative: FakeOnDeviceNative;
jest.mock('../../features/on-device/native/services', () => ({
  getOnDeviceNativeServices: () => mockNative.native,
}));
jest.mock('../../features/on-device/runtime/expoNetwork', () => ({
  createExpoNetwork: () => {
    const { FakeNetwork } = jest.requireActual<{ FakeNetwork: new () => unknown }>(
      '../../features/on-device/runtime/testing',
    );
    return new FakeNetwork();
  },
}));
jest.mock('../../features/on-device/models/engine', () => ({
  ...jest.requireActual<object>('../../features/on-device/models/engine'),
  loadNativeModelContext: (...args: Parameters<LocalContextLoader>) => mockLlama.loader(...args),
}));

import { createHash } from 'node:crypto';
import { useAtomValue } from 'jotai';
import { AppState, FlatList, Text, TextInput, type AppStateStatus } from 'react-native';
import { SafeAreaProvider } from 'react-native-safe-area-context';
import renderer, { act, type ReactTestInstance, type ReactTestRenderer } from 'react-test-renderer';

import { getMessageText } from '@bridge/messages';
import type { ChatMessage } from '@bridge/types/types';
import { AppThemeProvider, createAppTheme } from '@shared/theme';
import { DrawerContent } from '@shell/navigation/DrawerContent';
import { selectChatAtom } from '@shell/navigation/actions';
import { createDefaultAppStateData } from '@shell/state/appState';
import { appStateSnapshotAtom } from '@shell/state/appState/atoms';
import { showToolCallsAtom } from '@shell/state/appState/settings';
import {
  activeProfileIsLocalAtom,
  apiClientAtom,
  localProfileAvailableAtom,
} from '@shell/state/bridge/atoms';
import { drawerCommandsAtom } from '@shell/state/drawer/atoms';
import { localRuntimeAtom } from '@shell/state/local/atoms';
import { LOCAL_PROFILE_ID } from '@shell/state/localProfile';
import { createTestStore, withAppStore } from '@shell/state/testing';
import { ChatInput } from '../../features/chat/composer/ChatInput';
import { ToolInvocationRow } from '../../features/chat/message/ChatMessage';
import type { ToolInvocation } from '../../features/chat/message/toolInvocationModel';
import { resolveToolInvocationHeader } from '../../features/chat/message/toolInvocationPresentation';
import { MainScreen } from '../../features/chat/screen/MainScreen';
import { activityAtom } from '../../features/chat/state/composer';
import { ActivityEvent } from '../../features/chat/transcript/ActivityEvent';
import { localModelDefinition } from '../../features/on-device/models/catalog';
import type { LocalContextLoader, LocalModelReply } from '../../features/on-device/models/engine';
import { modelMemoryBytes } from '../../features/on-device/models/memory';
import { OnDeviceNativeError } from '../../features/on-device/native/services.errors';
import {
  createFakeOnDeviceNative,
  FakeLlama,
  storedLocalThread,
  type FakeNativeOptions,
  type FakeOnDeviceNative,
} from '../../features/on-device/runtime/testing';
import { LocalProfileSection } from '../../features/settings/LocalProfileSection';
import { LocalRuntimeHost } from './LocalRuntimeHost';

const QWEN = 'qwen3-1.7b-q4-k-m';
const SUMMARY_SYSTEM_MARKER = 'Maintain a concise rolling memory';

type Node = ReactTestInstance & {
  props: Record<string, unknown>;
  findAll(predicate: (node: Node) => boolean): Node[];
  findAllByType(type: unknown): Node[];
};

const appStateHandlers = new Map<string, Set<(state?: AppStateStatus) => void>>();
const mountedTrees: ReactTestRenderer[] = [];

function sha256(content: string): string {
  return createHash('sha256').update(content).digest('hex');
}

function makeSummaryReply(content: string): LocalModelReply {
  return {
    content,
    reasoning_content: '',
    tool_calls: [],
    interrupted: false,
    truncated: false,
    stopped_limit: 0,
    stopped_eos: true,
    stopped_word: '',
    context_full: false,
    tokens_predicted: 24,
    tokens_evaluated: 120,
  };
}

/**
 * Upgrades the fake native file operations to enforce real SHA-256 revisions, CAS conflict checks,
 * UTF-8 byte offsets, exact-match edits, and multi-file patch application so `formatAfterFileEdit`,
 * `format_file`, `apply_patch`, and TypeScript language service calls run against realistic state.
 */
function installRealisticFileOps(fake: FakeOnDeviceNative) {
  const originalRead = fake.native.readWorkspaceFile;
  const originalWrite = fake.native.writeWorkspaceFile;

  fake.native.readWorkspaceFile = async (workspaceId, path, offset, limit) => {
    const key = `${workspaceId}:${path}`;
    const content = fake.files.get(key);
    if (content === undefined) {
      return originalRead(workspaceId, path, offset, limit);
    }
    fake.calls.push(`readWorkspaceFile:${JSON.stringify([workspaceId, path])}`);
    const bytes = Buffer.from(content, 'utf8');
    let end = Math.min(bytes.length, offset + limit);
    while (end < bytes.length && end > offset && ((bytes[end] ?? 0) & 0xc0) === 0x80) {
      end -= 1;
    }
    return {
      path,
      content: bytes.subarray(offset, end).toString('utf8'),
      revision: sha256(content),
      nextOffset: end < bytes.length ? end : null,
      totalBytes: bytes.length,
    };
  };

  fake.native.writeWorkspaceFile = async (workspaceId, path, content, expectedRevision) => {
    const key = `${workspaceId}:${path}`;
    const existing = fake.files.get(key);
    if (existing !== undefined) {
      if (expectedRevision !== sha256(existing)) {
        throw new OnDeviceNativeError('FILE_REVISION_CONFLICT', 'The file changed externally.');
      }
    } else if (expectedRevision !== null) {
      throw new OnDeviceNativeError('FILE_REVISION_CONFLICT', 'The file did not exist.');
    }
    await originalWrite(workspaceId, path, content, expectedRevision);
    return sha256(content);
  };

  fake.native.editWorkspaceFile = async (workspaceId, path, oldText, newText, expectedRevision) => {
    const key = `${workspaceId}:${path}`;
    const existing = fake.files.get(key);
    if (existing === undefined) {
      throw new OnDeviceNativeError('PATH_NOT_FOUND', 'The path does not exist.');
    }
    if (expectedRevision !== sha256(existing)) {
      throw new OnDeviceNativeError('FILE_REVISION_CONFLICT', 'The file changed externally.');
    }
    const first = existing.indexOf(oldText);
    if (first === -1 || first !== existing.lastIndexOf(oldText)) {
      throw new OnDeviceNativeError('EDIT_NO_UNIQUE_MATCH', 'Expected exactly one occurrence.');
    }
    const updated = existing.replace(oldText, newText);
    fake.calls.push(`editWorkspaceFile:${JSON.stringify([workspaceId, path])}`);
    fake.files.set(key, updated);
    return sha256(updated);
  };
}

/**
 * Intercepts rolling semantic memory summary completions on `FakeLlama` while leaving regular
 * turns on the normal scripted queue. Supports holding summaries, returning partial content on
 * stop (to test late-completion fencing), or failing summary inference.
 */
function installSummaryController(llama: FakeLlama) {
  const summaries: string[] = [];
  let hold = false;
  let failMessage: string | null = null;
  let content = 'Rolling memory: preserved earlier work and saved evidence.';
  let stopContent = 'STALE PARTIAL SUMMARY MUST NOT COMMIT';
  let pending: {
    resolve: (reply: LocalModelReply) => void;
    reject: (error: Error) => void;
  } | null = null;

  const originalLoader = llama.loader;
  const spy = jest.spyOn(llama, 'loader').mockImplementation(async (...args) => {
    const context = await originalLoader(...args);
    const originalCompletion = context.completion;
    const originalStop = context.stopCompletion;
    context.completion = async (params, callback, onPromptProgress) => {
      if (params.prompt?.includes(SUMMARY_SYSTEM_MARKER)) {
        summaries.push(params.prompt);
        if (hold) {
          return new Promise<LocalModelReply>((resolve, reject) => {
            pending = { resolve, reject };
          });
        }
        if (failMessage) {
          throw new Error(failMessage);
        }
        return makeSummaryReply(content);
      }
      return originalCompletion(params, callback, onPromptProgress);
    };
    context.stopCompletion = async () => {
      const held = pending;
      if (held) {
        pending = null;
        // Resolve with a late, non-empty reply right as Stop fires to prove late summary output
        // is fenced and never committed to durable conversation memory.
        held.resolve(makeSummaryReply(stopContent));
      }
      await originalStop();
    };
    return context;
  });

  return {
    summaries,
    get pending() {
      return pending !== null;
    },
    setHold(value: boolean) {
      hold = value;
    },
    setFail(message: string | null) {
      failMessage = message;
    },
    setContent(value: string) {
      content = value;
    },
    setStopContent(value: string) {
      stopContent = value;
    },
    release() {
      const held = pending;
      pending = null;
      if (!held) {
        return;
      }
      if (failMessage) {
        held.reject(new Error(failMessage));
      } else {
        held.resolve(makeSummaryReply(content));
      }
    },
    restore() {
      spy.mockRestore();
    },
  };
}

async function flush(rounds = 25): Promise<void> {
  for (let index = 0; index < rounds; index += 1) {
    await Promise.resolve();
  }
}

/** Lets coalesced runtime emits, journal writes, and transport events land. */
async function settle(ms = 300): Promise<void> {
  for (let step = 0; step < 4; step += 1) {
    await act(async () => {
      await flush();
      jest.advanceTimersByTime(ms / 4);
      await flush();
    });
  }
}

/**
 * Advances fake timers in small increments so cooperative `setTimeout(resolve, 0)` yields inside
 * Prettier and TypeScript language-service tools complete without tripping their 5-second budget.
 */
async function settleUntil(predicate: () => boolean, maxTicks = 120): Promise<void> {
  for (let tick = 0; tick < maxTicks && !predicate(); tick += 1) {
    await act(async () => {
      await flush();
      jest.advanceTimersByTime(5);
      await flush();
    });
  }
  await settle();
}
/** Drives the scripted model or held gates inside `act`, as native callbacks would arrive. */
async function drive(step: () => void): Promise<void> {
  await act(async () => {
    step();
    await flush();
  });
  await settle();
}

function labeled(root: Node, label: string): Node | undefined {
  return root.findAll((node) => node.props['accessibilityLabel'] === label)[0];
}

function texts(root: Node): string[] {
  return root
    .findAllByType(Text)
    .flatMap((node) =>
      ([] as unknown[])
        .concat(node.props['children'])
        .filter((child): child is string => typeof child === 'string'),
    );
}

function hasText(root: Node, text: string): boolean {
  return texts(root).some((entry) => entry.includes(text));
}

function transcript(root: Node): string[] {
  const items = (root.findAllByType(FlatList)[0]?.props['data'] ?? []) as {
    message?: ChatMessage;
  }[];
  return items
    .map((item) => (item.message ? getMessageText(item.message) : ''))
    .filter((text) => text.length > 0);
}

/** Transcript rows oldest first: messages by role and text, tool rows by status and title. */
function timeline(root: Node): string[] {
  const items = (root.findAllByType(FlatList)[0]?.props['data'] ?? []) as {
    kind?: string;
    message?: ChatMessage;
    invocation?: { status: string; title: string; statusLanguage?: boolean };
  }[];
  return [...items].reverse().flatMap((item) => {
    if (item.message) {
      return [`${item.message.role}: ${getMessageText(item.message)}`];
    }
    const invocation = item.invocation;
    return invocation
      ? [`tool ${invocation.statusLanguage ? invocation.status : 'untyped'}: ${invocation.title}`]
      : [];
  });
}

function toolInvocations(root: Node): ToolInvocation[] {
  return root
    .findAllByType(ToolInvocationRow)
    .map((node) => node.props['invocation'] as ToolInvocation);
}

function drawerStatus(root: Node): string | undefined {
  const footer = root.findAll(
    (node) =>
      typeof node.props['accessibilityLabel'] === 'string' &&
      node.props['accessibilityLabel'].startsWith('On this iPhone, ') &&
      typeof node.props['onPress'] === 'function',
  )[0];
  const label = footer?.props['accessibilityLabel'] as string | undefined;
  return label?.slice('On this iPhone, '.length, -'. Open settings'.length);
}

async function submit(root: Node, text: string): Promise<void> {
  const input = root
    .findAllByType(TextInput)
    .find((node) => node.props['accessibilityLabel'] === 'Message');
  if (!input) {
    throw new Error('Missing composer');
  }
  await act(async () => {
    (input.props['onChangeText'] as (value: string) => void)(text);
    await flush();
  });
  const composer = root.findAll(
    (node) =>
      typeof node.props['onSubmit'] === 'function' &&
      typeof node.props['onChangeText'] === 'function',
  )[0];
  await act(async () => {
    (composer?.props['onSubmit'] as () => void)();
    await flush();
  });
  await settle();
}

async function press(root: Node, label: string): Promise<void> {
  const node = labeled(root, label);
  if (!node) {
    throw new Error(`Missing ${label}`);
  }
  await act(async () => {
    (node.props['onPress'] as () => void)();
    await flush();
  });
  await settle();
}

function expectSettledControls(root: Node): void {
  expect(labeled(root, 'Stop agent')).toBeUndefined();
  expect(labeled(root, 'Stop request')).toBeUndefined();
  expect(root.findAllByType(ChatInput)[0]?.props).toMatchObject({
    showStopButton: false,
    isStopping: false,
    isLoading: false,
    submitDisabled: false,
  });
  expect(root.findAllByType(ActivityEvent).some((node) => node.props['tone'] === 'running')).toBe(
    false,
  );
}

function setActiveProfile(
  store: ReturnType<typeof createTestStore>,
  activeProfileId: string | null,
) {
  const snapshot = store.get(appStateSnapshotAtom);
  store.set(appStateSnapshotAtom, {
    ...snapshot,
    data: {
      ...snapshot.data,
      bridgeProfiles: { ...snapshot.data.bridgeProfiles, activeProfileId },
    },
  });
}

async function reopenChat(store: ReturnType<typeof createTestStore>, threadId: string) {
  act(() => setActiveProfile(store, 'bridge-1'));
  await settle();
  act(() => setActiveProfile(store, LOCAL_PROFILE_ID));
  await settle();
  await act(async () => {
    store.set(selectChatAtom, threadId);
    await flush();
  });
  await settle();
}

function ProfileScreens() {
  const api = useAtomValue(apiClientAtom);
  const local = useAtomValue(activeProfileIsLocalAtom);
  return api && local ? (
    <>
      <DrawerContent active />
      <MainScreen />
      <LocalProfileSection />
    </>
  ) : null;
}

async function renderShell(options: FakeNativeOptions = {}) {
  mockLlama = new FakeLlama();
  mockNative = createFakeOnDeviceNative(mockLlama, { downloaded: [QWEN], ...options });
  installRealisticFileOps(mockNative);
  const data = createDefaultAppStateData();
  data.bridgeProfiles = {
    activeProfileId: LOCAL_PROFILE_ID,
    profiles: [
      {
        id: 'bridge-1',
        name: 'Desk',
        bridgeUrl: 'https://desk.test',
        bridgeToken: 'token',
        createdAt: '2026-01-01T00:00:00.000Z',
        updatedAt: '2026-01-01T00:00:00.000Z',
      },
    ],
  };
  const store = createTestStore({ data });
  store.set(localProfileAvailableAtom, true);
  store.set(showToolCallsAtom, true);
  store.set(drawerCommandsAtom, {
    closeDrawer: () => undefined,
    toggleNavigation: () => undefined,
  });
  let tree: ReactTestRenderer | undefined;
  await act(async () => {
    tree = renderer.create(
      withAppStore(
        store,
        <SafeAreaProvider
          initialMetrics={{
            frame: { x: 0, y: 0, width: 390, height: 844 },
            insets: { top: 47, left: 0, right: 0, bottom: 34 },
          }}
        >
          <AppThemeProvider theme={createAppTheme('dark')}>
            <LocalRuntimeHost />
            <ProfileScreens />
          </AppThemeProvider>
        </SafeAreaProvider>,
      ),
    );
    mountedTrees.push(tree);
    await flush();
  });
  for (let attempt = 0; attempt < 20 && !store.get(localRuntimeAtom); attempt += 1) {
    await settle();
  }
  const runtime = store.get(localRuntimeAtom);
  if (!runtime) {
    throw new Error('The local runtime did not start');
  }
  await settle();
  return { tree: tree!, root: tree!.root as Node, store, runtime };
}

function gate() {
  let enter!: () => void;
  let release!: () => void;
  const entered = new Promise<void>((resolve) => {
    enter = resolve;
  });
  const pending = new Promise<void>((resolve) => {
    release = resolve;
  });
  return { entered, pending, enter, release };
}

describe('On this iPhone memory, saved artifacts, patch, and code intelligence through MainScreen', () => {
  beforeEach(() => {
    jest.useFakeTimers();
    appStateHandlers.clear();
    Object.defineProperty(AppState, 'currentState', { configurable: true, value: 'active' });
    jest.spyOn(AppState, 'addEventListener').mockImplementation((type, handler) => {
      const handlers = appStateHandlers.get(type) ?? new Set();
      handlers.add(handler as (state?: AppStateStatus) => void);
      appStateHandlers.set(type, handlers);
      return { remove: () => handlers.delete(handler as (state?: AppStateStatus) => void) };
    });
  });

  afterEach(async () => {
    mockLlama.holdLoads = false;
    mockLlama.holdCompletions = false;
    mockLlama.holdStops = false;
    mockLlama.holdReleases = false;
    await drive(() => mockLlama.finishRelease());
    await drive(() => mockLlama.finishLoad());
    await drive(() => mockLlama.finishStop());
    await drive(() => mockLlama.finishCompletion());
    for (const tree of mountedTrees.splice(0).reverse()) {
      act(() => tree.unmount());
    }
    jest.restoreAllMocks();
    jest.useRealTimers();
  });

  it('shows Summarizing conversation, fences Stop mid-summary, then commits memory and retrieves offloaded tool outputs cleanly', async () => {
    const largeReport = `${'observed line '.repeat(350)}TAIL-NEEDLE-MARKER\n`;
    const { root, runtime, store } = await renderShell({
      availableBytes: modelMemoryBytes(localModelDefinition(QWEN), 8192),
      files: { 'ws-one:report.txt': largeReport },
    });
    const summary = installSummaryController(mockLlama);
    try {
      // Turn 1: offload >4,096 chars from read_file into a saved tool artifact.
      mockLlama.reply(
        { toolCalls: [{ name: 'read_file', arguments: { path: 'report.txt', limit: 8192 } }] },
        { content: 'Captured report artifact.' },
      );
      await submit(root, 'Read report.txt.');
      expect(runtime.models.snapshot().contextTokens).toBe(8192);
      const thread = runtime.threads.list()[0]!;
      const readTool = thread.messages.find((message) => message.tool?.name === 'read_file');
      const offloaded = JSON.parse(readTool!.content) as {
        offloaded: boolean;
        artifactId: string;
      };
      expect(offloaded.offloaded).toBe(true);
      expect(offloaded.artifactId).toMatch(/^[a-f0-9-]{36}$/u);

      // Turn 2: expand earlier conversation history past the 8K rolling-memory threshold.
      mockLlama.reply({ content: `Archive acknowledgement: ${'historical-note '.repeat(450)}` });
      await submit(root, `Carry forward this context: ${'prior-requirement '.repeat(500)}`);
      const historyBeforeSummary = structuredClone(runtime.threads.get(thread.id).messages);
      expect(runtime.threads.get(thread.id).contextSummary).toBeUndefined();

      // Turn 3: trigger rolling memory summarization, hold it, verify activity, then press Stop.
      summary.setHold(true);
      summary.setStopContent('STALE PARTIAL SUMMARY MUST NOT COMMIT');
      await submit(root, 'Check the saved report after summarizing.');
      expect(summary.pending).toBe(true);
      expect(runtime.loop.snapshot().phase).toBe('compacting');
      expect(store.get(activityAtom)).toMatchObject({
        tone: 'running',
        title: 'Summarizing conversation',
      });
      expect(
        root
          .findAllByType(ActivityEvent)
          .some(
            (node) =>
              node.props['tone'] === 'running' &&
              node.props['title'] === 'Summarizing conversation',
          ),
      ).toBe(true);
      expect(drawerStatus(root)).toBe('Summarizing conversation on this iPhone');
      expect(labeled(root, 'Stop agent')).toBeDefined();

      // Pressing Stop while summarizing interrupts and fences late summary completion.
      await press(root, 'Stop agent');
      const afterStop = runtime.threads.get(thread.id);
      expect(afterStop.status).toBe('interrupted');
      expect(afterStop.activeTurnId).toBeNull();
      expect(afterStop.contextSummary).toBeUndefined();
      expect(storedLocalThread(mockNative.documents, thread.id)?.contextSummary).toBeUndefined();
      expect(afterStop.messages.slice(0, historyBeforeSummary.length)).toEqual(
        historyBeforeSummary,
      );
      expect(store.get(activityAtom).tone).not.toBe('running');
      expect(hasText(root, 'Summarizing conversation')).toBe(false);
      expectSettledControls(root);

      // Turn 4: allow summarization to commit, then retrieve the saved artifact via both tools.
      summary.setHold(false);
      summary.setContent(
        `Request: inspect saved report. Completed read_file; artifactId ${offloaded.artifactId}.`,
      );
      mockLlama.reply(
        {
          toolCalls: [
            {
              name: 'read_tool_output',
              arguments: { artifactId: offloaded.artifactId, offset: 0, limit: 256 },
            },
          ],
        },
        {
          toolCalls: [
            {
              name: 'search_tool_output',
              arguments: { artifactId: offloaded.artifactId, query: 'TAIL-NEEDLE-MARKER' },
            },
          ],
        },
        { content: 'Verified TAIL-NEEDLE-MARKER from saved output.' },
      );
      const followUp = 'Retrieve the saved report output now.';
      await submit(root, followUp);

      const completed = runtime.threads.get(thread.id);
      expect(completed.status).toBe('complete');
      expect(completed.contextSummary?.content).toContain(offloaded.artifactId);
      expect(storedLocalThread(mockNative.documents, thread.id)?.contextSummary).toEqual(
        completed.contextSummary,
      );
      expect(completed.messages.slice(0, historyBeforeSummary.length)).toEqual(
        historyBeforeSummary,
      );
      const searchTool = completed.messages.find(
        (message) => message.tool?.name === 'search_tool_output',
      );
      expect(searchTool?.content).toContain('TAIL-NEEDLE-MARKER');

      const latestTurnRows = () => {
        const rows = timeline(root);
        return rows.slice(rows.lastIndexOf(`user: ${followUp}`) + 1);
      };
      const expectedRows = [
        'tool completed: Read saved output',
        'tool completed: Search saved output “TAIL-NEEDLE-MARKER”',
        'assistant: Verified TAIL-NEEDLE-MARKER from saved output.',
      ];
      expect(latestTurnRows()).toEqual(expectedRows);
      expect(timeline(root).filter((row) => /^tool untyped|^tool \w+: \{/u.test(row))).toEqual([]);
      expectSettledControls(root);

      // Reopening the chat from durable storage preserves the exact tool rows and committed memory.
      await reopenChat(store, thread.id);
      expect(latestTurnRows()).toEqual(expectedRows);
      expect(timeline(root).filter((row) => /^tool untyped|^tool \w+: \{/u.test(row))).toEqual([]);
      expect(store.get(localRuntimeAtom)?.threads.get(thread.id).contextSummary).toEqual(
        completed.contextSummary,
      );
      expectSettledControls(root);
    } finally {
      summary.restore();
    }
  });

  it('falls back cleanly to elision on summary inference failure and checkpoint write failure without wedging activity', async () => {
    const { root, runtime, store } = await renderShell({
      availableBytes: modelMemoryBytes(localModelDefinition(QWEN), 8192),
    });
    const summary = installSummaryController(mockLlama);
    try {
      mockLlama.reply({ content: `Stored history: ${'decision-detail '.repeat(500)}` });
      await submit(root, `Initial requirements: ${'spec-detail '.repeat(500)}`);
      const thread = runtime.threads.list()[0]!;
      const initialHistory = structuredClone(runtime.threads.get(thread.id).messages);

      // Unhappy path 1: summary inference fails -> falls back to elision cleanly.
      summary.setFail('Summary generation failed');
      mockLlama.reply({ content: 'Completed via elision fallback.' });
      await submit(root, 'Continue even if summary fails.');
      const afterInferenceFailure = runtime.threads.get(thread.id);
      expect(afterInferenceFailure).toMatchObject({ status: 'complete', lastError: null });
      expect(afterInferenceFailure.contextSummary).toBeUndefined();
      expect(afterInferenceFailure.messages.slice(0, initialHistory.length)).toEqual(
        initialHistory,
      );
      expect(transcript(root)).toContain('Completed via elision fallback.');
      expect(store.get(activityAtom).tone).not.toBe('running');
      expect(hasText(root, 'Summarizing conversation')).toBe(false);
      expectSettledControls(root);

      // Unhappy path 2: checkpoint persistence write fails -> keeps prior memory/history and settles.
      const beforeWriteFailure = structuredClone(runtime.threads.get(thread.id).messages);
      summary.setFail(null);
      summary.setContent('UNPERSISTABLE-CHECKPOINT-SUMMARY');
      const originalWriteDoc = mockNative.native.writeRuntimeDocument;
      const writeSpy = jest
        .spyOn(mockNative.native, 'writeRuntimeDocument')
        .mockImplementation(async (name, contents) => {
          if (contents.includes('UNPERSISTABLE-CHECKPOINT-SUMMARY')) {
            throw new OnDeviceNativeError('STORAGE_FAILURE', 'Checkpoint disk full.');
          }
          return originalWriteDoc(name, contents);
        });
      mockLlama.reply({ content: 'Completed after checkpoint write fallback.' });
      await submit(root, 'Continue when checkpoint persistence fails.');
      writeSpy.mockRestore();

      const afterCheckpointFailure = runtime.threads.get(thread.id);
      expect(afterCheckpointFailure).toMatchObject({ status: 'complete', lastError: null });
      expect(afterCheckpointFailure.contextSummary).toBeUndefined();
      expect(storedLocalThread(mockNative.documents, thread.id)?.contextSummary).toBeUndefined();
      expect(afterCheckpointFailure.messages.slice(0, beforeWriteFailure.length)).toEqual(
        beforeWriteFailure,
      );
      expect(transcript(root)).toContain('Completed after checkpoint write fallback.');
      expect(store.get(activityAtom).tone).not.toBe('running');
      expect(hasText(root, 'Summarizing conversation')).toBe(false);
      expectSettledControls(root);
    } finally {
      summary.restore();
    }
  });

  it('chains apply_patch auto-formatting revisions into edit_file with clean tool rows live and on reopen', async () => {
    const initialSource = 'export const x = 0;\n';
    const { root, runtime, store } = await renderShell({
      files: { 'ws-one:src/app.ts': initialSource },
    });
    const initialRevision = sha256(initialSource);
    const patchText =
      '*** Begin Patch\n*** Update File: src/app.ts\n@@ -1 +1 @@\n-export const x = 0;\n+export const x=1\n*** End Patch';

    const editSpy = jest.spyOn(mockNative.native, 'editWorkspaceFile');
    const patchSpy = jest
      .spyOn(mockNative.native, 'applyWorkspacePatch')
      .mockImplementationOnce(async (workspaceId, _patch, revisions) => {
        expect(revisions).toEqual({ 'src/app.ts': initialRevision });
        const unformatted = 'export const x=1';
        mockNative.files.set(`${workspaceId}:src/app.ts`, unformatted);
        return { files: [{ path: 'src/app.ts', revision: sha256(unformatted) }] };
      });

    // Turn 1: read_file -> apply_patch (auto-formats to `export const x = 1;\n`) -> edit_file.
    mockLlama.reply(
      { toolCalls: [{ name: 'read_file', arguments: { path: 'src/app.ts' } }] },
      { toolCalls: [{ name: 'apply_patch', arguments: { patch: patchText } }] },
      {
        toolCalls: [
          {
            name: 'edit_file',
            arguments: {
              path: 'src/app.ts',
              old_text: 'export const x = 1;',
              new_text: 'export const x = 42;',
            },
          },
        ],
      },
      { content: 'Patched, formatted, and updated src/app.ts.' },
    );
    await submit(root, 'Patch and update src/app.ts.');

    const thread = runtime.threads.list()[0]!;
    expect(patchSpy).toHaveBeenCalledTimes(1);
    const expectedPostFormatRev = sha256('export const x = 1;\n');
    expect(editSpy).toHaveBeenCalledWith(
      'ws-one',
      'src/app.ts',
      'export const x = 1;',
      'export const x = 42;',
      expectedPostFormatRev,
    );
    expect(mockNative.files.get('ws-one:src/app.ts')).toBe('export const x = 42;\n');
    const patchMessage = thread.messages.find((message) => message.tool?.name === 'apply_patch');
    expect(JSON.parse(patchMessage!.content)).toMatchObject({
      files: [
        {
          path: 'src/app.ts',
          revision: expectedPostFormatRev,
          formatting: { status: 'formatted' },
        },
      ],
    });
    expectSettledControls(root);

    // Assert apply_patch renders as a typed edit tool with a clean human-readable title (not raw
    // snake_case `apply_patch`), both live and after reopening the chat.
    const expectCleanPatchRow = () => {
      const invocations = toolInvocations(root);
      const patchRow = invocations.find((entry) => entry.id === patchMessage!.tool!.callId);
      expect(patchRow).toBeDefined();
      expect(patchRow?.kind).toBe('edit');
      expect(patchRow?.title).not.toMatch(/apply_patch|_/u);
      expect(resolveToolInvocationHeader(patchRow!, false).label).not.toMatch(/apply_patch|_/u);
    };
    expectCleanPatchRow();

    await reopenChat(store, thread.id);
    expectCleanPatchRow();
  });

  it('surfaces PATCH_RECOVERY_REQUIRED and FILE_REVISION_CONFLICT cleanly while preserving prior observed revisions', async () => {
    const initialSource = 'export const value = 1;\n';
    const { root, runtime } = await renderShell({
      files: { 'ws-one:src/app.ts': initialSource },
    });
    const patchText =
      '*** Begin Patch\n*** Update File: src/app.ts\n@@ -1 +1 @@\n-export const value = 1;\n+export const value = 2;\n*** End Patch';
    const patchSpy = jest.spyOn(mockNative.native, 'applyWorkspacePatch');

    // Turn 1: PATCH_RECOVERY_REQUIRED surfaces as a failed tool (never success) and composer stays usable.
    patchSpy.mockRejectedValueOnce(
      new OnDeviceNativeError(
        'PATCH_RECOVERY_REQUIRED',
        'Patch rollback failed; manual recovery is required.',
      ),
    );
    mockLlama.reply(
      { toolCalls: [{ name: 'apply_patch', arguments: { patch: patchText } }] },
      { content: 'Patch could not be applied and needs recovery.' },
    );
    await submit(root, 'Try applying a patch that needs recovery.');
    const thread = runtime.threads.list()[0]!;
    const recoveryTool = thread.messages
      .filter((message) => message.tool?.name === 'apply_patch')
      .at(-1);
    expect(recoveryTool?.tool?.status).toBe('failed');
    expect(JSON.parse(recoveryTool!.content)).toMatchObject({
      error: expect.stringContaining('manual recovery is required'),
    });
    const failedRow = toolInvocations(root).find(
      (entry) => entry.id === recoveryTool!.tool!.callId,
    );
    expect(failedRow?.status).toBe('failed');
    expect(failedRow?.textLines.join('\n')).toContain('manual recovery is required');
    expect(transcript(root)).toContain('Patch could not be applied and needs recovery.');
    expectSettledControls(root);

    // Turn 2: FILE_REVISION_CONFLICT on apply_patch surfaces cleanly AND preserves prior read revision.
    const currentRevision = sha256(initialSource);
    patchSpy.mockRejectedValueOnce(
      new OnDeviceNativeError('FILE_REVISION_CONFLICT', 'Stale revision for src/app.ts.'),
    );
    const removeSpy = jest
      .spyOn(mockNative.native, 'removeWorkspacePath')
      .mockResolvedValueOnce(undefined);
    mockLlama.reply(
      { toolCalls: [{ name: 'read_file', arguments: { path: 'src/app.ts' } }] },
      { toolCalls: [{ name: 'apply_patch', arguments: { patch: patchText } }] },
      { toolCalls: [{ name: 'delete_path', arguments: { path: 'src/app.ts' } }] },
      { content: 'Handled stale patch conflict and preserved observed revision.' },
    );
    await submit(root, 'Read, attempt stale patch, then remove with preserved revision.');
    const conflictTool = runtime.threads
      .get(thread.id)
      .messages.filter((message) => message.tool?.name === 'apply_patch')
      .at(-1);
    expect(conflictTool?.tool?.status).toBe('failed');
    expect(JSON.parse(conflictTool!.content)).toMatchObject({
      error: expect.stringContaining('Stale revision'),
    });
    expect(removeSpy).toHaveBeenCalledWith('ws-one', 'src/app.ts', currentRevision);
    expect(transcript(root)).toContain(
      'Handled stale patch conflict and preserved observed revision.',
    );
    expectSettledControls(root);
  });

  it('never overwrites concurrent external edits racing between apply_patch or write_file and formatAfterFileEdit', async () => {
    const { root, runtime } = await renderShell({
      files: {
        'ws-one:src/patch-race.ts': 'export const a = 0;\n',
        'ws-one:src/write-race.ts': 'export const b = 0;\n',
      },
    });
    const externalPatchBytes = 'export const externalPatchWinner = 999;\n';
    const externalWriteBytes = 'export const externalWriteWinner = 888;\n';

    jest
      .spyOn(mockNative.native, 'applyWorkspacePatch')
      .mockImplementationOnce(async (workspaceId) => {
        const unformatted = 'export const a=1';
        const patchRev = sha256(unformatted);
        // Simulate an external edit landing right after native patch completes, before formatting reads.
        mockNative.files.set(`${workspaceId}:src/patch-race.ts`, externalPatchBytes);
        return { files: [{ path: 'src/patch-race.ts', revision: patchRev }] };
      });

    const originalWrite = mockNative.native.writeWorkspaceFile;
    jest
      .spyOn(mockNative.native, 'writeWorkspaceFile')
      .mockImplementation(async (workspaceId, path, content, expectedRevision) => {
        const revision = await originalWrite(workspaceId, path, content, expectedRevision);
        if (path === 'src/write-race.ts' && content === 'export const b=1') {
          // Simulate an external edit landing right after write_file before formatAfterFileEdit reads.
          mockNative.files.set(`${workspaceId}:src/write-race.ts`, externalWriteBytes);
        }
        return revision;
      });

    mockLlama.reply(
      { toolCalls: [{ name: 'read_file', arguments: { path: 'src/patch-race.ts' } }] },
      {
        toolCalls: [
          {
            name: 'apply_patch',
            arguments: {
              patch:
                '*** Begin Patch\n*** Update File: src/patch-race.ts\n@@ -1 +1 @@\n-export const a = 0;\n+export const a=1\n*** End Patch',
            },
          },
        ],
      },
      { toolCalls: [{ name: 'read_file', arguments: { path: 'src/write-race.ts' } }] },
      {
        toolCalls: [
          {
            name: 'write_file',
            arguments: { path: 'src/write-race.ts', content: 'export const b=1' },
          },
        ],
      },
      { content: 'Preserved external edits during formatting races.' },
    );
    await submit(root, 'Edit both files while external edits race formatting.');

    expect(mockNative.files.get('ws-one:src/patch-race.ts')).toBe(externalPatchBytes);
    expect(mockNative.files.get('ws-one:src/write-race.ts')).toBe(externalWriteBytes);
    const thread = runtime.threads.list()[0]!;
    const patchResult = JSON.parse(
      thread.messages.find((message) => message.tool?.name === 'apply_patch')!.content,
    ) as { files: { path: string; formatting: { status: string; code: string } }[] };
    expect(patchResult.files[0]).toMatchObject({
      path: 'src/patch-race.ts',
      formatting: { status: 'failed', code: 'FILE_REVISION_CONFLICT' },
    });
    const writeResult = JSON.parse(
      thread.messages.find((message) => message.tool?.name === 'write_file')!.content,
    ) as { path: string; formatting: { status: string; code: string } };
    expect(writeResult).toMatchObject({
      path: 'src/write-race.ts',
      formatting: { status: 'failed', code: 'FILE_REVISION_CONFLICT' },
    });
    expectSettledControls(root);
  });

  it('fences late post-patch formatting writes when Stop is pressed during an apply_patch round', async () => {
    const { root, runtime } = await renderShell({
      files: { 'ws-one:src/stop-patch.ts': 'export const a = 1;\n' },
    });
    const formatReadGate = gate();
    let patchApplied = false;
    const unformatted = 'export const a=2';

    jest
      .spyOn(mockNative.native, 'applyWorkspacePatch')
      .mockImplementationOnce(async (workspaceId) => {
        patchApplied = true;
        mockNative.files.set(`${workspaceId}:src/stop-patch.ts`, unformatted);
        return { files: [{ path: 'src/stop-patch.ts', revision: sha256(unformatted) }] };
      });

    const originalRead = mockNative.native.readWorkspaceFile;
    jest
      .spyOn(mockNative.native, 'readWorkspaceFile')
      .mockImplementation(async (workspaceId, path, offset, limit) => {
        if (patchApplied && path === 'src/stop-patch.ts') {
          formatReadGate.enter();
          await formatReadGate.pending;
        }
        return originalRead(workspaceId, path, offset, limit);
      });
    const writeSpy = jest.spyOn(mockNative.native, 'writeWorkspaceFile');

    mockLlama.reply(
      { toolCalls: [{ name: 'read_file', arguments: { path: 'src/stop-patch.ts' } }] },
      {
        toolCalls: [
          {
            name: 'apply_patch',
            arguments: {
              patch:
                '*** Begin Patch\n*** Update File: src/stop-patch.ts\n@@ -1 +1 @@\n-export const a = 1;\n+export const a=2\n*** End Patch',
            },
          },
        ],
      },
    );

    await submit(root, 'Patch src/stop-patch.ts.');
    await formatReadGate.entered;
    await settle();
    expect(labeled(root, 'Stop agent')).toBeDefined();

    // Press Stop while formatAfterFileEdit is paused, then release the paused native read.
    await act(async () => {
      (labeled(root, 'Stop agent')!.props['onPress'] as () => void)();
      await flush();
    });
    await settle();
    await drive(() => formatReadGate.release());
    await settle();

    expect(mockLlama.executions).toHaveLength(2);
    expect(writeSpy).not.toHaveBeenCalled();
    expect(mockNative.files.get('ws-one:src/stop-patch.ts')).toBe(unformatted);
    const thread = runtime.threads.list()[0]!;
    expect(thread.status).toBe('interrupted');
    expectSettledControls(root);

    // Composer remains usable after stopping mid-patch formatting.
    mockLlama.reply({ content: 'Ready after stop.' });
    await submit(root, 'Follow up after stop.');
    expect(transcript(root)).toContain('Ready after stop.');
    expectSettledControls(root);
  });

  it('enforces nested AGENTS.md fencing before format_file and runs code intelligence tools with clean rows live and on reopen', async () => {
    const unformattedMath = 'export function add(a:number,b:number){return a+b}';
    const mainSource = 'import { add } from "./math";\nexport const total = add("bad", 2);\n';
    const { root, runtime, store } = await renderShell({
      files: {
        'ws-one:AGENTS.md': 'ROOT RULE: stay minimal.',
        'ws-one:src/AGENTS.md': 'SRC RULE: keep math helpers pure.',
        'ws-one:src/math.ts': unformattedMath,
        'ws-one:src/main.ts': mainSource,
      },
    });
    const generateSpy = jest.spyOn(runtime.models, 'generate');

    mockLlama.reply(
      // Round 1: format_file before src/AGENTS.md is in scope -> fenced with "Not run".
      { toolCalls: [{ name: 'format_file', arguments: { path: 'src/math.ts' } }] },
      // Round 2: src/AGENTS.md is now supplied -> format_file succeeds.
      { toolCalls: [{ name: 'format_file', arguments: { path: 'src/math.ts' } }] },
      // Round 3-6: full code intelligence suite.
      { toolCalls: [{ name: 'code_symbols', arguments: { path: 'src/math.ts' } }] },
      {
        toolCalls: [
          { name: 'code_definitions', arguments: { path: 'src/main.ts', line: 2, column: 22 } },
        ],
      },
      {
        toolCalls: [
          { name: 'code_references', arguments: { path: 'src/math.ts', line: 1, column: 18 } },
        ],
      },
      { toolCalls: [{ name: 'code_diagnostics', arguments: { path: 'src/main.ts' } }] },
      { content: 'Formatted src/math.ts and diagnosed src/main.ts.' },
    );

    await submit(root, 'Format src/math.ts and inspect src/main.ts.');
    await settleUntil(() => runtime.loop.snapshot().phase === 'idle');

    const thread = runtime.threads.list()[0]!;
    expect(thread.status).toBe('complete');

    // Verify nested AGENTS.md fencing: round 0 lacks src/AGENTS.md, round 1 includes it.
    const round0System = generateSpy.mock.calls[0]?.[0][0]?.content ?? '';
    const round1System = generateSpy.mock.calls[1]?.[0][0]?.content ?? '';
    expect(round0System).toContain('ROOT RULE: stay minimal.');
    expect(round0System).not.toContain('SRC RULE: keep math helpers pure.');
    expect(round1System).toContain('SRC RULE: keep math helpers pure.');

    const tools = thread.messages.filter((message) => message.tool);
    expect(tools[0]).toMatchObject({
      tool: { name: 'format_file', status: 'failed' },
      content: expect.stringContaining('Not run'),
    });
    expect(tools[1]).toMatchObject({ tool: { name: 'format_file', status: 'completed' } });
    expect(JSON.parse(tools[1]!.content)).toMatchObject({ path: 'src/math.ts', changed: true });
    expect(mockNative.files.get('ws-one:src/math.ts')).toBe(
      'export function add(a: number, b: number) {\n  return a + b;\n}\n',
    );

    expect(JSON.parse(tools[2]!.content)).toMatchObject({
      results: expect.arrayContaining([expect.objectContaining({ name: 'add', kind: 'function' })]),
    });
    expect(JSON.parse(tools[3]!.content)).toMatchObject({
      results: [expect.objectContaining({ path: 'src/math.ts', line: 1 })],
    });
    expect(JSON.parse(tools[4]!.content)).toMatchObject({
      results: expect.arrayContaining([
        expect.objectContaining({ path: 'src/math.ts' }),
        expect.objectContaining({ path: 'src/main.ts' }),
      ]),
    });
    expect(JSON.parse(tools[5]!.content)).toMatchObject({
      results: [expect.objectContaining({ path: 'src/main.ts', line: 2, code: 2345 })],
    });

    // Every code intelligence and format tool row must render with a clean human-readable title
    // (never raw snake_case identifiers like `format_file` or `code_diagnostics`) and proper kind,
    // both live and after reopening the chat.
    const expectCleanCodeRows = () => {
      const invocations = toolInvocations(root);
      const byCallId = new Map(invocations.map((entry) => [entry.id, entry]));
      const expectedKinds: Record<string, string> = {
        format_file: 'edit',
        code_symbols: 'read',
        code_definitions: 'read',
        code_references: 'read',
        code_diagnostics: 'read',
      };
      const expectedPaths = [
        'src/math.ts',
        'src/math.ts',
        'src/math.ts',
        'src/main.ts',
        'src/math.ts',
        'src/main.ts',
      ];
      for (const [index, message] of tools.entries()) {
        const call = byCallId.get(message.tool!.callId);
        expect(call).toBeDefined();
        expect(call?.kind).toBe(expectedKinds[message.tool!.name]);
        expect(call?.title).not.toMatch(/_/u);
        expect(call?.title).toContain(expectedPaths[index]!);
        expect(resolveToolInvocationHeader(call!, false).label).not.toMatch(/_/u);
      }
      expect(timeline(root).filter((row) => /^tool untyped|^tool \w+: \{/u.test(row))).toEqual([]);
    };
    expectCleanCodeRows();
    expectSettledControls(root);

    await reopenChat(store, thread.id);
    expectCleanCodeRows();
    expectSettledControls(root);
  }, 20_000);

  it('surfaces format_file parse and unsupported-file errors cleanly without hiding a successful write_file', async () => {
    const brokenTs = 'export const broken: = ;\n';
    const pythonFile = 'x=1\n';
    const { root, runtime } = await renderShell({
      files: {
        'ws-one:src/broken.ts': brokenTs,
        'ws-one:src/notes.py': pythonFile,
      },
    });

    mockLlama.reply(
      { toolCalls: [{ name: 'format_file', arguments: { path: 'src/broken.ts' } }] },
      { toolCalls: [{ name: 'format_file', arguments: { path: 'src/notes.py' } }] },
      {
        toolCalls: [
          {
            name: 'write_file',
            arguments: { path: 'src/draft.ts', content: 'export const draft = ;' },
          },
        ],
      },
      { content: 'Surfaced formatting errors while preserving the saved draft.' },
    );
    await submit(root, 'Format broken.ts and notes.py, then save draft.ts.');
    await settleUntil(() => runtime.loop.snapshot().phase === 'idle');

    const thread = runtime.threads.list()[0]!;
    expect(thread.status).toBe('complete');
    const tools = thread.messages.filter((message) => message.tool);

    expect(tools[0]).toMatchObject({
      tool: { name: 'format_file', status: 'failed' },
      content: expect.stringContaining('src/broken.ts:1:'),
    });
    expect(mockNative.files.get('ws-one:src/broken.ts')).toBe(brokenTs);

    expect(tools[1]).toMatchObject({
      tool: { name: 'format_file', status: 'failed' },
      content: expect.stringContaining('Formatting supports only'),
    });
    expect(mockNative.files.get('ws-one:src/notes.py')).toBe(pythonFile);

    // write_file still succeeds and reports the parse failure in `formatting`, never hiding the write.
    expect(tools[2]?.tool?.status).toBe('completed');
    expect(JSON.parse(tools[2]!.content)).toMatchObject({
      path: 'src/draft.ts',
      revision: sha256('export const draft = ;'),
      formatting: { status: 'failed', code: 'CODE_FORMAT_PARSE' },
    });
    expect(mockNative.files.get('ws-one:src/draft.ts')).toBe('export const draft = ;');
    expectSettledControls(root);
  });

  it('fences late writes and settles controls when Stop is pressed during format_file or code_diagnostics', async () => {
    const unformatted = 'export const slow=1';
    const { root, runtime } = await renderShell({
      files: { 'ws-one:src/slow.ts': unformatted },
    });

    // Race 1: Stop pressed during format_file -> fences late writeWorkspaceFile.
    const formatGate = gate();
    const originalRead = mockNative.native.readWorkspaceFile;
    let holdFormatRead = true;
    jest
      .spyOn(mockNative.native, 'readWorkspaceFile')
      .mockImplementation(async (workspaceId, path, offset, limit) => {
        if (holdFormatRead && path === 'src/slow.ts') {
          holdFormatRead = false;
          formatGate.enter();
          await formatGate.pending;
        }
        return originalRead(workspaceId, path, offset, limit);
      });
    const writeSpy = jest.spyOn(mockNative.native, 'writeWorkspaceFile');

    mockLlama.reply({ toolCalls: [{ name: 'format_file', arguments: { path: 'src/slow.ts' } }] });
    await submit(root, 'Format src/slow.ts.');
    await formatGate.entered;
    await settle();
    expect(labeled(root, 'Stop agent')).toBeDefined();

    await act(async () => {
      (labeled(root, 'Stop agent')!.props['onPress'] as () => void)();
      await flush();
    });
    await settle();
    await drive(() => formatGate.release());
    await settle();

    expect(writeSpy).not.toHaveBeenCalled();
    expect(mockNative.files.get('ws-one:src/slow.ts')).toBe(unformatted);
    const thread = runtime.threads.list()[0]!;
    expect(thread.status).toBe('interrupted');
    expectSettledControls(root);

    // Race 2: Stop pressed during code_diagnostics snapshot scan -> settles cleanly and composer recovers.
    const diagGate = gate();
    const originalList = mockNative.native.listWorkspaceFiles;
    let holdDiagList = true;
    jest
      .spyOn(mockNative.native, 'listWorkspaceFiles')
      .mockImplementation(async (workspaceId, path, limit) => {
        if (holdDiagList) {
          holdDiagList = false;
          diagGate.enter();
          await diagGate.pending;
        }
        return originalList(workspaceId, path, limit);
      });

    mockLlama.reply({
      toolCalls: [{ name: 'code_diagnostics', arguments: { path: 'src/slow.ts' } }],
    });
    await submit(root, 'Check diagnostics on src/slow.ts.');
    await diagGate.entered;
    await settle();
    expect(labeled(root, 'Stop agent')).toBeDefined();

    await act(async () => {
      (labeled(root, 'Stop agent')!.props['onPress'] as () => void)();
      await flush();
    });
    await settle();
    await drive(() => diagGate.release());
    await settle();

    expect(runtime.threads.get(thread.id).status).toBe('interrupted');
    expectSettledControls(root);

    mockLlama.reply({ content: 'Recovered after diagnostics stop.' });
    await submit(root, 'Confirm recovery.');
    expect(transcript(root)).toContain('Recovered after diagnostics stop.');
    expectSettledControls(root);
  }, 15_000);
});
