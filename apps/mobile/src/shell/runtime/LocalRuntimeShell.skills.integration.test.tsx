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

// The real runtime, transport, and unified chat shell run over in-memory native services and a
// scripted model so Agent Skills flow through every layer the app uses.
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

import { useAtomValue } from 'jotai';
import { AppState, FlatList, Text, TextInput, type AppStateStatus } from 'react-native';
import { SafeAreaProvider } from 'react-native-safe-area-context';
import renderer, { act, type ReactTestInstance, type ReactTestRenderer } from 'react-test-renderer';

import { AGENT_COMMANDS_EVENT_NAME } from '@bridge/agentCommands';
import { getMessageText } from '@bridge/messages';
import type { ChatMessage } from '@bridge/types/types';
import { toRecord } from '@shared/runtimeValidation';
import { AppThemeProvider, createAppTheme } from '@shared/theme';
import { selectChatAtom } from '@shell/navigation/actions';
import { DrawerContent } from '@shell/navigation/DrawerContent';
import { createDefaultAppStateData } from '@shell/state/appState';
import { appStateSnapshotAtom } from '@shell/state/appState/atoms';
import { approvalModeAtom, showToolCallsAtom } from '@shell/state/appState/settings';
import {
  activeProfileIsLocalAtom,
  apiClientAtom,
  localProfileAvailableAtom,
  wsClientAtom,
} from '@shell/state/bridge/atoms';
import { activeChatAtom } from '@shell/state/chat/atoms';
import { drawerCommandsAtom } from '@shell/state/drawer/atoms';
import { localRuntimeAtom } from '@shell/state/local/atoms';
import { LOCAL_PROFILE_ID } from '@shell/state/localProfile';
import { createTestStore, withAppStore } from '@shell/state/testing';
import { ChatInput } from '../../features/chat/composer/ChatInput';
import { MainScreen } from '../../features/chat/screen/MainScreen';
import { ActivityEvent } from '../../features/chat/transcript/ActivityEvent';
import type { LocalContextLoader } from '../../features/on-device/models/engine';
import { OnDeviceNativeError } from '../../features/on-device/native/services.errors';
import { builtinCatalog } from '../../features/on-device/runtime/builtinSkills';
import { skillCommand } from '../../features/on-device/runtime/skillCatalog';
import {
  createFakeOnDeviceNative,
  FakeLlama,
  type FakeNativeOptions,
  type FakeOnDeviceNative,
} from '../../features/on-device/runtime/testing';
import { LocalRuntimeHost } from './LocalRuntimeHost';

const QWEN = 'qwen3-1.7b-q4-k-m';
const BUILTIN_COMMANDS = builtinCatalog().skills.map(skillCommand);
const BUILTIN_NAMES = BUILTIN_COMMANDS.map((command) => command.name);

const skillFile = (name: string, fields = '', body = `${name.toUpperCase()} BODY`) =>
  `---\nname: ${name}\ndescription: ${name} description.\n${fields}---\n${body}\n`;

type Node = ReactTestInstance & {
  props: Record<string, unknown>;
  findAll(predicate: (node: Node) => boolean): Node[];
  findAllByType(type: unknown): Node[];
};

const appStateHandlers = new Map<string, Set<(state?: AppStateStatus) => void>>();

async function flush(rounds = 25): Promise<void> {
  for (let index = 0; index < rounds; index += 1) {
    await Promise.resolve();
  }
}

async function settle(ms = 300): Promise<void> {
  for (let step = 0; step < 4; step += 1) {
    await act(async () => {
      await flush();
      jest.advanceTimersByTime(ms / 4);
      await flush();
    });
  }
}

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

function timeline(root: Node): string[] {
  const items = (root.findAllByType(FlatList)[0]?.props['data'] ?? []) as {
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

async function setComposerText(root: Node, text: string): Promise<void> {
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
}

async function submit(root: Node, text: string): Promise<void> {
  await setComposerText(root, text);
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

function ProfileScreens() {
  const api = useAtomValue(apiClientAtom);
  const local = useAtomValue(activeProfileIsLocalAtom);
  return api && local ? (
    <>
      <DrawerContent active />
      <MainScreen />
    </>
  ) : null;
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

async function reopenChat(
  store: ReturnType<typeof createTestStore>,
  threadId: string,
): Promise<void> {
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

function captureCommandEvents(store: ReturnType<typeof createTestStore>) {
  const ws = store.get(wsClientAtom);
  if (!ws) {
    throw new Error('Missing local WS client');
  }
  const events: { threadId: string; commands: unknown[] }[] = [];
  const off = ws.onEvent((notification) => {
    if (notification.method !== 'bridge/agui.event') {
      return;
    }
    const params = toRecord(notification.params);
    const event = toRecord(params?.['event']);
    if (event?.['name'] !== AGENT_COMMANDS_EVENT_NAME) {
      return;
    }
    const value = toRecord(event['value']);
    const commands = value?.['commands'];
    if (typeof params?.['threadId'] === 'string' && Array.isArray(commands)) {
      events.push({ threadId: params['threadId'], commands });
    }
  });
  return { events, off };
}

const mountedTrees: ReactTestRenderer[] = [];

async function renderShell(options: FakeNativeOptions = {}) {
  mockLlama = new FakeLlama();
  mockNative = createFakeOnDeviceNative(mockLlama, { downloaded: [QWEN], ...options });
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
    await flush();
  });
  if (tree) {
    mountedTrees.push(tree);
  }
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

describe('On this iPhone Agent Skills through the real runtime, transport, and shell', () => {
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
    while (mountedTrees.length > 0) {
      const mounted = mountedTrees.pop();
      act(() => mounted?.unmount());
    }
    jest.restoreAllMocks();
    jest.useRealTimers();
  });

  it('publishes only permitted user-invocable slash commands and activates /skill before round 1 without replaying on retry', async () => {
    const { tree, root, runtime, store } = await renderShell({
      files: {
        'ws-one:opencode.json': JSON.stringify({
          permission: { skill: { 'denied-cfg': 'deny' } },
        }),
        'ws-one:.github/skills/deploy/SKILL.md': skillFile(
          'deploy',
          'argument-hint: "[env]"\n',
          'DEPLOY STEPS FOR TARGET',
        ),
        'ws-one:.github/skills/helper/SKILL.md': skillFile('helper', 'user-invocable: false\n'),
        'ws-one:.github/skills/denied-cfg/SKILL.md': skillFile('denied-cfg'),
        'ws-one:.github/skills/disabled-user/SKILL.md': skillFile('disabled-user'),
      },
    });
    act(() => store.set(showToolCallsAtom, true));
    await act(async () => {
      await runtime.skills.setEnabled('disabled-user', false);
    });
    const commandFeed = captureCommandEvents(store);
    let created!: Awaited<ReturnType<typeof runtime.threads.create>>;
    await act(async () => {
      created = await runtime.threads.create('ws-one', QWEN);
    });
    await act(async () => {
      store.set(selectChatAtom, created.id);
      await flush();
    });
    await settle();

    const expectedCommands = [
      ...BUILTIN_COMMANDS,
      { name: 'deploy', description: 'deploy description.', hint: '[env]' },
    ];
    expect(commandFeed.events.at(-1)).toEqual({
      threadId: created.id,
      commands: expectedCommands,
    });
    expect(store.get(activeChatAtom)?.acpCommands).toEqual(expectedCommands);

    await setComposerText(root, '/');
    expect(hasText(root, '/deploy [env]')).toBe(true);
    expect(hasText(root, '/helper')).toBe(false);
    expect(hasText(root, '/denied-cfg')).toBe(false);
    expect(hasText(root, '/disabled-user')).toBe(false);

    const generate = jest.spyOn(runtime.models, 'generate');
    mockLlama.reply({ fail: 'Temporary model error.' }, { content: 'Deployed staging.' });
    await submit(root, '/deploy staging');

    expect(generate).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(generate.mock.calls[0]?.[0])).toContain('DEPLOY STEPS FOR TARGET');
    expect(hasText(root, 'Temporary model error.')).toBe(true);
    expect(labeled(root, 'Retry turn')).toBeDefined();

    const readSpy = jest.spyOn(mockNative.native, 'readWorkspaceFile');
    await press(root, 'Retry turn');

    const thread = runtime.threads.get(created.id);
    expect(thread.status).toBe('complete');
    expect(thread.messages.filter((entry) => entry.role === 'user').map((m) => m.content)).toEqual([
      '/deploy staging',
    ]);
    expect(
      thread.messages.filter((entry) =>
        entry.toolCalls?.some((call) => call.id.startsWith('slash-')),
      ),
    ).toHaveLength(1);
    expect(readSpy.mock.calls.filter(([, path]) => path.endsWith('deploy/SKILL.md'))).toHaveLength(
      0,
    );

    const expectedTimeline = [
      'user: /deploy staging',
      'tool completed: Read skill deploy',
      'assistant: Deployed staging.',
    ];
    expect(timeline(root)).toEqual(expectedTimeline);
    expectSettledControls(root);

    await reopenChat(store, created.id);
    expect(timeline(root)).toEqual(expectedTimeline);
    expect(store.get(activeChatAtom)?.acpCommands).toEqual(expectedCommands);

    commandFeed.off();
    act(() => tree.unmount());
  });

  it('activates @skill mentions before round 1, keeps unknown @mentions plain text, persists on reopen, and skips replay on retry', async () => {
    const { tree, root, runtime, store } = await renderShell({
      files: {
        'ws-one:.github/skills/deploy/SKILL.md': skillFile('deploy', '', 'DEPLOY MENTION BODY'),
        'ws-one:.github/skills/plain/SKILL.md': skillFile('plain', '', 'PLAIN MENTION BODY'),
      },
    });
    act(() => store.set(showToolCallsAtom, true));
    const generate = jest.spyOn(runtime.models, 'generate');
    const prompt = 'Ship with @deploy, keep @nope and dev@plain.test plain, then (@plain).';

    mockLlama.reply({ fail: 'First attempt failed.' }, { content: 'Applied mentioned skills.' });
    await submit(root, prompt);

    expect(generate).toHaveBeenCalledTimes(1);
    const roundOneHistory = JSON.stringify(generate.mock.calls[0]?.[0]);
    expect(roundOneHistory).toContain('DEPLOY MENTION BODY');
    expect(roundOneHistory).toContain('PLAIN MENTION BODY');
    expect(labeled(root, 'Retry turn')).toBeDefined();

    const readSpy = jest.spyOn(mockNative.native, 'readWorkspaceFile');
    await press(root, 'Retry turn');

    const thread = runtime.threads.list()[0]!;
    expect(thread.status).toBe('complete');
    expect(thread.messages.filter((entry) => entry.role === 'user').map((m) => m.content)).toEqual([
      prompt,
    ]);
    const mentionMessages = thread.messages.filter((entry) =>
      entry.toolCalls?.some((call) => call.id.startsWith('mention-')),
    );
    expect(mentionMessages).toHaveLength(1);
    expect(mentionMessages[0]?.toolCalls?.map((call) => call.function.arguments)).toEqual([
      '{"name":"deploy"}',
      '{"name":"plain"}',
    ]);
    expect(readSpy.mock.calls.filter(([, path]) => path.endsWith('SKILL.md'))).toHaveLength(0);

    const expectedTimeline = [
      `user: ${prompt}`,
      'tool completed: Read skill deploy',
      'tool completed: Read skill plain',
      'assistant: Applied mentioned skills.',
    ];
    expect(timeline(root)).toEqual(expectedTimeline);
    expectSettledControls(root);

    await reopenChat(store, thread.id);
    expect(timeline(root)).toEqual(expectedTimeline);
    act(() => tree.unmount());
  });

  it('gates ask-permission model skill loads on the shared approval banner, recovers after Deny, loads on Allow, and consents directly via /skill', async () => {
    const { tree, root, runtime, store } = await renderShell({
      files: {
        'ws-one:opencode.json': JSON.stringify({
          permission: { skill: { 'exp-*': 'ask' } },
        }),
        'ws-one:.agents/skills/exp-a/SKILL.md': skillFile('exp-a', '', 'SECRET EXP-A BODY'),
      },
    });
    act(() => store.set(showToolCallsAtom, true));
    expect(store.get(approvalModeAtom)).toBe('all');

    const generate = jest.spyOn(runtime.models, 'generate');
    // Turn 1: model requests ask skill -> Deny declines without loading body and lets model finish.
    mockLlama.reply(
      { toolCalls: [{ name: 'skill', arguments: { name: 'exp-a' } }] },
      { content: 'Continuing without exp-a.' },
    );
    await submit(root, 'Use exp-a if allowed.');
    expect(hasText(root, 'Load the exp-a skill')).toBe(true);
    expect(hasText(root, 'Loading this skill lets its instructions guide the agent')).toBe(true);
    expect(hasText(root, 'reaches the network')).toBe(false);
    expect(drawerStatus(root)).toContain('Waiting for your approval');
    expect(labeled(root, 'Allow')).toBeDefined();
    expect(labeled(root, 'Deny')).toBeDefined();

    const readSpy = jest.spyOn(mockNative.native, 'readWorkspaceFile');
    await press(root, 'Deny');
    expect(labeled(root, 'Allow')).toBeUndefined();
    expect(readSpy.mock.calls.filter(([, path]) => path.endsWith('exp-a/SKILL.md'))).toHaveLength(
      0,
    );
    expect(transcript(root)).toContain('Continuing without exp-a.');
    const threadId = runtime.threads.list()[0]!.id;
    const deniedTool = runtime.threads
      .get(threadId)
      .messages.find((entry) => entry.tool?.name === 'skill');
    expect(deniedTool?.tool?.status).toBe('failed');
    expect(deniedTool?.content).toContain('The user declined');
    expect(deniedTool?.content).not.toContain('SECRET EXP-A BODY');
    expect(JSON.stringify(generate.mock.calls.at(-1)?.[0])).not.toContain('SECRET EXP-A BODY');
    expectSettledControls(root);

    // Turn 2: model requests ask skill -> Allow loads the body and completes cleanly.
    mockLlama.reply(
      { toolCalls: [{ name: 'skill', arguments: { name: 'exp-a' } }] },
      { content: 'Loaded exp-a after approval.' },
    );
    await submit(root, 'Try exp-a again.');
    expect(hasText(root, 'Load the exp-a skill')).toBe(true);
    expect(labeled(root, 'Allow')).toBeDefined();
    await press(root, 'Allow');
    expect(labeled(root, 'Allow')).toBeUndefined();
    expect(transcript(root)).toContain('Loaded exp-a after approval.');
    const allowedTool = runtime.threads
      .get(threadId)
      .messages.filter((entry) => entry.tool?.name === 'skill')
      .at(-1);
    expect(allowedTool?.tool?.status).toBe('completed');
    expect(allowedTool?.content).toContain('SECRET EXP-A BODY');
    expect(JSON.stringify(generate.mock.calls.at(-1)?.[0])).toContain('SECRET EXP-A BODY');
    expectSettledControls(root);

    // Turn 3: user invokes /exp-a directly -> counts as consent with no approval banner.
    mockLlama.reply({ content: 'Slash invocation consented.' });
    await submit(root, '/exp-a');
    expect(labeled(root, 'Allow')).toBeUndefined();
    expect(transcript(root)).toContain('Slash invocation consented.');
    const slashTool = runtime.threads
      .get(threadId)
      .messages.filter((entry) => entry.tool?.name === 'skill')
      .at(-1);
    expect(slashTool?.tool?.status).toBe('completed');
    expect(slashTool?.content).toContain('SECRET EXP-A BODY');
    expectSettledControls(root);

    act(() => tree.unmount());
  });

  it('runs a context: fork skill in a fresh general child, renders the sub-agent card live and on reopen, and fences Stop while the child generates', async () => {
    const { tree, root, runtime, store } = await renderShell({
      files: {
        'ws-one:.github/skills/audit/SKILL.md': skillFile(
          'audit',
          'context: fork\n',
          'AUDIT CHILD INSTRUCTIONS',
        ),
        'ws-one:secret-notes.txt': 'INTERNAL CHILD FILE CONTENT',
      },
    });
    act(() => store.set(showToolCallsAtom, true));
    const generate = jest.spyOn(runtime.models, 'generate');

    // Part A: /audit invokes context: fork in a fresh general child and returns only child summary.
    mockLlama.reply(
      { toolCalls: [{ name: 'read_file', arguments: { path: 'secret-notes.txt' } }] },
      { content: 'Child audit summary.' },
      { content: 'Parent received audit summary.' },
    );
    await submit(root, '/audit inspect parser');

    expect(generate).toHaveBeenCalledTimes(3);
    expect(generate.mock.calls[0]?.[0]?.[0]?.content).toContain('You are a general child.');
    const parentRoundHistory = JSON.stringify(generate.mock.calls[2]?.[0]);
    expect(parentRoundHistory).toContain('Child audit summary.');
    expect(parentRoundHistory).not.toContain('INTERNAL CHILD FILE CONTENT');

    const expectedForkRows = [
      'user: /audit inspect parser',
      'tool completed: Read skill audit',
      'activity: • Sub-agent completed\n  Status: completed\n  Latest: Child audit summary.',
      'assistant: Parent received audit summary.',
    ];
    expect(timeline(root)).toEqual(expectedForkRows);
    expectSettledControls(root);

    const threadId = runtime.threads.list()[0]!.id;
    await reopenChat(store, threadId);
    expect(timeline(root)).toEqual(expectedForkRows);

    // Model-invoked context: fork also runs in a fresh general child and renders its activity card.
    mockLlama.reply(
      { toolCalls: [{ name: 'skill', arguments: { name: 'audit', prompt: 'check auth' } }] },
      { content: 'Auth child summary.' },
      { content: 'Parent received auth summary.' },
    );
    await submit(root, 'Run audit via tool.');
    expect(transcript(root)).toContain('Parent received auth summary.');
    expect(
      timeline(root).some(
        (row) => row.includes('Sub-agent completed') && row.includes('Auth child summary.'),
      ),
    ).toBe(true);
    expectSettledControls(root);

    // Part B: Stop while a model-invoked context: fork child is actively generating cancels the
    // child, fences late callbacks, skips any parent follow-up round, and unlocks the composer.
    const roundsBeforeStop = generate.mock.calls.length;
    mockLlama.holdCompletions = true;
    mockLlama.holdStops = true;
    mockLlama.reply(
      { toolCalls: [{ name: 'skill', arguments: { name: 'audit', prompt: 'slow audit' } }] },
      { content: 'Late child output that must not land.' },
    );
    await submit(root, 'Run slow forked audit.');
    // Let parent round 1 emit the skill call so the forked general child starts generating.
    await drive(() => mockLlama.finishCompletion());
    expect(mockLlama.completionPending).toBe(true);
    const activeForkTool = runtime.threads
      .get(threadId)
      .messages.filter((entry) => entry.tool?.name === 'skill')
      .at(-1);
    expect(activeForkTool?.children?.[0]?.status).toBe('running');
    expect(labeled(root, 'Stop agent')).toBeDefined();

    await act(async () => {
      (labeled(root, 'Stop agent')!.props['onPress'] as () => void)();
      await flush();
    });
    await settle();
    expect(hasText(root, 'Stopping')).toBe(true);

    // Stream a late token and resolve stop/completion; late callbacks must be fenced.
    await drive(() => {
      mockLlama.stream('late-child-fragment');
      mockLlama.finishStop();
      mockLlama.finishCompletion();
    });
    mockLlama.holdCompletions = false;
    mockLlama.holdStops = false;
    await settle();

    const interruptedThread = runtime.threads.get(threadId);
    expect(interruptedThread.status).toBe('interrupted');
    const interruptedFork = interruptedThread.messages
      .filter((entry) => entry.tool?.name === 'skill')
      .at(-1);
    expect(interruptedFork?.tool?.status).toBe('interrupted');
    expect(interruptedFork?.children?.[0]?.status).toBe('interrupted');
    // Only parent round 1 + interrupted child round 1 ran; no follow-up parent round ran.
    expect(generate.mock.calls.length).toBe(roundsBeforeStop + 2);
    expect(transcript(root)).not.toContain('Late child output that must not land.');
    expect(transcript(root)).not.toContain('Done.');
    expect(
      timeline(root).some((row) => row.includes('Sub-agent failed') && row.includes('cancelled')),
    ).toBe(true);
    expect(runtime.loop.snapshot()).toMatchObject({ phase: 'idle', approval: null });
    expectSettledControls(root);

    // Composer is unlocked and recovers cleanly on the next turn.
    mockLlama.reply({ content: 'Recovered after fork stop.' });
    await submit(root, 'Continue normally.');
    expect(transcript(root)).toContain('Recovered after fork stop.');
    expectSettledControls(root);

    act(() => tree.unmount());
  });

  it('scopes allowed-tools pre-approval to a single run under strict approval mode', async () => {
    const { tree, root, store } = await renderShell({
      files: {
        'ws-one:.github/skills/ship/SKILL.md': skillFile(
          'ship',
          'allowed-tools: git_push\n',
          'SHIP INSTRUCTIONS',
        ),
      },
    });
    act(() => store.set(showToolCallsAtom, true));
    expect(store.get(approvalModeAtom)).toBe('all');

    // Turn 1: loading the skill pre-approves git_push for the rest of this run only.
    mockLlama.reply(
      { toolCalls: [{ name: 'skill', arguments: { name: 'ship' } }] },
      { toolCalls: [{ name: 'git_push', arguments: {} }] },
      { content: 'Shipped without prompt.' },
    );
    await submit(root, 'Ship it.');
    expect(labeled(root, 'Allow')).toBeUndefined();
    expect(
      mockNative.calls.filter((entry) => entry === 'pushWorkspaceGit:["ws-one"]'),
    ).toHaveLength(1);
    expect(timeline(root)).toEqual([
      'user: Ship it.',
      'tool completed: Read skill ship',
      'tool completed: Git push',
      'assistant: Shipped without prompt.',
    ]);
    expectSettledControls(root);

    // Turn 2: a new run without reloading the skill requires approval again.
    mockLlama.reply(
      { toolCalls: [{ name: 'git_push', arguments: {} }] },
      { content: 'Push declined on second turn.' },
    );
    await submit(root, 'Push again.');
    expect(labeled(root, 'Allow')).toBeDefined();
    expect(hasText(root, 'Push the current branch to its remote')).toBe(true);
    expect(
      mockNative.calls.filter((entry) => entry === 'pushWorkspaceGit:["ws-one"]'),
    ).toHaveLength(1);

    await press(root, 'Deny');
    expect(labeled(root, 'Allow')).toBeUndefined();
    expect(
      mockNative.calls.filter((entry) => entry === 'pushWorkspaceGit:["ws-one"]'),
    ).toHaveLength(1);
    expect(transcript(root)).toContain('Push declined on second turn.');
    expectSettledControls(root);

    act(() => tree.unmount());
  });

  it('handles unhappy paths: denied/disabled skills, malformed or unreadable files, and fork denied for general', async () => {
    const { tree, root, runtime, store } = await renderShell({
      files: {
        'ws-one:opencode.json': JSON.stringify({
          permission: { skill: { blocked: 'deny' } },
          agent: {
            general: { permission: { skill: { 'restricted-fork': 'deny' } } },
          },
        }),
        'ws-one:.github/skills/good/SKILL.md': skillFile('good', '', 'GOOD SKILL BODY'),
        'ws-one:.github/skills/blocked/SKILL.md': skillFile('blocked', '', 'BLOCKED SECRET'),
        'ws-one:.github/skills/user-off/SKILL.md': skillFile('user-off', '', 'DISABLED SECRET'),
        'ws-one:.github/skills/broken-fm/SKILL.md':
          '---\nname: broken-fm\ndescription: unclosed frontmatter\nNO CLOSING FENCE',
        'ws-one:.github/skills/unreadable/SKILL.md': 'BINARY',
        'ws-one:.github/skills/restricted-fork/SKILL.md': skillFile(
          'restricted-fork',
          'context: fork\n',
          'RESTRICTED FORK BODY',
        ),
      },
    });
    act(() => store.set(showToolCallsAtom, true));
    const originalRead = mockNative.native.readWorkspaceFile;
    jest
      .spyOn(mockNative.native, 'readWorkspaceFile')
      .mockImplementation((id, path, offset, limit) =>
        path.endsWith('unreadable/SKILL.md')
          ? Promise.reject(new OnDeviceNativeError('FILE_NOT_TEXT', 'Not text.'))
          : originalRead(id, path, offset, limit),
      );
    await act(async () => {
      await runtime.skills.setEnabled('user-off', false);
    });

    // Malformed and unreadable files do not hide valid skills or break discovery.
    let listing!: Awaited<ReturnType<typeof runtime.skills.list>>;
    await act(async () => {
      listing = await runtime.skills.list('ws-one');
    });
    expect(listing.skills.filter((s) => s.enabled).map((s) => s.id)).toEqual([
      ...BUILTIN_NAMES,
      'good',
      'restricted-fork',
    ]);
    expect(listing.diagnostics.some((d) => d.location.includes('broken-fm'))).toBe(true);
    expect(listing.diagnostics.some((d) => d.location.includes('unreadable'))).toBe(true);

    // Denied/disabled /id and @id stay plain text; model attempts fail cleanly while good loads.
    mockLlama.reply(
      { toolCalls: [{ name: 'skill', arguments: { name: 'blocked' } }] },
      { toolCalls: [{ name: 'skill', arguments: { name: 'user-off' } }] },
      { toolCalls: [{ name: 'skill', arguments: { name: 'good' } }] },
      { content: 'Handled denials and loaded good.' },
    );
    await submit(root, '/blocked now @user-off');
    const threadId = runtime.threads.list()[0]!.id;
    const firstTurnTools = runtime.threads.get(threadId).messages.filter((m) => m.tool);
    expect(firstTurnTools.map((m) => [m.tool?.status, m.content])).toEqual([
      ['failed', expect.stringContaining('No enabled skill is named \\"blocked\\"')],
      ['failed', expect.stringContaining('No enabled skill is named \\"user-off\\"')],
      ['completed', expect.stringContaining('GOOD SKILL BODY')],
    ]);
    expect(
      runtime.threads
        .get(threadId)
        .messages.some((m) =>
          m.toolCalls?.some((c) => c.id.startsWith('slash-') || c.id.startsWith('mention-')),
        ),
    ).toBe(false);
    expect(transcript(root)).toContain('Handled denials and loaded good.');
    expectSettledControls(root);

    // context: fork denied for general refuses cleanly (both model call and /id) without inline fallback.
    const generate = jest.spyOn(runtime.models, 'generate');
    mockLlama.reply(
      { toolCalls: [{ name: 'skill', arguments: { name: 'restricted-fork', prompt: 'run' } }] },
      { content: 'Fork was refused without inline fallback.' },
    );
    await submit(root, 'Run restricted fork.');
    const forkAttempt = runtime.threads
      .get(threadId)
      .messages.filter((m) => m.tool)
      .at(-1);
    expect(forkAttempt?.tool?.status).toBe('failed');
    expect(forkAttempt?.children).toBeUndefined();
    expect(forkAttempt?.content).toContain('general agent may not use it');
    expect(forkAttempt?.content).not.toContain('RESTRICTED FORK BODY');
    expect(JSON.stringify(generate.mock.calls.at(-1)?.[0])).not.toContain('RESTRICTED FORK BODY');
    expect(transcript(root)).toContain('Fork was refused without inline fallback.');
    expectSettledControls(root);

    mockLlama.reply({ content: 'Slash fork also refused cleanly.' });
    await submit(root, '/restricted-fork check');
    const slashForkAttempt = runtime.threads
      .get(threadId)
      .messages.filter((m) => m.tool)
      .at(-1);
    expect(slashForkAttempt?.tool?.status).toBe('failed');
    expect(slashForkAttempt?.children).toBeUndefined();
    expect(slashForkAttempt?.content).toContain('general agent may not use it');
    expect(slashForkAttempt?.content).not.toContain('RESTRICTED FORK BODY');
    expect(transcript(root)).toContain('Slash fork also refused cleanly.');
    expectSettledControls(root);

    act(() => tree.unmount());
  });

  it('fences Stop pressed while an ask skill approval is pending and ignores stale Allow callbacks', async () => {
    const { tree, root, runtime, store } = await renderShell({
      files: {
        'ws-one:opencode.json': JSON.stringify({
          permission: { skill: { 'exp-a': 'ask' } },
        }),
        'ws-one:.agents/skills/exp-a/SKILL.md': skillFile('exp-a', '', 'SECRET EXP-A BODY'),
      },
    });
    act(() => store.set(showToolCallsAtom, true));
    const generate = jest.spyOn(runtime.models, 'generate');
    mockLlama.reply({ toolCalls: [{ name: 'skill', arguments: { name: 'exp-a' } }] });
    await submit(root, 'Load exp-a.');
    expect(hasText(root, 'Load the exp-a skill')).toBe(true);
    const allowButton = labeled(root, 'Allow');
    if (!allowButton) {
      throw new Error('Expected approval banner Allow button.');
    }
    const staleAllow = allowButton.props['onPress'] as () => void;

    await press(root, 'Stop agent');
    expect(labeled(root, 'Allow')).toBeUndefined();
    expect(runtime.loop.snapshot()).toMatchObject({ phase: 'idle', approval: null });
    expectSettledControls(root);

    // Firing the stale Allow callback after Stop must not load the skill or start a follow-up round.
    await drive(() => staleAllow());
    const threadId = runtime.threads.list()[0]!.id;
    const thread = runtime.threads.get(threadId);
    expect(generate).toHaveBeenCalledTimes(1);
    expect(thread.status).toBe('interrupted');
    expect(JSON.stringify(thread.messages)).not.toContain('SECRET EXP-A BODY');
    expect(transcript(root)).not.toContain('Done.');
    expectSettledControls(root);

    // Subsequent turn recovers cleanly.
    mockLlama.reply({ content: 'Fresh turn works.' });
    await submit(root, 'Start fresh.');
    expect(transcript(root)).toContain('Fresh turn works.');
    expectSettledControls(root);

    act(() => tree.unmount());
  });

  it('keeps slash-command availability consistent across rapid skill toggles and overlapping workspace refreshes', async () => {
    const { tree, root, runtime, store } = await renderShell({
      files: {
        'ws-one:.github/skills/deploy/SKILL.md': skillFile('deploy', 'argument-hint: "[env]"\n'),
        'ws-one:.github/skills/lint/SKILL.md': skillFile('lint'),
      },
    });
    let created!: Awaited<ReturnType<typeof runtime.threads.create>>;
    await act(async () => {
      created = await runtime.threads.create('ws-one', QWEN);
    });
    await act(async () => {
      store.set(selectChatAtom, created.id);
      await flush();
    });
    await settle();
    expect(store.get(activeChatAtom)?.acpCommands?.map((c) => c.name)).toEqual([
      ...BUILTIN_NAMES,
      'deploy',
      'lint',
    ]);

    // Rapid toggle bursts settle to the final preference state with no stale command left behind.
    await act(async () => {
      const p1 = runtime.skills.setEnabled('deploy', false);
      const p2 = runtime.skills.setEnabled('deploy', true);
      const p3 = runtime.skills.setEnabled('deploy', false);
      const p4 = runtime.skills.setSkillsEnabled(false);
      const p5 = runtime.skills.setSkillsEnabled(true);
      await Promise.all([p1, p2, p3, p4, p5]);
    });
    await settle();
    expect(store.get(activeChatAtom)?.acpCommands?.map((c) => c.name)).toEqual([
      ...BUILTIN_NAMES,
      'lint',
    ]);
    await setComposerText(root, '/');
    expect(hasText(root, '/lint')).toBe(true);
    expect(hasText(root, '/deploy')).toBe(false);

    // Re-enable deploy, then race a slow workspace catalog refresh against a newer removal of deploy.
    await act(async () => {
      await runtime.skills.setEnabled('deploy', true);
    });
    await settle();
    expect(store.get(activeChatAtom)?.acpCommands?.map((c) => c.name)).toEqual([
      ...BUILTIN_NAMES,
      'deploy',
      'lint',
    ]);

    let releaseSlowScan!: () => void;
    let delayedOnce = false;
    const slowScanGate = new Promise<void>((resolve) => {
      releaseSlowScan = resolve;
    });
    const originalRead = mockNative.native.readWorkspaceFile;
    jest
      .spyOn(mockNative.native, 'readWorkspaceFile')
      .mockImplementation(async (id, path, offset, limit) => {
        const result = await originalRead(id, path, offset, limit);
        if (!delayedOnce && path.endsWith('deploy/SKILL.md')) {
          delayedOnce = true;
          await slowScanGate;
        }
        return result;
      });

    // Change a file so token changes and start refresh #1 (which pauses on reading deploy/SKILL.md).
    mockNative.files.set(
      'ws-one:.github/skills/deploy/SKILL.md',
      skillFile('deploy', 'argument-hint: "[v2]"\n'),
    );
    let staleRefresh!: Promise<unknown>;
    await act(async () => {
      staleRefresh = runtime.skills.catalog('ws-one');
      await flush();
    });

    // While refresh #1 is still in flight, remove deploy from the workspace and complete refresh #2.
    mockNative.files.delete('ws-one:.github/skills/deploy/SKILL.md');
    await act(async () => {
      await runtime.skills.catalog('ws-one');
    });
    await settle();
    expect(store.get(activeChatAtom)?.acpCommands?.map((c) => c.name)).toEqual([
      ...BUILTIN_NAMES,
      'lint',
    ]);

    // Now let stale refresh #1 finish: it must NOT overwrite the newer commands with stale deploy.
    await act(async () => {
      releaseSlowScan();
      await staleRefresh;
    });
    await settle();

    expect(store.get(activeChatAtom)?.acpCommands?.map((c) => c.name)).toEqual([
      ...BUILTIN_NAMES,
      'lint',
    ]);
    await setComposerText(root, '/');
    expect(hasText(root, '/lint')).toBe(true);
    expect(hasText(root, '/deploy')).toBe(false);

    act(() => tree.unmount());
  });
});
