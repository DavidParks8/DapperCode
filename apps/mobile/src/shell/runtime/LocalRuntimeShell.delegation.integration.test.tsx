import type * as ReactModule from 'react';
import type * as MessagesModule from '@bridge/messages';

jest.mock('expo-router', () => {
  const actual = jest.requireActual('@shared/testing/expoRouterMock');
  const React = jest.requireActual<typeof ReactModule>('react');
  return {
    ...actual,
    useFocusEffect: (effect: () => void | (() => void)) => {
      React.useEffect(() => effect(), [effect]);
    },
  };
});
jest.mock('expo-router/react-navigation', () => ({ usePreventRemove: jest.fn() }));
jest.mock('@expo/vector-icons', () => ({
  Ionicons: Object.assign(() => null, { glyphMap: {} }),
}));
jest.mock('react-native-reanimated', () => jest.requireActual('@shared/testing/reanimatedMock'));
jest.mock('react-native-markdown-display', () => 'Markdown');

const mockCards = new Map<string, () => void>();
jest.mock('../../features/chat/message/ChatMessage', () => {
  const messages = jest.requireActual<typeof MessagesModule>('@bridge/messages');
  return {
    ChatMessage: ({
      message,
      onOpenSubAgentThread,
    }: {
      message: Parameters<typeof messages.getMessageText>[0];
      onOpenSubAgentThread?: (threadId: string) => void;
    }) => {
      const threadId = messages.getSubAgentThreadId(message as never);
      if (threadId && onOpenSubAgentThread) {
        mockCards.set(threadId, () => onOpenSubAgentThread(threadId));
      }
      return messages.getMessageText(message);
    },
    ToolInvocationRow: ({ invocation }: { invocation: { title: string } }) =>
      `tool:${invocation.title}`,
  };
});
jest.mock('../../features/chat/screen/AtomGlyph', () => ({ AtomGlyph: () => null }));
jest.mock('expo-crypto', () => {
  let counter = 0;
  return {
    randomUUID: () => `00000000-0000-4000-8000-${String(++counter).padStart(12, '0')}`,
  };
});

import type { CompletionParams, TokenData } from 'llama.rn';
import { EventType, type BaseEvent } from '@ag-ui/core';
import { useAtomValue } from 'jotai';
import { AppState, FlatList, Text, TextInput, type AppStateStatus } from 'react-native';
import { SafeAreaProvider } from 'react-native-safe-area-context';
import renderer, { act, type ReactTestInstance, type ReactTestRenderer } from 'react-test-renderer';
import { router } from 'expo-router';

import { parseAgUiEventNotification } from '@bridge/agui/agUi';
import { getMessageText } from '@bridge/messages';
import type { Chat, ChatMessage, RpcNotification } from '@bridge/types/types';
import { RpcRequestError } from '@bridge/ws/errors';
import { AppThemeProvider, createAppTheme } from '@shared/theme';
import { DrawerContent } from '@shell/navigation/DrawerContent';
import { routes } from '@shell/navigation/routes';
import { createDefaultAppStateData } from '@shell/state/appState';
import { drawerCommandsAtom } from '@shell/state/drawer/atoms';
import {
  activeProfileIsLocalAtom,
  apiClientAtom,
  localProfileAvailableAtom,
  wsClientAtom,
} from '@shell/state/bridge/atoms';
import { localRuntimeAtom } from '@shell/state/local/atoms';
import { LOCAL_PROFILE_ID } from '@shell/state/localProfile';
import { createTestStore, withAppStore } from '@shell/state/testing';
import type { AppStore } from '@shell/state/types';
import { SubAgentDetailView } from '../../features/chat/agents/SubAgentDetailView';
import { ChatInput } from '../../features/chat/composer/ChatInput';
import { ToolInvocationRow } from '../../features/chat/message/ChatMessage';
import { MainScreen } from '../../features/chat/screen/MainScreen';
import { pendingApprovalAtom, pendingUserInputRequestAtom } from '../../features/chat/state/turn';
import { ActivityEvent } from '../../features/chat/transcript/ActivityEvent';
import { TURN_RETRY_METHOD } from '../../features/chat/turn/turnRetry';
import type {
  LocalContextLoader,
  LocalModelMessage,
  LocalModelReply,
} from '../../features/on-device/models/engine';
import { childEntries } from '../../features/on-device/runtime/delegation';
import { emptyLocalPreferences } from '../../features/on-device/runtime/preferences';
import {
  createFakeOnDeviceNative,
  FakeLlama,
  type FakeNativeOptions,
  type FakeOnDeviceNative,
  type ScriptedReply,
} from '../../features/on-device/runtime/testing';
import { localChildThreadId } from '../../features/on-device/transport/children';
import { LocalRuntimeHost } from './LocalRuntimeHost';

const QWEN = 'qwen3-1.7b-q4-k-m';
const LFM3 = 'lfm3-1.7b-q4-k-m';

interface RichReply extends ScriptedReply {
  reasoning?: string;
  /** Holds this specific completion until the test releases it via `heldCompletions`. */
  hold?: boolean;
}

interface HeldCompletion {
  messages: LocalModelMessage[];
  params: CompletionParams;
  stream: (update: { content?: string; reasoning?: string }) => void;
  rawCallback: ((value: TokenData) => void) | undefined;
  finish: (override?: Partial<RichReply>) => void;
  fail: (message: string) => void;
}

type CompletionScript = (messages: LocalModelMessage[], params: CompletionParams) => RichReply;

let mockLlama: FakeLlama;
let mockNative: FakeOnDeviceNative;
let completionScript: CompletionScript | null = null;
const completionParamsLog: CompletionParams[] = [];
const heldCompletions: HeldCompletion[] = [];

function buildReply(script: RichReply, interrupted: boolean): LocalModelReply {
  return {
    content: interrupted ? '' : (script.content ?? ''),
    reasoning_content: interrupted ? '' : (script.reasoning ?? ''),
    tool_calls: interrupted
      ? []
      : (script.toolCalls ?? []).map((call, index) => ({
          type: 'function' as const,
          id: `call-${String(index)}`,
          function: { name: call.name, arguments: JSON.stringify(call.arguments) },
        })),
    interrupted,
    truncated: false,
    stopped_limit: 0,
    stopped_eos: true,
    stopped_word: '',
    context_full: false,
    tokens_predicted: 1,
    tokens_evaluated: 1,
  };
}

const mockLoadModel: LocalContextLoader = async (...args) => {
  const context = await mockLlama.loader(...args);
  const baseCompletion = context.completion.bind(context);
  const baseStop = context.stopCompletion.bind(context);
  let activeHeld: {
    interrupt: () => void;
  } | null = null;

  context.stopCompletion = async () => {
    if (activeHeld) {
      mockLlama.stops += 1;
      activeHeld.interrupt();
      activeHeld = null;
      return;
    }
    await baseStop();
  };

  context.completion = async (params, callback, onPromptProgress) => {
    completionParamsLog.push(params);
    if (!completionScript) {
      return baseCompletion(params, callback, onPromptProgress);
    }
    const messages = JSON.parse(params.prompt ?? '[]') as LocalModelMessage[];
    const scripted = completionScript(messages, params);
    mockLlama.executions.push(args[0].id);

    let interrupted = false;
    let finalOverride: Partial<RichReply> = {};
    let streamedContent = '';
    let streamedReasoning = '';

    const emit = (update: { content?: string; reasoning?: string }) => {
      if (update.content !== undefined) {
        streamedContent = update.content;
      }
      if (update.reasoning !== undefined) {
        streamedReasoning = update.reasoning;
      }
      callback?.({
        token: update.content ?? update.reasoning ?? '',
        content: streamedContent,
        reasoning_content: streamedReasoning,
        accumulated_text: streamedContent || streamedReasoning,
      });
    };

    if (scripted.hold) {
      await new Promise<void>((resolve, reject) => {
        let settled = false;
        const done = (fn: () => void) => {
          if (settled) {
            return;
          }
          settled = true;
          if (activeHeld) {
            activeHeld = null;
          }
          const idx = heldCompletions.indexOf(handle);
          if (idx >= 0) {
            heldCompletions.splice(idx, 1);
          }
          fn();
        };
        const handle: HeldCompletion = {
          messages,
          params,
          stream: emit,
          rawCallback: callback,
          finish: (override) => {
            if (override) {
              finalOverride = override;
            }
            done(resolve);
          },
          fail: (message) => done(() => reject(new Error(message))),
        };
        activeHeld = {
          interrupt: () => {
            interrupted = true;
            done(resolve);
          },
        };
        heldCompletions.push(handle);
      });
    }

    const effective: RichReply = { ...scripted, ...finalOverride };
    if (!interrupted && effective.fail) {
      throw new Error(effective.fail);
    }
    if (!interrupted && (effective.reasoning || effective.content)) {
      emit({
        ...(effective.reasoning !== undefined ? { reasoning: effective.reasoning } : {}),
        ...(effective.content !== undefined ? { content: effective.content } : {}),
      });
    }
    return buildReply(effective, interrupted);
  };

  return context;
};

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
  loadNativeModelContext: (...args: Parameters<LocalContextLoader>) => mockLoadModel(...args),
}));

type Node = ReactTestInstance & {
  props: Record<string, unknown>;
  findAll(predicate: (node: Node) => boolean): Node[];
  findAllByType(type: unknown): Node[];
};

type RenderedNode = { children?: (RenderedNode | string)[] | null } | string | null;

const appStateHandlers = new Map<string, Set<(state?: AppStateStatus) => void>>();
const mountedTrees: ReactTestRenderer[] = [];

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

async function waitForCondition(predicate: () => boolean, rounds = 20): Promise<void> {
  for (let attempt = 0; attempt < rounds; attempt += 1) {
    if (predicate()) {
      return;
    }
    await settle(100);
  }
  if (!predicate()) {
    throw new Error('Timed out waiting for expected runtime/shell state.');
  }
}

function rendered(tree: ReactTestRenderer): string {
  const collect = (node: RenderedNode): string[] =>
    typeof node === 'string' ? [node] : (node?.children ?? []).flatMap(collect);
  const output = (tree as unknown as { toJSON: () => RenderedNode | RenderedNode[] }).toJSON();
  return (Array.isArray(output) ? output : [output]).flatMap(collect).join('\n');
}

function transcript(root: Node): string[] {
  const items = (root.findAllByType(FlatList)[0]?.props['data'] ?? []) as {
    message?: ChatMessage;
  }[];
  return items
    .map((item) => (item.message ? getMessageText(item.message) : ''))
    .filter((text) => text.length > 0);
}

function transcriptMessages(root: Node): ChatMessage[] {
  const items = (root.findAllByType(FlatList)[0]?.props['data'] ?? []) as {
    message?: ChatMessage;
  }[];
  return items.flatMap((item) => (item.message ? [item.message] : [])).reverse();
}

function toolRowTitles(root: Node): string[] {
  return root
    .findAllByType(ToolInvocationRow)
    .map((node) => (node.props['invocation'] as { title?: string } | undefined)?.title ?? '');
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

function lastUserPrompt(messages: LocalModelMessage[]): string {
  return messages.filter((message) => message.role === 'user').at(-1)?.content ?? '';
}

function currentTurnTools(messages: LocalModelMessage[]): LocalModelMessage[] {
  const start = messages.map((message) => message.role).lastIndexOf('user');
  return (start >= 0 ? messages.slice(start) : messages).filter(
    (message) => message.role === 'tool',
  );
}

const toolCall = (name: string, args: Record<string, unknown> = {}): RichReply => ({
  toolCalls: [{ name, arguments: args }],
});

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

async function mountInStore(
  store: AppStore,
  element: React.ReactElement,
): Promise<ReactTestRenderer> {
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
          <AppThemeProvider theme={createAppTheme('dark')}>{element}</AppThemeProvider>
        </SafeAreaProvider>,
      ),
    );
    await flush();
  });
  await settle();
  mountedTrees.push(tree!);
  return tree!;
}

async function readChat(
  api: { getChat: (threadId: string) => Promise<Chat> },
  threadId: string,
): Promise<Chat> {
  let result!: Chat;
  await act(async () => {
    result = await api.getChat(threadId);
    await flush();
  });
  await settle();
  return result;
}

async function renderShell(options: FakeNativeOptions = {}) {
  mockLlama = new FakeLlama();
  mockNative = createFakeOnDeviceNative(mockLlama, {
    downloaded: [QWEN],
    files: {
      'ws-one:app.ts': '// TODO: tighten local retry\nexport const ok = true;\n',
    },
    ...options,
  });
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
  const tree = await mountInStore(
    store,
    <>
      <LocalRuntimeHost />
      <ProfileScreens />
    </>,
  );
  for (let attempt = 0; attempt < 20 && !store.get(localRuntimeAtom); attempt += 1) {
    await settle();
  }
  const runtime = store.get(localRuntimeAtom);
  if (!runtime) {
    throw new Error('The local runtime did not start');
  }
  await settle();
  return { tree, root: tree.root as Node, store, runtime };
}

async function expectRpcError(promise: Promise<unknown>): Promise<RpcRequestError> {
  try {
    await promise;
  } catch (error) {
    if (error instanceof RpcRequestError) {
      return error;
    }
    throw error;
  }
  throw new Error('Expected the RPC request to fail');
}

describe('On this iPhone delegation and reasoning through the real runtime, transport, and shell', () => {
  beforeEach(() => {
    jest.useFakeTimers();
    mockCards.clear();
    completionScript = null;
    completionParamsLog.length = 0;
    heldCompletions.length = 0;
    appStateHandlers.clear();
    jest.mocked(router.push).mockClear();
    Object.defineProperty(AppState, 'currentState', { configurable: true, value: 'active' });
    jest.spyOn(AppState, 'addEventListener').mockImplementation((type, handler) => {
      const handlers = appStateHandlers.get(type) ?? new Set();
      handlers.add(handler as (state?: AppStateStatus) => void);
      appStateHandlers.set(type, handlers);
      return { remove: () => handlers.delete(handler as (state?: AppStateStatus) => void) };
    });
  });

  afterEach(async () => {
    completionScript = null;
    while (heldCompletions.length > 0) {
      const held = heldCompletions[0]!;
      await drive(() => held.finish({ content: '' }));
    }
    mockLlama.holdLoads = false;
    mockLlama.holdCompletions = false;
    mockLlama.holdStops = false;
    mockLlama.holdReleases = false;
    await drive(() => mockLlama.finishRelease());
    await drive(() => mockLlama.finishLoad());
    await drive(() => mockLlama.finishStop());
    await drive(() => mockLlama.finishCompletion());
    while (mountedTrees.length > 0) {
      const mounted = mountedTrees.pop()!;
      act(() => mounted.unmount());
    }
    jest.restoreAllMocks();
    jest.useRealTimers();
  });

  it('streams a real task child card into live SubAgentDetailView, enforces read-only RPCs, and reads saved child evidence via read_child', async () => {
    let observedChildId = '';
    completionScript = (messages) => {
      const prompt = lastUserPrompt(messages);
      const tools = currentTurnTools(messages);
      if (prompt === 'Survey app.ts for TODOs.') {
        if (tools.length === 0) {
          return toolCall('task', {
            tasks: [{ agent: 'explore', prompt: 'Inspect app.ts for TODOs' }],
          });
        }
        return { content: 'Parent received child survey.', hold: true };
      }
      if (prompt === 'Inspect app.ts for TODOs') {
        if (tools.length === 0) {
          return toolCall('read_file', { path: 'app.ts' });
        }
        return { content: 'Found one TODO: tighten local retry in app.ts.', hold: true };
      }
      if (prompt.includes('Read the saved child details.')) {
        if (tools.length === 0) {
          return toolCall('read_child', { child_id: observedChildId, offset: 0, limit: 8192 });
        }
        return { content: 'Verified child evidence via read_child.' };
      }
      return { content: 'Done.' };
    };

    const { tree, root, store, runtime } = await renderShell();
    const ws = store.get(wsClientAtom)!;

    await submit(root, 'Survey app.ts for TODOs.');
    await waitForCondition(() => heldCompletions.length === 1);

    const parent = runtime.threads.list()[0]!;
    const child = childEntries(parent)[0]!;
    expect(child).toBeDefined();
    observedChildId = child.id;
    const childThreadId = localChildThreadId(child.id);

    // Parent shows the live sub-agent activity card and no raw "Run sub-agents" tool row.
    expect(rendered(tree)).toContain('Sub-agent working');
    expect(toolRowTitles(root)).not.toContain('Run sub-agents');
    expect(rendered(tree)).not.toContain('Run sub-agents');

    const openCard = mockCards.get(childThreadId);
    expect(openCard).toBeDefined();
    await drive(() => openCard!());
    expect(router.push).toHaveBeenLastCalledWith(
      routes.agent(LOCAL_PROFILE_ID, parent.id, childThreadId),
    );

    // Mount SubAgentDetailView against the same live store while the child is still running.
    const detail = await mountInStore(store, <SubAgentDetailView threadId={childThreadId} />);
    expect(rendered(detail)).toContain('Inspect app.ts for TODOs');
    expect(rendered(detail)).toContain('tool:Read app.ts');
    expect(rendered(detail)).not.toContain('Found one TODO: tighten local retry in app.ts.');

    // Stream and release the child's final answer; SubAgentDetailView updates live without reopening.
    const childHeld = heldCompletions[0]!;
    await drive(() => childHeld.stream({ content: 'Found one TODO:' }));
    expect(rendered(detail)).toContain('Found one TODO:');

    await drive(() => childHeld.finish());
    await waitForCondition(() => heldCompletions.length === 1);
    expect(rendered(detail)).toContain('Found one TODO: tighten local retry in app.ts.');

    // Release the parent's final reply and confirm settled state.
    await drive(() => heldCompletions[0]!.finish());
    expect(rendered(tree)).toContain('Sub-agent completed');
    expect(transcript(root)).toContain('Parent received child survey.');
    expectSettledControls(root);

    // Mutating RPCs targeting the child thread must fail with on_device_subagent_read_only.
    const beforeMutate = runtime.threads.get(parent.id);
    for (const [method, params] of [
      ['turn/start', { threadId: childThreadId, input: [{ type: 'text', text: 'Continue' }] }],
      ['thread/delete', { threadId: childThreadId }],
      ['thread/resume', { threadId: childThreadId }],
      ['bridge/thread/queue/send', { threadId: childThreadId, content: 'Continue' }],
      ['turn/interrupt', { threadId: childThreadId }],
      ['thread/name/update', { threadId: childThreadId, title: 'Renamed' }],
    ] as const) {
      const error = await expectRpcError(ws.request(method, params));
      expect(error.data).toEqual({
        error: 'on_device_subagent_read_only',
        threadId: childThreadId,
      });
    }
    expect(runtime.threads.get(parent.id)).toBe(beforeMutate);

    // Follow-up round: parent calls read_child and receives the child's evidence cleanly.
    await submit(root, 'Read the saved child details.');
    const readChildMsg = runtime.threads
      .get(parent.id)
      .messages.find((message) => message.tool?.name === 'read_child');
    expect(readChildMsg?.tool?.status).toBe('completed');
    expect(readChildMsg?.content).toContain('Found one TODO: tighten local retry in app.ts.');
    expect(transcript(root)).toContain('Verified child evidence via read_child.');
    expectSettledControls(root);
  });

  it('serializes parallel child git_push approval and sibling ask_user clarification one at a time', async () => {
    completionScript = (messages) => {
      const prompt = lastUserPrompt(messages);
      const tools = currentTurnTools(messages);
      if (prompt === 'Run parallel push and clarify.') {
        if (tools.length === 0) {
          return toolCall('task', {
            tasks: [
              { agent: 'general', prompt: 'Push branch' },
              { agent: 'general', prompt: 'Clarify target' },
            ],
          });
        }
        return { content: 'Both children completed cleanly.' };
      }
      if (prompt === 'Push branch') {
        return tools.length === 0 ? toolCall('git_push') : { content: 'Push finished.' };
      }
      if (prompt === 'Clarify target') {
        return tools.length === 0
          ? toolCall('ask_user', {
              questions: [
                {
                  id: 'target',
                  header: 'Deploy target',
                  question: 'Which environment?',
                  options: [
                    { value: 'staging', label: 'Staging' },
                    { value: 'production', label: 'Production' },
                  ],
                },
              ],
            })
          : { content: 'Target recorded.' };
      }
      return { content: 'Done.' };
    };

    const { root, store, runtime } = await renderShell();
    const pushSpy = jest.spyOn(runtime.native, 'pushWorkspaceGit');

    await submit(root, 'Run parallel push and clarify.');
    await waitForCondition(() => {
      const thread = runtime.threads.list()[0];
      if (!thread) {
        return false;
      }
      const children = childEntries(thread);
      return (
        children.length === 2 &&
        children.every((child) =>
          child.messages.some(
            (message) => message.tool?.name === 'git_push' || message.tool?.name === 'ask_user',
          ),
        )
      );
    });

    // Strictly one interaction is exposed in the shell at a time — never stacked.
    const firstApproval = store.get(pendingApprovalAtom);
    const firstInput = store.get(pendingUserInputRequestAtom);
    expect(Number(Boolean(firstApproval)) + Number(Boolean(firstInput))).toBe(1);
    expect(
      Number(Boolean(labeled(root, 'Allow'))) + Number(Boolean(labeled(root, 'Submit answers'))),
    ).toBe(1);
    expect(pushSpy).not.toHaveBeenCalled();

    if (firstApproval) {
      await press(root, 'Allow');
      await waitForCondition(() => Boolean(store.get(pendingUserInputRequestAtom)));
      expect(store.get(pendingApprovalAtom)).toBeNull();
      expect(labeled(root, 'Allow')).toBeUndefined();
      expect(labeled(root, 'Submit answers')).toBeDefined();

      await press(root, 'Staging');
      await press(root, 'Submit answers');
    } else {
      await press(root, 'Staging');
      await press(root, 'Submit answers');
      await waitForCondition(() => Boolean(store.get(pendingApprovalAtom)));
      expect(store.get(pendingUserInputRequestAtom)).toBeNull();
      expect(labeled(root, 'Submit answers')).toBeUndefined();
      expect(labeled(root, 'Allow')).toBeDefined();

      await press(root, 'Allow');
    }

    const parent = runtime.threads.list()[0]!;
    expect(parent.status).toBe('complete');
    expect(childEntries(parent).every((child) => child.status === 'complete')).toBe(true);
    expect(pushSpy).toHaveBeenCalledTimes(1);
    const askMessage = childEntries(parent)
      .flatMap((child) => child.messages)
      .find((message) => message.tool?.name === 'ask_user');
    expect(JSON.parse(askMessage!.content)).toEqual({ answers: { target: 'staging' } });
    expect(store.get(pendingApprovalAtom)).toBeNull();
    expect(store.get(pendingUserInputRequestAtom)).toBeNull();
    expect(transcript(root)).toContain('Both children completed cleanly.');
    expectSettledControls(root);
  });

  it.each(['cancel', 'decline'] as const)(
    '%s on a child ask_user returns an explicit error and immediately surfaces the sibling approval without hanging',
    async (action) => {
      completionScript = (messages) => {
        const prompt = lastUserPrompt(messages);
        const tools = currentTurnTools(messages);
        if (prompt === 'Ask and push in parallel.') {
          if (tools.length === 0) {
            return toolCall('task', {
              tasks: [
                { agent: 'general', prompt: 'Ask child first' },
                { agent: 'general', prompt: 'Push child second' },
              ],
            });
          }
          return { content: 'Handled dismissed question and denied push.' };
        }
        if (prompt === 'Ask child first') {
          return tools.length === 0
            ? toolCall('ask_user', {
                questions: [
                  {
                    id: 'mode',
                    header: 'Mode',
                    question: 'Choose a mode',
                    options: [{ value: 'fast', label: 'Fast' }],
                  },
                ],
              })
            : { content: 'Proceeded without answer.' };
        }
        if (prompt === 'Push child second') {
          return tools.length === 0 ? toolCall('git_push') : { content: 'Skipped push.' };
        }
        return { content: 'Done.' };
      };

      const { root, store, runtime } = await renderShell();
      const pushSpy = jest.spyOn(runtime.native, 'pushWorkspaceGit');

      await submit(root, 'Ask and push in parallel.');
      await waitForCondition(() => {
        const thread = runtime.threads.list()[0];
        if (!thread) {
          return false;
        }
        const children = childEntries(thread);
        return (
          children.length === 2 &&
          children.every((child) =>
            child.messages.some(
              (message) => message.tool?.name === 'ask_user' || message.tool?.name === 'git_push',
            ),
          )
        );
      });

      const buttonLabel = action === 'cancel' ? 'Cancel request' : 'Decline request';
      // Ask child ran first so the clarification sheet is surfaced first; approval stays queued.
      expect(store.get(pendingUserInputRequestAtom)).not.toBeNull();
      expect(store.get(pendingApprovalAtom)).toBeNull();
      expect(labeled(root, buttonLabel)).toBeDefined();
      expect(labeled(root, 'Allow')).toBeUndefined();

      // Dismissing ask_user must return an explicit error to that child and immediately surface git_push.
      await press(root, buttonLabel);
      await waitForCondition(() => Boolean(store.get(pendingApprovalAtom)));
      expect(store.get(pendingUserInputRequestAtom)).toBeNull();
      expect(labeled(root, 'Allow')).toBeDefined();
      expect(labeled(root, 'Deny')).toBeDefined();

      await press(root, 'Deny');
      const parent = runtime.threads.list()[0]!;
      expect(parent.status).toBe('complete');
      expect(pushSpy).not.toHaveBeenCalled();

      const askResult = childEntries(parent)
        .flatMap((child) => child.messages)
        .find((message) => message.tool?.name === 'ask_user')!;
      expect(askResult.tool?.status).toBe('failed');
      expect(JSON.parse(askResult.content)).toEqual({
        error: expect.stringContaining('No answer was provided'),
      });

      const pushResult = childEntries(parent)
        .flatMap((child) => child.messages)
        .find((message) => message.tool?.name === 'git_push')!;
      expect(pushResult.tool?.status).toBe('failed');
      expect(pushResult.content).toContain('user declined');

      expect(transcript(root)).toContain('Handled dismissed question and denied push.');
      expectSettledControls(root);
    },
  );

  it('surfaces child tool and generation failures to the parent while a healthy sibling and resident model survive', async () => {
    completionScript = (messages) => {
      const prompt = lastUserPrompt(messages);
      const tools = currentTurnTools(messages);
      if (prompt === 'Run flaky and healthy children.') {
        if (tools.length === 0) {
          return toolCall('task', {
            tasks: [
              { agent: 'explore', prompt: 'Flaky explorer' },
              { agent: 'explore', prompt: 'Healthy explorer' },
            ],
          });
        }
        return { content: 'Reported one failed child and one healthy child.' };
      }
      if (prompt === 'Flaky explorer') {
        if (tools.length === 0) {
          return toolCall('write_file', { path: 'forbidden.ts', content: 'bad' });
        }
        return { fail: 'Injected child decode failure' };
      }
      if (prompt === 'Healthy explorer') {
        if (tools.length === 0) {
          return toolCall('read_file', { path: 'app.ts' });
        }
        return { content: 'Healthy sibling evidence.' };
      }
      return { content: 'Done.' };
    };

    const { tree, root, store, runtime } = await renderShell();
    const writeSpy = jest.spyOn(runtime.native, 'writeWorkspaceFile');

    await submit(root, 'Run flaky and healthy children.');
    const parent = runtime.threads.list()[0]!;
    const children = childEntries(parent);
    expect(children).toHaveLength(2);
    expect(children.map((child) => child.status)).toEqual(['failed', 'complete']);
    expect(writeSpy).not.toHaveBeenCalled();

    // Parent card reflects both failure and completion; task result surfaces both to the parent.
    expect(rendered(tree)).toContain('Sub-agent failed');
    expect(rendered(tree)).toContain('Sub-agent completed');
    const taskMessage = parent.messages.find((message) => message.tool?.name === 'task')!;
    expect(taskMessage.content).toContain('Injected child decode failure');
    expect(taskMessage.content).toContain('Healthy sibling evidence.');

    // Opening the failed child shows its rejected read-only tool call.
    const failedChildId = localChildThreadId(children[0]!.id);
    const detail = await mountInStore(store, <SubAgentDetailView threadId={failedChildId} />);
    expect(rendered(detail)).toContain('Flaky explorer');
    expect(rendered(detail)).toContain('tool:Write forbidden.ts');

    // Resident model survives healthy and parent settles cleanly.
    expect(runtime.models.snapshot().phase).toBe('ready');
    expect(parent.status).toBe('complete');
    expect(transcript(root)).toContain('Reported one failed child and one healthy child.');
    expectSettledControls(root);
  });

  it('fences late child tokens and stale approval after Stop pressed during concurrent child generation and approval', async () => {
    completionScript = (messages) => {
      const prompt = lastUserPrompt(messages);
      const tools = currentTurnTools(messages);
      if (prompt === 'Run stop-race children.') {
        if (tools.length === 0) {
          return toolCall('task', {
            tasks: [
              { agent: 'general', prompt: 'Push child' },
              { agent: 'general', prompt: 'Streaming child' },
            ],
          });
        }
        return { content: 'Should never complete after stop.' };
      }
      if (prompt === 'Push child') {
        return toolCall('git_push');
      }
      if (prompt === 'Streaming child') {
        return { content: 'Should not finish after stop.', hold: true };
      }
      return { content: 'Follow-up after stop succeeded.' };
    };

    const { tree, root, store, runtime } = await renderShell();
    const pushSpy = jest.spyOn(runtime.native, 'pushWorkspaceGit');

    await submit(root, 'Run stop-race children.');
    await waitForCondition(
      () => Boolean(store.get(pendingApprovalAtom)) && heldCompletions.length === 1,
    );

    const parent = runtime.threads.list()[0]!;
    const streamingChild = childEntries(parent)[1]!;
    const streamingChildThreadId = localChildThreadId(streamingChild.id);

    // Mount SubAgentDetailView on the actively generating child and stream partial text.
    const detail = await mountInStore(
      store,
      <SubAgentDetailView threadId={streamingChildThreadId} />,
    );
    const heldChild = heldCompletions[0]!;
    const staleChildCallback = heldChild.rawCallback!;
    await drive(() => heldChild.stream({ content: 'Partial child progress...' }));
    expect(rendered(detail)).toContain('Partial child progress...');

    const allowNode = labeled(root, 'Allow')!;
    const staleAllow = allowNode.props['onPress'] as () => void;

    // Press Stop while one child awaits approval and its sibling is mid-generation.
    await press(root, 'Stop agent');

    // Fire late native tokens from the interrupted child AND invoke the stale approval handler.
    await drive(() => {
      staleChildCallback({
        token: ' LATE_CHILD_GHOST',
        content: 'Partial child progress... LATE_CHILD_GHOST',
        accumulated_text: 'Partial child progress... LATE_CHILD_GHOST',
      });
      staleAllow();
    });

    const settledParent = runtime.threads.get(parent.id);
    expect(settledParent.status).toBe('interrupted');
    expect(childEntries(settledParent).map((child) => child.status)).toEqual([
      'interrupted',
      'interrupted',
    ]);
    expect(pushSpy).not.toHaveBeenCalled();
    expect(store.get(pendingApprovalAtom)).toBeNull();
    expect(store.get(pendingUserInputRequestAtom)).toBeNull();
    expect(rendered(detail)).not.toContain('LATE_CHILD_GHOST');
    expect(rendered(tree)).not.toContain('LATE_CHILD_GHOST');
    expect(JSON.stringify(settledParent)).not.toContain('LATE_CHILD_GHOST');
    expectSettledControls(root);

    // Composer is unlocked and accepts a clean follow-up prompt.
    await submit(root, 'Follow up after stop.');
    expect(transcript(root)).toContain('Follow-up after stop succeeded.');
    expectSettledControls(root);
  });

  it('drains an in-flight child tool and clears a pending child ask_user sheet cleanly when Stop is pressed', async () => {
    completionScript = (messages) => {
      const prompt = lastUserPrompt(messages);
      const tools = currentTurnTools(messages);
      if (prompt === 'Run tool and question stop-race.') {
        if (tools.length === 0) {
          return toolCall('task', {
            tasks: [
              { agent: 'explore', prompt: 'Slow reader child' },
              { agent: 'explore', prompt: 'Question child' },
            ],
          });
        }
        return { content: 'Should not finish after stop.' };
      }
      if (prompt === 'Slow reader child') {
        return tools.length === 0
          ? toolCall('read_file', { path: 'app.ts' })
          : { content: 'Should never generate after stop.' };
      }
      if (prompt === 'Question child') {
        return toolCall('ask_user', {
          questions: [
            {
              id: 'scope',
              header: 'Scope',
              question: 'Which scope?',
              options: [{ value: 'all', label: 'All files' }],
            },
          ],
        });
      }
      return { content: 'Recovered after stopping child tool.' };
    };

    const { tree, root, store, runtime } = await renderShell();
    const baseRead = runtime.native.readWorkspaceFile.bind(runtime.native);
    let releaseRead!: () => void;
    let readEntered = false;
    jest.spyOn(runtime.native, 'readWorkspaceFile').mockImplementation(async (...args) => {
      if (args[1] === 'app.ts') {
        readEntered = true;
        await new Promise<void>((resolve) => {
          releaseRead = resolve;
        });
      }
      return baseRead(...args);
    });

    await submit(root, 'Run tool and question stop-race.');
    await waitForCondition(() => readEntered && Boolean(store.get(pendingUserInputRequestAtom)));

    const parent = runtime.threads.list()[0]!;
    const readerChildId = localChildThreadId(childEntries(parent)[0]!.id);
    const detail = await mountInStore(store, <SubAgentDetailView threadId={readerChildId} />);
    expect(rendered(detail)).toContain('tool:Read app.ts');
    const pendingQuestion = runtime.loop.snapshot().userInput!;
    expect(labeled(root, 'Stop request')).toBeDefined();

    // Press Stop while the sibling child's native read_file is still pending.
    await act(async () => {
      (labeled(root, 'Stop request')!.props['onPress'] as () => void)();
      await flush();
    });
    await settle();
    expect(runtime.loop.snapshot().phase).toBe('stopping');
    expect(store.get(pendingUserInputRequestAtom)).toBeNull();

    // Once the in-flight native read resolves, both children settle as interrupted without further model calls.
    const executionsAtStop = mockLlama.executions.length;
    await drive(() => releaseRead());

    expect(mockLlama.executions).toHaveLength(executionsAtStop);
    const settled = runtime.threads.get(parent.id);
    expect(settled.status).toBe('interrupted');
    expect(childEntries(settled).map((child) => child.status)).toEqual([
      'interrupted',
      'interrupted',
    ]);
    expect(() =>
      runtime.loop.resolveUserInput(pendingQuestion.requestId, { answers: { scope: 'all' } }),
    ).toThrow('no longer pending');
    expect(store.get(pendingUserInputRequestAtom)).toBeNull();
    expect(rendered(tree)).not.toContain('Should never generate after stop.');
    expect(rendered(detail)).not.toContain('Should never generate after stop.');
    expectSettledControls(root);

    await submit(root, 'Continue cleanly.');
    expect(transcript(root)).toContain('Recovered after stopping child tool.');
    expectSettledControls(root);
  });

  it('streams LFM3 thinking reasoning over AG-UI, fences late reasoning after Stop, and retries cleanly', async () => {
    let secondTurnAttempt = 0;
    let thirdTurnAttempt = 0;
    completionScript = (messages) => {
      const prompt = lastUserPrompt(messages);
      if (prompt === 'Explain the retry flow.') {
        return {
          reasoning: 'Step 1: inspect state. Step 2: confirm recovery.',
          content: 'Retry continues the interrupted turn.',
          hold: true,
        };
      }
      if (prompt === 'Plan the migration.') {
        secondTurnAttempt += 1;
        if (secondTurnAttempt === 1) {
          return {
            reasoning: 'Drafting migration steps...',
            content: 'Should be interrupted before answering.',
            hold: true,
          };
        }
        return {
          reasoning: 'Retried migration reasoning.',
          content: 'Migration plan ready.',
          hold: true,
        };
      }
      if (prompt === 'Verify error retry with thinking.') {
        thirdTurnAttempt += 1;
        if (thirdTurnAttempt === 1) {
          return {
            reasoning: 'Partial thought before error...',
            fail: 'Injected LFM3 thinking failure.',
            hold: true,
          };
        }
        return {
          reasoning: 'Recovered reasoning after failure.',
          content: 'Recovered answer after Retry turn.',
        };
      }
      return { content: 'Done.' };
    };

    const { tree, root, store, runtime } = await renderShell({
      downloaded: [LFM3],
      documents: {
        'preferences.json': JSON.stringify({
          ...emptyLocalPreferences(),
          modelId: LFM3,
          workspaceId: 'ws-one',
        }),
      },
    });
    const api = store.get(apiClientAtom)!;
    const ws = store.get(wsClientAtom)!;
    const agUiEvents: BaseEvent[] = [];
    const unsubscribe = ws.onEvent((notification: RpcNotification) => {
      const parsed = parseAgUiEventNotification(notification);
      if (parsed) {
        agUiEvents.push(parsed.event);
      }
    });

    // Turn 1: stream reasoning chunks then answer text through LocalBridgeServer into MainScreen.
    await submit(root, 'Explain the retry flow.');
    await waitForCondition(() => heldCompletions.length === 1);

    const firstHeld = heldCompletions[0]!;
    expect(firstHeld.params.enable_thinking).toBe(true);
    expect(firstHeld.params.reasoning_format).toBe('auto');

    await drive(() => firstHeld.stream({ reasoning: 'Step 1: inspect state.' }));
    await drive(() =>
      firstHeld.stream({ reasoning: 'Step 1: inspect state. Step 2: confirm recovery.' }),
    );
    expect(agUiEvents.some((event) => event.type === EventType.REASONING_MESSAGE_START)).toBe(true);
    expect(
      agUiEvents
        .filter((event) => event.type === EventType.REASONING_MESSAGE_CONTENT)
        .map((event) => (typeof event['delta'] === 'string' ? event['delta'] : ''))
        .join(''),
    ).toBe('Step 1: inspect state. Step 2: confirm recovery.');

    await drive(() => firstHeld.stream({ content: 'Retry continues the interrupted turn.' }));
    await drive(() => firstHeld.finish());

    expect(agUiEvents.map((event) => event.type)).toEqual(
      expect.arrayContaining([
        EventType.REASONING_MESSAGE_START,
        EventType.REASONING_MESSAGE_CONTENT,
        EventType.REASONING_MESSAGE_END,
        EventType.TEXT_MESSAGE_START,
        EventType.TEXT_MESSAGE_CONTENT,
        EventType.TEXT_MESSAGE_END,
        EventType.RUN_FINISHED,
      ]),
    );
    const threadId = runtime.threads.list()[0]!.id;
    const firstChat = await readChat(api, threadId);
    expect(firstChat.messages).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          role: 'reasoning',
          content: 'Step 1: inspect state. Step 2: confirm recovery.',
        }),
        expect.objectContaining({
          role: 'assistant',
          content: 'Retry continues the interrupted turn.',
        }),
      ]),
    );
    expect(transcriptMessages(root)).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          role: 'reasoning',
          content: 'Step 1: inspect state. Step 2: confirm recovery.',
        }),
        expect.objectContaining({
          role: 'assistant',
          content: 'Retry continues the interrupted turn.',
        }),
      ]),
    );
    expectSettledControls(root);

    // Turn 2: stream partial reasoning, press Stop mid-reasoning, and fire late reasoning callbacks.
    agUiEvents.length = 0;
    await submit(root, 'Plan the migration.');
    await waitForCondition(() => heldCompletions.length === 1);

    const secondHeld = heldCompletions[0]!;
    const staleReasoningCallback = secondHeld.rawCallback!;
    await drive(() => secondHeld.stream({ reasoning: 'Drafting migration steps...' }));
    expect(labeled(root, 'Stop agent')).toBeDefined();
    expect(agUiEvents.some((event) => event.type === EventType.REASONING_MESSAGE_START)).toBe(true);

    await press(root, 'Stop agent');

    // Late native reasoning/content callbacks after Stop must be suppressed.
    await drive(() => {
      staleReasoningCallback({
        token: ' LATE_PHANTOM_THOUGHT',
        content: 'LATE_PHANTOM_ANSWER',
        reasoning_content: 'Drafting migration steps... LATE_PHANTOM_THOUGHT',
        accumulated_text: 'LATE_PHANTOM_ANSWER',
      });
    });

    expect(runtime.threads.get(threadId).status).toBe('interrupted');
    expectSettledControls(root);
    const stoppedChat = await readChat(api, threadId);
    expect(JSON.stringify(stoppedChat)).not.toContain('LATE_PHANTOM_THOUGHT');
    expect(JSON.stringify(stoppedChat)).not.toContain('LATE_PHANTOM_ANSWER');
    expect(rendered(tree)).not.toContain('LATE_PHANTOM_THOUGHT');
    expect(rendered(tree)).not.toContain('LATE_PHANTOM_ANSWER');
    expect(texts(root).join('\n')).not.toContain('LATE_PHANTOM_THOUGHT');

    // Retry regenerates cleanly with fresh reasoning and final answer without duplicating the user turn.
    agUiEvents.length = 0;
    let retryPromise: Promise<unknown> | undefined;
    await act(async () => {
      retryPromise = ws.request(TURN_RETRY_METHOD, { threadId });
      await flush();
    });
    await waitForCondition(() => heldCompletions.length === 1);

    const retryHeld = heldCompletions[0]!;
    expect(retryHeld.params.enable_thinking).toBe(true);
    await drive(() => retryHeld.stream({ reasoning: 'Retried migration reasoning.' }));
    await drive(() => retryHeld.stream({ content: 'Migration plan ready.' }));
    await drive(() => retryHeld.finish());
    await act(async () => {
      await retryPromise;
      await flush();
    });
    await settle();

    expect(agUiEvents.map((event) => event.type)).toEqual(
      expect.arrayContaining([
        EventType.REASONING_MESSAGE_START,
        EventType.REASONING_MESSAGE_CONTENT,
        EventType.REASONING_MESSAGE_END,
        EventType.TEXT_MESSAGE_START,
        EventType.TEXT_MESSAGE_CONTENT,
        EventType.TEXT_MESSAGE_END,
        EventType.RUN_FINISHED,
      ]),
    );
    expect(runtime.threads.get(threadId).status).toBe('complete');
    expect(
      runtime.threads
        .get(threadId)
        .messages.filter(
          (message) => message.role === 'user' && message.content === 'Plan the migration.',
        ),
    ).toHaveLength(1);
    const retriedChat = await readChat(api, threadId);
    expect(retriedChat.messages).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ role: 'reasoning', content: 'Retried migration reasoning.' }),
        expect.objectContaining({ role: 'assistant', content: 'Migration plan ready.' }),
      ]),
    );
    expect(transcript(root)).toContain('Migration plan ready.');
    expect(JSON.stringify(retriedChat)).not.toContain('LATE_PHANTOM_THOUGHT');
    expectSettledControls(root);

    // Turn 3: a native failure mid-reasoning surfaces the composer Retry turn button and recovers in place.
    await submit(root, 'Verify error retry with thinking.');
    await waitForCondition(() => heldCompletions.length === 1);
    const failingHeld = heldCompletions[0]!;
    await drive(() => failingHeld.stream({ reasoning: 'Partial thought before error...' }));
    await drive(() => failingHeld.finish());

    expect(runtime.threads.get(threadId).status).toBe('failed');
    expect(labeled(root, 'Retry turn')).toBeDefined();
    expectSettledControls(root);

    await press(root, 'Retry turn');
    expect(labeled(root, 'Retry turn')).toBeUndefined();
    expect(runtime.threads.get(threadId).status).toBe('complete');
    const recoveredChat = await readChat(api, threadId);
    expect(recoveredChat.messages).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          role: 'reasoning',
          content: 'Recovered reasoning after failure.',
        }),
        expect.objectContaining({
          role: 'assistant',
          content: 'Recovered answer after Retry turn.',
        }),
      ]),
    );
    expect(transcript(root)).toContain('Recovered answer after Retry turn.');
    expectSettledControls(root);

    unsubscribe();
  });
});
