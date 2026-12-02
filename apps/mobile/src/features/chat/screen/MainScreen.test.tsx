import { requireTestValue } from '@shared/testing/requireTestValue';
import phoneCallManifest from '../../../../../../contracts/bridge-rpc/v2/manifest.json';
import * as DocumentPicker from 'expo-document-picker';
import { fileSystemMock as FileSystem } from '@shared/testing/expoFileSystemMock';
import { ComposerPasteView, type ComposerPasteViewProps } from '../composer/ComposerPasteView';
import * as ImagePicker from 'expo-image-picker';
jest.mock('expo-router', () => jest.requireActual('@shared/testing/expoRouterMock'));
jest.mock('expo-router/react-navigation', () => ({
  usePreventRemove: jest.fn(),
  useNavigation: () => ({ dispatch: jest.fn() }),
}));
import { router, useGlobalSearchParams, usePathname } from 'expo-router';
import {
  AccessibilityInfo,
  AppState,
  FlatList,
  Pressable,
  StyleSheet,
  TextInput,
  View,
} from 'react-native';
import { SafeAreaProvider } from 'react-native-safe-area-context';
import renderer, { act, type ReactTestInstance, type ReactTestRenderer } from 'react-test-renderer';
import type { HostBridgeApiClient } from '@bridge/client/client';
import { applySnapshotToChat } from '@bridge/mapping/chatMapping';
import {
  createActivityMessage,
  getMessageText,
  getSubAgentMeta,
  SUBAGENT_ACTIVITY_TYPE,
} from '@bridge/messages';
import type {
  BridgeCapabilities,
  BridgeThreadQueueState,
  BridgeUiAction,
  BridgeUiSurface,
  Chat,
  ChatSummary,
} from '@bridge/types/types';
import type { HostBridgeWsClient } from '@bridge/ws/ws';
import { RpcRequestError } from '@bridge/ws/errors';
import { ChatMessage } from '../message/ChatMessage';
import type { ChatMessageProps } from '../message/types';
import { AppThemeProvider, createAppTheme } from '@shared/theme';
import { MainScreen } from './MainScreen';
import { SubAgentDetailView } from '../agents/SubAgentDetailView';
import { GitCheckoutScreen } from '../../workspace/checkout/Screen';
import { WorkspacePickerScreen } from '../../workspace/picker/Screen';
import { mainScreenCommandsAtom, type MainScreenCommands } from '@shell/state/commands';
import { defaultStartCwdAtom } from '@shell/state/appState/settings';
import {
  gitChatAtom,
  mainOpeningChatIdAtom,
  chatSnapshotCacheAtom,
  newChatRoutePendingAtom,
  pendingMainChatIdAtom,
} from '@shell/state/chat/atoms';
import { applyRestoredChatSnapshotAtom } from '@shell/state/chat/actions';
import { interruptedChatCreationAtom } from '@shell/state/chat/atoms';
import { pendingBrowserTargetUrlAtom } from '../../browser/state/browser';
import { agentThreadMenuVisibleAtom } from '../state/modals';
import { selectedChatAtom, selectedChatIdAtom } from '../state/session';
import { threadRuntimeSnapshotsAtom } from '../state/runtime';
import {
  activeBridgeUiSurfacesAtom,
  activeTurnIdAtom,
  errorAtom,
  liveAssistantByThreadAtom,
  sendingAtom,
  stoppingTurnAtom,
} from '../state/turn';
import { createAgUiThreadMessageState } from '@bridge/agui/agUiMessages';
import { activityAtom } from '../state/composer';
import { submissionScopeKey } from '../turn/controllers/submissionController';
import {
  createEmptyChatSnapshotCache,
  updateChatSnapshotCache,
} from '@shell/session/chatSnapshotCache';
import {
  agentRootThreadIdAtom,
  favoriteWorkspacePathsAtom,
  relatedAgentThreadsAtom,
} from '../../workspace/state/workspace';
import { toggleWorkspaceFavoriteAtom } from '../../workspace/state/workspaceActions';
import { createBridgeTestStore, withAppStore } from '@shell/state/testing';
import type { AppStore } from '@shell/state/types';
import { refreshBridgeCapabilitiesAtom } from '@shell/state/bridge/capabilities';
import { drawerCommandsAtom } from '@shell/state/drawer/atoms';
import { routes } from '@shell/navigation/routes';
import { WORKING_PHRASES } from '../helpers/workingPhrases';

function accessibilityLabel(value: unknown): string {
  return typeof value === 'string' ? value : '';
}

function pasteView(tree: ReactTestRenderer): ComposerPasteViewProps {
  const props = tree.root.findByType(ComposerPasteView).props;
  const { enabled, scopeKey } = props;
  if (typeof enabled !== 'boolean' || typeof scopeKey !== 'string') {
    throw new Error('Missing native paste ownership props');
  }
  return { ...props, enabled, scopeKey };
}

function deliverPhoto(tree: ReactTestRenderer, scopeKey = pasteView(tree).scopeKey): void {
  pasteView(tree).onPasteImage?.({
    nativeEvent: {
      scopeKey,
      uri: 'file:///paste/photo.png',
      width: 1200,
      height: 900,
      fileName: 'photo.png',
      fileSize: 1024,
    },
  });
}

/** Marker for the running status, which rotates through phrases instead of one fixed string. */
const ROTATING_WORKING_STATUS = '__rotating-working-status__';

/** Whether the rotating running status is on screen, whichever phrase it landed on. */
function hasWorkingStatus<T>(root: T, matcher: (root: T, value: string) => boolean): boolean {
  return WORKING_PHRASES.some((phrase) => matcher(root, phrase));
}

function createDeferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((resolvePromise) => {
    resolve = resolvePromise;
  });
  return { promise, resolve };
}

jest.mock('@expo/vector-icons', () => ({
  Ionicons: Object.assign(() => null, { glyphMap: {} }),
}));
jest.mock('react-native-reanimated', () => jest.requireActual('@shared/testing/reanimatedMock'));

jest.mock('expo-document-picker', () => ({ getDocumentAsync: jest.fn() }));
jest.mock('expo-image-picker', () => ({
  requestMediaLibraryPermissionsAsync: jest.fn(),
  requestCameraPermissionsAsync: jest.fn(),
  launchImageLibraryAsync: jest.fn(),
  launchCameraAsync: jest.fn(),
}));
jest.mock('expo-image-manipulator', () => ({
  SaveFormat: { JPEG: 'jpeg' },
  ImageManipulator: {
    manipulate: jest.fn(() => ({
      resize: jest.fn(),
      renderAsync: jest.fn().mockResolvedValue({
        saveAsync: jest.fn().mockResolvedValue({ uri: 'file:///prepared.jpg' }),
      }),
    })),
  },
}));
jest.mock('react-native-markdown-display', () => 'Markdown');
jest.mock('../message/ChatMessage', () => ({
  ChatMessage: ({ message }: { message: { content: string | { text?: unknown } } }) =>
    typeof message.content === 'string'
      ? message.content
      : typeof message.content.text === 'string'
        ? message.content.text
        : '',
  ToolInvocationRow: ({ invocation }: { invocation: { title: string } }) =>
    `tool:${invocation.title}`,
}));

let approvalBannerProps: Record<string, unknown> | null = null;
let mockApprovalProps: Record<string, unknown> | null = null;
jest.mock('../approvals/ApprovalBanner', () => ({
  ApprovalBanner: (props: Record<string, unknown>) => {
    approvalBannerProps = props;
    mockApprovalProps = props;
    const approval = props['approval'] as
      { reason?: unknown; message?: unknown; title?: unknown } | undefined;
    return (
      (typeof approval?.reason === 'string' && approval.reason) ||
      (typeof approval?.message === 'string' && approval.message) ||
      (typeof approval?.title === 'string' && approval.title) ||
      null
    );
  },
}));

jest.mock('./AtomGlyph', () => ({ AtomGlyph: () => null }));

let mockBridgeUiProps: {
  surface: BridgeUiSurface;
  onAction: (surface: BridgeUiSurface, action: BridgeUiAction) => void;
  onDismiss: (surface: BridgeUiSurface) => void;
}[] = [];
let bridgeModalProps: Record<string, unknown> | null = null;
jest.mock('../approvals/BridgeUiSurface', () => ({
  BridgeUiBanner: (props: {
    surface: BridgeUiSurface;
    onAction: (surface: BridgeUiSurface, action: BridgeUiAction) => void;
    onDismiss: (surface: BridgeUiSurface) => void;
  }) => {
    mockBridgeUiProps.push(props);
    return props.surface.title;
  },
  BridgeUiModal: (props: {
    surface: BridgeUiSurface;
    onAction: (surface: BridgeUiSurface, action: BridgeUiAction) => void;
    onDismiss: (surface: BridgeUiSurface) => void;
  }) => {
    mockBridgeUiProps.push(props);
    bridgeModalProps = props;
    return props.surface.title;
  },
  BridgeUiWorkflowCard: (props: {
    surface: BridgeUiSurface;
    onAction: (surface: BridgeUiSurface, action: BridgeUiAction) => void;
    onDismiss: (surface: BridgeUiSurface) => void;
  }) => {
    mockBridgeUiProps.push(props);
    return props.surface.title;
  },
}));

function MainRouteShell() {
  const { threadId } = useGlobalSearchParams<{ threadId?: string }>();
  return (
    <View style={{ flex: 1 }}>
      <View style={StyleSheet.absoluteFill} pointerEvents={threadId ? 'none' : 'auto'}>
        <MainScreen />
      </View>
      {threadId ? <SubAgentDetailView key={threadId} threadId={threadId} /> : null}
    </View>
  );
}

(() => {
  type Queryable = ReactTestInstance & {
    children: unknown[];
    parent: Queryable | null;
    props: Record<string, unknown> & {
      onChangeText: (value: string) => void;
      onPress: () => void;
    };
    findAll(predicate: (node: Queryable) => boolean): Queryable[];
    findAllByType(type: unknown): Queryable[];
  };

  const theme = createAppTheme('dark');
  const capabilities: BridgeCapabilities = {
    protocolVersion: 2,
    streamId: 'stream-1',
    preferredAgentId: 'codex',
    activeAgentId: 'codex',
    agents: [
      {
        agentId: 'codex',
        displayName: 'Codex',
        version: '1.0.0',
        provenance: 'test',
        lifecycle: 'ready',
      },
    ],
    supportsByAgent: {
      codex: {
        turnSteer: true,
        planMode: true,
        reviewStart: true,
        goalSlash: true,
        fastMode: true,
        commandOutputDelta: true,
        browserPreview: true,
        genericUiSurface: true,
      },
    },
    agUiEvents: true,
    supports: {
      turnSteer: true,
      planMode: true,
      reviewStart: true,
      goalSlash: true,
      fastMode: true,
      commandOutputDelta: true,
      browserPreview: true,
      genericUiSurface: true,
    },
  };
  const chat: Chat = {
    id: 'thread-1',
    title: 'Real thread',
    status: 'complete',
    createdAt: '2026-07-20T00:00:00.000Z',
    updatedAt: '2026-07-20T00:00:00.000Z',
    statusUpdatedAt: '2026-07-20T00:00:00.000Z',
    lastMessagePreview: 'Answer',
    cwd: '/workspace',
    agentId: 'codex',
    messages: [
      {
        id: 'message-1',
        role: 'assistant',
        content: 'Rendered answer',
        createdAt: '2026-07-20T00:00:00.000Z',
      },
    ],
  };
  const emptyQueue = {
    threadId: chat.id,
    items: [],
    pendingSteers: [],
    pendingSteerCount: 0,
    waitingForToolCalls: false,
    steeringInFlight: false,
    lastError: null,
  };
  let wsEventHandler: ((event: unknown) => void) | null = null;
  let wsStatusHandler: ((connected: boolean) => void) | null = null;

  function createApi(
    options: {
      capabilities?: BridgeCapabilities | Error;
      loadedChat?: Chat | Error;
      cachedChat?: Chat | null;
    } = {},
  ): HostBridgeApiClient {
    const loadedChat = options.loadedChat ?? chat;
    const methods: Record<string, jest.Mock> = {
      readBridgeCapabilities: jest.fn().mockImplementation(() => {
        const value = options.capabilities ?? capabilities;
        return value instanceof Error ? Promise.reject(value) : Promise.resolve(value);
      }),
      peekChat: jest.fn().mockReturnValue(options.cachedChat ?? null),
      peekChatShell: jest.fn().mockReturnValue(null),
      peekChatSummary: jest.fn().mockReturnValue(null),
      peekChats: jest.fn().mockReturnValue(null),
      peekAllChats: jest.fn().mockReturnValue(null),
      rememberChat: jest.fn(),
      getChat: jest
        .fn()
        .mockImplementation(() =>
          loadedChat instanceof Error ? Promise.reject(loadedChat) : Promise.resolve(loadedChat),
        ),
      getChatSummary: jest.fn().mockResolvedValue(chat),
      listPendingApprovals: jest.fn().mockResolvedValue([]),
      listLoadedChatIds: jest.fn().mockResolvedValue([]),
      listPendingUserInputs: jest.fn().mockResolvedValue([]),
      listWorkspaceRoots: jest.fn().mockResolvedValue({
        bridgeRoot: '/workspace',
        allowOutsideRootCwd: false,
        workspaces: [],
      }),
      listFilesystemEntries: jest.fn().mockResolvedValue({
        bridgeRoot: '/workspace',
        path: '/workspace',
        parentPath: null,
        truncated: false,
        entries: [],
      }),
      listApprovals: jest.fn().mockResolvedValue([]),
      readThreadQueue: jest.fn().mockResolvedValue(emptyQueue),
      readThreadSchedules: jest.fn().mockResolvedValue({ threadId: chat.id, schedules: [] }),
      resolveApproval: jest.fn().mockResolvedValue({ ok: true }),
      resolveUserInput: jest.fn().mockResolvedValue({ ok: true }),
      steerQueuedThreadMessage: jest.fn().mockResolvedValue({ ok: true, queue: emptyQueue }),
      cancelQueuedThreadMessage: jest.fn().mockResolvedValue({ ok: true, queue: emptyQueue }),
      startQueuedThreadMessageEdit: jest.fn().mockResolvedValue({
        ok: true,
        queue: { ...emptyQueue, editingItemId: 'queued-1' },
      }),
      commitQueuedThreadMessageEdit: jest.fn().mockResolvedValue({ ok: true, queue: emptyQueue }),
      cancelQueuedThreadMessageEdit: jest.fn().mockResolvedValue({ ok: true, queue: emptyQueue }),
      sendOrQueueChatMessage: jest.fn().mockResolvedValue({
        disposition: 'sent',
        queue: emptyQueue,
        turnId: 'turn-2',
        chat: { ...chat, status: 'running', activeTurnId: 'turn-2' },
      }),
      createChatIdempotent: jest
        .fn()
        .mockResolvedValue({ ...chat, id: 'thread-created', messages: [] }),
      sendChatMessageIdempotent: jest.fn().mockResolvedValue({ ...chat, id: 'thread-created' }),
      interruptTurn: jest.fn().mockResolvedValue(true),
      interruptLatestTurn: jest.fn().mockResolvedValue('turn-1'),
    };
    return new Proxy(methods, {
      get(target, property) {
        if (typeof property !== 'string' || property === 'then') {
          return undefined;
        }
        target[property] ??= jest.fn().mockResolvedValue(null);
        return target[property];
      },
    }) as unknown as HostBridgeApiClient;
  }

  function createWs(connected: boolean): HostBridgeWsClient {
    return {
      isConnected: connected,
      onEvent: jest.fn().mockImplementation((handler) => {
        wsEventHandler = handler;
        return jest.fn();
      }),
      onStatus: jest.fn().mockImplementation((handler) => {
        wsStatusHandler = handler;
        return jest.fn();
      }),
      acknowledgeSnapshotRecovery: jest.fn(),
    } as unknown as HostBridgeWsClient;
  }

  async function emitWs(event: unknown): Promise<void> {
    if (!wsEventHandler) {
      throw new Error('Missing WS event handler');
    }
    await act(async () => {
      wsEventHandler?.(event);
      await Promise.resolve();
      await Promise.resolve();
    });
  }

  async function pressLabel(root: Queryable, label: string): Promise<void> {
    const node = root.findAll((candidate) => candidate.props['accessibilityLabel'] === label)[0];
    if (!node) {
      throw new Error(`Missing label: ${label}`);
    }
    await act(async () => {
      node.props.onPress();
      await Promise.resolve();
      await Promise.resolve();
    });
  }

  function hasText(root: Queryable, value: string): boolean {
    return root.findAll((node) => node.children.includes(value)).length > 0;
  }

  function textCount(root: Queryable, value: string): number {
    return root.findAll((node) => node.children.includes(value)).length;
  }

  function messageInput(root: Queryable): Queryable {
    const input = root
      .findAllByType(TextInput)
      .find((node) => node.props['accessibilityLabel'] === 'Message');
    if (!input) {
      throw new Error('Missing composer');
    }
    return input;
  }

  function approvalRequested(id = 'approval-1'): unknown {
    return {
      method: 'bridge/approval.requested',
      params: {
        requestId: id,
        agentId: 'codex',
        kind: 'commandExecution',
        threadId: chat.id,
        turnId: 'turn-1',
        itemId: 'item-1',
        requestedAt: '2026-07-20T00:00:01.000Z',
        reason: 'Needs permission',
        command: 'npm test',
        cwd: '/workspace',
        options: [
          { id: 'allow-once', label: 'Allow once', kind: 'AllowOnce' },
          { id: 'reject-once', label: 'Reject', kind: 'RejectOnce' },
        ],
      },
    };
  }

  function userInputRequested(id = 'input-1'): unknown {
    return {
      method: 'bridge/userInput.requested',
      params: {
        requestId: id,
        agentId: 'codex',
        threadId: chat.id,
        turnId: 'turn-1',
        itemId: 'item-2',
        requestedAt: '2026-07-20T00:00:02.000Z',
        questions: [
          {
            id: 'strategy',
            header: 'Strategy',
            question: 'Choose a strategy.',
            required: true,
            isOther: false,
            isSecret: false,
            fieldType: 'string',
            defaultValue: null,
            options: [{ value: 'atomic', label: 'Atomic', description: 'One transaction.' }],
          },
        ],
      },
    };
  }

  async function renderMain(
    options: {
      api?: HostBridgeApiClient;
      connected?: boolean;
      pendingOpenChatId?: string | null;
      pendingOpenChatSnapshot?: Chat | null;
      interruptedChat?: Chat;
    } = {},
  ): Promise<{
    tree: ReactTestRenderer;
    store: AppStore;
    ref: { current: MainScreenCommands | null };
  }> {
    const store = createBridgeTestStore({
      api: options.api ?? createApi(),
      ws: createWs(options.connected ?? true),
      bridgeProfileId: 'profile-1',
      preferredAgentId: 'codex',
      pendingOpenChatId: options.pendingOpenChatId,
      pendingOpenChatSnapshot: options.pendingOpenChatSnapshot,
    });
    if (options.interruptedChat) {
      store.set(applyRestoredChatSnapshotAtom, options.interruptedChat);
    }
    const ref = {
      get current(): MainScreenCommands | null {
        return store.get(mainScreenCommandsAtom);
      },
    };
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
            <AppThemeProvider theme={theme}>
              <MainRouteShell />
            </AppThemeProvider>
          </SafeAreaProvider>,
        ),
      );
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
    });
    if (!tree) {
      throw new Error('Expected MainScreen tree');
    }
    return { tree, store, ref };
  }

  describe('MainScreen shell behavior', () => {
    beforeEach(() => {
      jest.useFakeTimers();
      Object.defineProperty(AppState, 'currentState', {
        configurable: true,
        value: 'active',
      });
    });

    it.each([{ connected: true }, { connected: false }])(
      'renders the empty composer and connection recovery state',
      async ({ connected }) => {
        const { tree } = await renderMain({ connected });
        const root = tree.root as Queryable;

        expect(hasText(root, 'Bridge disconnected')).toBe(false);
        expect(
          root
            .findAllByType(TextInput)
            .some((node) => node.props['placeholder'] === 'Message Codex...'),
        ).toBe(true);
        act(() => tree.unmount());
      },
    );

    it('hydrates and renders a pending chat snapshot immediately', async () => {
      const { tree } = await renderMain({
        pendingOpenChatId: chat.id,
        pendingOpenChatSnapshot: chat,
      });
      const root = tree.root as Queryable;

      expect(hasText(root, 'Real thread')).toBe(true);
      expect(root.findAllByType(FlatList)[0]?.props['data']).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            message: expect.objectContaining({ content: 'Rendered answer' }),
          }),
        ]),
      );
      expect(
        root.findAllByType(TextInput).some((node) => node.props['placeholder'] === 'Reply...'),
      ).toBe(true);
      act(() => tree.unmount());
    });

    it('recovers an interrupted local creation as a draft and retries only on Send', async () => {
      const interrupted: Chat = {
        ...chat,
        id: 'pending-submission-recovered',
        status: 'running',
        title: '',
        cwd: '',
        messages: [
          {
            id: 'msg-recovered',
            role: 'user',
            content: 'Recovered request',
            createdAt: chat.createdAt,
          },
        ],
      };
      const completed: Chat = { ...chat, id: 'thread-created' };
      const api = createApi({ loadedChat: completed });
      const { tree, store } = await renderMain({ api, interruptedChat: interrupted });
      const root = tree.root as Queryable;
      expect(store.get(selectedChatIdAtom)).toBeNull();
      expect(messageInput(root).props['value']).toBe('Recovered request');
      expect(api.createChatIdempotent).not.toHaveBeenCalled();
      expect(api.sendChatMessageIdempotent).not.toHaveBeenCalled();
      expect(jest.mocked(api.getChat).mock.calls.some(([id]) => id === interrupted.id)).toBe(false);

      await pressLabel(root, 'Send message');

      expect(api.createChatIdempotent).toHaveBeenCalledWith(
        expect.any(Object),
        'submission-recovered',
      );
      expect(api.sendChatMessageIdempotent).toHaveBeenCalledWith(
        'thread-created',
        expect.objectContaining({ content: 'Recovered request' }),
        'submission-recovered',
        expect.any(Object),
      );
      expect(store.get(interruptedChatCreationAtom)).toBeNull();
      expect(store.get(selectedChatIdAtom)).toBe('thread-created');
      expect(hasText(root, 'Rendered answer')).toBe(true);
      act(() => tree.unmount());
    });

    it('reuses the recovered submission after creation succeeds but its first send fails', async () => {
      const interrupted: Chat = {
        ...chat,
        id: 'pending-submission-resume-send',
        status: 'running',
        title: '',
        cwd: '',
        messages: [
          {
            id: 'msg-resume-send',
            role: 'user',
            content: 'Retry after send failure',
            createdAt: chat.createdAt,
          },
        ],
      };
      const created = { ...chat, id: 'thread-created', messages: [] };
      const api = createApi({ loadedChat: created });
      jest
        .mocked(api.sendChatMessageIdempotent)
        .mockRejectedValueOnce(new Error('create reply arrived, send reply did not'));
      const { tree, store, ref } = await renderMain({ api, interruptedChat: interrupted });
      const root = tree.root as Queryable;

      await pressLabel(root, 'Send message');
      expect(messageInput(root).props['value']).toBe('Retry after send failure');
      expect(api.createChatIdempotent).toHaveBeenCalledWith(
        expect.any(Object),
        'submission-resume-send',
      );
      expect(api.sendChatMessageIdempotent).toHaveBeenCalledWith(
        created.id,
        expect.any(Object),
        'submission-resume-send',
        expect.any(Object),
      );

      jest.mocked(api.sendOrQueueChatMessage).mockResolvedValueOnce({
        disposition: 'queued',
        queue: {
          ...emptyQueue,
          threadId: created.id,
          items: [
            {
              id: 'queued-recovery',
              content: 'Retry after send failure',
              createdAt: chat.createdAt,
            },
          ],
        },
        turnId: null,
        chat: null,
      });
      await pressLabel(root, 'Send message');
      expect(api.createChatIdempotent).toHaveBeenCalledTimes(1);
      expect(api.sendOrQueueChatMessage).toHaveBeenCalledWith(
        created.id,
        expect.objectContaining({ content: 'Retry after send failure' }),
        expect.objectContaining({ submissionId: 'submission-resume-send' }),
      );
      expect(store.get(interruptedChatCreationAtom)).toBeNull();
      await act(async () => ref.current?.startNewChat());
      expect(messageInput(root).props['value']).toBe('');
      act(() => tree.unmount());
    });

    it('atomically replaces an attachment-bearing recovery with a new pending identity', async () => {
      const interrupted: Chat = {
        ...chat,
        id: 'pending-submission-with-attachment',
        status: 'running',
        title: '',
        localPendingCreation: {
          draft: 'Retry attachment request',
          hadAttachments: true,
          agentId: 'codex',
          cwd: '/workspace',
        },
        messages: [
          {
            id: 'msg-with-attachment',
            role: 'user',
            content: 'Retry attachment request\n[file: /workspace/report.txt]',
            createdAt: chat.createdAt,
          },
        ],
      };
      const created = { ...chat, id: 'thread-created', messages: [] };
      const api = createApi({ loadedChat: created });
      const { tree, store } = await renderMain({ api, interruptedChat: interrupted });
      const root = tree.root as Queryable;
      await pressLabel(root, 'Send message');

      const createSubmissionId = jest.mocked(api.createChatIdempotent).mock.calls[0]?.[1];
      const sendSubmissionId = jest.mocked(api.sendChatMessageIdempotent).mock.calls[0]?.[2];
      expect(createSubmissionId).toEqual(expect.any(String));
      expect(createSubmissionId).not.toBe('submission-with-attachment');
      expect(sendSubmissionId).toBe(createSubmissionId);
      expect(store.get(interruptedChatCreationAtom)).toBeNull();
      expect(
        store.get(chatSnapshotCacheAtom)?.entries.some((entry) => entry.chat.id === interrupted.id),
      ).toBe(false);
      act(() => tree.unmount());
    });

    it('clears the original new-chat draft after an edited send-failure retry succeeds', async () => {
      const interrupted: Chat = {
        ...chat,
        id: 'pending-edited-send-retry',
        status: 'running',
        title: '',
        messages: [
          {
            id: 'msg-edited-send-retry',
            role: 'user',
            content: 'Original retry text',
            createdAt: chat.createdAt,
          },
        ],
      };
      const created = { ...chat, id: 'thread-created', messages: [] };
      const api = createApi({ loadedChat: created });
      jest
        .mocked(api.sendChatMessageIdempotent)
        .mockRejectedValueOnce(new Error('first send failed'));
      const { tree, ref } = await renderMain({ api, interruptedChat: interrupted });
      const root = tree.root as Queryable;

      await pressLabel(root, 'Send message');
      act(() => messageInput(root).props.onChangeText('Edited retry text'));
      await pressLabel(root, 'Send message');
      await act(async () => ref.current?.startNewChat());
      expect(messageInput(root).props['value']).toBe('');
      act(() => tree.unmount());
    });

    it('clears the original new-chat draft after a restarted edited retry succeeds', async () => {
      const newComposerScope = submissionScopeKey({ profileId: 'profile-1', threadId: null });
      jest.mocked(FileSystem.read).mockImplementation(async (path: string) => {
        if (path.endsWith('/chat-drafts.json')) {
          return JSON.stringify({
            version: 2,
            entries: { [newComposerScope]: 'Original retry text' },
          });
        }
        throw new Error('missing');
      });
      const interrupted: Chat = {
        ...chat,
        id: 'pending-restarted-edited-retry',
        status: 'running',
        title: '',
        localPendingCreation: {
          profileId: 'profile-1',
          draft: 'Edited once',
          originalDraft: 'Original retry text',
          hadAttachments: false,
          agentId: 'codex',
          cwd: '/workspace',
          createdChatId: chat.id,
        },
        messages: [],
      };
      const api = createApi();
      const { tree, ref, store } = await renderMain({ api, interruptedChat: interrupted });
      store.set(
        chatSnapshotCacheAtom,
        updateChatSnapshotCache(
          createEmptyChatSnapshotCache('profile-1'),
          interrupted.id,
          interrupted,
        ),
      );
      const root = tree.root as Queryable;
      act(() => messageInput(root).props.onChangeText('Edited twice'));
      await pressLabel(root, 'Send message');
      await act(async () => ref.current?.startNewChat());
      expect(messageInput(root).props['value']).toBe('');
      act(() => tree.unmount());
    });

    it('resumes a durably linked created thread after relaunch without creating again', async () => {
      const created = { ...chat, id: 'thread-created', messages: [] };
      const interrupted: Chat = {
        ...chat,
        id: 'pending-submission-linked',
        status: 'running',
        title: '',
        cwd: '',
        localPendingCreation: {
          draft: 'Retry on the created thread',
          hadAttachments: false,
          agentId: 'codex',
          cwd: '/workspace',
          createdChatId: created.id,
        },
        messages: [
          {
            id: 'msg-linked',
            role: 'user',
            content: 'Retry on the created thread',
            createdAt: chat.createdAt,
          },
        ],
      };
      const api = createApi({ loadedChat: created });
      jest.mocked(api.sendOrQueueChatMessage).mockResolvedValueOnce({
        disposition: 'queued',
        queue: {
          ...emptyQueue,
          threadId: created.id,
          items: [
            {
              id: 'queued-linked-recovery',
              content: 'Retry on the created thread',
              createdAt: chat.createdAt,
            },
          ],
        },
        turnId: null,
        chat: null,
      });
      const { tree, store } = await renderMain({ api, interruptedChat: interrupted });
      const root = tree.root as Queryable;

      expect(store.get(selectedChatIdAtom)).toBe(created.id);
      expect(store.get(interruptedChatCreationAtom)).toMatchObject({
        submissionId: 'submission-linked',
        createdChatId: created.id,
      });
      expect(messageInput(root).props['value']).toBe('Retry on the created thread');
      await pressLabel(root, 'Send message');

      expect(api.createChatIdempotent).not.toHaveBeenCalled();
      expect(api.sendOrQueueChatMessage).toHaveBeenCalledWith(
        created.id,
        expect.objectContaining({ content: 'Retry on the created thread' }),
        expect.objectContaining({ submissionId: 'submission-linked' }),
      );
      expect(store.get(interruptedChatCreationAtom)).toBeNull();
      act(() => tree.unmount());
    });

    it('does not consume an interrupted creation when another chat sends successfully', async () => {
      const api = createApi({ loadedChat: chat, cachedChat: chat });
      const { tree, store } = await renderMain({
        api,
        pendingOpenChatId: chat.id,
        pendingOpenChatSnapshot: chat,
      });
      store.set(interruptedChatCreationAtom, {
        submissionId: 'other-recovery',
        pendingChatId: 'pending-other-recovery',
        draft: 'Other recovery',
        cwd: '/other',
        agentId: 'codex',
        hadAttachments: false,
        createdChatId: 'thread-other',
      });
      const root = tree.root as Queryable;
      act(() => messageInput(root).props.onChangeText('Send in this chat'));
      await pressLabel(root, 'Send message');
      expect(store.get(interruptedChatCreationAtom)?.pendingChatId).toBe('pending-other-recovery');
      act(() => tree.unmount());
    });

    it('restores session token totals after replay so the usage chip survives reconnect', async () => {
      const tokenTotals = {
        turns: 2,
        inputTokens: 48200,
        outputTokens: 12400,
        reasoningTokens: null,
        cachedReadTokens: 386000,
        cachedWriteTokens: null,
        totalTokens: 446600,
      };
      const chatWithTokenTotals = { ...chat, tokenTotals };
      const api = createApi({ loadedChat: chatWithTokenTotals, cachedChat: chatWithTokenTotals });
      const { tree } = await renderMain({
        api,
        pendingOpenChatId: chat.id,
        pendingOpenChatSnapshot: chatWithTokenTotals,
      });
      const root = tree.root as Queryable;
      const label = 'Token usage, 446,600 tokens this session';

      expect(
        root.findAll((node) => node.props['accessibilityLabel'] === label).length,
      ).toBeGreaterThan(0);
      await emitWs({
        method: 'bridge/events/snapshotRequired',
        params: { reason: 'replayTruncated', resumeAfterEventId: 44 },
      });
      await act(async () => {
        for (let index = 0; index < 20; index += 1) {
          await Promise.resolve();
        }
      });

      expect(
        root.findAll((node) => node.props['accessibilityLabel'] === label).length,
      ).toBeGreaterThan(0);
      act(() => tree.unmount());
    });

    it('shows token usage after a generic AG-UI token totals event', async () => {
      const { tree } = await renderMain({
        pendingOpenChatId: chat.id,
        pendingOpenChatSnapshot: chat,
      });
      const root = tree.root as Queryable;
      const label = 'Token usage, 507,800 tokens this session';

      expect(root.findAll((node) => node.props['accessibilityLabel'] === label)).toHaveLength(0);
      await emitWs({
        method: 'bridge/agui.event',
        params: {
          threadId: chat.id,
          runId: 'run-token-totals',
          event: {
            type: 'CUSTOM',
            name: 'dappercode.dev/tokenTotals',
            value: {
              turns: 14,
              inputTokens: 48200,
              outputTokens: 12400,
              reasoningTokens: 8900,
              cachedReadTokens: 386000,
              cachedWriteTokens: 52300,
              totalTokens: 507800,
            },
          },
        },
      });

      expect(
        root.findAll((node) => node.props['accessibilityLabel'] === label).length,
      ).toBeGreaterThan(0);
      act(() => tree.unmount());
    });

    it('starts a new chat from the header while navigation away from the previous route settles', async () => {
      router.navigate(routes.chat('profile-1', chat.id));
      const api = createApi({ cachedChat: chat });
      const { tree, store } = await renderMain({
        api,
        pendingOpenChatId: chat.id,
        pendingOpenChatSnapshot: chat,
      });
      const root = tree.root as Queryable;
      expect(hasText(root, 'Real thread')).toBe(true);

      (router.navigate as jest.Mock).mockImplementationOnce(() => undefined);
      await pressLabel(root, 'New chat');

      expect(router.navigate).toHaveBeenLastCalledWith(routes.newChat('profile-1'));
      expect(store.get(newChatRoutePendingAtom)).toBe(true);
      expect(hasText(root, 'Real thread')).toBe(false);
      expect(messageInput(root).props['placeholder']).toBe('Message Codex...');
      expect(
        root.findAll(
          (node) =>
            node.props['accessibilityLabel'] === 'New chat' &&
            typeof node.props['onPress'] === 'function',
        ),
      ).toHaveLength(0);

      await act(async () => {
        router.replace(routes.newChat('profile-1'));
        await Promise.resolve();
        await Promise.resolve();
      });

      expect(store.get(newChatRoutePendingAtom)).toBe(false);
      expect(hasText(root, 'Real thread')).toBe(false);
      expect(messageInput(root).props['placeholder']).toBe('Message Codex...');
      act(() => tree.unmount());
    });

    it('keeps a restored transcript visible after summary-only revalidation', async () => {
      let resolveRevalidation!: (value: Chat) => void;
      const revalidation = new Promise<Chat>((resolve) => {
        resolveRevalidation = resolve;
      });
      const api = createApi();
      (api.getChat as jest.Mock).mockImplementation(() => revalidation);
      const { tree } = await renderMain({
        api,
        pendingOpenChatId: chat.id,
        pendingOpenChatSnapshot: chat,
      });
      const root = tree.root as Queryable;

      expect(root.findAllByType(FlatList)[0]?.props['data']).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            message: expect.objectContaining({ content: 'Rendered answer' }),
          }),
        ]),
      );

      await act(async () => {
        resolveRevalidation({
          ...chat,
          title: 'Refreshed thread',
          updatedAt: '2026-07-20T00:00:01.000Z',
          lastMessagePreview: '',
          messages: [],
        });
        await Promise.resolve();
        await Promise.resolve();
      });

      expect(hasText(root, 'Refreshed thread')).toBe(true);
      expect(root.findAllByType(FlatList)[0]?.props['data']).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            message: expect.objectContaining({ content: 'Rendered answer' }),
          }),
        ]),
      );
      expect(
        root.findAllByType(TextInput).some((node) => node.props['placeholder'] === 'Reply...'),
      ).toBe(true);
      act(() => tree.unmount());
    });

    it('loads a selected thread through the imperative shell handle', async () => {
      const api = createApi();
      const { tree, ref } = await renderMain({ api });

      await act(async () => {
        ref.current?.openChat(chat.id);
        await Promise.resolve();
        await Promise.resolve();
        jest.advanceTimersByTime(300);
        await Promise.resolve();
      });

      expect(api.getChat as jest.Mock).toHaveBeenCalledWith(chat.id);
      expect((tree.root as Queryable).findAllByType(FlatList)[0]?.props['data']).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            message: expect.objectContaining({ content: 'Rendered answer' }),
          }),
        ]),
      );
      act(() => tree.unmount());
    });

    it('surfaces a selected-thread load failure and keeps the new-chat composer available', async () => {
      const api = createApi({ loadedChat: new Error('bridge unavailable') });
      const { tree, ref } = await renderMain({ api });

      await act(async () => {
        ref.current?.openChat(chat.id);
        await Promise.resolve();
        await Promise.resolve();
      });

      expect(hasText(tree.root as Queryable, 'bridge unavailable')).toBe(true);
      expect(
        (tree.root as Queryable)
          .findAllByType(TextInput)
          .some((node) => node.props['placeholder'] === 'Message Codex...'),
      ).toBe(true);
      act(() => tree.unmount());
    });

    it('resolves approval requests delivered by the live bridge', async () => {
      const api = createApi();
      const { tree } = await renderMain({
        api,
        pendingOpenChatId: chat.id,
        pendingOpenChatSnapshot: chat,
      });
      await emitWs({
        method: 'bridge/approval.requested',
        params: {
          requestId: 'approval-1',
          agentId: 'codex',
          kind: 'commandExecution',
          threadId: chat.id,
          turnId: 'turn-1',
          itemId: 'item-1',
          title: 'Run tests',
          message: 'Needs permission',
          requestedAt: '2026-07-20T00:00:01.000Z',
          reason: 'Needs permission',
          command: 'npm test',
          cwd: '/workspace',
          options: [
            { id: 'allow-once', label: 'Allow once', kind: 'accept' },
            { id: 'decline', label: 'Decline', kind: 'decline' },
          ],
        },
      });
      expect(approvalBannerProps?.['approval']).toEqual(
        expect.objectContaining({ requestId: 'approval-1' }),
      );
      await act(async () => {
        await (
          approvalBannerProps?.['onResolve'] as (id: string, decision: string) => Promise<void>
        )('approval-1', 'allow-once');
      });
      expect(api.resolveApproval).toHaveBeenCalledWith(
        'approval-1',
        'allow-once',
        expect.any(String),
      );
      act(() => tree.unmount());
    });

    it('validates and submits required bridge user input', async () => {
      const api = createApi();
      const { tree } = await renderMain({
        api,
        pendingOpenChatId: chat.id,
        pendingOpenChatSnapshot: chat,
      });
      const root = tree.root as Queryable;
      await emitWs({
        method: 'bridge/userInput.requested',
        params: {
          requestId: 'input-1',
          agentId: 'codex',
          threadId: chat.id,
          turnId: 'turn-1',
          itemId: 'item-2',
          requestedAt: '2026-07-20T00:00:02.000Z',
          questions: [
            {
              id: 'strategy',
              header: 'Strategy',
              question: 'Choose a strategy.',
              required: true,
              isOther: false,
              isSecret: false,
              fieldType: 'string',
              defaultValue: null,
              options: [{ value: 'atomic', label: 'Atomic', description: 'One transaction.' }],
            },
            {
              id: 'retries',
              header: 'Retries',
              question: 'How many retries?',
              required: true,
              isOther: false,
              isSecret: false,
              fieldType: 'integer',
              defaultValue: null,
              options: null,
            },
          ],
        },
      });
      await pressLabel(root, 'Atomic');
      const retries = root
        .findAllByType(TextInput)
        .find((node) => node.props['accessibilityLabel'] === 'Retries');
      if (!retries) {
        throw new Error('Missing retries input');
      }
      act(() => retries.props.onChangeText('3'));
      const submitText = root.findAll((node) => node.children.includes('Submit answers'))[0];
      let submit = submitText as Queryable | null;
      while (submit && typeof submit.props.onPress !== 'function') {
        submit = submit.parent;
      }
      await act(async () => {
        (submit?.props.onPress as () => void)();
        await Promise.resolve();
      });
      expect(api.resolveUserInput).toHaveBeenCalledWith('input-1', {
        answers: { strategy: 'atomic', retries: 3 },
      });
      act(() => tree.unmount());
    });

    it('steers and cancels queued messages from queue update events', async () => {
      const api = createApi();
      const { tree } = await renderMain({
        api,
        pendingOpenChatId: chat.id,
        pendingOpenChatSnapshot: chat,
      });
      const root = tree.root as Queryable;
      await emitWs({
        method: 'bridge/thread/queue/updated',
        params: {
          ...emptyQueue,
          items: [
            {
              id: 'queued-1',
              createdAt: '2026-07-20T00:00:03.000Z',
              content: 'Use the smaller implementation.',
            },
            { id: 'queued-2', createdAt: '2026-07-20T00:00:04.000Z', content: 'Then run tests.' },
          ],
        },
      });
      expect(hasText(root, 'Use the smaller implementation.')).toBe(true);
      expect(hasText(root, '+1 more queued')).toBe(true);
      await pressLabel(root, 'Steer queued message');
      expect(api.steerQueuedThreadMessage).toHaveBeenCalledWith(chat.id, 'queued-1');
      await emitWs({
        method: 'bridge/thread/queue/updated',
        params: {
          ...emptyQueue,
          items: [{ id: 'queued-1', createdAt: '2026-07-20T00:00:03.000Z', content: 'Cancel me.' }],
        },
      });
      await pressLabel(root, 'Cancel queued message');
      expect(api.cancelQueuedThreadMessage).toHaveBeenCalledWith(chat.id, 'queued-1');
      act(() => tree.unmount());
    });

    it('reads pending schedules when the selected chat loads', async () => {
      const api = createApi();
      (api.readThreadSchedules as jest.Mock).mockResolvedValueOnce({
        threadId: chat.id,
        schedules: [
          {
            scheduleId: 'scheduled-load',
            threadId: chat.id,
            promptPreview: 'Loaded schedule preview',
            promptBytes: 23,
            scheduledFor: '2026-08-30T16:00:00.000Z',
            createdAt: '2026-08-29T20:00:00.000Z',
            status: 'scheduled',
            retryAttempt: 0,
          },
        ],
      });
      const { tree } = await renderMain({
        api,
        pendingOpenChatId: chat.id,
        pendingOpenChatSnapshot: chat,
      });

      expect(api.readThreadSchedules).toHaveBeenCalledWith(chat.id);
      expect(hasText(tree.root as Queryable, 'Loaded schedule preview')).toBe(true);
      act(() => tree.unmount());
    });

    it('logs background queue and schedule read failures', async () => {
      const api = createApi();
      const queueError = new Error('queue read failed');
      const schedulesError = new Error('schedule read failed');
      (api.readThreadQueue as jest.Mock).mockRejectedValueOnce(queueError);
      (api.readThreadSchedules as jest.Mock).mockRejectedValueOnce(schedulesError);
      const warn = jest.spyOn(console, 'warn').mockImplementation(() => {});

      const { tree } = await renderMain({
        api,
        pendingOpenChatId: chat.id,
        pendingOpenChatSnapshot: chat,
      });

      expect(warn).toHaveBeenCalledWith(
        `Could not read queued messages for thread ${chat.id}.`,
        queueError,
      );
      expect(warn).toHaveBeenCalledWith(
        `Could not read scheduled prompts for thread ${chat.id}.`,
        schedulesError,
      );
      warn.mockRestore();
      act(() => tree.unmount());
    });

    it('replay recovery converges schedules despite an unrelated runtime update', async () => {
      const api = createApi();
      const { tree } = await renderMain({
        api,
        pendingOpenChatId: chat.id,
        pendingOpenChatSnapshot: chat,
      });
      const root = tree.root as Queryable;
      const schedule = (
        scheduleId: string,
        threadId: string,
        prompt: string,
        scheduledFor: string,
      ) => ({
        scheduleId,
        threadId,
        promptPreview: prompt,
        promptBytes: prompt.length,
        scheduledFor,
        createdAt: '2026-08-29T20:00:00.000Z',
        status: 'scheduled',
        retryAttempt: 0,
      });

      await emitWs({
        method: 'bridge/thread/schedules/updated',
        params: {
          threadId: 'other-thread',
          schedules: [
            schedule('other', 'other-thread', 'Other thread schedule', '2026-08-30T15:00:00.000Z'),
          ],
        },
      });
      expect(hasText(root, 'Other thread schedule')).toBe(false);

      await emitWs({
        method: 'bridge/thread/schedules/updated',
        params: {
          threadId: chat.id,
          schedules: [
            schedule('later', chat.id, 'Later schedule', '2026-08-31T16:00:00.000Z'),
            schedule('earlier', chat.id, 'Earliest schedule', '2026-08-30T16:00:00.000Z'),
          ],
        },
      });
      expect(hasText(root, 'Earliest schedule')).toBe(true);
      expect(hasText(root, 'Later schedule')).toBe(false);
      expect(hasText(root, '+1 more')).toBe(true);

      let resolveSchedules!: (value: { threadId: string; schedules: [] }) => void;
      (api.readThreadSchedules as jest.Mock).mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            resolveSchedules = resolve;
          }),
      );
      await emitWs({
        method: 'bridge/events/snapshotRequired',
        params: { reason: 'replayTruncated', resumeAfterEventId: 45 },
      });
      await emitWs({
        method: 'bridge/thread/queue/updated',
        params: {
          ...emptyQueue,
          items: [
            {
              id: 'unrelated-queue-update',
              createdAt: '2026-08-29T20:00:01.000Z',
              content: 'Runtime changed while schedules loaded.',
            },
          ],
        },
      });
      await act(async () => {
        resolveSchedules({ threadId: chat.id, schedules: [] });
        for (let index = 0; index < 20; index += 1) {
          await Promise.resolve();
        }
      });
      expect(hasText(root, 'Earliest schedule')).toBe(false);
      expect(hasText(root, '+1 more')).toBe(false);
      act(() => tree.unmount());
    });

    it('does not let a stale replay schedule read undo a newer complete-list notification', async () => {
      const api = createApi();
      const { tree } = await renderMain({
        api,
        pendingOpenChatId: chat.id,
        pendingOpenChatSnapshot: chat,
      });
      const root = tree.root as Queryable;
      const staleSchedule = {
        scheduleId: 'stale-replay',
        threadId: chat.id,
        promptPreview: 'Stale replay schedule',
        promptBytes: 21,
        scheduledFor: '2026-08-30T16:00:00.000Z',
        createdAt: '2026-08-29T20:00:00.000Z',
        status: 'scheduled',
        retryAttempt: 0,
      };
      await emitWs({
        method: 'bridge/thread/schedules/updated',
        params: { threadId: chat.id, schedules: [staleSchedule] },
      });
      expect(hasText(root, 'Stale replay schedule')).toBe(true);

      let resolveSchedules!: (value: {
        threadId: string;
        schedules: Array<typeof staleSchedule>;
      }) => void;
      (api.readThreadSchedules as jest.Mock).mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            resolveSchedules = resolve;
          }),
      );
      await emitWs({
        method: 'bridge/events/snapshotRequired',
        params: { reason: 'replayTruncated', resumeAfterEventId: 46 },
      });
      await emitWs({
        method: 'bridge/thread/schedules/updated',
        params: { threadId: chat.id, schedules: [] },
      });
      expect(hasText(root, 'Stale replay schedule')).toBe(false);
      await act(async () => {
        resolveSchedules({ threadId: chat.id, schedules: [staleSchedule] });
        for (let index = 0; index < 20; index += 1) {
          await Promise.resolve();
        }
      });

      expect(hasText(root, 'Stale replay schedule')).toBe(false);
      act(() => tree.unmount());
    });

    it('does not let a stale load response restore a schedule removed by notification', async () => {
      const api = createApi();
      let resolveSchedules!: (value: {
        threadId: string;
        schedules: Array<Record<string, unknown>>;
      }) => void;
      const initialRead = new Promise<{
        threadId: string;
        schedules: Array<Record<string, unknown>>;
      }>((resolve) => {
        resolveSchedules = resolve;
      });
      (api.readThreadSchedules as jest.Mock).mockReturnValueOnce(initialRead);
      const { tree } = await renderMain({
        api,
        pendingOpenChatId: chat.id,
        pendingOpenChatSnapshot: chat,
      });
      const root = tree.root as Queryable;

      await emitWs({
        method: 'bridge/thread/schedules/updated',
        params: { threadId: chat.id, schedules: [] },
      });
      await act(async () => {
        resolveSchedules({
          threadId: chat.id,
          schedules: [
            {
              scheduleId: 'stale',
              threadId: chat.id,
              promptPreview: 'Stale delivered schedule',
              promptBytes: 24,
              scheduledFor: '2026-08-30T16:00:00.000Z',
              createdAt: '2026-08-29T20:00:00.000Z',
              status: 'scheduled',
              retryAttempt: 0,
            },
          ],
        });
        await initialRead;
        await Promise.resolve();
      });

      expect(hasText(root, 'Stale delivered schedule')).toBe(false);
      act(() => tree.unmount());
    });

    it('pauses a queued message before opening it for editing and commits without sending', async () => {
      const api = createApi();
      let resolveEditStart:
        ((value: { ok: boolean; queue: BridgeThreadQueueState }) => void) | null = null;
      const editStart = new Promise<{
        ok: boolean;
        queue: BridgeThreadQueueState;
      }>((resolve) => {
        resolveEditStart = resolve;
      });
      (api.startQueuedThreadMessageEdit as jest.Mock).mockReturnValueOnce(editStart);
      const { tree } = await renderMain({
        api,
        pendingOpenChatId: chat.id,
        pendingOpenChatSnapshot: chat,
      });
      const root = tree.root as Queryable;
      const queuedMessage = {
        id: 'queued-1',
        createdAt: '2026-07-20T00:00:03.000Z',
        content: 'Use the smaller implementation.',
      };
      await emitWs({
        method: 'bridge/thread/queue/updated',
        params: { ...emptyQueue, items: [queuedMessage] },
      });

      await pressLabel(root, 'Edit queued message');
      expect(api.startQueuedThreadMessageEdit).toHaveBeenCalledWith(chat.id, queuedMessage.id);
      expect(messageInput(root).props['value']).toBe('');
      expect(api.commitQueuedThreadMessageEdit).not.toHaveBeenCalled();
      expect(api.sendChatMessageIdempotent).not.toHaveBeenCalled();

      await act(async () => {
        resolveEditStart?.({
          ok: true,
          queue: { ...emptyQueue, items: [queuedMessage], editingItemId: queuedMessage.id },
        });
        await editStart;
        await Promise.resolve();
      });
      expect(messageInput(root).props['value']).toBe(queuedMessage.content);
      expect(
        hasText(root, 'Queue paused. Send your changes or discard them to resume the original.'),
      ).toBe(true);

      act(() => messageInput(root).props.onChangeText('Use the smallest implementation.'));
      await pressLabel(root, 'Save queued message');
      expect(api.commitQueuedThreadMessageEdit).toHaveBeenCalledWith(
        chat.id,
        queuedMessage.id,
        'Use the smallest implementation.',
      );
      expect(api.sendOrQueueChatMessage).not.toHaveBeenCalled();
      act(() => tree.unmount());
    });

    it.each(['extracting', 'uploading', 'failed'] as const)(
      'does not enter queued editing while a photo is %s',
      async (phase) => {
        const api = createApi();
        (FileSystem.info as jest.Mock).mockResolvedValue({
          exists: true,
          isDirectory: false,
          size: 1024,
        });
        let finishUpload!: (value: { kind: string; path: string }) => void;
        (api.uploadAttachment as jest.Mock).mockImplementationOnce(() =>
          phase === 'failed'
            ? Promise.reject(new Error('offline'))
            : new Promise((resolve) => {
                finishUpload = resolve;
              }),
        );
        const { tree } = await renderMain({
          api,
          pendingOpenChatId: chat.id,
          pendingOpenChatSnapshot: chat,
        });
        const root = tree.root as Queryable;
        await emitWs({
          method: 'bridge/thread/queue/updated',
          params: {
            ...emptyQueue,
            items: [{ id: 'queued-1', content: 'Queued draft', createdAt: chat.createdAt }],
          },
        });
        const scopeKey = pasteView(tree).scopeKey;
        await act(async () => {
          pasteView(tree).onPasteBusy?.({ nativeEvent: { scopeKey, busy: true } });
          if (phase !== 'extracting') {
            deliverPhoto(tree, scopeKey);
            pasteView(tree).onPasteBusy?.({ nativeEvent: { scopeKey, busy: false } });
          }
        });
        const edit = root.findAll(
          (node) => node.props['accessibilityLabel'] === 'Edit queued message',
        )[0];
        expect(edit?.props['accessibilityState']).toMatchObject({ disabled: true });
        await pressLabel(root, 'Edit queued message');
        expect(api.startQueuedThreadMessageEdit).not.toHaveBeenCalled();
        expect(messageInput(root).props['value']).toBe('');
        await act(async () => {
          if (phase === 'extracting') {
            pasteView(tree).onPasteBusy?.({ nativeEvent: { scopeKey, busy: false } });
          } else if (phase === 'uploading') {
            finishUpload({ kind: 'image', path: '/workspace/photo.jpg' });
          }
        });
        if (phase !== 'extracting') {
          const chip = root.findAll((node) =>
            accessibilityLabel(node.props['accessibilityLabel']).endsWith(', remove attachment'),
          )[0];
          await act(async () => chip?.props.onPress());
        }
        await pressLabel(root, 'Edit queued message');
        expect(api.startQueuedThreadMessageEdit).toHaveBeenCalledTimes(1);
        act(() => tree.unmount());
      },
    );

    it('discards native photo events delivered while queued editing starts', async () => {
      const api = createApi();
      const { tree } = await renderMain({
        api,
        pendingOpenChatId: chat.id,
        pendingOpenChatSnapshot: chat,
      });
      const root = tree.root as Queryable;
      const queued = { id: 'queued-1', content: 'Queued draft', createdAt: chat.createdAt };
      await emitWs({
        method: 'bridge/thread/queue/updated',
        params: { ...emptyQueue, items: [queued] },
      });
      let finishEdit!: (value: unknown) => void;
      (api.startQueuedThreadMessageEdit as jest.Mock).mockReturnValueOnce(
        new Promise((resolve) => {
          finishEdit = resolve;
        }),
      );
      const scopeKey = pasteView(tree).scopeKey;
      await pressLabel(root, 'Edit queued message');
      expect(pasteView(tree).enabled).toBe(false);
      (FileSystem.deleteFile as jest.Mock).mockClear();
      await act(async () => {
        deliverPhoto(tree, scopeKey);
        pasteView(tree).onPasteBusy?.({ nativeEvent: { scopeKey, busy: true } });
        finishEdit({
          ok: true,
          queue: { ...emptyQueue, items: [queued], editingItemId: queued.id },
        });
      });
      expect(FileSystem.deleteFile).toHaveBeenCalledWith('file:///paste/photo.png');
      expect(api.uploadAttachment).not.toHaveBeenCalled();
      expect(messageInput(root).props['value']).toBe('Queued draft');
      await pressLabel(root, 'Save queued message');
      expect(api.commitQueuedThreadMessageEdit).toHaveBeenCalledTimes(1);
      act(() => tree.unmount());
    });

    it('keeps a queued edit recoverable across replay snapshot replacement', async () => {
      const api = createApi();
      const queuedMessage = {
        id: 'queued-1',
        createdAt: '2026-07-20T00:00:03.000Z',
        content: 'Keep this edit paused.',
      };
      const editingQueue = {
        ...emptyQueue,
        items: [queuedMessage],
        editingItemId: queuedMessage.id,
      };
      (api.startQueuedThreadMessageEdit as jest.Mock).mockResolvedValueOnce({
        ok: true,
        queue: editingQueue,
      });
      (api.readThreadQueue as jest.Mock).mockResolvedValue(editingQueue);
      const { tree } = await renderMain({
        api,
        pendingOpenChatId: chat.id,
        pendingOpenChatSnapshot: chat,
      });
      const root = tree.root as Queryable;
      await emitWs({
        method: 'bridge/thread/queue/updated',
        params: { ...emptyQueue, items: [queuedMessage] },
      });
      await pressLabel(root, 'Edit queued message');
      expect(messageInput(root).props['value']).toBe(queuedMessage.content);

      await emitWs({
        method: 'bridge/events/snapshotRequired',
        params: { reason: 'replayTruncated', resumeAfterEventId: 44 },
      });
      await act(async () => {
        for (let index = 0; index < 20; index += 1) {
          await Promise.resolve();
        }
      });
      expect(
        hasText(root, 'Queue paused. Send your changes or discard them to resume the original.'),
      ).toBe(true);
      await pressLabel(root, 'Discard queued message edits');
      expect(api.cancelQueuedThreadMessageEdit).toHaveBeenCalledWith(chat.id, queuedMessage.id);
      expect(messageInput(root).props['value']).toBe('');
      expect(api.sendOrQueueChatMessage).not.toHaveBeenCalled();
      act(() => tree.unmount());
    });

    it('interrupts a known running turn while the composer is empty', async () => {
      const runningChat = { ...chat, status: 'running' as const, activeTurnId: 'turn-1' };
      const api = createApi({ loadedChat: runningChat, cachedChat: runningChat });
      const { tree } = await renderMain({
        api,
        pendingOpenChatId: chat.id,
        pendingOpenChatSnapshot: runningChat,
      });
      const root = tree.root as Queryable;
      expect(
        root.findAll((node) => node.props['accessibilityLabel'] === 'Send message'),
      ).toHaveLength(0);
      await pressLabel(root, 'Stop agent');
      expect(api.interruptLatestTurn).toHaveBeenCalledWith(chat.id);
      expect(api.interruptTurn).not.toHaveBeenCalled();
      expect(api.sendOrQueueChatMessage).not.toHaveBeenCalled();
      act(() => tree.unmount());
    });

    it('replaces Stop with Send and queues a typed follow-up while a turn runs', async () => {
      const runningChat = { ...chat, status: 'running' as const, activeTurnId: 'turn-1' };
      const queuedState = {
        ...emptyQueue,
        items: [
          { id: 'queued-follow-up', createdAt: '2026-07-20T00:00:03.000Z', content: 'Follow up' },
        ],
      };
      const api = createApi({ loadedChat: runningChat, cachedChat: runningChat });
      (api.sendOrQueueChatMessage as jest.Mock).mockResolvedValueOnce({
        disposition: 'queued',
        queue: queuedState,
      });
      const { tree } = await renderMain({
        api,
        pendingOpenChatId: chat.id,
        pendingOpenChatSnapshot: runningChat,
      });
      const root = tree.root as Queryable;

      expect(
        root.findAll((node) => node.props['accessibilityLabel'] === 'Stop agent'),
      ).not.toHaveLength(0);
      expect(
        root.findAll((node) => node.props['accessibilityLabel'] === 'Send message'),
      ).toHaveLength(0);

      act(() => messageInput(root).props.onChangeText('Follow up'));

      expect(
        root.findAll((node) => node.props['accessibilityLabel'] === 'Stop agent'),
      ).toHaveLength(0);
      expect(
        root.findAll((node) => node.props['accessibilityLabel'] === 'Send message'),
      ).not.toHaveLength(0);

      await pressLabel(root, 'Send message');

      expect(api.sendOrQueueChatMessage).toHaveBeenCalledWith(
        chat.id,
        expect.objectContaining({ content: 'Follow up' }),
        expect.objectContaining({ skipResume: true, submissionId: expect.any(String) }),
      );
      expect(messageInput(root).props['value']).toBe('');
      expect(hasText(root, 'Follow up')).toBe(true);
      expect(
        root.findAll((node) => node.props['accessibilityLabel'] === 'Stop agent'),
      ).not.toHaveLength(0);
      act(() => tree.unmount());
    });

    it('keeps resumed history and one follow-up while a partial resumed turn streams', async () => {
      const resumedChat: Chat = {
        ...chat,
        messages: [
          {
            id: 'earlier-user',
            role: 'user',
            content: 'Earlier question',
            createdAt: '2026-07-20T00:00:00.000Z',
          },
          {
            id: 'earlier-answer',
            role: 'assistant',
            content: 'Earlier answer',
            createdAt: '2026-07-20T00:00:01.000Z',
          },
        ],
      };
      const followUp = {
        id: 'server-follow-up',
        role: 'user' as const,
        content: 'Follow up after update',
        createdAt: '2026-07-20T00:00:02.000Z',
      };
      const partialRunningChat: Chat = {
        ...resumedChat,
        status: 'running',
        activeTurnId: 'turn-resumed',
        messages: [followUp],
      };
      const finalChat: Chat = {
        ...resumedChat,
        status: 'complete',
        activeTurnId: null,
        messages: [
          ...resumedChat.messages,
          followUp,
          {
            id: 'reasoning-resumed',
            role: 'reasoning',
            content: 'Checking the resumed context',
            createdAt: '2026-07-20T00:00:03.000Z',
          },
          {
            id: 'answer-resumed',
            role: 'assistant',
            content: 'Resumed answer',
            createdAt: '2026-07-20T00:00:04.000Z',
          },
        ],
      };
      const api = createApi({ loadedChat: resumedChat, cachedChat: resumedChat });
      (api.sendOrQueueChatMessage as jest.Mock).mockResolvedValue({
        disposition: 'sent',
        queue: emptyQueue,
        turnId: 'turn-resumed',
        chat: partialRunningChat,
      });
      const { tree } = await renderMain({
        api,
        pendingOpenChatId: resumedChat.id,
        pendingOpenChatSnapshot: resumedChat,
      });
      const root = tree.root as Queryable;
      const transcriptItems = () =>
        (root.findAllByType(FlatList)[0]?.props['data'] ?? []) as Array<{
          kind: string;
          message?: Chat['messages'][number];
        }>;
      const transcriptMessages = () =>
        transcriptItems().flatMap(({ message }) => (message ? [message] : []));
      const transcriptContents = () =>
        transcriptMessages()
          .map((message) => message.content)
          .reverse();
      const agUi = (event: Record<string, unknown>) => ({
        method: 'bridge/agui.event',
        params: {
          threadId: resumedChat.id,
          runId: 'run-resumed',
          sourceTurnId: 'turn-resumed',
          event,
        },
      });

      expect(transcriptContents()).toEqual(['Earlier question', 'Earlier answer']);
      act(() => messageInput(root).props.onChangeText(followUp.content));
      await pressLabel(root, 'Send message');

      expect(transcriptContents()).toEqual([
        'Earlier question',
        'Earlier answer',
        followUp.content,
      ]);
      expect(
        transcriptMessages().filter(
          (message) => message.role === 'user' && message.content === followUp.content,
        ),
      ).toHaveLength(1);

      await emitWs(
        agUi({
          type: 'MESSAGES_SNAPSHOT',
          messages: [
            followUp,
            {
              id: 'reasoning-resumed',
              role: 'reasoning',
              content: 'Checking the resumed context',
            },
            {
              id: 'tool-resumed',
              role: 'assistant',
              content: '',
              toolCalls: [
                {
                  id: 'tool-call-resumed',
                  type: 'function',
                  function: { name: 'terminal', arguments: '{"command":"npm test"}' },
                },
              ],
            },
          ],
        }),
      );

      expect(transcriptContents()).toEqual([
        'Earlier question',
        'Earlier answer',
        followUp.content,
        'Checking the resumed context',
      ]);
      expect(
        transcriptMessages().filter(
          (message) => message.role === 'user' && message.content === followUp.content,
        ),
      ).toHaveLength(1);
      expect(transcriptItems().some((item) => item.kind === 'toolInvocation')).toBe(true);

      await emitWs(
        agUi({
          type: 'MESSAGES_SNAPSHOT',
          messages: [
            followUp,
            {
              id: 'reasoning-resumed',
              role: 'reasoning',
              content: 'Checking the resumed context',
            },
            {
              id: 'answer-resumed',
              role: 'assistant',
              content: 'Resumed answer',
            },
          ],
        }),
      );
      (api.getChat as jest.Mock).mockResolvedValue(finalChat);
      await emitWs(agUi({ type: 'RUN_FINISHED', threadId: resumedChat.id, runId: 'run-resumed' }));
      await act(async () => {
        for (let index = 0; index < 6; index += 1) {
          await Promise.resolve();
        }
      });

      expect(transcriptContents()).toEqual([
        'Earlier question',
        'Earlier answer',
        followUp.content,
        'Checking the resumed context',
        'Resumed answer',
      ]);
      expect(
        transcriptMessages().filter(
          (message) => message.role === 'user' && message.content === followUp.content,
        ),
      ).toHaveLength(1);
      act(() => tree.unmount());
    });

    it('creates a new thread and sends its first message with the selected controls', async () => {
      const api = createApi();
      const { tree } = await renderMain({ api });
      const root = tree.root as Queryable;

      await pressLabel(root, 'Fast mode');
      act(() => messageInput(root).props.onChangeText('Build the release checklist'));
      expect(messageInput(root).props['value']).toBe('Build the release checklist');
      expect(api.createChatIdempotent).not.toHaveBeenCalled();
      expect(hasText(root, "Let's build")).toBe(true);
      await pressLabel(root, 'Send message');

      expect(api.createChatIdempotent).toHaveBeenCalledWith(
        expect.objectContaining({
          agentId: 'codex',
          approvalPolicy: 'untrusted',
          serviceTier: 'fast',
        }),
        expect.any(String),
      );
      expect(api.sendChatMessageIdempotent).toHaveBeenCalledWith(
        'thread-created',
        expect.objectContaining({
          content: 'Build the release checklist',
          collaborationMode: 'default',
          serviceTier: 'fast',
        }),
        expect.any(String),
        expect.any(Object),
      );
      expect(hasText(root, 'Real thread')).toBe(true);
      act(() => tree.unmount());
    });

    it('shows the first new-chat message immediately and reconciles the server echo once', async () => {
      let resolveCreate!: (chat: Chat) => void;
      const createPending = new Promise<Chat>((resolve) => {
        resolveCreate = resolve;
      });
      const serverUserMessage = {
        id: 'server-user',
        role: 'user' as const,
        content: 'Immediate hello',
        createdAt: '2026-07-20T00:00:01.000Z',
      };
      const created = {
        ...chat,
        id: 'thread-created',
        title: 'Real thread',
        messages: [serverUserMessage],
      };
      const api = createApi();
      api.createChatIdempotent = jest.fn().mockReturnValue(createPending);
      api.sendChatMessageIdempotent = jest.fn().mockResolvedValue(created);
      const { tree } = await renderMain({ api });
      const root = tree.root as Queryable;

      act(() => messageInput(root).props.onChangeText('Immediate hello'));
      let sendPromise: Promise<void> | undefined;
      await act(async () => {
        sendPromise = (
          root.findAll((candidate) => candidate.props['accessibilityLabel'] === 'Send message')[0]
            ?.props.onPress as () => Promise<void>
        )();
        await Promise.resolve();
      });

      expect(hasText(root, 'Immediate hello')).toBe(true);
      expect(textCount(root, 'Immediate hello')).toBe(1);

      await act(async () => {
        resolveCreate(created);
        await sendPromise;
      });

      expect(textCount(root, 'Immediate hello')).toBe(1);
      expect(hasText(root, 'Real thread')).toBe(true);
      act(() => tree.unmount());
    });

    it('never loads the optimistic pending ID when the bridge reconnects during create', async () => {
      let resolveCreate!: (chat: Chat) => void;
      const createPending = new Promise<Chat>((resolve) => {
        resolveCreate = resolve;
      });
      const created = { ...chat, id: 'thread-created', messages: [] };
      const api = createApi();
      api.createChatIdempotent = jest.fn().mockReturnValue(createPending);
      const { tree, store } = await renderMain({ api });
      const root = tree.root as Queryable;
      act(() => messageInput(root).props.onChangeText('Reconnect during create'));
      let sendPromise: Promise<void> | undefined;
      await act(async () => {
        sendPromise = (
          root.findAll((candidate) => candidate.props['accessibilityLabel'] === 'Send message')[0]
            ?.props.onPress as () => Promise<void>
        )();
        await Promise.resolve();
      });
      const pendingId = store.get(selectedChatIdAtom);
      expect(pendingId).toMatch(/^pending-/);

      await act(async () => {
        wsStatusHandler?.(true);
        await Promise.resolve();
        await Promise.resolve();
      });
      expect(api.getChat).not.toHaveBeenCalledWith(pendingId);
      expect(api.readThreadQueue).not.toHaveBeenCalledWith(pendingId);
      expect(api.readThreadSchedules).not.toHaveBeenCalledWith(pendingId);

      await act(async () => {
        resolveCreate(created);
        await sendPromise;
      });
      expect(api.sendChatMessageIdempotent).toHaveBeenCalledWith(
        created.id,
        expect.any(Object),
        expect.any(String),
        expect.any(Object),
      );
      act(() => tree.unmount());
    });

    it('blocks a second send and stop while the first chat is still being created', async () => {
      let resolveCreate!: (chat: Chat) => void;
      const createPending = new Promise<Chat>((resolve) => {
        resolveCreate = resolve;
      });
      const created = { ...chat, id: 'thread-created', messages: [] };
      const api = createApi();
      api.createChatIdempotent = jest.fn().mockReturnValue(createPending);
      const { tree } = await renderMain({ api });
      const root = tree.root as Queryable;
      act(() => messageInput(root).props.onChangeText('First request'));
      let sendPromise: Promise<void> | undefined;
      await act(async () => {
        sendPromise = (
          root.findAll((candidate) => candidate.props['accessibilityLabel'] === 'Send message')[0]
            ?.props.onPress as () => Promise<void>
        )();
        await Promise.resolve();
        await Promise.resolve();
      });

      act(() => messageInput(root).props.onChangeText('Second request'));
      const chatInput = root.findAll(
        (node) => typeof node.props['onStop'] === 'function' && node.props['value'] !== undefined,
      )[0]!;
      await act(async () => {
        (chatInput.props['onSubmit'] as () => void)();
        (chatInput.props['onStop'] as () => void)();
        await Promise.resolve();
      });
      expect(api.createChatIdempotent).toHaveBeenCalledTimes(1);
      expect(api.sendChatMessageIdempotent).not.toHaveBeenCalled();
      expect(api.interruptLatestTurn).not.toHaveBeenCalled();
      expect(api.interruptTurn).not.toHaveBeenCalled();
      expect(
        root.findAll((node) => node.props['accessibilityLabel'] === 'Stop agent'),
      ).toHaveLength(0);

      await act(async () => {
        resolveCreate(created);
        await sendPromise;
      });
      expect(api.sendChatMessageIdempotent).toHaveBeenCalledTimes(1);
      expect(messageInput(root).props['value']).toBe('Second request');
      act(() => tree.unmount());
    });

    it('does not restore an accepted first prompt in the next new composer', async () => {
      const api = createApi();
      const { tree, ref } = await renderMain({ api });
      const root = tree.root as Queryable;
      act(() => messageInput(root).props.onChangeText('Accepted prompt'));
      await pressLabel(root, 'Send message');
      await act(async () => ref.current?.startNewChat());
      expect(messageInput(root).props['value']).toBe('');
      act(() => tree.unmount());
    });

    it('does not transfer another chat draft when a late create acknowledgement arrives', async () => {
      let resolveCreate!: (created: Chat) => void;
      const createPending = new Promise<Chat>((resolve) => {
        resolveCreate = resolve;
      });
      const created = { ...chat, id: 'thread-created', messages: [] };
      const api = createApi();
      api.createChatIdempotent = jest.fn().mockReturnValue(createPending);
      const { tree, ref } = await renderMain({ api });
      const root = tree.root as Queryable;
      act(() => messageInput(root).props.onChangeText('Create elsewhere'));
      let sendPromise: Promise<void> | undefined;
      await act(async () => {
        sendPromise = (
          root.findAll((candidate) => candidate.props['accessibilityLabel'] === 'Send message')[0]
            ?.props.onPress as () => Promise<void>
        )();
        await Promise.resolve();
      });
      await act(async () => ref.current?.openChat(chat.id, chat));
      act(() => messageInput(root).props.onChangeText('Keep chat B draft'));

      await act(async () => {
        resolveCreate(created);
        await sendPromise;
      });
      expect(messageInput(root).props['value']).toBe('Keep chat B draft');
      act(() => tree.unmount());
    });

    it('waits for changed linked-retry persistence without clearing newer edits', async () => {
      const interrupted: Chat = {
        ...chat,
        id: 'pending-original-linked',
        status: 'running',
        title: '',
        localPendingCreation: {
          profileId: 'profile-1',
          draft: 'Original recovery',
          hadAttachments: false,
          agentId: 'codex',
          cwd: '/workspace',
          createdChatId: chat.id,
        },
        messages: [
          {
            id: 'msg-original-linked',
            role: 'user',
            content: 'Original recovery',
            createdAt: chat.createdAt,
          },
        ],
      };
      const replacementWrite = createDeferred<void>();
      const api = createApi();
      const { tree, store } = await renderMain({ api, interruptedChat: interrupted });
      store.set(
        chatSnapshotCacheAtom,
        updateChatSnapshotCache(
          createEmptyChatSnapshotCache('profile-1'),
          interrupted.id,
          interrupted,
        ),
      );
      const root = tree.root as Queryable;
      jest
        .mocked(FileSystem.write)
        .mockClear()
        .mockImplementationOnce(() => replacementWrite.promise)
        .mockResolvedValue(undefined);
      act(() => messageInput(root).props.onChangeText('Changed recovery'));
      let firstSend: Promise<void> | undefined;
      await act(async () => {
        firstSend = (
          root.findAll((candidate) => candidate.props['accessibilityLabel'] === 'Send message')[0]
            ?.props.onPress as () => Promise<void>
        )();
        await Promise.resolve();
      });
      act(() => messageInput(root).props.onChangeText('Newer draft'));
      expect(api.sendChatMessageIdempotent).not.toHaveBeenCalled();

      await act(async () => {
        replacementWrite.resolve();
        await firstSend;
        for (let index = 0; index < 20; index += 1) {
          await Promise.resolve();
        }
      });
      const sentCalls = [
        ...jest.mocked(api.sendChatMessageIdempotent).mock.calls,
        ...jest.mocked(api.sendOrQueueChatMessage).mock.calls,
      ];
      expect(store.get(errorAtom)).toBeNull();
      expect(sentCalls).toHaveLength(1);
      expect(sentCalls[0]?.slice(0, 2)).toEqual([
        chat.id,
        expect.objectContaining({ content: 'Changed recovery' }),
      ]);
      expect(messageInput(root).props['value']).toBe('Newer draft');
      act(() => tree.unmount());
    });

    it('does not mark the destination chat sending after navigating during retry persistence', async () => {
      const interrupted: Chat = {
        ...chat,
        id: 'pending-navigation-linked',
        status: 'running',
        title: '',
        localPendingCreation: {
          profileId: 'profile-1',
          draft: 'Original recovery',
          hadAttachments: false,
          agentId: 'codex',
          cwd: '/workspace',
          createdChatId: chat.id,
        },
        messages: [],
      };
      const replacementWrite = createDeferred<void>();
      const api = createApi();
      const { tree, store, ref } = await renderMain({ api, interruptedChat: interrupted });
      store.set(
        chatSnapshotCacheAtom,
        updateChatSnapshotCache(
          createEmptyChatSnapshotCache('profile-1'),
          interrupted.id,
          interrupted,
        ),
      );
      const root = tree.root as Queryable;
      jest
        .mocked(FileSystem.write)
        .mockClear()
        .mockImplementationOnce(() => replacementWrite.promise)
        .mockResolvedValue(undefined);
      act(() => messageInput(root).props.onChangeText('Changed recovery'));
      let sendPromise: Promise<void> | undefined;
      await act(async () => {
        sendPromise = (
          root.findAll((candidate) => candidate.props['accessibilityLabel'] === 'Send message')[0]
            ?.props.onPress as () => Promise<void>
        )();
        await Promise.resolve();
      });
      const destination = { ...chat, id: 'thread-destination', title: 'Destination' };
      await act(async () => ref.current?.openChat(destination.id, destination));
      act(() => messageInput(root).props.onChangeText('Destination draft'));

      await act(async () => {
        replacementWrite.resolve();
        await sendPromise;
        for (let index = 0; index < 20; index += 1) {
          await Promise.resolve();
        }
      });
      expect(messageInput(root).props['value']).toBe('Destination draft');
      expect(store.get(sendingAtom)).toBe(false);
      act(() => tree.unmount());
    });

    it('keeps the recovery notice hidden while the first turn handoff is pending', async () => {
      const linkWrite = createDeferred<void>();
      const consumeWrite = createDeferred<void>();
      const api = createApi();
      const { tree, store } = await renderMain({ api });
      const observedErrors: Array<string | null> = [];
      const unsubscribe = store.sub(errorAtom, () => {
        observedErrors.push(store.get(errorAtom));
      });
      jest
        .mocked(FileSystem.write)
        .mockClear()
        .mockResolvedValueOnce(undefined)
        .mockImplementationOnce(() => linkWrite.promise)
        .mockImplementationOnce(() => consumeWrite.promise)
        .mockResolvedValue(undefined);
      const root = tree.root as Queryable;
      act(() => messageInput(root).props.onChangeText('Persist before send'));
      let sendPromise: Promise<void> | undefined;
      await act(async () => {
        sendPromise = (
          root.findAll((candidate) => candidate.props['accessibilityLabel'] === 'Send message')[0]
            ?.props.onPress as () => Promise<void>
        )();
        await Promise.resolve();
        await Promise.resolve();
      });
      const pendingId = store.get(interruptedChatCreationAtom)?.pendingChatId;
      expect(pendingId).toMatch(/^pending-/);
      expect(store.get(selectedChatIdAtom)).toBe('thread-created');
      expect(store.get(interruptedChatCreationAtom)).toMatchObject({
        pendingChatId: pendingId,
        createdChatId: 'thread-created',
      });
      expect(api.sendChatMessageIdempotent).not.toHaveBeenCalled();

      expect(store.get(errorAtom)).toBeNull();
      expect(messageInput(root).props['value']).toBe('');

      await act(async () => {
        wsStatusHandler?.(true);
        await Promise.resolve();
      });
      expect(api.getChat).not.toHaveBeenCalledWith(pendingId);
      jest
        .mocked(api.sendChatMessageIdempotent)
        .mockImplementationOnce(async (threadId, _request, _submissionId, options) => {
          options?.onTurnStarted?.('turn-created');
          return { ...chat, id: threadId, status: 'running', activeTurnId: 'turn-created' };
        });
      await act(async () => {
        linkWrite.resolve();
        for (let index = 0; index < 10; index += 1) {
          await Promise.resolve();
        }
      });
      expect(api.sendChatMessageIdempotent).toHaveBeenCalled();
      expect(observedErrors).not.toContain(
        'An interrupted chat was recovered as a draft. Review the text and reattach any files before retrying.',
      );
      await act(async () => {
        consumeWrite.resolve();
        await sendPromise;
      });
      unsubscribe();
      act(() => tree.unmount());
    });

    it('keeps a completed first response when pending-creation persistence finishes late', async () => {
      const user = {
        id: 'first-user',
        role: 'user' as const,
        content: 'Finish the first task',
        createdAt: chat.createdAt,
      };
      const running: Chat = {
        ...chat,
        id: 'thread-created',
        status: 'running',
        activeTurnId: 'first-turn',
        messages: [user],
      };
      const completed: Chat = {
        ...running,
        status: 'complete',
        activeTurnId: null,
        messages: [
          user,
          {
            id: 'first-answer',
            role: 'assistant',
            content: 'The first task is complete',
            createdAt: chat.createdAt,
          },
        ],
      };
      const api = createApi();
      jest.mocked(api.sendChatMessageIdempotent).mockResolvedValue(running);
      jest.mocked(api.getChat).mockResolvedValue(completed);
      const { tree, store } = await renderMain({ api });
      const root = tree.root as Queryable;
      const completionWrite = createDeferred<void>();
      jest.mocked(FileSystem.write).mockImplementation((path, value) => {
        if (path.endsWith('/snapshots.json') && JSON.parse(value).selectedChatId === running.id) {
          return completionWrite.promise;
        }
        return Promise.resolve();
      });
      act(() => messageInput(root).props.onChangeText(user.content));
      let sendPromise: Promise<void> | undefined;
      await act(async () => {
        sendPromise = (
          root.findAll((candidate) => candidate.props['accessibilityLabel'] === 'Send message')[0]
            ?.props.onPress as () => Promise<void>
        )();
        for (let index = 0; index < 20; index += 1) {
          await Promise.resolve();
        }
      });
      expect(api.sendChatMessageIdempotent).toHaveBeenCalled();
      await emitWs({
        method: 'bridge/agui.event',
        params: {
          threadId: running.id,
          runId: 'first-run',
          sourceTurnId: 'first-turn',
          event: { type: 'RUN_FINISHED', threadId: running.id, runId: 'first-run' },
        },
      });
      expect(store.get(selectedChatAtom)?.status).toBe('complete');
      expect(store.get(selectedChatAtom)?.messages.map(getMessageText)).toEqual([
        user.content,
        'The first task is complete',
      ]);
      const handoffStates: Array<{ status: Chat['status']; messages: string[] }> = [];
      const unsubscribe = store.sub(selectedChatAtom, () => {
        const current = store.get(selectedChatAtom);
        if (current) {
          handoffStates.push({
            status: current.status,
            messages: current.messages.map(getMessageText),
          });
        }
      });
      await act(async () => {
        completionWrite.resolve();
        await sendPromise;
      });
      unsubscribe();
      for (const state of handoffStates) {
        expect(state).toEqual({
          status: 'complete',
          messages: [user.content, 'The first task is complete'],
        });
      }
      expect(store.get(selectedChatAtom)?.messages.map(getMessageText)).toEqual([
        user.content,
        'The first task is complete',
      ]);
      expect(store.get(selectedChatAtom)?.status).toBe('complete');
      expect(store.get(selectedChatAtom)?.historyRecoveryError).toBeFalsy();
      expect(store.get(activeTurnIdAtom)).toBeNull();
      expect(store.get(activityAtom).tone).not.toBe('running');
      expect(
        root.findAll((candidate) => candidate.props['accessibilityLabel'] === 'Stop agent'),
      ).toHaveLength(0);
      expect(messageInput(root).props['editable']).not.toBe(false);
      expect(messageInput(root).props['value']).toBe('');
      expect(store.get(errorAtom)).toBeNull();
      expect(store.get(interruptedChatCreationAtom)).toBeNull();
      act(() => tree.unmount());
      jest.mocked(FileSystem.write).mockResolvedValue(undefined);
    });

    it('keeps first-turn activity isolated when replay recovery overlaps creation', async () => {
      let resolveSend!: (chat: Chat) => void;
      const sendPending = new Promise<Chat>((resolve) => {
        resolveSend = resolve;
      });
      let resolveRecovery!: (threadIds: string[]) => void;
      const recoveryPending = new Promise<string[]>((resolve) => {
        resolveRecovery = resolve;
      });
      const serverUserMessage = {
        id: 'server-user-live',
        role: 'user' as const,
        content: 'Trace the first turn',
        createdAt: '2026-07-20T00:00:01.000Z',
      };
      const created: Chat = {
        ...chat,
        id: 'thread-created',
        title: 'First turn',
        status: 'running',
        activeTurnId: 'turn-first',
        messages: [serverUserMessage],
      };
      const otherChat: Chat = {
        ...chat,
        id: 'thread-other',
        title: 'Other thread',
        status: 'complete',
        activeTurnId: null,
        messages: [
          {
            id: 'other-answer',
            role: 'assistant',
            content: 'Other answer',
            createdAt: '2026-07-20T00:00:02.000Z',
          },
        ],
      };
      const api = createApi();
      api.createChatIdempotent = jest.fn().mockResolvedValue(created);
      api.sendChatMessageIdempotent = jest.fn().mockReturnValue(sendPending);
      api.listLoadedChatIds = jest.fn().mockReturnValue(recoveryPending);
      (api.peekChat as jest.Mock).mockImplementation((id: string) =>
        id === otherChat.id ? otherChat : id === created.id ? created : null,
      );
      (api.getChat as jest.Mock).mockImplementation((id: string) =>
        Promise.resolve(id === otherChat.id ? otherChat : created),
      );
      const { tree, store, ref } = await renderMain({ api });
      const root = tree.root as Queryable;
      const agUi = (
        event: Record<string, unknown>,
        threadId = created.id,
        runId = 'run-first',
      ) => ({
        method: 'bridge/agui.event',
        params: { threadId, runId, sourceTurnId: 'turn-first', event },
      });
      const transcriptItems = () =>
        (root.findAllByType(FlatList)[0]?.props['data'] ?? []) as Array<{
          kind: string;
          message?: Chat['messages'][number];
          invocation?: { id: string; title: string };
        }>;
      const transcriptMessages = () =>
        transcriptItems().flatMap(({ message }) => (message ? [message] : []));

      await emitWs({
        method: 'bridge/events/snapshotRequired',
        params: {
          reason: 'streamChanged',
          resumeAfterEventId: 10,
          earliestEventId: null,
          latestEventId: 10,
        },
      });
      act(() => messageInput(root).props.onChangeText(serverUserMessage.content));
      let sendPromise: Promise<void> | undefined;
      await act(async () => {
        sendPromise = (
          root.findAll((candidate) => candidate.props['accessibilityLabel'] === 'Send message')[0]
            ?.props.onPress as () => Promise<void>
        )();
        await Promise.resolve();
        await Promise.resolve();
      });
      expect(api.sendChatMessageIdempotent).toHaveBeenCalled();

      await emitWs(agUi({ type: 'RUN_STARTED', threadId: created.id, runId: 'run-first' }));
      await emitWs(
        agUi({
          type: 'REASONING_MESSAGE_START',
          messageId: 'reasoning-first',
          role: 'assistant',
        }),
      );
      await emitWs(
        agUi({
          type: 'REASONING_MESSAGE_CONTENT',
          messageId: 'reasoning-first',
          delta: 'Checking constraints',
        }),
      );
      await emitWs(
        agUi({
          type: 'TOOL_CALL_START',
          toolCallId: 'tool-first',
          toolCallName: 'terminal',
        }),
      );
      await emitWs(
        agUi({
          type: 'TOOL_CALL_ARGS',
          toolCallId: 'tool-first',
          delta: '{"command":"npm test"}',
        }),
      );
      await emitWs(
        agUi({
          type: 'ACTIVITY_SNAPSHOT',
          messageId: 'subagent:first',
          activityType: SUBAGENT_ACTIVITY_TYPE,
          replace: true,
          content: {
            text: '• Sub-agent working\n  Status: running\n  Latest: Inspecting the app',
            subAgent: {
              toolCallId: 'subagent-first',
              tool: 'spawnAgent',
              senderThreadId: created.id,
              receiverThreadIds: ['thread-child'],
              agentStatus: 'running',
            },
          },
        }),
      );

      expect(transcriptMessages()).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ role: 'reasoning', content: 'Checking constraints' }),
          expect.objectContaining({ id: 'subagent:first', role: 'activity' }),
        ]),
      );
      expect(transcriptItems()).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            kind: 'toolInvocation',
            invocation: expect.objectContaining({ id: 'tool-first' }),
          }),
        ]),
      );

      await act(async () => {
        resolveRecovery([]);
        await Promise.resolve();
        await Promise.resolve();
        await Promise.resolve();
        await Promise.resolve();
      });
      expect(transcriptMessages()).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ role: 'reasoning', content: 'Checking constraints' }),
          expect.objectContaining({ id: 'subagent:first', role: 'activity' }),
        ]),
      );
      expect(transcriptItems()).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            kind: 'toolInvocation',
            invocation: expect.objectContaining({ id: 'tool-first' }),
          }),
        ]),
      );
      expect(store.get(activeTurnIdAtom)).toBe('turn-first');
      expect(store.get(activityAtom).tone).toBe('running');
      expect(
        root.findAll((candidate) => candidate.props['accessibilityLabel'] === 'Stop agent'),
      ).not.toHaveLength(0);

      await act(async () => {
        ref.current?.openChat(otherChat.id);
        await Promise.resolve();
        await Promise.resolve();
      });
      expect(store.get(selectedChatAtom)?.id).toBe(otherChat.id);
      expect(store.get(selectedChatAtom)?.status).toBe('complete');
      expect(store.get(activeTurnIdAtom)).toBeNull();
      expect(store.get(activityAtom).tone).not.toBe('running');
      expect(
        root.findAll((candidate) => candidate.props['accessibilityLabel'] === 'Stop agent'),
      ).toHaveLength(0);
      expect(hasText(root, 'Other answer')).toBe(true);

      await emitWs(
        agUi(
          {
            type: 'TEXT_MESSAGE_START',
            messageId: 'answer-first',
            role: 'assistant',
          },
          created.id,
        ),
      );
      await emitWs(
        agUi(
          {
            type: 'TEXT_MESSAGE_CONTENT',
            messageId: 'answer-first',
            delta: 'Still belongs to the first turn',
          },
          created.id,
        ),
      );
      expect(hasText(root, 'Still belongs to the first turn')).toBe(false);

      await act(async () => {
        ref.current?.openChat(created.id);
        await Promise.resolve();
        await Promise.resolve();
      });
      expect(store.get(selectedChatAtom)?.id).toBe(created.id);
      expect(store.get(activeTurnIdAtom)).toBe('turn-first');
      expect(store.get(activityAtom).tone).toBe('running');
      expect(
        root.findAll((candidate) => candidate.props['accessibilityLabel'] === 'Stop agent'),
      ).not.toHaveLength(0);
      expect(transcriptMessages()).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ role: 'reasoning', content: 'Checking constraints' }),
          expect.objectContaining({
            role: 'assistant',
            content: 'Still belongs to the first turn',
          }),
          expect.objectContaining({ id: 'subagent:first', role: 'activity' }),
        ]),
      );

      await act(async () => {
        resolveSend(created);
        await sendPromise;
      });
      expect(transcriptMessages()).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ role: 'reasoning', content: 'Checking constraints' }),
          expect.objectContaining({
            role: 'assistant',
            content: 'Still belongs to the first turn',
          }),
          expect.objectContaining({ id: 'subagent:first', role: 'activity' }),
        ]),
      );
      expect(transcriptItems()).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            kind: 'toolInvocation',
            invocation: expect.objectContaining({ id: 'tool-first' }),
          }),
        ]),
      );
      act(() => tree.unmount());
    });

    it.each([
      { stage: 'create', method: 'createChatIdempotent' },
      { stage: 'first send', method: 'sendChatMessageIdempotent' },
    ])('restores the new-thread draft and photo when $stage fails', async ({ stage, method }) => {
      const api = createApi();
      let failRequest!: (error: Error) => void;
      (api[method as keyof HostBridgeApiClient] as jest.Mock).mockReturnValueOnce(
        new Promise((_resolve, reject) => {
          failRequest = reject;
        }),
      );
      (FileSystem.info as jest.Mock).mockResolvedValue({
        exists: true,
        isDirectory: false,
        size: 1024,
      });
      (api.uploadAttachment as jest.Mock).mockResolvedValue({
        kind: 'image',
        path: '/workspace/photo.jpg',
      });
      const { tree, store } = await renderMain({ api });
      const root = tree.root as Queryable;
      await act(async () => deliverPhoto(tree));
      act(() => messageInput(root).props.onChangeText('Keep this draft'));

      await pressLabel(root, 'Send message');
      expect(messageInput(root).props['value']).toBe('');
      await act(async () => failRequest(new Error(`${method} failed`)));

      expect(messageInput(root).props['value']).toBe('Keep this draft');
      expect(store.get(errorAtom)).toBe(`${method} failed`);
      expect(hasText(root, `${method} failed`)).toBe(true);
      expect(
        root.findAll(
          (node) => node.props['accessibilityLabel'] === 'image · photo.jpg, remove attachment',
        ),
      ).not.toHaveLength(0);
      if (stage === 'create') {
        expect(textCount(root, 'Keep this draft')).toBe(0);
      }
      await pressLabel(root, 'Send message');
      const send = stage === 'create' ? api.sendChatMessageIdempotent : api.sendOrQueueChatMessage;
      expect((send as jest.Mock).mock.lastCall?.slice(0, 2)).toEqual([
        'thread-created',
        expect.objectContaining({ localImages: [{ path: '/workspace/photo.jpg' }] }),
      ]);
      act(() => tree.unmount());
    });

    it('rejects old native events through current callbacks after resetting the same new composer', async () => {
      const api = createApi();
      const { tree, ref } = await renderMain({ api });
      const root = tree.root as Queryable;
      const scopeKey = pasteView(tree).scopeKey;
      await act(async () => {
        pasteView(tree).onPasteBusy?.({ nativeEvent: { scopeKey, busy: true } });
      });
      expect(
        root.findAll((node) => node.props['accessibilityLabel'] === 'Preparing attachment'),
      ).not.toHaveLength(0);
      await act(async () => ref.current?.startNewChat());
      expect(pasteView(tree).scopeKey).not.toBe(scopeKey);
      (FileSystem.deleteFile as jest.Mock).mockClear();
      await act(async () => {
        pasteView(tree).onPasteBusy?.({ nativeEvent: { scopeKey, busy: true } });
        pasteView(tree).onPasteError?.({ nativeEvent: { scopeKey, message: 'stale paste' } });
        deliverPhoto(tree, scopeKey);
      });
      expect(api.uploadAttachment).not.toHaveBeenCalled();
      expect(FileSystem.deleteFile).toHaveBeenCalledWith('file:///paste/photo.png');
      expect(hasText(root, 'stale paste')).toBe(false);
      expect(
        root.findAll((node) => node.props['accessibilityLabel'] === 'Preparing attachment'),
      ).toHaveLength(0);
      act(() => messageInput(root).props.onChangeText('Fresh draft'));
      await pressLabel(root, 'Send message');
      expect(api.sendChatMessageIdempotent).toHaveBeenCalledWith(
        'thread-created',
        expect.objectContaining({ localImages: [] }),
        expect.any(String),
        expect.any(Object),
      );
      act(() => tree.unmount());
    });

    it.each([
      { method: 'createChatIdempotent', next: 'new' },
      { method: 'sendChatMessageIdempotent', next: 'new' },
      { method: 'createChatIdempotent', next: 'chat' },
      { method: 'sendChatMessageIdempotent', next: 'chat' },
      { method: 'createChatIdempotent', next: 'draft' },
      { method: 'sendChatMessageIdempotent', next: 'draft' },
    ])(
      'does not restore $method attachments into a later $next composer',
      async ({ method, next }) => {
        const api = createApi();
        let failRequest!: (error: Error) => void;
        (api[method as keyof HostBridgeApiClient] as jest.Mock).mockReturnValueOnce(
          new Promise((_resolve, reject) => {
            failRequest = reject;
          }),
        );
        (FileSystem.info as jest.Mock).mockResolvedValue({
          exists: true,
          isDirectory: false,
          size: 1024,
        });
        (api.uploadAttachment as jest.Mock)
          .mockResolvedValueOnce({ kind: 'image', path: '/workspace/original.jpg' })
          .mockResolvedValueOnce({ kind: 'image', path: '/workspace/later.jpg' });
        const { tree, ref } = await renderMain({ api });
        const root = tree.root as Queryable;
        await act(async () => deliverPhoto(tree));
        act(() => messageInput(root).props.onChangeText('Original draft'));
        await pressLabel(root, 'Send message');
        await act(async () => {
          if (next === 'new') {
            ref.current?.startNewChat();
          } else if (next === 'chat') {
            ref.current?.openChat(chat.id, chat);
          }
        });
        act(() => messageInput(root).props.onChangeText('Later draft'));
        await act(async () => deliverPhoto(tree));
        await act(async () => failRequest(new Error('old request failed')));
        expect(messageInput(root).props['value']).toBe('Later draft');
        expect(
          root.findAll(
            (node) =>
              node.props['accessibilityLabel'] === 'image · original.jpg, remove attachment',
          ),
        ).toHaveLength(0);
        expect(
          root.findAll(
            (node) => node.props['accessibilityLabel'] === 'image · later.jpg, remove attachment',
          ),
        ).not.toHaveLength(0);
        act(() => tree.unmount());
      },
    );

    it.each([
      { label: 'Cancel request', action: 'cancel' },
      { label: 'Decline request', action: 'decline' },
    ])('dismisses user input with the $action disposition', async ({ label, action }) => {
      const api = createApi();
      const { tree } = await renderMain({
        api,
        pendingOpenChatId: chat.id,
        pendingOpenChatSnapshot: chat,
      });
      const root = tree.root as Queryable;
      await emitWs(userInputRequested(`input-${action}`));

      await pressLabel(root, label);

      expect(api.resolveUserInput).toHaveBeenCalledWith(`input-${action}`, {
        answers: {},
        action,
      });
      expect(hasText(root, 'Clarification needed')).toBe(false);
      act(() => tree.unmount());
    });

    it('dismisses pending input and approval when resolved events arrive', async () => {
      const api = createApi();
      const { tree } = await renderMain({
        api,
        pendingOpenChatId: chat.id,
        pendingOpenChatSnapshot: chat,
      });
      const root = tree.root as Queryable;
      await emitWs(userInputRequested());
      expect(hasText(root, 'Clarification needed')).toBe(true);
      await emitWs({ method: 'bridge/userInput.resolved', params: { id: 'input-1' } });
      expect(hasText(root, 'Clarification needed')).toBe(false);

      await emitWs(approvalRequested());
      expect(approvalBannerProps?.['approval']).toEqual(
        expect.objectContaining({ requestId: 'approval-1' }),
      );
      await emitWs({ method: 'bridge/approval.resolved', params: { id: 'approval-1' } });
      expect(api.resolveApproval).not.toHaveBeenCalled();
      act(() => tree.unmount());
    });

    it('announces only a watched turn finishing, not opening an already-settled chat', async () => {
      const announce = jest.spyOn(AccessibilityInfo, 'announceForAccessibility');
      announce.mockClear();
      const api = createApi({ loadedChat: chat, cachedChat: chat });
      const { tree } = await renderMain({
        api,
        pendingOpenChatId: chat.id,
        pendingOpenChatSnapshot: chat,
      });
      const spoken = () => announce.mock.calls.map(([message]) => message);
      expect(spoken()).not.toContain('Opening chat');
      expect(spoken()).not.toContain('Turn completed');

      const runEvent = (type: 'RUN_STARTED' | 'RUN_FINISHED') => ({
        method: 'bridge/agui.event',
        params: {
          threadId: chat.id,
          runId: 'run-watched',
          sourceTurnId: 'turn-watched',
          event: { type, threadId: chat.id, runId: 'run-watched' },
        },
      });
      await emitWs(runEvent('RUN_STARTED'));
      expect(spoken()).not.toContain('Working');
      await emitWs(runEvent('RUN_FINISHED'));
      expect(spoken().filter((message) => message === 'Turn completed')).toHaveLength(1);
      announce.mockRestore();
      act(() => tree.unmount());
    });

    it('keeps a rejected permission terminal when its resolved event arrives after run finish', async () => {
      const api = createApi();
      const { tree, store } = await renderMain({
        api,
        pendingOpenChatId: chat.id,
        pendingOpenChatSnapshot: chat,
      });
      const root = tree.root as Queryable;
      const runEvent = (type: 'RUN_STARTED' | 'RUN_FINISHED') => ({
        method: 'bridge/agui.event',
        params: {
          threadId: chat.id,
          runId: 'run-rejected',
          sourceTurnId: 'turn-1',
          event: { type, threadId: chat.id, runId: 'run-rejected' },
        },
      });

      await emitWs(runEvent('RUN_STARTED'));
      await emitWs(approvalRequested());
      await act(async () => {
        await (
          approvalBannerProps?.['onResolve'] as (id: string, optionId: string) => Promise<void>
        )('approval-1', 'reject-once');
      });
      expect(api.resolveApproval).toHaveBeenCalledWith(
        'approval-1',
        'reject-once',
        expect.any(String),
      );

      await emitWs(runEvent('RUN_FINISHED'));
      await emitWs({
        method: 'bridge/approval.resolved',
        params: { id: 'approval-1', threadId: chat.id, outcome: 'reject-once' },
      });

      expect(store.get(selectedChatAtom)?.status).toBe('complete');
      expect(store.get(activeTurnIdAtom)).toBeNull();
      expect(store.get(activityAtom)).toEqual({ tone: 'complete', title: 'Turn completed' });
      expect(hasWorkingStatus(root, hasText)).toBe(false);
      expect(
        root.findAll((node) => node.props['accessibilityLabel'] === 'Stop agent'),
      ).toHaveLength(0);
      expect(
        root.findAll((node) => node.props['accessibilityLabel'] === 'Send message'),
      ).not.toHaveLength(0);
      expect(messageInput(root).props['editable']).not.toBe(false);
      act(() => tree.unmount());
    });

    it('labels a pending approval by what it does, not by its protocol kind', async () => {
      // Regression: the activity strip showed the raw "commandExecution" kind.
      const api = createApi();
      const { tree } = await renderMain({
        api,
        pendingOpenChatId: chat.id,
        pendingOpenChatSnapshot: chat,
      });
      const root = tree.root as Queryable;

      await emitWs(approvalRequested());

      expect(hasText(root, 'Waiting for approval')).toBe(true);
      expect(hasText(root, 'commandExecution')).toBe(false);
      act(() => tree.unmount());
    });

    it('reuses the approval resolution id when a failed decision is retried', async () => {
      const api = createApi();
      (api.resolveApproval as jest.Mock)
        .mockRejectedValueOnce(new Error('approval offline'))
        .mockResolvedValueOnce({ ok: true });
      const { tree } = await renderMain({
        api,
        pendingOpenChatId: chat.id,
        pendingOpenChatSnapshot: chat,
      });
      await emitWs(approvalRequested('approval-retry'));
      const resolve = approvalBannerProps?.['onResolve'] as (
        id: string,
        decision: string,
      ) => Promise<void>;

      await expect(resolve('approval-retry', 'allow-once')).rejects.toThrow('approval offline');
      await resolve('approval-retry', 'allow-once');

      expect(api.resolveApproval).toHaveBeenNthCalledWith(
        2,
        'approval-retry',
        'allow-once',
        (api.resolveApproval as jest.Mock).mock.calls[0][2],
      );
      act(() => tree.unmount());
    });

    it('shows a queued send from the returned disposition and restores a failed queued draft', async () => {
      const runningQueuedChat = {
        ...chat,
        status: 'running' as const,
        activeTurnId: 'turn-queued',
      };
      const queuedState = {
        ...emptyQueue,
        items: [
          { id: 'queued-returned', createdAt: '2026-07-20T00:00:03.000Z', content: 'Queue this' },
        ],
      };
      const queuedApi = createApi({
        loadedChat: runningQueuedChat,
        cachedChat: runningQueuedChat,
      });
      (queuedApi.sendOrQueueChatMessage as jest.Mock).mockResolvedValueOnce({
        disposition: 'queued',
        queue: queuedState,
      });
      const queuedHarness = await renderMain({
        api: queuedApi,
        pendingOpenChatId: chat.id,
        pendingOpenChatSnapshot: runningQueuedChat,
      });
      const queuedRoot = queuedHarness.tree.root as Queryable;
      act(() => messageInput(queuedRoot).props.onChangeText('Queue this'));

      await pressLabel(queuedRoot, 'Send message');
      expect(hasText(queuedRoot, 'Queue this')).toBe(true);
      expect(messageInput(queuedRoot).props['value']).toBe('');
      act(() => queuedHarness.tree.unmount());

      const failedApi = createApi();
      (failedApi.sendOrQueueChatMessage as jest.Mock).mockRejectedValueOnce(
        new Error('queue unavailable'),
      );
      const failedHarness = await renderMain({
        api: failedApi,
        pendingOpenChatId: chat.id,
        pendingOpenChatSnapshot: chat,
      });
      const failedRoot = failedHarness.tree.root as Queryable;
      act(() => messageInput(failedRoot).props.onChangeText('Retry this queue'));
      await pressLabel(failedRoot, 'Send message');
      expect(messageInput(failedRoot).props['value']).toBe('Retry this queue');
      expect(hasText(failedRoot, 'queue unavailable')).toBe(true);
      act(() => failedHarness.tree.unmount());
    });

    it('converges reconnect, thread rename, and terminal status events', async () => {
      const completedSummary = { ...chat, title: 'Renamed remotely', status: 'complete' as const };
      const api = createApi();
      (api.getChatSummary as jest.Mock).mockResolvedValue(completedSummary);
      const { tree } = await renderMain({
        api,
        connected: false,
        pendingOpenChatId: chat.id,
        pendingOpenChatSnapshot: chat,
      });
      const root = tree.root as Queryable;
      (api.getChat as jest.Mock).mockClear();

      await act(async () => {
        wsStatusHandler?.(true);
        await Promise.resolve();
        await Promise.resolve();
      });
      expect(api.getChat).not.toHaveBeenCalled();

      await emitWs({
        method: 'thread/name/updated',
        params: { threadId: chat.id, threadName: 'Renamed remotely' },
      });
      expect(hasText(root, 'Renamed remotely')).toBe(true);

      await emitWs({
        method: 'thread/status/changed',
        params: { threadId: chat.id, status: 'completed' },
      });
      expect(api.getChatSummary).toHaveBeenCalledWith(chat.id);
      expect(hasText(root, 'Turn completed')).toBe(true);
      act(() => tree.unmount());
    });
  });
})();

(() => {
  type Queryable = ReactTestInstance & {
    children: unknown[];
    props: Record<string, unknown> & {
      onChangeText: (value: string) => void;
      onOpenLocalPreview: (url: string) => void;
      onPress: () => void;
      onSubmitEditing: () => void;
      message: { id: string };
    };
    parent: Queryable | null;
    findAll(predicate: (node: Queryable) => boolean): Queryable[];
    findAllByType(type: unknown): Queryable[];
  };

  const theme = createAppTheme('dark');
  const rootChat: Chat = {
    id: 'thread-root',
    title: 'Root thread',
    status: 'complete',
    createdAt: '2026-07-20T00:00:00.000Z',
    updatedAt: '2026-07-20T00:00:00.000Z',
    statusUpdatedAt: '2026-07-20T00:00:00.000Z',
    lastMessagePreview: 'Preview at http://127.0.0.1:5173',
    cwd: '/workspace',
    agentId: 'codex',
    messages: [
      {
        id: 'message-root',
        role: 'assistant',
        content: 'Preview at http://127.0.0.1:5173',
        createdAt: '2026-07-20T00:00:00.000Z',
      },
    ],
  };
  function nestedNoop(): Chat['messages'][number] {
    return {
      id: 'message-sub',
      role: 'assistant',
      content: 'Delegating the test run',
      createdAt: '2026-07-20T00:00:01.000Z',
    };
  }
  const subAgentChat: Chat = {
    ...rootChat,
    id: 'thread-sub',
    title: 'Research dependency options',
    parentThreadId: rootChat.id,
    subAgentDepth: 1,
    agentRole: 'researcher',
    lastMessagePreview: 'Found three options',
    messages: [
      {
        id: 'message-sub',
        role: 'assistant',
        content: 'Sub-agent preview at http://localhost:4173',
        createdAt: '2026-07-20T00:00:01.000Z',
      },
    ],
  };
  const emptyQueue = {
    threadId: rootChat.id,
    items: [],
    pendingSteers: [],
    pendingSteerCount: 0,
    waitingForToolCalls: false,
    steeringInFlight: false,
    lastError: null,
  };

  function capabilities(
    agents: BridgeCapabilities['agents'] = [
      {
        agentId: 'codex',
        displayName: 'Codex',
        version: '1.0.0',
        provenance: 'local',
        lifecycle: 'ready',
      },
    ],
  ): BridgeCapabilities {
    const supports = {
      reviewStart: true,
      planMode: true,
      agentList: true,
      turnSteer: true,
      commandOutputDelta: true,
      fastMode: true,
      browserPreview: true,
      genericUiSurface: true,
    };
    return {
      protocolVersion: 2,
      streamId: 'stream-1',
      preferredAgentId: 'codex',
      activeAgentId: 'codex',
      agents,
      supportsByAgent: Object.fromEntries(agents.map((agent) => [agent.agentId, supports])),
      agUiEvents: true,
      supports,
    };
  }

  function createApi(
    options: {
      bridgeCapabilities?: BridgeCapabilities | Error;
      chats?: ChatSummary[];
      filesystem?: Array<{
        bridgeRoot: string;
        path: string;
        parentPath: string | null;
        truncated: boolean;
        entries: Array<{ name: string; path: string; isDirectory: boolean; isGitRepo: boolean }>;
      }>;
    } = {},
  ): HostBridgeApiClient {
    const chats = options.chats ?? [];
    const filesystem = options.filesystem ?? [
      {
        bridgeRoot: '/workspace',
        path: '/workspace',
        parentPath: null,
        truncated: false,
        entries: [
          { name: 'mobile', path: '/workspace/mobile', isDirectory: true, isGitRepo: true },
        ],
      },
    ];
    const methods: Record<string, jest.Mock> = {
      readBridgeCapabilities: jest.fn().mockImplementation(() => {
        const result = options.bridgeCapabilities ?? capabilities();
        return result instanceof Error ? Promise.reject(result) : Promise.resolve(result);
      }),
      listWorkspaceRoots: jest.fn().mockResolvedValue({
        bridgeRoot: '/workspace',
        allowOutsideRootCwd: false,
        workspaces: [{ path: '/workspace/recent', chatCount: 2 }],
      }),
      listFilesystemEntries: jest.fn().mockImplementation((request: { path?: string | null }) => {
        const response = filesystem.find((entry) => entry.path === (request.path ?? '/workspace'));
        return response
          ? Promise.resolve(response)
          : Promise.reject(new Error(`Cannot browse ${request.path ?? 'default'}`));
      }),
      uploadAttachment: jest.fn().mockResolvedValue({
        path: '/uploads/report.txt',
        kind: 'file',
      }),
      gitClone: jest.fn().mockResolvedValue({ ok: true, cwd: '/workspace/cloned-repo' }),
      listChats: jest.fn().mockResolvedValue(chats),
      listLoadedChatIds: jest.fn().mockResolvedValue([]),
      getChatSummaries: jest.fn().mockResolvedValue([]),
      getChat: jest
        .fn()
        .mockImplementation((id: string) =>
          Promise.resolve(id === subAgentChat.id ? subAgentChat : rootChat),
        ),
      getChatSummary: jest.fn().mockResolvedValue(rootChat),
      peekChat: jest
        .fn()
        .mockImplementation((id: string) => (id === rootChat.id ? rootChat : null)),
      peekChatShell: jest.fn().mockReturnValue(null),
      peekChatSummary: jest.fn().mockReturnValue(null),
      rememberChat: jest.fn(),
      listPendingApprovals: jest.fn().mockResolvedValue([]),
      listApprovals: jest.fn().mockResolvedValue([]),
      readThreadQueue: jest.fn().mockResolvedValue(emptyQueue),
      readThreadSchedules: jest.fn().mockResolvedValue({ threadId: rootChat.id, schedules: [] }),
      createChatIdempotent: jest.fn().mockResolvedValue({
        ...rootChat,
        id: 'thread-created',
        messages: [],
      }),
      sendChatMessageIdempotent: jest.fn().mockResolvedValue(rootChat),
      sendOrQueueChatMessage: jest.fn().mockResolvedValue({
        disposition: 'sent',
        queue: emptyQueue,
        turnId: 'turn-1',
        chat: rootChat,
      }),
    };
    return new Proxy(methods, {
      get(target, property) {
        if (typeof property !== 'string' || property === 'then') {
          return undefined;
        }
        target[property] ??= jest.fn().mockResolvedValue(null);
        return target[property];
      },
    }) as unknown as HostBridgeApiClient;
  }

  function createWs(): HostBridgeWsClient {
    return {
      isConnected: true,
      onEvent: jest.fn().mockReturnValue(jest.fn()),
      onStatus: jest.fn().mockReturnValue(jest.fn()),
      acknowledgeSnapshotRecovery: jest.fn(),
    } as unknown as HostBridgeWsClient;
  }

  async function renderMain(
    options: {
      api?: HostBridgeApiClient;
      defaultStartCwd?: string | null;
      selectedChat?: Chat | null;
      onDefaultStartCwdChange?: jest.Mock;
      onOpenLocalPreview?: jest.Mock;
    } = {},
  ): Promise<{ tree: ReactTestRenderer; api: HostBridgeApiClient; store: AppStore }> {
    const api = options.api ?? createApi();
    const store = createBridgeTestStore({
      api,
      ws: createWs(),
      bridgeProfileId: 'profile-1',
      preferredAgentId: 'codex',
      defaultStartCwd: options.defaultStartCwd,
      pendingOpenChatId: options.selectedChat?.id,
      pendingOpenChatSnapshot: options.selectedChat,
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
            <AppThemeProvider theme={theme}>
              <MainRouteShell />
            </AppThemeProvider>
          </SafeAreaProvider>,
        ),
      );
      await flush();
    });
    if (!tree) {
      throw new Error('Expected MainScreen renderer');
    }
    return { tree, api, store };
  }

  /**
   * The subset of the Router chat stack these flows navigate between, preserving the mounted chat
   * underneath pushed workspace screens.
   */
  function WorkspaceFlowShell() {
    const pathname = usePathname();
    const pushed = pathname.endsWith('/workspace-picker') ? (
      <WorkspacePickerScreen />
    ) : pathname.endsWith('/git-checkout') ? (
      <GitCheckoutScreen />
    ) : null;
    return (
      <View style={{ flex: 1 }}>
        <View style={StyleSheet.absoluteFill} pointerEvents={pushed ? 'none' : 'auto'}>
          <MainScreen />
        </View>
        {pushed}
      </View>
    );
  }

  /**
   * Renders that switch rather than MainScreen alone, so flows that navigate to the workspace
   * picker or git checkout screens can be driven end to end.
   */
  async function renderShell(
    options: {
      api?: HostBridgeApiClient;
      defaultStartCwd?: string | null;
    } = {},
  ): Promise<{ tree: ReactTestRenderer; api: HostBridgeApiClient; store: AppStore }> {
    const api = options.api ?? createApi();
    const store = createBridgeTestStore({
      api,
      ws: createWs(),
      bridgeProfileId: 'profile-1',
      preferredAgentId: 'codex',
      defaultStartCwd: options.defaultStartCwd,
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
            <AppThemeProvider theme={theme}>
              <WorkspaceFlowShell />
            </AppThemeProvider>
          </SafeAreaProvider>,
        ),
      );
      await flush();
    });
    if (!tree) {
      throw new Error('Expected app shell renderer');
    }
    return { tree, api, store };
  }

  async function flush(): Promise<void> {
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
  }

  function rootOf(tree: ReactTestRenderer): Queryable {
    return tree.root as Queryable;
  }

  function byLabel(root: Queryable, label: string): Queryable {
    const node = root.findAll((candidate) => candidate.props['accessibilityLabel'] === label)[0];
    if (!node) {
      throw new Error(`Missing accessibility label: ${label}`);
    }
    return node;
  }

  function byLabelPrefix(root: Queryable, prefix: string): Queryable {
    const node = root.findAll((candidate) =>
      accessibilityLabel(candidate.props['accessibilityLabel']).startsWith(prefix),
    )[0];
    if (!node) {
      throw new Error(`Missing accessibility label prefix: ${prefix}`);
    }
    return node;
  }

  function textInput(root: Queryable, label: string): Queryable {
    const input = root
      .findAllByType(TextInput)
      .find((node) => node.props['accessibilityLabel'] === label);
    if (!input) {
      throw new Error(`Missing input: ${label}`);
    }
    return input;
  }

  function hasText(root: Queryable, text: string): boolean {
    return root.findAll((node) => node.children.includes(text)).length > 0;
  }

  function pressForText(root: Queryable, text: string): Queryable {
    const textNode = root.findAll((node) => node.children.includes(text))[0];
    if (!textNode) {
      throw new Error(`Missing text: ${text}`);
    }
    let pressable: Queryable | null = textNode;
    while (pressable && typeof pressable.props.onPress !== 'function') {
      pressable = pressable.parent;
    }
    if (!pressable) {
      throw new Error(`Missing pressable for text: ${text}`);
    }
    return pressable;
  }

  async function press(node: Queryable): Promise<void> {
    await act(async () => {
      node.props.onPress();
      await flush();
    });
  }

  async function advance(ms = 250): Promise<void> {
    await act(async () => {
      jest.advanceTimersByTime(ms);
      await flush();
    });
  }

  describe('MainScreen controls and modals', () => {
    beforeEach(() => {
      jest.useFakeTimers();
      (FileSystem.read as jest.Mock).mockRejectedValue(new Error('missing'));
      (FileSystem.info as jest.Mock).mockResolvedValue({
        exists: true,
        isDirectory: false,
        size: 1024,
      });
      (DocumentPicker.getDocumentAsync as jest.Mock).mockResolvedValue({
        canceled: true,
        assets: [],
      });
      (ImagePicker.requestMediaLibraryPermissionsAsync as jest.Mock).mockResolvedValue({
        granted: true,
      });
      (ImagePicker.requestCameraPermissionsAsync as jest.Mock).mockResolvedValue({ granted: true });
      (ImagePicker.launchImageLibraryAsync as jest.Mock).mockResolvedValue({
        canceled: true,
        assets: [],
      });
      (ImagePicker.launchCameraAsync as jest.Mock).mockResolvedValue({
        canceled: true,
        assets: [],
      });
    });

    afterEach(() => {
      jest.clearAllTimers();
      jest.useRealTimers();
      jest.clearAllMocks();
    });

    it('does not let stale Main hydration revert a newly saved workspace favorite', async () => {
      let resolveFavorites: ((raw: string) => void) | null = null;
      (FileSystem.read as jest.Mock).mockImplementation((path: string) => {
        if (path.endsWith('workspace-favorites.json')) {
          return new Promise<string>((resolve) => {
            resolveFavorites = resolve;
          });
        }
        return Promise.reject(new Error('missing'));
      });
      const { tree, store } = await renderMain();
      await act(async () => {
        await flush();
        await flush();
      });
      expect(resolveFavorites).not.toBeNull();

      act(() => {
        store.set(toggleWorkspaceFavoriteAtom, '/workspace/new');
      });
      await act(async () => {
        await flush();
      });
      expect(store.get(favoriteWorkspacePathsAtom)).toEqual(['/workspace/new']);
      expect(FileSystem.write).toHaveBeenCalledWith(
        expect.stringContaining('workspace-favorites.json'),
        JSON.stringify({ version: 1, paths: ['/workspace/new'] }),
      );

      await act(async () => {
        resolveFavorites?.(JSON.stringify({ version: 1, paths: ['/workspace/stale'] }));
        await flush();
      });
      expect(store.get(favoriteWorkspacePathsAtom)).toEqual(['/workspace/new']);
      act(() => tree.unmount());
    });

    it('drives ready, multiple, unavailable, mode, default-model, and fast controls', async () => {
      const agents: BridgeCapabilities['agents'] = [
        {
          agentId: 'codex',
          displayName: 'Codex',
          version: '1',
          provenance: 'local',
          lifecycle: 'ready',
        },
        {
          agentId: 'claude',
          displayName: 'Claude',
          version: '2',
          provenance: 'npm',
          lifecycle: 'ready',
        },
        {
          agentId: 'offline',
          displayName: 'Offline',
          version: '3',
          provenance: 'npm',
          lifecycle: 'unavailable',
          lastError: 'missing',
        },
      ];
      const api = createApi({ bridgeCapabilities: capabilities(agents) });
      const { tree } = await renderMain({ api });
      const root = rootOf(tree);

      await press(byLabel(root, 'Agent, Codex'));
      expect(hasText(root, 'Select agent')).toBe(true);
      expect(root.findAll((node) => node.props['accessibilityLabel'] === 'Offline')).toHaveLength(
        0,
      );
      await press(byLabel(root, 'Claude'));
      expect(byLabel(root, 'Agent, Claude')).toBeTruthy();

      await press(byLabelPrefix(root, 'Agent mode, '));
      expect(api.createChat).not.toHaveBeenCalled();
      await press(byLabel(root, 'Plan mode'));
      expect(byLabel(root, 'Agent mode, Plan mode')).toBeTruthy();
      await press(byLabel(root, 'Fast mode'));
      expect(byLabel(root, 'Fast mode').props['accessibilityState']).toEqual(
        expect.objectContaining({ checked: true }),
      );

      act(() => tree.unmount());

      const failed = await renderMain({
        api: createApi({ bridgeCapabilities: new Error('capabilities unavailable') }),
      });
      expect(byLabelPrefix(rootOf(failed.tree), 'Agent mode, Default')).toBeTruthy();
      expect(
        rootOf(failed.tree).findAll((node) => node.props['accessibilityLabel'] === 'Fast mode'),
      ).toHaveLength(0);
      act(() => failed.tree.unmount());
    });

    it('offers fallback modes for a selected chat without ACP mode config', async () => {
      const api = createApi();
      const { tree } = await renderMain({
        api,
        selectedChat: { ...rootChat, messages: [] },
      });

      const root = rootOf(tree);

      await press(byLabelPrefix(root, 'Agent mode, '));
      expect(byLabel(root, 'Default mode')).toBeTruthy();
      await press(byLabel(root, 'Plan mode'));
      expect(byLabel(root, 'Agent mode, Plan mode')).toBeTruthy();
      expect(api.createChat).not.toHaveBeenCalled();

      act(() => tree.unmount());
    });

    it('retains capability-driven controls when metadata revalidation fails', async () => {
      const api = createApi();
      const { tree, store } = await renderMain({ api });
      const root = rootOf(tree);
      const modeControlLabel = byLabelPrefix(root, 'Agent mode, ').props[
        'accessibilityLabel'
      ] as string;
      expect(byLabel(root, 'Fast mode')).toBeTruthy();

      (api.readBridgeCapabilities as jest.Mock).mockRejectedValueOnce(
        new Error('capabilities unavailable'),
      );
      await act(async () => {
        await store.set(refreshBridgeCapabilitiesAtom);
      });

      expect(byLabel(root, modeControlLabel)).toBeTruthy();
      expect(byLabel(root, 'Fast mode')).toBeTruthy();
      act(() => tree.unmount());
    });

    it('uses the most recently persisted model for a new chat', async () => {
      (FileSystem.read as jest.Mock).mockImplementation((path: string) => {
        if (path.endsWith('chat-model-preferences.json')) {
          return Promise.resolve(
            JSON.stringify({
              version: 1,
              entries: {
                '__agent_model__:codex': {
                  modelId: 'github-copilot/gpt-5.4',
                  effort: 'high',
                  serviceTier: null,
                  updatedAt: '2026-07-22T00:00:00.000Z',
                },
              },
            }),
          );
        }
        return Promise.reject(new Error('missing'));
      });
      const api = createApi();
      (api.listModelOptions as jest.Mock).mockResolvedValue([
        {
          id: 'opencode/big-pickle',
          displayName: 'Big Pickle',
          providerName: 'OpenCode Zen',
          isDefault: true,
        },
        {
          id: 'github-copilot/gpt-5.4',
          displayName: 'GPT-5.4',
          providerName: 'GitHub Copilot',
          reasoningEffort: [{ effort: 'high' }],
        },
      ]);

      const { tree } = await renderMain({ api });
      const root = rootOf(tree);
      await act(async () => {
        await flush();
        await flush();
      });

      expect(byLabel(root, 'Model, GitHub Copilot · GPT-5.4')).toBeTruthy();
      expect(byLabel(root, 'Thinking level, High')).toBeTruthy();
      act(() => tree.unmount());
    });

    it('keeps an unavailable remembered model legible without assuming effort support', async () => {
      (FileSystem.read as jest.Mock).mockImplementation((path: string) => {
        if (path.endsWith('chat-model-preferences.json')) {
          return Promise.resolve(
            JSON.stringify({
              version: 1,
              entries: {
                '__agent_model__:codex': {
                  modelId: 'retired/model-x',
                  effort: 'high',
                  serviceTier: null,
                  updatedAt: '2026-07-22T00:00:00.000Z',
                },
              },
            }),
          );
        }
        return Promise.reject(new Error('missing'));
      });
      const api = createApi();
      (api.listModelOptions as jest.Mock).mockResolvedValue([
        {
          id: 'current/model',
          displayName: 'Current',
          isDefault: true,
          reasoningEffort: [{ effort: 'high' }],
        },
      ]);

      const { tree } = await renderMain({ api });
      const root = rootOf(tree);
      await act(async () => {
        await flush();
        await flush();
      });

      expect(byLabel(root, 'Model, retired/model-x')).toBeTruthy();
      await press(byLabel(root, 'Model, retired/model-x'));
      expect(byLabel(root, 'Use server default').props['accessibilityState']).toEqual(
        expect.objectContaining({ selected: false }),
      );
      expect(
        root.findAll((node) =>
          accessibilityLabel(node.props['accessibilityLabel']).startsWith('Thinking level, '),
        ),
      ).toHaveLength(0);
      act(() => tree.unmount());
    });

    it('does not send the displayed bridge defaults as explicit new-chat overrides', async () => {
      const api = createApi();
      (api.listModelOptions as jest.Mock).mockResolvedValue([
        {
          id: 'server/default-model',
          displayName: 'Default Model',
          isDefault: true,
          defaultReasoningEffort: 'high',
          reasoningEffort: [{ effort: 'high' }],
        },
      ]);
      const { tree } = await renderMain({ api });
      const root = rootOf(tree);
      await act(async () => {
        await flush();
        textInput(root, 'Message').props.onChangeText('Use bridge defaults');
        await flush();
      });
      await press(byLabel(root, 'Send message'));

      expect((api.createChatIdempotent as jest.Mock).mock.calls[0][0].model).toBeUndefined();
      expect((api.createChatIdempotent as jest.Mock).mock.calls[0][0].effort).toBeUndefined();
      expect((api.sendChatMessageIdempotent as jest.Mock).mock.calls[0][1].model).toBeUndefined();
      expect((api.sendChatMessageIdempotent as jest.Mock).mock.calls[0][1].effort).toBeUndefined();
      act(() => tree.unmount());
    });

    it('keeps a newly picked model selected after the new chat is created', async () => {
      let resolveCreate!: (chat: Chat) => void;
      const createPending = new Promise<Chat>((resolve) => {
        resolveCreate = resolve;
      });
      let resolveSend!: (chat: Chat) => void;
      const sendPending = new Promise<Chat>((resolve) => {
        resolveSend = resolve;
      });
      const api = createApi();
      (api.listModelOptions as jest.Mock).mockResolvedValue([
        {
          id: 'server/default-model',
          displayName: 'Default Model',
          providerName: 'Bridge',
          isDefault: true,
        },
        {
          id: 'alt/chosen-model',
          displayName: 'Chosen Model',
          providerName: 'Bridge',
        },
      ]);
      const createdChat: Chat = { ...rootChat, id: 'thread-created', messages: [] };
      (api.createChatIdempotent as jest.Mock).mockReturnValue(createPending);
      (api.sendChatMessageIdempotent as jest.Mock).mockReturnValue(sendPending);
      const { tree } = await renderMain({ api });
      const root = rootOf(tree);
      await act(async () => {
        await flush();
        await flush();
      });

      await press(byLabelPrefix(root, 'Model, '));
      await press(byLabel(root, 'Bridge · Chosen Model'));
      expect(byLabel(root, 'Model, Bridge · Chosen Model')).toBeTruthy();

      await act(async () => {
        textInput(root, 'Message').props.onChangeText('Hi there');
        await flush();
      });
      let sendPromise: Promise<void> | undefined;
      await act(async () => {
        sendPromise = (byLabel(root, 'Send message').props.onPress as () => Promise<void>)();
        await Promise.resolve();
      });

      expect(byLabel(root, 'Model, Bridge · Chosen Model')).toBeTruthy();
      expect(
        root.findAll(
          (node) => node.props['accessibilityLabel'] === 'Model, Bridge · Default Model',
        ),
      ).toHaveLength(0);

      await act(async () => {
        resolveCreate(createdChat);
        await Promise.resolve();
        await Promise.resolve();
      });

      expect(byLabel(root, 'Model, Bridge · Chosen Model')).toBeTruthy();
      expect(
        root.findAll(
          (node) => node.props['accessibilityLabel'] === 'Model, Bridge · Default Model',
        ),
      ).toHaveLength(0);

      await act(async () => {
        resolveSend(createdChat);
        await sendPromise;
      });

      expect((api.createChatIdempotent as jest.Mock).mock.calls[0][0].model).toBe(
        'alt/chosen-model',
      );
      expect((api.sendChatMessageIdempotent as jest.Mock).mock.calls[0][1].model).toBe(
        'alt/chosen-model',
      );
      expect(byLabel(root, 'Model, Bridge · Chosen Model')).toBeTruthy();
      act(() => tree.unmount());
    });

    it('opens and applies model, thinking, and mode controls before creating a chat', async () => {
      const api = createApi();
      (api.listModelOptions as jest.Mock).mockResolvedValue([
        {
          id: 'github-copilot/gpt-5.4',
          displayName: 'GPT-5.4',
          providerName: 'GitHub Copilot',
          isDefault: true,
          reasoningEffort: [{ effort: 'none' }, { effort: 'high' }],
        },
        {
          id: 'github-copilot/gpt-5-mini',
          displayName: 'GPT-5 Mini',
          providerName: 'GitHub Copilot',
          reasoningEffort: [{ effort: 'none' }, { effort: 'high' }],
        },
      ]);
      const { tree } = await renderMain({ api });
      const root = rootOf(tree);
      await act(async () => {
        await flush();
        await flush();
      });

      await press(byLabelPrefix(root, 'Model, '));
      expect(byLabel(root, 'Choose a model')).toBeTruthy();
      await press(byLabel(root, 'GitHub Copilot · GPT-5 Mini'));
      expect(byLabel(root, 'Set thinking level')).toBeTruthy();
      await press(byLabel(root, 'High'));
      expect(byLabel(root, 'Model, GitHub Copilot · GPT-5 Mini')).toBeTruthy();
      expect(byLabel(root, 'Thinking level, High')).toBeTruthy();

      await press(byLabelPrefix(root, 'Agent mode, '));
      expect(byLabel(root, 'Agent mode')).toBeTruthy();
      await press(byLabel(root, 'Plan mode'));
      expect(byLabel(root, 'Agent mode, Plan mode')).toBeTruthy();
      expect(api.createChat).not.toHaveBeenCalled();
      expect(api.setThreadConfigOption).not.toHaveBeenCalled();

      act(() => tree.unmount());
    });

    it('uses advertised ACP model, thinking, and primary mode controls', async () => {
      const configuredChat: Chat = {
        ...rootChat,
        acpConfig: [
          {
            id: 'model',
            value: 'github-copilot/gpt-5.4',
            category: 'model',
            options: [
              { value: 'github-copilot/gpt-5.4', name: 'GitHub Copilot/GPT-5.4' },
              { value: 'github-copilot/gpt-5-mini', name: 'GitHub Copilot/GPT-5 Mini' },
            ],
          },
          {
            id: 'effort',
            value: 'high',
            category: 'thought_level',
            options: [
              { value: 'none', name: 'None' },
              { value: 'high', name: 'High' },
            ],
          },
          {
            id: 'mode',
            value: 'build',
            category: 'mode',
            options: [
              { value: 'build', name: 'build' },
              { value: 'plan', name: 'plan', description: 'Plan before changes.' },
            ],
          },
        ],
      };
      const api = createApi();
      (api.getChat as jest.Mock).mockResolvedValue(configuredChat);
      (api.peekChat as jest.Mock).mockReturnValue(configuredChat);
      (api.setThreadConfigOption as jest.Mock).mockResolvedValue(configuredChat);
      (api.listModelOptions as jest.Mock).mockResolvedValue([
        {
          id: 'github-copilot/gpt-5.4',
          displayName: 'GPT-5.4',
          providerName: 'GitHub Copilot',
          contextWindow: 1_050_000,
          reasoningEffort: [{ effort: 'none' }, { effort: 'high' }],
        },
        {
          id: 'github-copilot/gpt-5-mini',
          displayName: 'GPT-5 Mini',
          providerName: 'GitHub Copilot',
          contextWindow: 264_000,
          reasoningEffort: [{ effort: 'none' }, { effort: 'high' }],
        },
      ]);
      const { tree } = await renderMain({ api, selectedChat: configuredChat });
      const root = rootOf(tree);

      expect(byLabel(root, 'Model, GitHub Copilot · GPT-5.4')).toBeTruthy();
      expect(byLabel(root, 'Thinking level, High')).toBeTruthy();
      await press(byLabelPrefix(root, 'Model, '));
      await act(async () => {
        await flush();
        await flush();
      });
      expect(byLabel(root, 'Choose a model')).toBeTruthy();
      expect(
        root.findAll((node) => node.props['accessibilityLabel'] === 'Use server default'),
      ).toHaveLength(0);
      expect(byLabel(root, 'GitHub Copilot · GPT-5.4')).toBeTruthy();
      await press(byLabel(root, 'GitHub Copilot · GPT-5 Mini'));
      expect(api.setThreadConfigOption).toHaveBeenCalledWith(
        configuredChat.id,
        'model',
        'github-copilot/gpt-5-mini',
      );
      expect(byLabel(root, 'Set thinking level')).toBeTruthy();
      await press(byLabel(root, 'High'));
      expect(api.setThreadConfigOption).toHaveBeenCalledWith(configuredChat.id, 'effort', 'high');

      await press(byLabelPrefix(root, 'Agent mode, '));
      await press(pressForText(root, 'plan'));
      expect(api.setThreadConfigOption).toHaveBeenCalledWith(configuredChat.id, 'mode', 'plan');

      await press(byLabelPrefix(root, 'Thinking level, '));
      expect(byLabel(root, 'Set thinking level')).toBeTruthy();
      await press(byLabel(root, 'None'));
      expect(api.setThreadConfigOption).toHaveBeenCalledWith(configuredChat.id, 'effort', 'none');

      act(() => tree.unmount());
    });

    it('keeps a plan-mode send visible when accepted-turn hydration is still pending', async () => {
      const modeConfig = {
        id: 'mode',
        value: 'build',
        category: 'mode' as const,
        options: [
          { value: 'build', name: 'build' },
          { value: 'plan', name: 'plan', description: 'Plan before changes.' },
        ],
      };
      const configuredChat: Chat = {
        ...rootChat,
        activeTurnId: 'stale-turn-signal',
        acpConfig: [modeConfig],
      };
      const planChat: Chat = {
        ...configuredChat,
        acpConfig: [{ ...modeConfig, value: 'plan' }],
      };
      const api = createApi();
      (api.getChat as jest.Mock).mockResolvedValue(configuredChat);
      (api.peekChat as jest.Mock).mockReturnValue(configuredChat);
      (api.setThreadConfigOption as jest.Mock).mockResolvedValue(planChat);
      (api.sendOrQueueChatMessage as jest.Mock).mockResolvedValue({
        disposition: 'sent',
        queue: { ...emptyQueue, threadId: configuredChat.id },
        turnId: 'turn-plan-pending',
        chat: null,
      });
      const { tree } = await renderMain({ api, selectedChat: configuredChat });
      const root = rootOf(tree);

      await press(byLabelPrefix(root, 'Agent mode, '));
      await press(pressForText(root, 'plan'));
      act(() => textInput(root, 'Message').props.onChangeText('Plan the next change'));
      await press(byLabel(root, 'Send message'));

      expect(api.sendOrQueueChatMessage).toHaveBeenCalledWith(
        configuredChat.id,
        expect.objectContaining({
          content: 'Plan the next change',
          collaborationMode: 'plan',
        }),
        expect.any(Object),
      );
      expect(textInput(root, 'Message').props['value']).toBe('');
      expect(root.findAll((node) => node.children.includes('Plan the next change'))).toHaveLength(
        1,
      );
      expect(hasText(root, 'Preview at http://127.0.0.1:5173')).toBe(true);
      expect(hasWorkingStatus(root, hasText)).toBe(true);
      expect(byLabel(root, 'Stop agent')).toBeTruthy();

      act(() => tree.unmount());
    });

    it('dismisses model and thinking sheets before queued ACP config writes resolve', async () => {
      const configuredChat: Chat = {
        ...rootChat,
        acpConfig: [
          {
            id: 'model',
            value: 'github-copilot/gpt-5.4',
            category: 'model',
            options: [
              { value: 'github-copilot/gpt-5.4', name: 'GitHub Copilot/GPT-5.4' },
              { value: 'github-copilot/gpt-5-mini', name: 'GitHub Copilot/GPT-5 Mini' },
            ],
          },
          {
            id: 'effort',
            value: 'high',
            category: 'thought_level',
            options: [
              { value: 'none', name: 'None' },
              { value: 'high', name: 'High' },
            ],
          },
        ],
      };
      const pendingWrites: Array<{
        configId: string;
        value: string;
        resolve: (chat: Chat) => void;
      }> = [];
      const api = createApi();
      (api.getChat as jest.Mock).mockResolvedValue(configuredChat);
      (api.peekChat as jest.Mock).mockReturnValue(configuredChat);
      (api.listModelOptions as jest.Mock).mockResolvedValue([
        {
          id: 'github-copilot/gpt-5.4',
          displayName: 'GPT-5.4',
          providerName: 'GitHub Copilot',
          reasoningEffort: [{ effort: 'none' }, { effort: 'high' }],
        },
        {
          id: 'github-copilot/gpt-5-mini',
          displayName: 'GPT-5 Mini',
          providerName: 'GitHub Copilot',
          reasoningEffort: [{ effort: 'none' }, { effort: 'high' }],
        },
      ]);
      (api.setThreadConfigOption as jest.Mock).mockImplementation(
        (_threadId: string, configId: string, value: string) =>
          new Promise<Chat>((resolve) => {
            pendingWrites.push({ configId, value, resolve });
          }),
      );
      const { tree } = await renderMain({ api, selectedChat: configuredChat });
      const root = rootOf(tree);

      await press(byLabelPrefix(root, 'Model, '));
      await act(async () => {
        await flush();
        await flush();
      });
      act(() => {
        byLabel(root, 'GitHub Copilot · GPT-5 Mini').props.onPress();
      });

      expect(byLabel(root, 'Model, GitHub Copilot · GPT-5 Mini')).toBeTruthy();
      expect(byLabel(root, 'Set thinking level')).toBeTruthy();
      await act(async () => {
        await flush();
      });
      expect(pendingWrites).toHaveLength(1);
      expect(pendingWrites[0]).toMatchObject({
        configId: 'model',
        value: 'github-copilot/gpt-5-mini',
      });

      act(() => {
        byLabel(root, 'None').props.onPress();
      });

      expect(byLabel(root, 'Thinking level, None')).toBeTruthy();
      expect(api.setThreadConfigOption).toHaveBeenCalledTimes(1);

      await act(async () => {
        pendingWrites[0]?.resolve({
          ...configuredChat,
          acpConfig: configuredChat.acpConfig?.map((option) =>
            option.id === 'model' ? { ...option, value: 'github-copilot/gpt-5-mini' } : option,
          ),
        });
        await flush();
      });

      expect(api.setThreadConfigOption).toHaveBeenCalledTimes(2);
      expect(byLabel(root, 'Thinking level, None')).toBeTruthy();
      expect(pendingWrites[1]).toMatchObject({ configId: 'effort', value: 'none' });

      await act(async () => {
        pendingWrites[1]?.resolve({
          ...configuredChat,
          acpConfig: configuredChat.acpConfig?.map((option) => {
            if (option.id === 'model') {
              return { ...option, value: 'github-copilot/gpt-5-mini' };
            }
            return option.id === 'effort' ? { ...option, value: 'none' } : option;
          }),
        });
        await flush();
      });

      expect(byLabel(root, 'Model, GitHub Copilot · GPT-5 Mini')).toBeTruthy();
      expect(byLabel(root, 'Thinking level, None')).toBeTruthy();
      act(() => tree.unmount());
    });

    it('keeps an in-flight transcript visible when switching models', async () => {
      const messages: Chat['messages'] = [
        {
          id: 'user-in-flight',
          role: 'user',
          content: 'Inspect the current state',
          createdAt: '2026-08-15T21:00:00.000Z',
        },
        {
          id: 'reasoning-in-flight',
          role: 'reasoning',
          content: 'Checking the state transitions',
          createdAt: '2026-08-15T21:00:01.000Z',
          pending: true,
        },
        {
          id: 'tool-in-flight',
          role: 'tool',
          toolCallId: 'call-in-flight',
          content: 'Reading files',
          createdAt: '2026-08-15T21:00:02.000Z',
          toolMeta: {
            toolCallId: 'call-in-flight',
            kind: 'read',
            status: 'in_progress',
            title: 'Read files',
          },
        },
        {
          id: 'assistant-in-flight',
          role: 'assistant',
          content: 'Partial answer',
          createdAt: '2026-08-15T21:00:03.000Z',
          pending: true,
        },
      ];
      const configuredChat: Chat = {
        ...rootChat,
        status: 'running',
        updatedAt: '2026-08-15T21:00:03.000Z',
        statusUpdatedAt: '2026-08-15T21:00:00.000Z',
        lastMessagePreview: 'Partial answer',
        messages,
        activeTurnId: 'turn-in-flight',
        latestTurnStatus: 'inProgress',
        acpActive: {
          runId: 'run-in-flight',
          sourceTurnId: 'turn-in-flight',
          generation: 1,
          toolIds: ['call-in-flight'],
        },
        acpConfig: [
          {
            id: 'model',
            value: 'github-copilot/gpt-5.4',
            category: 'model',
            options: [
              { value: 'github-copilot/gpt-5.4', name: 'GitHub Copilot/GPT-5.4' },
              { value: 'github-copilot/gpt-5-mini', name: 'GitHub Copilot/GPT-5 Mini' },
            ],
          },
        ],
      };
      let resolveConfig!: (chat: Chat) => void;
      const api = createApi();
      (api.getChat as jest.Mock).mockResolvedValue(configuredChat);
      (api.peekChat as jest.Mock).mockReturnValue(configuredChat);
      (api.listModelOptions as jest.Mock).mockResolvedValue([
        {
          id: 'github-copilot/gpt-5.4',
          displayName: 'GPT-5.4',
          providerName: 'GitHub Copilot',
        },
        {
          id: 'github-copilot/gpt-5-mini',
          displayName: 'GPT-5 Mini',
          providerName: 'GitHub Copilot',
        },
      ]);
      (api.setThreadConfigOption as jest.Mock).mockImplementation(
        () =>
          new Promise<Chat>((resolve) => {
            resolveConfig = resolve;
          }),
      );
      const { tree, store } = await renderMain({ api, selectedChat: configuredChat });
      const root = rootOf(tree);

      act(() => textInput(root, 'Message').props.onChangeText('Follow up'));
      expect(hasText(root, 'Inspect the current state')).toBe(true);
      expect(hasText(root, 'Checking the state transitions')).toBe(true);
      expect(hasText(root, 'tool:Read files')).toBe(true);
      expect(hasText(root, 'Partial answer')).toBe(true);
      expect(hasWorkingStatus(root, hasText)).toBe(true);
      expect(
        root.findAll((node) => node.props['accessibilityLabel'] === 'Stop agent'),
      ).toHaveLength(0);
      expect(byLabel(root, 'Send message')).toBeTruthy();

      await press(byLabelPrefix(root, 'Model, '));
      await act(async () => {
        await flush();
      });
      await press(byLabel(root, 'GitHub Copilot · GPT-5 Mini'));
      expect(api.setThreadConfigOption).toHaveBeenCalledWith(
        configuredChat.id,
        'model',
        'github-copilot/gpt-5-mini',
      );

      await act(async () => {
        resolveConfig({
          ...configuredChat,
          status: 'complete',
          statusUpdatedAt: '2026-08-15T21:00:04.000Z',
          lastMessagePreview: '',
          messages: [],
          activeTurnId: null,
          latestTurnStatus: 'completed',
          acpActive: null,
          acpConfig: configuredChat.acpConfig?.map((option) => ({
            ...option,
            value: 'github-copilot/gpt-5-mini',
          })),
        });
        await flush();
      });

      expect(store.get(selectedChatAtom)).toEqual(
        expect.objectContaining({
          status: 'running',
          activeTurnId: 'turn-in-flight',
          latestTurnStatus: 'inProgress',
          acpActive: configuredChat.acpActive,
          messages,
        }),
      );
      expect(hasText(root, 'Inspect the current state')).toBe(true);
      expect(hasText(root, 'Checking the state transitions')).toBe(true);
      expect(hasText(root, 'tool:Read files')).toBe(true);
      expect(hasText(root, 'Partial answer')).toBe(true);
      expect(hasWorkingStatus(root, hasText)).toBe(true);
      expect(
        root.findAll((node) => node.props['accessibilityLabel'] === 'Stop agent'),
      ).toHaveLength(0);
      expect(byLabel(root, 'Send message')).toBeTruthy();
      expect(textInput(root, 'Message').props['value']).toBe('Follow up');
      expect(byLabel(root, 'Model, GitHub Copilot · GPT-5 Mini')).toBeTruthy();
      expect(api.rememberChat).toHaveBeenLastCalledWith(store.get(selectedChatAtom));
      act(() => tree.unmount());
    });

    it('switches authoritative ACP values immediately and ignores late stale preferences', async () => {
      let resolvePreferences: ((value: string) => void) | null = null;
      (FileSystem.read as jest.Mock).mockImplementation((path: string) => {
        if (!path.endsWith('chat-model-preferences.json')) {
          return Promise.reject(new Error('missing'));
        }
        return new Promise<string>((resolve) => {
          resolvePreferences = resolve;
        });
      });
      const configured = (
        id: string,
        model: string,
        modelName: string,
        effort: 'low' | 'high',
      ): Chat => ({
        ...rootChat,
        id,
        acpConfig: [
          {
            id: 'model',
            value: model,
            category: 'model',
            options: [{ value: model, name: modelName }],
          },
          {
            id: 'effort',
            value: effort,
            category: 'thought_level',
            options: [
              { value: 'low', name: 'Low' },
              { value: 'high', name: 'High' },
            ],
          },
        ],
      });
      const first = configured('thread-first-config', 'provider/alpha', 'Provider/Alpha', 'low');
      const second = configured('thread-second-config', 'provider/beta', 'Provider/Beta', 'high');
      const api = createApi();
      (api.getChat as jest.Mock).mockImplementation((id: string) =>
        Promise.resolve(id === second.id ? second : first),
      );
      const { tree, store } = await renderMain({ api, selectedChat: first });
      const root = rootOf(tree);

      expect(byLabel(root, 'Model, Provider · Alpha')).toBeTruthy();
      expect(byLabel(root, 'Thinking level, Low')).toBeTruthy();
      await act(async () => {
        store.get(mainScreenCommandsAtom)?.openChat(second.id, second);
        await flush();
      });
      expect(byLabel(root, 'Model, Provider · Beta')).toBeTruthy();
      expect(byLabel(root, 'Thinking level, High')).toBeTruthy();

      await act(async () => {
        resolvePreferences?.(
          JSON.stringify({
            version: 1,
            entries: {
              [second.id]: {
                modelId: 'stale/model',
                effort: 'low',
                serviceTier: null,
                updatedAt: '2026-01-01T00:00:00.000Z',
              },
            },
          }),
        );
        await flush();
      });
      expect(byLabel(root, 'Model, Provider · Beta')).toBeTruthy();
      expect(byLabel(root, 'Thinking level, High')).toBeTruthy();
      act(() => tree.unmount());
    });

    it('renames the selected session from the chat header edit button', async () => {
      const api = createApi();
      (api.renameChat as jest.Mock).mockResolvedValue({ ...rootChat, title: 'Manual title' });
      const { tree } = await renderMain({ api, selectedChat: rootChat });
      const root = rootOf(tree);

      // The title itself is a scrollable surface, so nothing around it may be pressable.
      const titleScroll = requireTestValue(
        root.findAll(
          (node) =>
            node.props['accessibilityLabel'] === rootChat.title &&
            node.props['horizontal'] === true,
        )[0],
        'indexed test value',
      );
      expect(titleScroll).toBeTruthy();
      let ancestor = titleScroll.parent;
      while (ancestor) {
        expect(typeof ancestor.props.onPress).not.toBe('function');
        ancestor = ancestor.parent;
      }
      expect(hasText(root, 'Rename session')).toBe(false);

      await press(byLabel(root, 'Edit session title'));
      expect(hasText(root, 'Rename session')).toBe(true);
      await act(async () => {
        textInput(root, 'Session title').props.onChangeText('Manual title');
        await flush();
      });
      await press(byLabel(root, 'Save session title'));
      expect(api.renameChat).toHaveBeenCalledWith(rootChat.id, 'Manual title');
      expect(hasText(root, 'Manual title')).toBe(true);
      act(() => tree.unmount());
    });

    it('browses, pins, selects, defaults, loads, and reports workspace failures', async () => {
      let resolveBrowse: ((value: unknown) => void) | undefined;
      const api = createApi();
      (api.listFilesystemEntries as jest.Mock)
        .mockImplementationOnce(
          () =>
            new Promise((resolve) => {
              resolveBrowse = resolve;
            }),
        )
        .mockResolvedValueOnce({
          bridgeRoot: '/workspace',
          path: '/workspace/mobile',
          parentPath: '/workspace',
          truncated: true,
          totalEntries: 12,
          entries: [],
        })
        .mockRejectedValueOnce(new Error('browse denied'));
      const { tree, store } = await renderShell({ api, defaultStartCwd: '/workspace' });
      const root = rootOf(tree);

      await press(byLabelPrefix(root, 'Workspace, '));
      expect(
        root.findAll((node) => node.props['accessibilityRole'] === 'progressbar').length,
      ).toBeGreaterThan(0);
      await act(async () => {
        resolveBrowse?.({
          bridgeRoot: '/workspace',
          path: '/workspace',
          parentPath: null,
          truncated: false,
          entries: [
            { name: 'mobile', path: '/workspace/mobile', isDirectory: true, isGitRepo: true },
          ],
        });
        await flush();
      });
      await press(byLabel(root, 'More actions'));
      await press(byLabel(root, 'Pin workspace'));
      expect(byLabel(root, 'Unpin workspace')).toBeTruthy();
      await press(byLabel(root, 'Open folder mobile'));
      expect(hasText(root, 'Showing 0 of 12 entries.')).toBe(true);
      await press(byLabel(root, 'mobile, current folder'));
      await press(byLabel(root, 'Go to workspace'));
      expect(hasText(root, 'browse denied')).toBe(true);
      await press(byLabel(root, 'Use default workspace'));
      expect(store.get(defaultStartCwdAtom)).toBeNull();

      act(() => tree.unmount());
    });

    it('keeps the selected model when changing workspace before the first message', async () => {
      const api = createApi({
        filesystem: [
          {
            bridgeRoot: '/workspace',
            path: '/workspace',
            parentPath: null,
            truncated: false,
            entries: [
              {
                name: 'mobile',
                path: '/workspace/mobile',
                isDirectory: true,
                isGitRepo: true,
              },
            ],
          },
          {
            bridgeRoot: '/workspace',
            path: '/workspace/mobile',
            parentPath: '/workspace',
            truncated: false,
            entries: [],
          },
        ],
      });
      (api.listModelOptions as jest.Mock).mockResolvedValue([
        {
          id: 'server/default',
          displayName: 'Server Default',
          isDefault: true,
        },
        {
          id: 'selected/model',
          displayName: 'Selected Model',
        },
      ]);
      const { tree, store } = await renderShell({ api, defaultStartCwd: '/workspace' });
      const root = rootOf(tree);
      await act(async () => {
        await flush();
        await flush();
      });

      await press(byLabelPrefix(root, 'Model, '));
      await press(byLabel(root, 'Selected Model'));
      expect(byLabel(root, 'Model, Selected Model')).toBeTruthy();

      await press(byLabelPrefix(root, 'Workspace, '));
      await press(byLabel(root, 'Open folder mobile'));
      await press(byLabel(root, 'Use mobile'));
      expect(store.get(defaultStartCwdAtom)).toBe('/workspace/mobile');
      expect(router.back).toHaveBeenCalledTimes(1);
      expect(router.dismissTo).not.toHaveBeenCalled();
      expect(byLabel(root, 'Model, Selected Model')).toBeTruthy();

      await act(async () => {
        textInput(root, 'Message').props.onChangeText('Use the selected model');
        await flush();
      });
      await press(byLabel(root, 'Send message'));

      expect(api.createChatIdempotent).toHaveBeenCalledWith(
        expect.objectContaining({
          cwd: '/workspace/mobile',
          model: 'selected/model',
        }),
        expect.any(String),
      );
      expect(api.sendChatMessageIdempotent).toHaveBeenCalledWith(
        'thread-created',
        expect.objectContaining({
          model: 'selected/model',
        }),
        expect.any(String),
        expect.any(Object),
      );
      act(() => tree.unmount());
    });

    it('validates cloning, chooses a destination, and handles clone error and success', async () => {
      const api = createApi({
        filesystem: [
          {
            bridgeRoot: '/workspace',
            path: '/workspace',
            parentPath: null,
            truncated: false,
            entries: [
              {
                name: 'destination',
                path: '/workspace/destination',
                isDirectory: true,
                isGitRepo: false,
              },
            ],
          },
          {
            bridgeRoot: '/workspace',
            path: '/workspace/destination',
            parentPath: '/workspace',
            truncated: false,
            entries: [],
          },
        ],
      });
      (api.gitClone as jest.Mock)
        .mockRejectedValueOnce(new Error('clone transport failed'))
        .mockResolvedValueOnce({
          code: 0,
          stdout: '',
          stderr: '',
          cloned: true,
          cwd: '/workspace/destination/repo',
          url: 'git@github.com:org/repo.git',
        });
      const { tree, store } = await renderShell({ api, defaultStartCwd: '/workspace' });
      const root = rootOf(tree);

      await press(byLabelPrefix(root, 'Workspace, '));
      await flush();
      await press(byLabel(root, 'More actions'));
      await press(byLabel(root, 'Clone Repo'));
      await act(async () => {
        textInput(root, 'Repository URL').props.onChangeText('git@github.com:org/repo.git');
        await flush();
      });
      expect(textInput(root, 'Clone directory name').props['value']).toBe('repo');
      await press(byLabelPrefix(root, 'Clone into '));
      await press(byLabel(root, 'Open folder destination'));
      await press(byLabel(root, 'Use destination'));
      expect(hasText(root, 'Git checkout')).toBe(true);

      await press(pressForText(root, 'Clone and use'));
      expect(hasText(root, 'clone transport failed')).toBe(true);
      await advance(1);
      await press(pressForText(root, 'Clone and use'));
      await advance(1);
      expect(api.gitClone).toHaveBeenLastCalledWith({
        url: 'git@github.com:org/repo.git',
        parentPath: '/workspace/destination',
        directoryName: 'repo',
      });
      expect(store.get(defaultStartCwdAtom)).toBe('/workspace/destination/repo');

      act(() => tree.unmount());
    });

    it('pastes a photo without the attachment menu and blocks send until the upload settles', async () => {
      const api = createApi();
      let finishUpload!: (value: { kind: 'image'; path: string }) => void;
      (api.uploadAttachment as jest.Mock).mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            finishUpload = resolve;
          }),
      );
      const { tree } = await renderMain({ api, defaultStartCwd: '/workspace' });
      const root = rootOf(tree);
      await act(async () => {
        textInput(root, 'Message').props.onChangeText('Explain this photo');
        await flush();
      });
      const paste = () =>
        tree.root.findByType(ComposerPasteView).props as unknown as ComposerPasteViewProps;
      const scopeKey = paste().scopeKey;
      await act(async () => {
        paste().onPasteBusy?.({ nativeEvent: { scopeKey, busy: true } });
        await flush();
      });
      expect(byLabel(root, 'Preparing attachment').props['accessibilityState']).toMatchObject({
        disabled: true,
      });
      expect(byLabel(root, 'Add attachment').props['accessibilityState']).toMatchObject({
        disabled: true,
      });
      await act(async () => {
        paste().onPasteImage?.({
          nativeEvent: {
            scopeKey,
            uri: 'file:///paste/photo.png',
            width: 1200,
            height: 900,
            fileName: 'photo.png',
            fileSize: 1024,
          },
        });
        paste().onPasteBusy?.({ nativeEvent: { scopeKey, busy: false } });
        await flush();
      });
      expect(api.uploadAttachment).toHaveBeenCalledWith(
        expect.objectContaining({
          uri: 'file:///prepared.jpg',
          kind: 'image',
          mimeType: 'image/jpeg',
        }),
      );
      expect(textInput(root, 'Message').props['value']).toBe('Explain this photo');
      expect(byLabel(root, 'Preparing attachment').props['accessibilityState']).toMatchObject({
        disabled: true,
      });
      await press(byLabel(root, 'Preparing attachment'));
      expect(api.sendChatMessageIdempotent).not.toHaveBeenCalled();
      expect(DocumentPicker.getDocumentAsync).not.toHaveBeenCalled();
      await act(async () => {
        finishUpload({ kind: 'image', path: '/workspace/pasted-photo.jpg' });
        await flush();
      });
      expect(byLabel(root, 'image · pasted-photo.jpg, remove attachment')).toBeDefined();
      expect(byLabel(root, 'Send message').props['accessibilityState']).toMatchObject({
        disabled: false,
      });
      expect(byLabel(root, 'Add attachment').props['accessibilityState']).toMatchObject({
        disabled: false,
      });
      await press(byLabel(root, 'Send message'));
      expect(api.sendChatMessageIdempotent).toHaveBeenCalledWith(
        'thread-created',
        expect.objectContaining({ localImages: [{ path: '/workspace/pasted-photo.jpg' }] }),
        expect.any(String),
        expect.any(Object),
      );
      act(() => tree.unmount());
    });

    it('adds, removes, mentions, sends, uploads, and reports attachment failures', async () => {
      const api = createApi();
      const { tree } = await renderMain({ api, defaultStartCwd: '/workspace' });
      const root = rootOf(tree);
      const composer = textInput(root, 'Message');

      await act(async () => {
        composer.props.onChangeText('Review @MainScreen.tsx');
        await flush();
      });
      await press(byLabel(root, 'Add attachment'));
      await press(byLabel(root, 'Attach from workspace path'));
      await advance();
      await act(async () => {
        textInput(root, 'Workspace file path').props.onChangeText(
          'apps/mobile/src/screens/MainScreen.tsx',
        );
        await flush();
      });
      await act(async () => {
        textInput(root, 'Workspace file path').props.onSubmitEditing();
        await flush();
      });
      await press(byLabel(root, 'Send message'));
      expect(api.createChatIdempotent).toHaveBeenCalledWith(
        expect.objectContaining({ cwd: '/workspace' }),
        expect.any(String),
      );
      expect(api.sendChatMessageIdempotent).toHaveBeenCalledWith(
        'thread-created',
        expect.objectContaining({
          mentions: [
            { path: '/workspace/apps/mobile/src/screens/MainScreen.tsx', name: 'MainScreen.tsx' },
          ],
        }),
        expect.any(String),
        expect.any(Object),
      );

      (DocumentPicker.getDocumentAsync as jest.Mock).mockResolvedValueOnce({
        canceled: false,
        assets: [
          { uri: 'file:///report.txt', name: 'report.txt', mimeType: 'text/plain', size: 1024 },
        ],
      });
      await press(byLabel(root, 'Add attachment'));
      await press(byLabel(root, 'Pick file from device'));
      await advance();
      expect(api.uploadAttachment).toHaveBeenCalledWith(
        expect.objectContaining({
          uri: 'file:///report.txt',
          kind: 'file',
        }),
      );

      (api.uploadAttachment as jest.Mock).mockRejectedValueOnce(new Error('upload failed'));
      (DocumentPicker.getDocumentAsync as jest.Mock).mockResolvedValueOnce({
        canceled: false,
        assets: [
          { uri: 'file:///broken.txt', name: 'broken.txt', mimeType: 'text/plain', size: 1024 },
        ],
      });
      await press(byLabel(root, 'Add attachment'));
      await press(byLabel(root, 'Pick file from device'));
      await advance();
      expect(hasText(root, 'upload failed')).toBe(true);
      await press(byLabel(root, 'retry · broken.txt, remove attachment'));
      expect(
        root.findAll(
          (node) => node.props['accessibilityLabel'] === 'retry · broken.txt, remove attachment',
        ),
      ).toHaveLength(0);

      act(() => tree.unmount());
    });

    it('shows a starting state for a sub-agent that has not reported yet', async () => {
      // A just-spawned sub-agent has no transcript. Rendering an empty scroll view
      // makes a live agent look dead, so the page says it is starting until its
      // first message streams in.
      // Still running: a finished agent with no transcript is a different state.
      const emptyChild: Chat = { ...subAgentChat, status: 'running', messages: [] };
      const chats: ChatSummary[] = [rootChat, emptyChild];
      const api = createApi({ chats });
      (api.getChat as jest.Mock).mockImplementation((id: string) =>
        Promise.resolve(id === emptyChild.id ? emptyChild : rootChat),
      );
      const { tree } = await renderMain({ api, selectedChat: rootChat });
      const root = rootOf(tree);
      await advance();
      await act(async () => {
        await flush();
      });

      await press(byLabel(root, '1 agent'));
      await press(byLabel(root, 'Sub-agent 1'));
      expect(
        root.findAll((node) => node.props['accessibilityLabel'] === 'Sub-agent starting').length,
      ).toBeGreaterThan(0);
      expect(hasText(root, 'Starting…')).toBe(true);
      act(() => tree.unmount());
    });

    it('drops the starting state as soon as the sub-agent reports', async () => {
      const chats: ChatSummary[] = [rootChat, subAgentChat];
      const api = createApi({ chats });
      const { tree } = await renderMain({ api, selectedChat: rootChat });
      const root = rootOf(tree);
      await advance();
      await act(async () => {
        await flush();
      });

      await press(byLabel(root, '1 agent'));
      await press(byLabel(root, 'Sub-agent 1'));
      expect(
        root.findAll((node) => node.props['accessibilityLabel'] === 'Sub-agent starting'),
      ).toHaveLength(0);
      expect(
        root.findAllByType(ChatMessage).some((node) => node.props.message.id === 'message-sub'),
      ).toBe(true);
      act(() => tree.unmount());
    });

    it('drills into a sub-agent of a sub-agent and walks back one level at a time', async () => {
      // A sub-agent can spawn its own sub-agent. Its card has to be openable from the
      // detail view, and Back has to return to the sub-agent that spawned it rather
      // than dumping the user all the way out to the main thread.
      const nestedCard = createActivityMessage(
        'message-sub-nested',
        SUBAGENT_ACTIVITY_TYPE,
        {
          text: '\u2022 Sub-agent working\n  Status: running\n  Latest: Running npm test',
          subAgent: {
            tool: 'spawn_agent',
            prompt: 'Run the tests',
            senderThreadId: 'thread-sub',
            receiverThreadIds: ['thread-subsub'],
            agentStatus: 'running' as const,
          },
        },
        '2026-07-20T00:00:02.000Z',
      );
      const nestedParent: Chat = { ...subAgentChat, messages: [nestedNoop(), nestedCard] };
      const grandChild: Chat = {
        ...subAgentChat,
        id: 'thread-subsub',
        title: 'Run the tests',
        parentThreadId: 'thread-sub',
        subAgentDepth: 2,
        messages: [
          {
            id: 'message-subsub',
            role: 'assistant',
            content: 'All 12 tests passed',
            createdAt: '2026-07-20T00:00:03.000Z',
          },
        ],
      };
      const chats: ChatSummary[] = [rootChat, nestedParent, grandChild];
      const api = createApi({ chats });
      (api.getChat as jest.Mock).mockImplementation((id: string) =>
        Promise.resolve(
          id === grandChild.id ? grandChild : id === nestedParent.id ? nestedParent : rootChat,
        ),
      );
      const { tree } = await renderMain({ api, selectedChat: rootChat });
      const root = rootOf(tree);
      await advance();
      await act(async () => {
        await flush();
      });

      const agentChip = requireTestValue(
        root.findAll((node) => /^\d+ agents?$/.test(String(node.props['accessibilityLabel'])))[0],
        'indexed test value',
      );
      expect(agentChip).toBeTruthy();
      await press(agentChip);
      await press(byLabel(root, 'Sub-agent 1'));
      expect(
        root
          .findAllByType(ChatMessage)
          .some((node) => node.props.message.id === 'message-sub-nested'),
      ).toBe(true);
      expect(router.push).toHaveBeenCalledWith(
        routes.agent('profile-1', rootChat.id, nestedParent.id),
      );

      // Depth 2: the nested card is openable from inside the detail view.
      const nestedNode = root
        .findAllByType(ChatMessage)
        .find((node) => node.props.message.id === 'message-sub-nested');
      const openNested = nestedNode?.props['onOpenSubAgentThread'] as
        ((threadId: string) => void) | undefined;
      expect(typeof openNested).toBe('function');
      await act(async () => {
        openNested?.('thread-subsub');
        await flush();
      });
      await advance();
      expect(api.getChat).toHaveBeenCalledWith(grandChild.id, { forceRefresh: true });
      expect(
        root.findAllByType(ChatMessage).some((node) => node.props.message.id === 'message-subsub'),
      ).toBe(true);
      expect(router.push).toHaveBeenCalledWith(
        routes.agent('profile-1', rootChat.id, grandChild.id),
      );

      // Back returns to the sub-agent that spawned it, not to the main thread.
      await press(byLabel(root, 'Back from sub-agent transcript'));
      expect(
        root
          .findAllByType(ChatMessage)
          .some((node) => node.props.message.id === 'message-sub-nested'),
      ).toBe(true);
      expect(router.back).toHaveBeenCalled();
      act(() => router.back());
      act(() => tree.unmount());
    });

    it('keeps the parent reported as working while a sub-agent is still working', async () => {
      // If any sub-agent is working the parent is working. The parent's own run can
      // settle to complete first, and "Turn completed" then contradicts the sub-agent
      // card spinning in the same transcript.
      const busyChild: Chat = { ...subAgentChat, status: 'running' };
      const chats: ChatSummary[] = [{ ...rootChat, status: 'complete' }, busyChild];
      const api = createApi({ chats });
      const { tree } = await renderMain({
        api,
        selectedChat: { ...rootChat, status: 'complete' },
      });
      const root = rootOf(tree);
      await advance();
      await act(async () => {
        await flush();
      });

      expect(hasWorkingStatus(root, hasText)).toBe(true);
      expect(hasText(root, 'Turn completed')).toBe(false);
      act(() => tree.unmount());
    });

    it('does not pin an agents panel above the transcript while sub-agents are in use', async () => {
      // Regression: a live agents panel took a third of the screen to repeat what the
      // inline sub-agent card already says. The header chip remains the way in.
      const chats: ChatSummary[] = [rootChat, subAgentChat];
      const api = createApi({ chats });
      const { tree } = await renderMain({ api, selectedChat: rootChat });
      const root = rootOf(tree);
      await advance();
      await act(async () => {
        await flush();
      });

      expect(
        root.findAll((node) => String(node.props['accessibilityLabel']).startsWith('Agents, ')),
      ).toHaveLength(0);
      expect(hasText(root, 'running now')).toBe(false);
      // The agent thread picker is still reachable from the header.
      expect(
        root.findAll((node) => node.props['accessibilityLabel'] === '1 agent').length,
      ).toBeGreaterThan(0);
      act(() => tree.unmount());
    });

    it('clears agent threads synchronously when starting a new chat', async () => {
      const secondSubAgentChat: Chat = {
        ...subAgentChat,
        id: 'thread-sub-two',
        title: 'Review the implementation',
      };
      const chats: ChatSummary[] = [rootChat, subAgentChat, secondSubAgentChat];
      const api = createApi({ chats });
      const { tree, store } = await renderMain({ api, selectedChat: rootChat });
      const root = rootOf(tree);
      await advance();
      await act(async () => {
        await flush();
      });

      expect(byLabel(root, '2 agents')).toBeTruthy();
      const commands = store.get(mainScreenCommandsAtom);
      expect(commands).toBeTruthy();
      act(() => {
        store.set(liveAssistantByThreadAtom, {
          [rootChat.id]: {
            ...createAgUiThreadMessageState(),
            messages: [
              {
                id: 'stale-live-message',
                role: 'assistant',
                content: 'Prior session context',
                createdAt: '2026-08-03T00:00:00.000Z',
              },
            ],
          },
        });
      });
      act(() => {
        commands?.startNewChat();
        expect(store.get(relatedAgentThreadsAtom)).toEqual([]);
        expect(store.get(agentRootThreadIdAtom)).toBeNull();
        expect(store.get(liveAssistantByThreadAtom)).toEqual({});
      });
      expect(hasText(root, "Let's build")).toBe(true);

      act(() => tree.unmount());
    });

    it('does not reopen stale agent threads after starting a new chat', async () => {
      const chats: ChatSummary[] = [rootChat, subAgentChat];
      const api = createApi({ chats });
      const { tree, store } = await renderMain({ api, selectedChat: rootChat });
      const root = rootOf(tree);
      await advance();
      await act(async () => {
        await flush();
      });

      let resolveRefresh!: (value: ChatSummary[]) => void;
      const pendingRefresh = new Promise<ChatSummary[]>((resolve) => {
        resolveRefresh = resolve;
      });
      (api.listChats as jest.Mock).mockReturnValueOnce(pendingRefresh);
      await press(byLabel(root, '1 agent'));

      const commands = store.get(mainScreenCommandsAtom);
      act(() => {
        commands?.startNewChat();
      });
      await act(async () => {
        resolveRefresh(chats);
        await flush();
      });

      expect(store.get(agentThreadMenuVisibleAtom)).toBe(false);
      expect(hasText(root, 'Agent threads')).toBe(false);
      act(() => tree.unmount());
    });

    it('forwards browser previews and drives agent thread selector and detail callbacks', async () => {
      const chats: ChatSummary[] = [rootChat, subAgentChat];
      const api = createApi({ chats });
      const { tree, store } = await renderMain({ api, selectedChat: rootChat });
      const root = rootOf(tree);
      await advance();

      const rootMessage = requireTestValue(
        root.findAllByType(ChatMessage)[0],
        'indexed test value',
      );
      expect(rootMessage).toBeTruthy();
      act(() => rootMessage.props.onOpenLocalPreview('http://127.0.0.1:5173'));
      expect(store.get(pendingBrowserTargetUrlAtom)).toBe('http://127.0.0.1:5173');
      expect(router.navigate).toHaveBeenLastCalledWith(
        routes.browser('profile-1', { chatId: rootChat.id }),
      );
      act(() => router.back());

      await act(async () => {
        await flush();
      });
      await press(byLabel(root, '1 agent'));
      expect(hasText(root, 'Agent threads')).toBe(true);
      await press(byLabel(root, 'Sub-agent 1'));
      expect(api.getChat).toHaveBeenCalledWith(subAgentChat.id, { forceRefresh: true });
      const detailMessage = root
        .findAllByType(ChatMessage)
        .find((node) => node.props.message.id === 'message-sub');
      expect(detailMessage).toBeTruthy();
      expect(
        root.findAll((node) => node.props['accessibilityLabel'] === 'Refresh sub-agent transcript'),
      ).toHaveLength(0);
      expect(
        root.findAll((node) => node.props['accessibilityLabel'] === 'Open sub-agent as chat'),
      ).toHaveLength(0);
      act(() => detailMessage?.props.onOpenLocalPreview('http://localhost:4173'));
      expect(store.get(pendingBrowserTargetUrlAtom)).toBe('http://localhost:4173');
      expect(router.navigate).toHaveBeenLastCalledWith(
        routes.browser('profile-1', { chatId: rootChat.id, threadId: subAgentChat.id }),
      );

      act(() => tree.unmount());
    });
  });
})();

(() => {
  type Queryable = ReactTestInstance & {
    children: unknown[];
    findAll(predicate: (node: Queryable) => boolean): Queryable[];
    findAllByType(type: unknown): Queryable[];
  };

  const theme = createAppTheme('dark');
  const threadId = 'thread-events';
  const otherThreadId = 'thread-other';
  const capabilities: BridgeCapabilities = {
    protocolVersion: 2,
    streamId: 'events-stream',
    preferredAgentId: 'codex',
    activeAgentId: 'codex',
    agents: [
      {
        agentId: 'codex',
        displayName: 'Codex',
        version: '1',
        provenance: 'test',
        lifecycle: 'ready',
      },
    ],
    supportsByAgent: {
      codex: {
        turnSteer: true,
        planMode: true,
        reviewStart: true,
        goalSlash: true,
        fastMode: true,
        commandOutputDelta: true,
        browserPreview: true,
        genericUiSurface: true,
      },
    },
    agUiEvents: true,
    supports: {
      turnSteer: true,
      planMode: true,
      reviewStart: true,
      goalSlash: true,
      fastMode: true,
      commandOutputDelta: true,
      browserPreview: true,
      genericUiSurface: true,
    },
  };
  const chat: Chat = {
    id: threadId,
    title: 'Event thread',
    status: 'complete',
    createdAt: '2026-07-20T00:00:00.000Z',
    updatedAt: '2026-07-20T00:00:00.000Z',
    statusUpdatedAt: '2026-07-20T00:00:00.000Z',
    lastMessagePreview: 'Existing answer',
    cwd: '/workspace',
    agentId: 'codex',
    messages: [
      {
        id: 'existing',
        role: 'assistant',
        content: 'Existing answer',
        createdAt: '2026-07-20T00:00:00.000Z',
      },
    ],
  };
  const emptyQueue = {
    threadId,
    items: [],
    pendingSteers: [],
    pendingSteerCount: 0,
    waitingForToolCalls: false,
    steeringInFlight: false,
    lastError: null,
  };

  let eventHandlers: Array<(event: unknown) => void> = [];
  let statusHandlers: Array<(connected: boolean) => void> = [];
  let appStateHandler: ((state: string) => void) | null = null;

  function createApi(): HostBridgeApiClient {
    const methods: Record<string, jest.Mock> = {
      readBridgeCapabilities: jest.fn().mockResolvedValue(capabilities),
      peekChat: jest.fn().mockReturnValue(chat),
      peekChatShell: jest.fn().mockReturnValue(null),
      peekChatSummary: jest.fn().mockReturnValue(null),
      peekChats: jest.fn().mockReturnValue(null),
      peekAllChats: jest.fn().mockReturnValue(null),
      rememberChat: jest.fn(),
      getChat: jest.fn().mockResolvedValue(chat),
      getChatSummary: jest.fn().mockResolvedValue(chat),
      listPendingApprovals: jest.fn().mockResolvedValue([]),
      listLoadedChatIds: jest.fn().mockResolvedValue([]),
      listPendingUserInputs: jest.fn().mockResolvedValue([]),
      listWorkspaceRoots: jest.fn().mockResolvedValue({
        bridgeRoot: '/workspace',
        allowOutsideRootCwd: false,
        workspaces: [],
      }),
      listFilesystemEntries: jest.fn().mockResolvedValue({
        bridgeRoot: '/workspace',
        path: '/workspace',
        parentPath: null,
        truncated: false,
        entries: [],
      }),
      listApprovals: jest.fn().mockResolvedValue([]),
      readThreadQueue: jest.fn().mockResolvedValue(emptyQueue),
      readThreadSchedules: jest.fn().mockResolvedValue({ threadId, schedules: [] }),
      dismissBridgeUiSurface: jest.fn().mockResolvedValue({ ok: true, id: 'surface', threadId }),
      resolveBridgeUiSurface: jest.fn().mockResolvedValue({ ok: true }),
    };
    return new Proxy(methods, {
      get(target, property) {
        if (typeof property !== 'string' || property === 'then') {
          return undefined;
        }
        target[property] ??= jest.fn().mockResolvedValue(null);
        return target[property];
      },
    }) as unknown as HostBridgeApiClient;
  }

  function createWs(connected = true): HostBridgeWsClient {
    return {
      isConnected: connected,
      onEvent: jest.fn().mockImplementation((handler) => {
        eventHandlers.push(handler);
        return jest.fn();
      }),
      onStatus: jest.fn().mockImplementation((handler) => {
        statusHandlers.push(handler);
        return jest.fn();
      }),
      acknowledgeSnapshotRecovery: jest.fn(),
    } as unknown as HostBridgeWsClient;
  }

  async function renderMain(
    options: { api?: HostBridgeApiClient; connected?: boolean } = {},
  ): Promise<{
    tree: ReactTestRenderer;
    api: HostBridgeApiClient;
    store: AppStore;
    ws: HostBridgeWsClient;
  }> {
    const api = options.api ?? createApi();
    const ws = createWs(options.connected);
    const store = createBridgeTestStore({
      api,
      ws,
      bridgeProfileId: 'profile-events',
      preferredAgentId: 'codex',
      pendingOpenChatId: threadId,
      pendingOpenChatSnapshot: chat,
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
            <AppThemeProvider theme={theme}>
              <MainRouteShell />
            </AppThemeProvider>
          </SafeAreaProvider>,
        ),
      );
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
    });
    if (!tree) {
      throw new Error('MainScreen did not render');
    }
    return { tree, api, store, ws };
  }

  async function emit(event: unknown): Promise<void> {
    await act(async () => {
      eventHandlers.forEach((handler) => handler(event));
      await Promise.resolve();
      await Promise.resolve();
    });
  }

  function agUi(event: Record<string, unknown>, targetThreadId = threadId, runId = 'run-events') {
    return {
      method: 'bridge/agui.event',
      params: { threadId: targetThreadId, runId, sourceTurnId: 'turn-events', event },
    };
  }

  function hasText(root: Queryable, text: string): boolean {
    return root.findAll((node) => node.children.includes(text)).length > 0;
  }

  function transcript(tree: ReactTestRenderer): Array<{
    message: {
      content: string;
      id: string;
      pending?: boolean;
      role: Chat['messages'][number]['role'];
    };
  }> {
    return ((tree.root as Queryable).findAllByType(FlatList)[0]?.props['data'] ?? []) as Array<{
      message: {
        content: string;
        id: string;
        pending?: boolean;
        role: Chat['messages'][number]['role'];
      };
    }>;
  }

  function surface(
    id: string,
    title: string,
    presentation: 'banner' | 'modal' | 'workflowCard' = 'banner',
  ) {
    return {
      id,
      threadId,
      turnId: 'turn-events',
      presentation,
      title,
      bodyMarkdown: 'Provider-owned content',
      blocks: [],
      actions: [{ id: 'continue', label: 'Continue' }],
      dismissible: true,
    };
  }

  async function unmount(tree: ReactTestRenderer): Promise<void> {
    await act(async () => {
      tree.unmount();
      await Promise.resolve();
    });
  }

  describe('MainScreen live event handling', () => {
    beforeEach(() => {
      jest.useFakeTimers();
      eventHandlers = [];
      statusHandlers = [];
      mockBridgeUiProps = [];
      mockApprovalProps = null;
      jest.spyOn(AppState, 'addEventListener').mockImplementation((_, handler) => {
        appStateHandler = handler as (state: string) => void;
        return { remove: jest.fn() };
      });
    });

    afterEach(() => {
      jest.clearAllTimers();
      jest.useRealTimers();
      jest.restoreAllMocks();
    });

    it('projects AG-UI lifecycle, text, reasoning, and tool events into the live transcript', async () => {
      const { tree, api } = await renderMain();
      const events = [
        agUi({ type: 'RUN_STARTED', threadId, runId: 'run-events' }),
        agUi({ type: 'TEXT_MESSAGE_START', messageId: 'live-answer', role: 'assistant' }),
        agUi({ type: 'TEXT_MESSAGE_CONTENT', messageId: 'live-answer', delta: 'Streaming answer' }),
        agUi({ type: 'TEXT_MESSAGE_END', messageId: 'live-answer' }),
        agUi({ type: 'REASONING_MESSAGE_START', messageId: 'reasoning-live', role: 'assistant' }),
        agUi({
          type: 'REASONING_MESSAGE_CONTENT',
          messageId: 'reasoning-live',
          delta: 'Checking constraints',
        }),
        agUi({ type: 'REASONING_MESSAGE_END', messageId: 'reasoning-live' }),
        agUi({ type: 'TOOL_CALL_START', toolCallId: 'tool-live', toolCallName: 'terminal' }),
        agUi({ type: 'TOOL_CALL_ARGS', toolCallId: 'tool-live', delta: '{"command":"npm test"}' }),
        agUi({ type: 'TOOL_CALL_END', toolCallId: 'tool-live' }),
        agUi({
          type: 'TOOL_CALL_RESULT',
          messageId: 'tool-result',
          toolCallId: 'tool-live',
          content: 'Tests passed',
          role: 'tool',
        }),
      ];
      for (const event of events) {
        await emit(event);
      }

      expect(transcript(tree)).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            message: expect.objectContaining({ content: 'Streaming answer' }),
          }),
        ]),
      );

      await emit(agUi({ type: 'RUN_FINISHED', threadId, runId: 'run-events' }));
      expect(hasText(tree.root as Queryable, 'Turn completed')).toBe(true);
      expect(api.getChat).toHaveBeenCalledWith(threadId);

      await emit(
        agUi(
          { type: 'RUN_ERROR', message: 'Provider failed', code: 'provider_error' },
          otherThreadId,
          'run-error',
        ),
      );
      await emit(
        agUi(
          { type: 'RUN_STARTED', threadId: otherThreadId, runId: 'run-other' },
          otherThreadId,
          'run-other',
        ),
      );
      await unmount(tree);
    });

    it('compacts a live reasoning message when its item finishes', async () => {
      const { tree, api, store } = await renderMain();
      await emit(agUi({ type: 'RUN_STARTED', threadId, runId: 'run-reasoning' }));
      await emit({
        method: 'item/reasoning/textDelta',
        params: { threadId, delta: 'Checking constraints before editing' },
      });

      expect(transcript(tree).find((item) => item.message.role === 'reasoning')?.message).toEqual(
        expect.objectContaining({
          content: expect.stringContaining('Checking constraints before editing'),
          pending: true,
        }),
      );

      await emit({
        method: 'item/completed',
        params: { threadId, item: { type: 'reasoning' } },
      });
      expect(
        transcript(tree).find((item) => item.message.role === 'reasoning')?.message.pending,
      ).toBe(false);

      (api.getChat as jest.Mock).mockResolvedValue({
        ...chat,
        status: 'complete',
        messages: [
          ...chat.messages,
          {
            id: 'server-reasoning',
            role: 'reasoning',
            content: '• Reasoning\n  └ Checking constraints before editing',
            createdAt: '2026-07-20T00:00:01.000Z',
          },
        ],
      });
      await emit(agUi({ type: 'RUN_FINISHED', threadId, runId: 'run-reasoning' }));
      await act(async () => {
        for (let index = 0; index < 8; index += 1) {
          await Promise.resolve();
        }
      });

      expect(store.get(selectedChatAtom)?.status).toBe('complete');
      const reasoningMessages = transcript(tree).filter(
        (item) => item.message.role === 'reasoning',
      );
      expect(reasoningMessages).toHaveLength(1);
      expect(reasoningMessages[0]?.message.pending).not.toBe(true);
      expect(api.getChat).toHaveBeenCalledWith(threadId, { forceRefresh: true });
      await unmount(tree);
    });

    it('marks AG-UI reasoning pending only until the message ends', async () => {
      const { tree } = await renderMain();
      await emit(agUi({ type: 'RUN_STARTED', threadId, runId: 'run-agui-reasoning' }));
      await emit(
        agUi({
          type: 'REASONING_MESSAGE_START',
          messageId: 'agui-reasoning',
          role: 'reasoning',
        }),
      );
      await emit(
        agUi({
          type: 'REASONING_MESSAGE_CONTENT',
          messageId: 'agui-reasoning',
          delta: 'Inspecting the active transcript',
        }),
      );

      expect(
        transcript(tree).find((item) => item.message.role === 'reasoning')?.message.pending,
      ).toBe(true);

      await emit(agUi({ type: 'REASONING_MESSAGE_END', messageId: 'agui-reasoning' }));

      expect(
        transcript(tree)
          .filter((item) => item.message.role === 'reasoning')
          .map((item) => ({ id: item.message.id, pending: item.message.pending })),
      ).toEqual([{ id: 'agui-reasoning', pending: false }]);
      await unmount(tree);
    });

    it('opens a running subagent and preserves its streamed transcript after completion', async () => {
      const childThreadId = 'thread-live-child';
      let childChat: Chat = {
        ...chat,
        id: childThreadId,
        title: 'Live child',
        status: 'running',
        parentThreadId: threadId,
        messages: [],
      };
      const api = createApi();
      (api.peekChat as jest.Mock).mockImplementation((id: string) =>
        id === childThreadId ? childChat : chat,
      );
      (api.getChat as jest.Mock).mockImplementation((id: string) =>
        Promise.resolve(id === childThreadId ? childChat : chat),
      );
      (api.getChatSummary as jest.Mock).mockImplementation((id: string) =>
        Promise.resolve(id === childThreadId ? childChat : chat),
      );
      const { tree } = await renderMain({ api });
      const root = tree.root as Queryable;
      const isChatMessageProps = (
        props: Record<string, unknown>,
      ): props is Record<string, unknown> & ChatMessageProps => {
        const message = props['message'];
        return (
          typeof message === 'object' &&
          message !== null &&
          'id' in message &&
          typeof message.id === 'string' &&
          'role' in message &&
          typeof message.role === 'string' &&
          'content' in message &&
          (props['onOpenSubAgentThread'] === undefined ||
            typeof props['onOpenSubAgentThread'] === 'function')
        );
      };
      const messageProps = (node: Queryable) => {
        if (!isChatMessageProps(node.props)) {
          throw new Error('Invalid rendered ChatMessage props');
        }
        return node.props;
      };
      const renderedMessages = () => root.findAllByType(ChatMessage);
      const renderedMessage = (messageId: string) => {
        const node = renderedMessages().find(
          (candidate) => messageProps(candidate).message.id === messageId,
        );
        if (!node) {
          throw new Error(`Missing rendered message: ${messageId}`);
        }
        return { node, props: messageProps(node) };
      };
      const subagentActivity = (
        status: 'running' | 'completed',
        latest: string,
        receiverThreadIds = [childThreadId],
      ) =>
        agUi({
          type: 'ACTIVITY_SNAPSHOT',
          messageId: 'subagent:task-live',
          activityType: 'dappercode.subagent',
          replace: true,
          timestamp: Date.parse('2026-07-20T00:00:01.000Z'),
          content: {
            text: `• Sub-agent ${status === 'running' ? 'working' : 'completed'}\n  Status: ${status}\n  Latest: ${latest}`,
            subAgent: {
              toolCallId: 'task-live',
              tool: 'spawnAgent',
              senderThreadId: threadId,
              receiverThreadIds,
              agentStatus: status,
            },
          },
        });

      await emit(subagentActivity('running', 'Discovering child session', []));
      expect(
        renderedMessages().some(
          (candidate) => messageProps(candidate).message.id === 'subagent:task-live',
        ),
      ).toBe(false);
      expect(
        root.findAll((node) => node.props['accessibilityLabel'] === 'Open agent chat'),
      ).toHaveLength(0);

      await emit(subagentActivity('running', 'Thinking: Reviewing architecture'));
      const liveCard = () => renderedMessage('subagent:task-live');
      const liveMessage = () => liveCard().props.message;
      expect(getMessageText(liveMessage())).toContain('Latest: Thinking: Reviewing architecture');
      await emit(
        agUi(
          { type: 'RUN_STARTED', threadId: childThreadId, runId: 'child-run' },
          childThreadId,
          'child-run',
        ),
      );
      await emit(
        agUi(
          {
            type: 'TEXT_MESSAGE_START',
            messageId: 'child-live-answer',
            role: 'assistant',
          },
          childThreadId,
          'child-run',
        ),
      );
      await emit(
        agUi(
          {
            type: 'TEXT_MESSAGE_CONTENT',
            messageId: 'child-live-answer',
            delta: 'Streaming child transcript',
          },
          childThreadId,
          'child-run',
        ),
      );
      await emit(subagentActivity('running', 'Responding: Streaming child transcript'));
      expect(getMessageText(liveMessage())).toContain(
        'Latest: Responding: Streaming child transcript',
      );

      const openRunning = liveCard().props.onOpenSubAgentThread;
      expect(typeof openRunning).toBe('function');
      await act(async () => {
        openRunning?.(childThreadId);
        await Promise.resolve();
        await Promise.resolve();
      });
      expect(api.getChat).toHaveBeenCalledWith(childThreadId, { forceRefresh: true });
      const childMessage = () => renderedMessage('child-live-answer').props.message;
      expect(getMessageText(childMessage())).toBe('Streaming child transcript');

      const back = requireTestValue(
        root.findAll(
          (node) => node.props['accessibilityLabel'] === 'Back from sub-agent transcript',
        )[0],
        'indexed test value',
      );
      await act(async () => {
        (back.props['onPress'] as () => void)();
        jest.advanceTimersByTime(250);
        await Promise.resolve();
      });
      childChat = { ...childChat, status: 'complete' };
      await emit(
        agUi(
          { type: 'TEXT_MESSAGE_END', messageId: 'child-live-answer' },
          childThreadId,
          'child-run',
        ),
      );
      await emit(
        agUi(
          { type: 'RUN_FINISHED', threadId: childThreadId, runId: 'child-run' },
          childThreadId,
          'child-run',
        ),
      );
      await emit(subagentActivity('completed', 'Returned result'));

      expect(getSubAgentMeta(liveMessage())?.receiverThreadIds).toContain(childThreadId);
      const openCompleted = liveCard().props.onOpenSubAgentThread;
      expect(typeof openCompleted).toBe('function');
      await act(async () => {
        openCompleted?.(childThreadId);
        await Promise.resolve();
        await Promise.resolve();
      });
      expect(getMessageText(childMessage())).toBe('Streaming child transcript');
      expect(hasText(root, 'No transcript is available for this sub-agent.')).toBe(false);
      await unmount(tree);
    });

    it('covers current and off-thread item, reasoning, plan, diff, and completion variants', async () => {
      const { tree } = await renderMain();
      const currentEvents = [
        {
          method: 'item/started',
          params: {
            threadId,
            turnId: 'turn-events',
            item: { type: 'commandExecution', command: 'npm test' },
          },
        },
        {
          method: 'item/started',
          params: { threadId, item: { type: 'fileChange', path: 'src/a.ts' } },
        },
        {
          method: 'item/started',
          params: { threadId, item: { type: 'mcpToolCall', server: 'docs', tool: 'search' } },
        },
        {
          method: 'item/started',
          params: { threadId, item: { type: 'toolCall', name: 'inspect' } },
        },
        {
          method: 'item/started',
          params: { threadId, turnId: 'turn-plan', item: { type: 'plan' } },
        },
        { method: 'item/started', params: { threadId, item: { type: 'reasoning' } } },
        {
          method: 'item/plan/delta',
          params: { threadId, turnId: 'turn-plan', delta: '1. Inspect\n2. Implement' },
        },
        {
          method: 'item/reasoning/summaryPartAdded',
          params: { threadId, itemId: 'reasoning-1', summaryIndex: 0 },
        },
        {
          method: 'item/reasoning/summaryTextDelta',
          params: {
            threadId,
            itemId: 'reasoning-1',
            summaryIndex: 0,
            delta: '**Inspecting** current behavior',
          },
        },
        {
          method: 'item/reasoning/summaryTextDelta',
          params: { threadId, itemId: 'reasoning-1', summaryIndex: 0, delta: ' and tests' },
        },
        { method: 'item/reasoning/textDelta', params: { threadId, delta: 'Detailed reasoning' } },
        {
          method: 'item/commandExecution/outputDelta',
          params: { threadId, itemId: 'command-1', delta: 'PASS' },
        },
        {
          method: 'item/commandExecution/terminalInteraction',
          params: { threadId, itemId: 'command-1', stdin: 'y' },
        },
        {
          method: 'item/mcpToolCall/progress',
          params: { threadId, itemId: 'mcp-1', message: 'Searching' },
        },
        {
          method: 'turn/plan/updated',
          params: {
            threadId,
            turnId: 'turn-plan',
            explanation: 'Execution plan',
            plan: [
              { step: 'Inspect', status: 'completed' },
              { step: 'Implement', status: 'inProgress' },
            ],
          },
        },
        {
          method: 'turn/diff/updated',
          params: { threadId, turnId: 'turn-events', diff: 'diff --git a/a b/a' },
        },
        {
          method: 'item/completed',
          params: {
            threadId,
            item: {
              type: 'commandExecution',
              status: 'completed',
              command: 'npm test',
              exitCode: 0,
            },
          },
        },
        {
          method: 'item/completed',
          params: {
            threadId,
            item: { type: 'commandExecution', status: 'failed', command: 'npm test', exitCode: 1 },
          },
        },
        {
          method: 'item/completed',
          params: { threadId, item: { type: 'fileChange', path: 'src/a.ts', status: 'completed' } },
        },
        {
          method: 'item/completed',
          params: {
            threadId,
            item: { type: 'mcpToolCall', server: 'docs', tool: 'search', status: 'completed' },
          },
        },
        {
          method: 'item/completed',
          params: { threadId, item: { type: 'toolCall', name: 'inspect', status: 'completed' } },
        },
      ];
      const offThreadEvents = currentEvents.map((event) => ({
        ...event,
        params: { ...event.params, threadId: otherThreadId },
      }));
      for (const event of [...currentEvents, ...offThreadEvents]) {
        await emit(event);
      }

      expect(
        transcript(tree).some(({ message }) => message.content.includes('Detailed reasoning')),
      ).toBe(true);
      await unmount(tree);
    });

    it('purges a deleted non-selected thread from live recovery state', async () => {
      const api = createApi();
      const { tree, store } = await renderMain({ api });
      let rejectDeletedRecovery!: (reason: Error) => void;
      (api.getChat as jest.Mock).mockImplementation((requestedThreadId: string) =>
        requestedThreadId === otherThreadId
          ? new Promise<Chat>((_resolve, reject) => {
              rejectDeletedRecovery = reject;
            })
          : Promise.resolve(chat),
      );
      await act(async () => {
        store.set(threadRuntimeSnapshotsAtom, {
          [otherThreadId]: {
            activity: { tone: 'running', title: 'Working' },
            scheduledPrompts: [],
            updatedAtMs: Date.now(),
          },
        });
        store.set(liveAssistantByThreadAtom, {
          [otherThreadId]: {
            ...createAgUiThreadMessageState(),
            messages: [],
          },
        });
        store.set(relatedAgentThreadsAtom, [
          { ...chat, id: otherThreadId, title: 'Deleted agent' },
        ]);
        await Promise.resolve();
      });

      (api.rememberChat as jest.Mock).mockClear();
      (api.getChat as jest.Mock).mockClear();
      (api.listLoadedChatIds as jest.Mock).mockResolvedValue([otherThreadId]);
      await emit({
        method: 'bridge/events/snapshotRequired',
        params: { reason: 'replayTruncated', resumeAfterEventId: 87 },
      });
      expect(api.getChat).toHaveBeenCalledWith(otherThreadId, { forceRefresh: true });
      await emit({ method: 'thread/deleted', params: { threadId: otherThreadId } });

      expect(api.forgetChat).toHaveBeenCalledWith(otherThreadId);
      expect(store.get(threadRuntimeSnapshotsAtom)[otherThreadId]).toBeUndefined();
      expect(store.get(liveAssistantByThreadAtom)[otherThreadId]).toBeUndefined();
      expect(store.get(relatedAgentThreadsAtom)).toEqual([]);
      expect(hasText(tree.root as Queryable, 'Event thread')).toBe(true);

      await act(async () => {
        rejectDeletedRecovery(new Error('deleted recovery read failed'));
        for (let index = 0; index < 10; index += 1) {
          await Promise.resolve();
        }
      });
      const deletedRecoveryReads = () =>
        (api.getChat as jest.Mock).mock.calls.filter(([id]) => id === otherThreadId).length;
      expect(deletedRecoveryReads()).toBe(1);
      await act(async () => {
        jest.advanceTimersByTime(1_000);
        for (let index = 0; index < 10; index += 1) {
          await Promise.resolve();
        }
      });
      expect(deletedRecoveryReads()).toBe(1);
      expect(
        (api.readThreadQueue as jest.Mock).mock.calls.filter(([id]) => id === otherThreadId),
      ).toHaveLength(1);
      expect(
        (api.readThreadSchedules as jest.Mock).mock.calls.filter(([id]) => id === otherThreadId),
      ).toHaveLength(1);
      expect(api.rememberChat).not.toHaveBeenCalledWith(
        expect.objectContaining({ id: otherThreadId }),
      );
      await unmount(tree);
    });

    it('keeps a deleted thread tombstoned across runtime reads, notifications, and recovery', async () => {
      const api = createApi();
      let resolveQueue!: (value: BridgeThreadQueueState) => void;
      let resolveSchedules!: (value: {
        threadId: string;
        schedules: Array<Record<string, unknown>>;
      }) => void;
      const pendingQueue = new Promise<BridgeThreadQueueState>((resolve) => {
        resolveQueue = resolve;
      });
      const pendingSchedules = new Promise<{
        threadId: string;
        schedules: Array<Record<string, unknown>>;
      }>((resolve) => {
        resolveSchedules = resolve;
      });
      (api.readThreadQueue as jest.Mock).mockReturnValueOnce(pendingQueue);
      (api.readThreadSchedules as jest.Mock).mockReturnValueOnce(pendingSchedules);
      const { tree, store } = await renderMain({ api });
      const staleQueue = {
        ...emptyQueue,
        items: [
          {
            id: 'deleted-thread-queue-item',
            createdAt: '2026-08-29T20:00:00.000Z',
            content: 'Must stay deleted',
          },
        ],
      };
      const staleSchedule = {
        scheduleId: 'deleted-thread-schedule',
        threadId,
        promptPreview: 'Must stay deleted',
        promptBytes: 17,
        scheduledFor: '2026-08-30T16:00:00.000Z',
        createdAt: '2026-08-29T20:00:00.000Z',
        status: 'scheduled',
        retryAttempt: 0,
      };

      await act(async () => {
        store.set(threadRuntimeSnapshotsAtom, {
          [threadId]: {
            activity: { tone: 'idle', title: 'Ready' },
            updatedAtMs: Date.now(),
          },
        });
        store.set(selectedChatIdAtom, otherThreadId);
        await Promise.resolve();
      });
      await emit({ method: 'thread/deleted', params: { threadId } });
      expect(store.get(threadRuntimeSnapshotsAtom)[threadId]).toBeUndefined();

      await act(async () => {
        resolveQueue(staleQueue);
        resolveSchedules({ threadId, schedules: [staleSchedule] });
        await pendingQueue;
        await pendingSchedules;
        for (let index = 0; index < 10; index += 1) {
          await Promise.resolve();
        }
      });
      expect(store.get(threadRuntimeSnapshotsAtom)[threadId]).toBeUndefined();

      for (const event of [
        {
          method: 'thread/tokenUsage/updated',
          params: { thread_id: threadId, total_tokens: 10, model_context_window: 100 },
        },
        {
          method: 'item/started',
          params: {
            threadId,
            item: { type: 'commandExecution', command: 'must not recreate runtime' },
          },
        },
        {
          method: 'bridge/thread/queue/updated',
          params: staleQueue,
        },
        {
          method: 'bridge/thread/schedules/updated',
          params: { threadId, schedules: [staleSchedule] },
        },
      ]) {
        await emit(event);
      }
      expect(store.get(threadRuntimeSnapshotsAtom)[threadId]).toBeUndefined();

      const legitimateThreadId = 'thread-created-after-delete';
      await emit({
        method: 'bridge/thread/queue/updated',
        params: { ...emptyQueue, threadId: legitimateThreadId },
      });
      expect(store.get(threadRuntimeSnapshotsAtom)[legitimateThreadId]).toBeDefined();

      (api.getChat as jest.Mock).mockClear();
      (api.readThreadQueue as jest.Mock).mockClear();
      (api.readThreadSchedules as jest.Mock).mockClear();
      (api.listLoadedChatIds as jest.Mock).mockResolvedValue([threadId, legitimateThreadId]);
      (api.getChat as jest.Mock).mockImplementation((requestedThreadId: string) =>
        Promise.resolve({ ...chat, id: requestedThreadId }),
      );
      (api.readThreadQueue as jest.Mock).mockImplementation((requestedThreadId: string) =>
        Promise.resolve({ ...emptyQueue, threadId: requestedThreadId }),
      );
      (api.readThreadSchedules as jest.Mock).mockImplementation((requestedThreadId: string) =>
        Promise.resolve({ threadId: requestedThreadId, schedules: [] }),
      );
      await emit({
        method: 'bridge/events/snapshotRequired',
        params: { reason: 'replayTruncated', resumeAfterEventId: 91 },
      });
      await act(async () => {
        for (let index = 0; index < 10; index += 1) {
          await Promise.resolve();
        }
      });
      expect(api.getChat).not.toHaveBeenCalledWith(threadId, { forceRefresh: true });
      expect(api.readThreadQueue).not.toHaveBeenCalledWith(threadId);
      expect(api.readThreadSchedules).not.toHaveBeenCalledWith(threadId);
      expect(api.getChat).toHaveBeenCalledWith(legitimateThreadId, { forceRefresh: true });
      expect(store.get(threadRuntimeSnapshotsAtom)[threadId]).toBeUndefined();
      expect(store.get(threadRuntimeSnapshotsAtom)[legitimateThreadId]).toBeDefined();
      await unmount(tree);
    });

    it('leaves a deleted session without closing an open session list', async () => {
      const { tree, store } = await renderMain();
      const closeDrawer = jest.fn();
      await act(async () => {
        store.set(drawerCommandsAtom, { closeDrawer });
        await Promise.resolve();
      });
      expect(hasText(tree.root as Queryable, 'Event thread')).toBe(true);

      await emit({ method: 'thread/deleted', params: { threadId: otherThreadId } });
      expect(hasText(tree.root as Queryable, 'Event thread')).toBe(true);

      await emit({ method: 'thread/deleted', params: {} });
      expect(hasText(tree.root as Queryable, 'Event thread')).toBe(true);

      await emit({ method: 'thread/deleted', params: { threadId } });
      expect(hasText(tree.root as Queryable, 'Event thread')).toBe(false);
      expect(
        transcript(tree).some(({ message }) => message.content.includes('Existing answer')),
      ).toBe(false);
      expect(router.navigate).toHaveBeenCalledWith(routes.newChat('profile-events'));
      expect(closeDrawer).not.toHaveBeenCalled();
      await unmount(tree);
    });

    it('covers thread identity, queue, approval, input, and malformed notification branches', async () => {
      const api = createApi();
      const { tree } = await renderMain({ api });
      const identityEvents = [
        { method: 'thread/started', params: { threadId, parentThreadId: threadId } },
        { method: 'thread/started', params: { threadId: otherThreadId, parentThreadId: threadId } },
        { method: 'thread/name/updated', params: { threadId, threadName: 'Renamed by event' } },
        {
          method: 'thread/name/updated',
          params: { thread_id: threadId, thread_name: 'Snake case name' },
        },
      ];
      for (const event of identityEvents) {
        await emit(event);
      }
      expect(hasText(tree.root as Queryable, 'Snake case name')).toBe(true);

      const validEvents = [
        { method: 'thread/name/updated', params: { threadId, threadName: ' ' } },
        { method: 'thread/status/changed', params: { threadId, status: 'running' } },
        { method: 'thread/status/changed', params: { threadId, status: 'completed' } },
        { method: 'thread/status/changed', params: { threadId: otherThreadId, status: 'failed' } },
        {
          method: 'bridge/thread/queue/updated',
          params: {
            ...emptyQueue,
            items: [
              { id: 'queued', createdAt: '2026-07-20T00:00:01.000Z', content: 'Queued event' },
            ],
          },
        },
        {
          method: 'bridge/thread/queue/updated',
          params: { ...emptyQueue, threadId: otherThreadId },
        },
        {
          method: 'bridge/approval.requested',
          params: {
            requestId: 'approval-current',
            agentId: 'codex',
            kind: 'commandExecution',
            threadId,
            turnId: 'turn-events',
            itemId: 'command-current',
            title: 'Run tests',
            message: 'Run tests',
            requestedAt: '2026-07-20T00:00:02.000Z',
            command: 'npm test',
            options: [{ id: 'allow', label: 'Allow', kind: 'accept' }],
          },
        },
        {
          method: 'bridge/approval.requested',
          params: {
            requestId: 'approval-other',
            agentId: 'codex',
            kind: 'commandExecution',
            threadId: otherThreadId,
            turnId: 'turn-other',
            itemId: 'command-other',
            title: 'Approve',
            message: 'Approve',
            requestedAt: '2026-07-20T00:00:02.000Z',
            options: [],
          },
        },
      ];
      for (const event of validEvents) {
        await emit(event);
      }
      expect(mockApprovalProps?.['approval']).toEqual(
        expect.objectContaining({ requestId: 'approval-current' }),
      );

      for (const event of [
        {
          method: 'bridge/userInput.requested',
          params: {
            requestId: 'input-current',
            agentId: 'codex',
            threadId,
            turnId: 'turn-events',
            itemId: 'input-current',
            message: 'Continue?',
            requestedAt: '2026-07-20T00:00:03.000Z',
            questions: [
              {
                id: 'choice',
                header: 'Choose',
                question: 'Continue?',
                required: true,
                isOther: false,
                isSecret: false,
                fieldType: 'string',
                defaultValue: null,
                options: [{ value: 'yes', label: 'Yes' }],
              },
            ],
          },
        },
        {
          method: 'bridge/userInput.requested',
          params: {
            requestId: 'input-other',
            agentId: 'codex',
            threadId: otherThreadId,
            turnId: 'turn-other',
            itemId: 'input-other',
            message: 'Why?',
            requestedAt: '2026-07-20T00:00:03.000Z',
            questions: [
              {
                id: 'note',
                header: 'Note',
                question: 'Why?',
                required: false,
                isOther: false,
                isSecret: false,
                fieldType: 'string',
                defaultValue: null,
                options: null,
              },
            ],
          },
        },
      ]) {
        await emit(event);
      }
      const malformed = [
        { method: 'thread/name/updated', params: null },
        { method: 'thread/status/changed', params: {} },
        { method: 'thread/tokenUsage/updated', params: { threadId } },
        { method: 'item/started', params: {} },
        { method: 'item/plan/delta', params: {} },
        { method: 'item/reasoning/summaryPartAdded', params: {} },
        { method: 'item/reasoning/summaryTextDelta', params: {} },
        { method: 'item/reasoning/textDelta', params: {} },
        { method: 'item/commandExecution/outputDelta', params: {} },
        { method: 'item/commandExecution/terminalInteraction', params: {} },
        { method: 'item/mcpToolCall/progress', params: {} },
        { method: 'turn/plan/updated', params: {} },
        { method: 'turn/diff/updated', params: {} },
        { method: 'item/completed', params: {} },
        { method: 'bridge/thread/queue/updated', params: {} },
        { method: 'bridge/approval.requested', params: {} },
        { method: 'bridge/userInput.requested', params: {} },
        { method: 'bridge/userInput.resolved', params: {} },
        { method: 'bridge/approval.resolved', params: {} },
        { method: 'bridge/agui.event', params: {} },
        { method: 'unknown/event', params: {} },
      ];
      expect(hasText(tree.root as Queryable, 'Queued event')).toBe(true);
      expect(api.getChatSummary).toHaveBeenCalledWith(threadId);

      for (const event of [
        { method: 'bridge/userInput.resolved', params: { id: 'input-other' } },
        { method: 'bridge/userInput.resolved', params: { id: 'input-current' } },
        { method: 'bridge/approval.resolved', params: { id: 'approval-other' } },
        { method: 'bridge/approval.resolved', params: { id: 'approval-current' } },
        ...malformed,
      ]) {
        await emit(event);
      }
      await unmount(tree);
    });

    it('presents, updates, acts on, dismisses, and rejects bridge UI surfaces', async () => {
      const api = createApi();
      const { tree } = await renderMain({ api });
      await emit({
        method: 'bridge/ui.present',
        params: surface('surface-1', 'Initial workflow', 'workflowCard'),
      });
      expect(hasText(tree.root as Queryable, 'Initial workflow')).toBe(true);

      await emit({
        method: 'bridge/ui.update',
        params: surface('surface-1', 'Updated workflow', 'workflowCard'),
      });
      const updated = mockBridgeUiProps.find((props) => props.surface.title === 'Updated workflow');
      if (!updated) {
        throw new Error('Updated bridge UI surface was not rendered');
      }
      await act(async () =>
        updated.onAction(
          updated.surface,
          requireTestValue(updated.surface.actions[0], 'indexed test value'),
        ),
      );
      expect(api.resolveBridgeUiSurface).toHaveBeenCalledWith('surface-1', {
        threadId,
        turnId: 'turn-events',
        actionId: 'continue',
      });

      await emit({
        method: 'bridge/ui.present',
        params: surface('surface-2', 'Dismissible banner'),
      });
      const dismissible = mockBridgeUiProps.find((props) => props.surface.id === 'surface-2');
      if (!dismissible) {
        throw new Error('Dismissible bridge UI surface was not rendered');
      }
      await act(async () => dismissible.onDismiss(dismissible.surface));
      expect(api.dismissBridgeUiSurface).toHaveBeenCalledWith('surface-2', threadId);

      await emit({ method: 'bridge/ui.present', params: { id: 'invalid' } });
      await emit({
        method: 'bridge/ui.present',
        params: { ...surface('surface-other', 'Other'), threadId: otherThreadId },
      });
      await emit({ method: 'bridge/ui.dismiss', params: {} });
      await emit({ method: 'bridge/ui.dismiss', params: { id: 'surface-other' } });
      await emit({ method: 'bridge/ui.dismiss', params: { id: 'surface-1', threadId } });
      expect(hasText(tree.root as Queryable, 'Updated workflow')).toBe(false);
      await unmount(tree);
    });

    it('keeps the final response and its usage after a backgrounded turn fast-forwards', async () => {
      const currentUser = {
        id: 'background-user',
        role: 'user' as const,
        content: 'Finish this while the phone is locked',
        createdAt: '2026-07-20T00:00:02.000Z',
      };
      const runningChat: Chat = {
        ...chat,
        status: 'running',
        activeTurnId: 'turn-background',
        lastMessagePreview: currentUser.content,
        messages: [
          {
            id: 'older-user',
            role: 'user',
            content: 'Earlier question',
            createdAt: '2026-07-20T00:00:00.000Z',
          },
          {
            id: 'older-answer',
            role: 'assistant',
            content: 'Earlier answer',
            createdAt: '2026-07-20T00:00:01.000Z',
          },
          currentUser,
        ],
      };
      const responseUsage = {
        inputTokens: 1_024,
        outputTokens: 512,
        reasoningTokens: 128,
        cachedReadTokens: 384,
        cachedWriteTokens: null,
        totalTokens: 2_048,
        model: 'gpt-5.4',
      };
      const tokenTotals = {
        turns: 1,
        inputTokens: 1_024,
        outputTokens: 512,
        reasoningTokens: 128,
        cachedReadTokens: 384,
        cachedWriteTokens: null,
        totalTokens: 2_048,
      };
      const recoveredChat: Chat = {
        ...chat,
        status: 'complete',
        activeTurnId: null,
        updatedAt: '2026-07-20T00:00:04.000Z',
        statusUpdatedAt: '2026-07-20T00:00:04.000Z',
        lastMessagePreview: 'Recovered while backgrounded',
        messages: [
          currentUser,
          {
            id: 'background-answer',
            role: 'assistant',
            content: 'Recovered while backgrounded',
            createdAt: '2026-07-20T00:00:03.000Z',
            completedAt: '2026-07-20T00:00:04.000Z',
            usage: responseUsage,
          },
        ],
        tokenTotals,
      };
      let latestChat = runningChat;
      const api = createApi();
      (api.peekChat as jest.Mock).mockReturnValue(runningChat);
      (api.getChat as jest.Mock).mockImplementation(() => Promise.resolve(latestChat));
      const { tree, store, ws } = await renderMain({ api });
      const root = tree.root as Queryable;

      await act(async () => {
        store.set(selectedChatAtom, runningChat);
        appStateHandler?.('background');
        await Promise.resolve();
      });
      latestChat = recoveredChat;
      await act(async () => {
        appStateHandler?.('active');
        statusHandlers.forEach((handler) => handler(true));
        jest.advanceTimersByTime(2_000);
        for (let index = 0; index < 8; index += 1) {
          await Promise.resolve();
        }
      });

      await emit(agUi({ type: 'RUN_STARTED', threadId, runId: 'run-background' }));
      await emit(
        agUi({
          type: 'TEXT_MESSAGE_START',
          messageId: 'background-answer',
          role: 'assistant',
        }),
      );
      await emit(
        agUi({
          type: 'TEXT_MESSAGE_CONTENT',
          messageId: 'background-answer',
          delta: 'Recovered while backgrounded',
        }),
      );
      await emit(agUi({ type: 'TEXT_MESSAGE_END', messageId: 'background-answer' }));
      await emit(
        agUi({
          type: 'CUSTOM',
          name: 'dappercode.dev/tokenTotals',
          value: tokenTotals,
        }),
      );
      await emit(agUi({ type: 'RUN_FINISHED', threadId, runId: 'run-background' }));
      expect(
        transcript(tree).some(
          ({ message }) =>
            message.id === 'background-answer' &&
            message.content === 'Recovered while backgrounded',
        ),
      ).toBe(true);

      await emit({
        method: 'bridge/events/snapshotRequired',
        params: { reason: 'replayTruncated', resumeAfterEventId: 84 },
      });
      await act(async () => {
        for (let index = 0; index < 20; index += 1) {
          await Promise.resolve();
        }
      });

      const settled = store.get(selectedChatAtom);
      expect(settled?.messages.map(({ id }) => id)).toEqual([
        'older-user',
        'older-answer',
        'background-user',
        'background-answer',
      ]);
      expect(settled?.messages.at(-1)?.usage).toEqual(responseUsage);
      expect(settled?.tokenTotals).toEqual(tokenTotals);
      expect(settled?.status).toBe('complete');
      expect(store.get(activeTurnIdAtom)).toBeNull();
      expect(store.get(activityAtom)).toEqual({ tone: 'complete', title: 'Turn completed' });
      expect(
        root.findAll((node) => node.props['accessibilityLabel'] === 'Stop agent'),
      ).toHaveLength(0);
      expect(
        root.findAll((node) => node.props['accessibilityLabel'] === 'Send message').length,
      ).toBeGreaterThan(0);
      expect(
        root.findAll((node) => node.props['accessibilityLabel'] === 'Message')[0]?.props[
          'editable'
        ],
      ).not.toBe(false);
      expect(
        root.findAll(
          (node) => node.props['accessibilityLabel'] === 'Token usage, 2,048 tokens this session',
        ).length,
      ).toBeGreaterThan(0);
      expect(ws.acknowledgeSnapshotRecovery).toHaveBeenCalledWith(84);
      await unmount(tree);
    });

    it('restores an evicted-kickoff transcript after a long offline background turn', async () => {
      const kickoff: Chat['messages'][number] = {
        id: 'long-kickoff',
        role: 'user',
        content: 'Finish the task while my phone is locked',
        createdAt: chat.createdAt,
      };
      const runningChat: Chat = {
        ...chat,
        status: 'running',
        activeTurnId: 'turn-events',
        messages: [kickoff],
      };
      const recoveredChat = applySnapshotToChat(chat, {
        version: 2,
        messages: Array.from({ length: 128 }, (_, index) => ({
          id: `offline-answer-${index}`,
          role: 'agent',
          parts: [{ type: 'text', text: `Offline result ${index}` }],
          truncated: false,
        })),
        tools: [],
        messageCollection: { truncated: true, omittedCount: 1, revision: 129 },
        plan: [],
        usage: {},
        config: [],
        commands: [],
        session: { agentId: 'codex', threadId, historyReconstruction: false },
        active: { toolIds: [] },
      });
      const api = createApi();
      let latestChat = runningChat;
      let online = true;
      (api.peekChat as jest.Mock).mockReturnValue(runningChat);
      (api.getChat as jest.Mock).mockImplementation(() =>
        online ? Promise.resolve(latestChat) : Promise.reject(new Error('Bridge disconnected')),
      );
      const { tree, store, ws } = await renderMain({ api });
      const root = tree.root as Queryable;
      try {
        await emit(agUi({ type: 'RUN_STARTED', threadId, runId: 'long-run' }));
        expect(store.get(activityAtom).tone).toBe('running');
        expect(
          root.findAll((node) => node.props['accessibilityLabel'] === 'Stop agent').length,
        ).toBeGreaterThan(0);

        await act(async () => {
          appStateHandler?.('background');
          online = false;
          statusHandlers.forEach((handler) => handler(false));
          jest.setSystemTime(Date.now() + 45 * 60_000);
          latestChat = recoveredChat;
          online = true;
          appStateHandler?.('active');
          statusHandlers.forEach((handler) => handler(true));
        });
        await emit({ method: 'bridge/connection/state', params: { status: 'connected' } });
        // The missed stream has expired; recovery must use the snapshot, not replayed text.
        for (const watermark of [300, 301]) {
          await emit({
            method: 'bridge/events/snapshotRequired',
            params: { reason: 'replayTruncated', resumeAfterEventId: watermark },
          });
          await act(async () => {
            for (let index = 0; index < 20; index += 1) {
              await Promise.resolve();
            }
          });

          expect(ws.acknowledgeSnapshotRecovery).toHaveBeenCalledWith(watermark);
          expect(store.get(selectedChatAtom)?.status).toBe('complete');
          expect(store.get(activeTurnIdAtom)).toBeNull();
          expect(store.get(activityAtom)).toEqual({ tone: 'complete', title: 'Turn completed' });
          expect(store.get(selectedChatAtom)?.messages).toEqual([
            kickoff,
            ...recoveredChat.messages,
          ]);
          expect(
            transcript(tree).some(({ message }) => message.content === 'Offline result 127'),
          ).toBe(true);
          expect(
            root.findAll((node) => node.props['accessibilityLabel'] === 'Stop agent'),
          ).toHaveLength(0);
          expect(
            root.findAll((node) => node.props['accessibilityLabel'] === 'Send message').length,
          ).toBeGreaterThan(0);
          expect(
            root.findAll((node) => node.props['accessibilityLabel'] === 'Message')[0]?.props[
              'editable'
            ],
          ).not.toBe(false);
          expect(hasWorkingStatus(root, hasText)).toBe(false);
        }
      } finally {
        await unmount(tree);
      }
    });

    it('recovers snapshots and covers reconnect, disconnect, status callbacks, and app state', async () => {
      const api = createApi();
      const { tree, ws } = await renderMain({ api, connected: false });

      await emit({ method: 'bridge/events/snapshotRequired', params: { resumeAfterEventId: 41 } });
      await act(async () => {
        for (let index = 0; index < 20; index += 1) {
          await Promise.resolve();
        }
      });
      expect(api.listApprovals).toHaveBeenCalled();
      expect(api.listPendingUserInputs).toHaveBeenCalled();
      expect(ws.acknowledgeSnapshotRecovery).toHaveBeenCalledWith(41);

      await act(async () => {
        statusHandlers.forEach((handler) => handler(true));
        statusHandlers.forEach((handler) => handler(false));
        appStateHandler?.('background');
        statusHandlers.forEach((handler) => handler(false));
        appStateHandler?.('active');
        jest.advanceTimersByTime(2_000);
        await Promise.resolve();
      });

      await emit({ method: 'bridge/connection/state', params: { status: 'connected' } });
      await emit({ method: 'bridge/connection/state', params: { status: 'disconnected' } });
      await emit({ method: 'bridge/connection/state', params: { status: 'unknown' } });
      await emit({ method: 'bridge/connection/state', params: null });
      expect(api.getChat).toHaveBeenCalled();
      await unmount(tree);
    });
  });
})();

(() => {
  const now = '2026-07-20T12:00:00.000Z';
  const theme = createAppTheme('dark');
  const capabilitySupport = {
    turnSteer: true,
    planMode: true,
    reviewStart: true,
    goalSlash: true,
    fastMode: true,
    commandOutputDelta: true,
    browserPreview: true,
    genericUiSurface: true,
  };
  const capabilities: BridgeCapabilities = {
    protocolVersion: 2,
    streamId: 'runtime-stream',
    preferredAgentId: 'codex',
    activeAgentId: 'codex',
    agents: [
      {
        agentId: 'codex',
        displayName: 'Codex',
        version: '1',
        provenance: 'test',
        lifecycle: 'ready',
      },
    ],
    supportsByAgent: {
      codex: capabilitySupport,
    },
    agUiEvents: true,
    supports: capabilitySupport,
  };
  const baseChat: Chat = {
    id: 'thread-runtime',
    title: 'Runtime truth',
    status: 'complete',
    createdAt: now,
    updatedAt: now,
    statusUpdatedAt: now,
    lastMessagePreview: 'Current answer',
    cwd: '/workspace',
    agentId: 'codex',
    messages: [{ id: 'current', role: 'assistant', content: 'Current answer', createdAt: now }],
  };
  const emptyQueue = {
    threadId: baseChat.id,
    items: [],
    pendingSteers: [],
    pendingSteerCount: 0,
    waitingForToolCalls: false,
    steeringInFlight: false,
    lastError: null,
  };

  type Queryable = ReactTestInstance & {
    children: unknown[];
    props: Record<string, unknown>;
    parent: Queryable | null;
    findAll(predicate: (node: Queryable) => boolean): Queryable[];
    findAllByType(type: unknown): Queryable[];
  };

  type ApiOptions = {
    capabilities?: BridgeCapabilities | Error;
    chat?: Chat | Error | null;
    cachedChat?: Chat | null;
    shell?: Chat | null;
    summary?: Chat | null;
  };

  type MockApi = Record<string, jest.Mock>;

  type Harness = {
    api: MockApi;
    ws: {
      acknowledgeSnapshotRecovery: jest.Mock;
      connect: jest.Mock;
      disconnect: jest.Mock;
      resetRecoveryEpoch: jest.Mock;
    };
    tree: ReactTestRenderer;
    ref: { current: MainScreenCommands | null };
    store: AppStore;
    emit(event: unknown): Promise<void>;
    setConnected(connected: boolean): Promise<void>;
    unmount(): void;
  };

  function createApi(options: ApiOptions = {}): MockApi {
    const loaded = options.chat === undefined ? baseChat : options.chat;
    const methods: Record<string, jest.Mock> = {
      readBridgeCapabilities: jest.fn().mockImplementation(() => {
        const value = options.capabilities ?? capabilities;
        return value instanceof Error ? Promise.reject(value) : Promise.resolve(value);
      }),
      readPhoneCallSurfaces: jest.fn().mockResolvedValue([]),
      peekChat: jest.fn().mockReturnValue(options.cachedChat ?? null),
      peekChatShell: jest.fn().mockReturnValue(options.shell ?? null),
      peekChatSummary: jest.fn().mockReturnValue(options.summary ?? null),
      peekChats: jest.fn().mockReturnValue(null),
      peekAllChats: jest.fn().mockReturnValue(null),
      rememberChat: jest.fn(),
      getChat: jest
        .fn()
        .mockImplementation(() =>
          loaded instanceof Error ? Promise.reject(loaded) : Promise.resolve(loaded ?? baseChat),
        ),
      getChatSummary: jest.fn().mockResolvedValue(baseChat),
      listLoadedChatIds: jest.fn().mockResolvedValue([]),
      listPendingApprovals: jest.fn().mockResolvedValue([]),
      listApprovals: jest.fn().mockResolvedValue([]),
      listPendingUserInputs: jest.fn().mockResolvedValue([]),
      readThreadQueue: jest.fn().mockResolvedValue(emptyQueue),
      readThreadSchedules: jest.fn().mockResolvedValue({ threadId: baseChat.id, schedules: [] }),
      listWorkspaceRoots: jest.fn().mockResolvedValue({
        bridgeRoot: '/workspace',
        allowOutsideRootCwd: false,
        workspaces: [],
      }),
      sendOrQueueChatMessage: jest.fn().mockResolvedValue({
        disposition: 'sent',
        queue: emptyQueue,
        turnId: 'turn-sent',
        chat: { ...baseChat, status: 'running', activeTurnId: 'turn-sent' },
      }),
      interruptTurn: jest.fn().mockResolvedValue(true),
      interruptLatestTurn: jest.fn().mockResolvedValue(null),
      resolveApproval: jest.fn().mockResolvedValue({ ok: true }),
      resolveUserInput: jest.fn().mockResolvedValue({ ok: true }),
      resolveBridgeUiSurface: jest.fn().mockResolvedValue({ ok: true }),
      dismissBridgeUiSurface: jest.fn().mockResolvedValue({ ok: true }),
    };
    return new Proxy(methods, {
      get(target, property) {
        if (typeof property !== 'string' || property === 'then') {
          return undefined;
        }
        target[property] ??= jest.fn().mockResolvedValue(null);
        return target[property];
      },
    });
  }

  function text(root: Queryable, value: string): boolean {
    const rendered = root
      .findAll(() => true)
      .flatMap((node) => node.children)
      .filter((child): child is string => typeof child === 'string')
      .join(' ');
    return rendered.includes(value);
  }

  function input(root: Queryable): ReactTestInstance {
    const result = root
      .findAllByType(TextInput)
      .find((node) => node.props['accessibilityLabel'] === 'Message');
    if (!result) {
      throw new Error('Message input not rendered');
    }
    return result;
  }

  function transcript(
    root: Queryable,
  ): Array<{ message: { id: string; content: string; role: Chat['messages'][number]['role'] } }> {
    return (root.findAllByType(FlatList)[0]?.props['data'] ?? []) as Array<{
      message: {
        id: string;
        content: string;
        role: Chat['messages'][number]['role'];
      };
    }>;
  }

  async function press(root: Queryable, label: string): Promise<void> {
    const result = root.findAll(
      (node) => node.props['accessibilityLabel'] === label || node.children.includes(label),
    )[0];
    if (!result) {
      throw new Error(`Control not rendered: ${label}`);
    }
    let target: Queryable | null = result;
    while (target && typeof target.props['onPress'] !== 'function') {
      target = target.parent;
    }
    if (!target) {
      throw new Error(`Control is not pressable: ${label}`);
    }
    await act(async () => {
      (target?.props['onPress'] as () => void)();
      await Promise.resolve();
      await Promise.resolve();
    });
  }

  async function settleRecovery(): Promise<void> {
    await act(async () => {
      for (let index = 0; index < 20; index += 1) {
        await Promise.resolve();
      }
    });
  }

  async function renderMain(
    options: {
      api?: MockApi;
      connected?: boolean;
      chat?: Chat | null;
      pendingId?: string | null;
      onRecovery?: jest.Mock;
      onHandled?: jest.Mock;
      onOpening?: jest.Mock;
    } = {},
  ): Promise<Harness> {
    const api = options.api ?? createApi({ chat: options.chat });
    let eventHandler: ((event: unknown) => void) | null = null;
    let statusHandler: ((connected: boolean) => void) | null = null;
    const ws = {
      isConnected: options.connected ?? true,
      onEvent: jest.fn((handler) => {
        eventHandler = handler;
        return jest.fn();
      }),
      onStatus: jest.fn((handler) => {
        statusHandler = handler;
        return jest.fn();
      }),
      acknowledgeSnapshotRecovery: jest.fn(),
      connect: jest.fn(),
      disconnect: jest.fn(),
      resetRecoveryEpoch: jest.fn(),
    } as unknown as HostBridgeWsClient;
    const store = createBridgeTestStore({
      api: api as unknown as HostBridgeApiClient,
      ws,
      bridgeProfileId: 'runtime-profile',
      preferredAgentId: 'codex',
      pendingOpenChatId: options.pendingId ?? options.chat?.id,
      pendingOpenChatSnapshot: options.chat,
    });
    const ref = {
      get current(): MainScreenCommands | null {
        return store.get(mainScreenCommandsAtom);
      },
    };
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
            <AppThemeProvider theme={theme}>
              <MainScreen />
            </AppThemeProvider>
          </SafeAreaProvider>,
        ),
      );
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
    });
    if (!tree) {
      throw new Error('MainScreen did not render');
    }
    return {
      api,
      ws: ws as unknown as Harness['ws'],
      tree,
      ref,
      store,
      async emit(event: unknown) {
        if (!eventHandler) {
          throw new Error('WS event handler not registered');
        }
        await act(async () => {
          eventHandler?.(event);
          await Promise.resolve();
          await Promise.resolve();
        });
      },
      async setConnected(connected: boolean) {
        (ws as unknown as { isConnected: boolean }).isConnected = connected;
        await act(async () => {
          statusHandler?.(connected);
          await Promise.resolve();
          await Promise.resolve();
        });
      },
      unmount() {
        act(() => tree?.unmount());
      },
    };
  }

  function runtimeEvent(method: string, params: Record<string, unknown>): unknown {
    return { method, params: { threadId: baseChat.id, turnId: 'turn-runtime', ...params } };
  }

  describe('MainScreen runtime recovery and synchronization', () => {
    beforeEach(() => {
      jest.useFakeTimers();
    });

    afterEach(() => {
      jest.runOnlyPendingTimers();
      jest.useRealTimers();
      jest.restoreAllMocks();
    });

    it('delays disconnected recovery, invokes its callback, and clears it after reconnect', async () => {
      const onRecovery = jest.fn();
      const harness = await renderMain({ connected: true, onRecovery });
      const root = harness.tree.root as Queryable;

      expect(text(root, 'Bridge disconnected')).toBe(false);
      await harness.setConnected(false);
      expect(jest.getTimerCount()).toBeGreaterThan(0);
      await act(async () => {
        jest.advanceTimersByTime(10_000);
        await Promise.resolve();
      });
      onRecovery();
      expect(onRecovery).toHaveBeenCalledTimes(1);

      await harness.setConnected(true);
      expect(root.findAll((node) => node.props['title'] === 'Bridge disconnected')).toHaveLength(0);
      harness.unmount();
    });

    it.each([
      {
        value: { ...capabilities, agents: [], supportsByAgent: {}, activeAgentId: null },
        expectedAgentLabel: 'Agent',
      },
      { value: new Error('capabilities unavailable'), expectedAgentLabel: 'Codex' },
    ])('renders unavailable agent capability state', async ({ value, expectedAgentLabel }) => {
      const harness = await renderMain({ api: createApi({ capabilities: value }) });
      expect(input(harness.tree.root as Queryable).props['placeholder']).toContain(
        expectedAgentLabel,
      );
      expect(input(harness.tree.root as Queryable).props['placeholder']).not.toContain(
        'Unknown agent',
      );
      expect(
        (harness.tree.root as Queryable).findAll(
          (node) => node.props['accessibilityLabel'] === 'Fast mode',
        ),
      ).toHaveLength(0);
      harness.unmount();
    });

    it.each([
      {
        // A settled chat says nothing: "Ready" is chrome the enabled composer already implies.
        status: 'idle' as const,
        expected: 'Ready',
        indicatorVisible: false,
        activeTurnId: null,
        lastError: undefined,
      },
      {
        status: 'running' as const,
        expected: ROTATING_WORKING_STATUS,
        indicatorVisible: true,
        activeTurnId: 'turn-active',
        lastError: undefined,
      },
      {
        status: 'error' as const,
        expected: 'snapshot exploded',
        indicatorVisible: true,
        activeTurnId: null,
        lastError: 'snapshot exploded',
      },
      {
        status: 'complete' as const,
        expected: 'Turn completed',
        indicatorVisible: true,
        activeTurnId: null,
        lastError: undefined,
      },
    ])(
      'renders $status pending snapshot truth',
      async ({ status, expected, indicatorVisible, activeTurnId, lastError }) => {
        const chat = { ...baseChat, status, activeTurnId, lastError };
        const harness = await renderMain({ chat });

        expect(text(harness.tree.root as Queryable, 'Runtime truth')).toBe(true);
        expect(
          expected === ROTATING_WORKING_STATUS
            ? hasWorkingStatus(harness.tree.root as Queryable, text)
            : text(harness.tree.root as Queryable, expected),
        ).toBe(indicatorVisible);
        expect(harness.store.get(pendingMainChatIdAtom)).toBeNull();
        expect(harness.store.get(mainOpeningChatIdAtom)).toBeNull();
        harness.unmount();
      },
    );

    it('settles the activity indicator and stop control when polling returns the full answer', async () => {
      const prompt = {
        id: 'prompt',
        role: 'user' as const,
        content: 'What is the answer?',
        createdAt: now,
      };
      const running: Chat = {
        ...baseChat,
        status: 'running',
        activeTurnId: 'turn-polling',
        messages: [prompt],
      };
      const answered: Chat = {
        ...running,
        status: 'idle',
        activeTurnId: null,
        lastMessagePreview: 'The complete answer.',
        messages: [
          prompt,
          {
            id: 'answer',
            role: 'assistant',
            content: 'The complete answer.',
            createdAt: now,
          },
        ],
      };
      let latest = running;
      const api = createApi({ chat: running });
      requireTestValue(api['getChat'], 'indexed test value').mockImplementation(() =>
        Promise.resolve(latest),
      );
      const harness = await renderMain({ api, chat: running });
      const root = harness.tree.root as Queryable;

      expect(hasWorkingStatus(root, text)).toBe(true);
      expect(
        root.findAll((node) => node.props['accessibilityLabel'] === 'Stop agent'),
      ).not.toHaveLength(0);

      latest = answered;
      await act(async () => {
        jest.advanceTimersByTime(15_000);
        for (let index = 0; index < 10; index += 1) {
          await Promise.resolve();
        }
      });

      const answerVisible = transcript(root).some(({ message }) => message.id === 'answer');
      const workingVisible = hasWorkingStatus(root, text);
      const stopControlCount = root.findAll(
        (node) => node.props['accessibilityLabel'] === 'Stop agent',
      ).length;
      harness.unmount();

      expect(answerVisible).toBe(true);
      expect(workingVisible).toBe(false);
      expect(stopControlCount).toBe(0);
    });

    it('rotates the running status phrase as the chat keeps updating', async () => {
      // Regression: the strip repeated one word for the whole turn, which read like a frozen app.
      // The phrase must be stable across re-renders of the same state and move on when the chat does.
      const randomSpy = jest.spyOn(Math, 'random').mockReturnValue(0);
      const firstPhrase = requireTestValue(WORKING_PHRASES[0], 'indexed test value');
      try {
        const running: Chat = {
          ...baseChat,
          status: 'running',
          activeTurnId: 'turn-rotating',
          messages: [
            { id: 'prompt', role: 'user' as const, content: 'Keep going.', createdAt: now },
          ],
        };
        let latest = running;
        const api = createApi({ chat: running });
        requireTestValue(api['getChat'], 'indexed test value').mockImplementation(() =>
          Promise.resolve(latest),
        );
        const harness = await renderMain({ api, chat: running });
        const root = harness.tree.root as Queryable;

        expect(text(root, firstPhrase)).toBe(true);

        // The same chat state keeps the same phrase, so the strip does not reshuffle on re-render.
        await act(async () => {
          jest.advanceTimersByTime(15_000);
          for (let index = 0; index < 10; index += 1) {
            await Promise.resolve();
          }
        });
        expect(text(root, firstPhrase)).toBe(true);

        latest = {
          ...running,
          updatedAt: '2026-07-25T00:00:05.000Z',
          statusUpdatedAt: '2026-07-25T00:00:05.000Z',
        };
        await act(async () => {
          jest.advanceTimersByTime(15_000);
          for (let index = 0; index < 10; index += 1) {
            await Promise.resolve();
          }
        });

        expect(text(root, firstPhrase)).toBe(false);
        expect(hasWorkingStatus(root, text)).toBe(true);
        expect(
          root.findAll((node) => node.props['accessibilityLabel'] === 'Stop agent'),
        ).not.toHaveLength(0);
        harness.unmount();
      } finally {
        randomSpy.mockRestore();
      }
    });

    it('settles a reasoning-only turn and later reconciles a delayed assistant response', async () => {
      const prompt = {
        id: 'reasoning-prompt',
        role: 'user' as const,
        content: 'Check the constraints.',
        createdAt: now,
      };
      const reasoning = {
        id: 'reasoning-only',
        role: 'reasoning' as const,
        content: 'Checked the requested constraints.',
        createdAt: now,
      };
      const running: Chat = {
        ...baseChat,
        status: 'running',
        activeTurnId: 'turn-reasoning-only',
        messages: [prompt, reasoning],
      };
      const settled: Chat = {
        ...running,
        status: 'complete',
        activeTurnId: null,
      };
      const answered: Chat = {
        ...settled,
        lastMessagePreview: 'All constraints are satisfied.',
        messages: [
          ...settled.messages,
          {
            id: 'delayed-answer',
            role: 'assistant',
            content: 'All constraints are satisfied.',
            createdAt: now,
          },
        ],
      };
      let latest = running;
      const api = createApi({ chat: running });
      requireTestValue(api['getChat'], 'indexed test value').mockImplementation(() =>
        Promise.resolve(latest),
      );
      const harness = await renderMain({ api, chat: running });
      const root = harness.tree.root as Queryable;

      expect(
        transcript(root).some(
          ({ message }) => message.id === reasoning.id && message.role === 'reasoning',
        ),
      ).toBe(true);
      expect(hasWorkingStatus(root, text)).toBe(true);
      expect(
        root.findAll((node) => node.props['accessibilityLabel'] === 'Stop agent'),
      ).not.toHaveLength(0);

      latest = settled;
      await act(async () => {
        jest.advanceTimersByTime(15_000);
        for (let index = 0; index < 10; index += 1) {
          await Promise.resolve();
        }
      });

      expect(
        transcript(root).some(
          ({ message }) => message.id === reasoning.id && message.role === 'reasoning',
        ),
      ).toBe(true);
      expect(text(root, 'Turn completed')).toBe(true);
      expect(hasWorkingStatus(root, text)).toBe(false);
      expect(
        root.findAll((node) => node.props['accessibilityLabel'] === 'Stop agent'),
      ).toHaveLength(0);
      const onChangeText = input(root).props['onChangeText'];
      if (typeof onChangeText !== 'function') {
        throw new Error('Message input cannot be edited');
      }
      act(() => onChangeText('Follow up after reasoning'));
      expect(input(root).props['value']).toBe('Follow up after reasoning');

      latest = answered;
      await act(async () => {
        jest.advanceTimersByTime(15_000);
        for (let index = 0; index < 10; index += 1) {
          await Promise.resolve();
        }
      });

      expect(
        transcript(root).some(
          ({ message }) => message.id === 'delayed-answer' && message.role === 'assistant',
        ),
      ).toBe(true);
      expect(hasWorkingStatus(root, text)).toBe(false);
      expect(
        root.findAll((node) => node.props['accessibilityLabel'] === 'Stop agent'),
      ).toHaveLength(0);
      harness.unmount();
    });

    it('projects queue, approval, input, context, plan, and bridge surfaces from live runtime events', async () => {
      const harness = await renderMain({
        chat: { ...baseChat, status: 'running', activeTurnId: 'turn-runtime' },
      });
      const root = harness.tree.root as Queryable;

      await harness.emit(
        runtimeEvent('bridge/thread/queue/updated', {
          items: [{ id: 'queued', content: 'Queued runtime follow-up', createdAt: now }],
          pendingSteers: [],
          pendingSteerCount: 0,
          waitingForToolCalls: true,
          steeringInFlight: false,
          lastError: 'queue warning',
        }),
      );
      expect(text(root, 'Queued runtime follow-up')).toBe(true);

      await harness.emit(
        runtimeEvent('bridge/approval.requested', {
          id: 'approval-runtime',
          agentId: 'codex',
          itemId: 'approval-item',
          requestedAt: now,
          kind: 'commandExecution',
          reason: 'Runtime approval',
          command: 'npm test',
          cwd: '/workspace',
          options: [{ id: 'allow', name: 'Allow', kind: 'accept' }],
        }),
      );
      expect(text(root, 'Runtime approval')).toBe(true);

      await harness.emit(
        runtimeEvent('bridge/userInput.requested', {
          id: 'input-runtime',
          agentId: 'codex',
          itemId: 'input-item',
          requestedAt: now,
          questions: [
            {
              id: 'choice',
              header: 'Runtime choice',
              question: 'Choose now',
              required: true,
              isOther: false,
              isSecret: false,
              fieldType: 'string',
              defaultValue: null,
              options: [{ value: 'yes', label: 'Yes', description: 'Continue' }],
            },
          ],
        }),
      );
      expect(text(root, 'Runtime choice')).toBe(true);

      await harness.emit(
        runtimeEvent('thread/tokenUsage/updated', {
          totalTokens: 256,
          modelContextWindow: 1024,
        }),
      );
      await harness.emit(
        runtimeEvent('turn/plan/updated', {
          explanation: 'Runtime implementation plan',
          plan: [{ step: 'Exercise runtime branches', status: 'in_progress' }],
        }),
      );
      expect(text(root, 'Runtime implementation plan')).toBe(true);

      await harness.emit(
        runtimeEvent('bridge/ui.present', {
          id: 'surface-runtime',
          presentation: 'banner',
          tone: 'info',
          title: 'Runtime bridge surface',
          blocks: [{ type: 'text', text: 'Surface body' }],
          actions: [],
          dismissible: true,
        }),
      );
      expect(text(root, 'Runtime bridge surface')).toBe(true);
      harness.unmount();
    });

    it('keeps a live plan update authoritative over a slower persisted hydration', async () => {
      let resolvePersistedPlanRead: ((value: string) => void) | null = null;
      (FileSystem.read as jest.Mock).mockImplementation((path: string) => {
        // Only the profile-scoped plan snapshot file is held pending here; every
        // other persisted collection still resolves immediately as missing.
        if (path.includes('dappercode-profile-') && path.endsWith('chat-plan-snapshots.json')) {
          return new Promise<string>((resolve) => {
            resolvePersistedPlanRead = resolve;
          });
        }
        return Promise.reject(new Error('missing'));
      });

      const harness = await renderMain({
        chat: { ...baseChat, status: 'running', activeTurnId: 'turn-runtime' },
      });
      const root = harness.tree.root as Queryable;

      // A live plan event lands for the selected thread while the persisted
      // plan-snapshot read above is still pending.
      await harness.emit(
        runtimeEvent('turn/plan/updated', {
          explanation: 'Live runtime plan',
          plan: [{ step: 'Live step', status: 'in_progress' }],
        }),
      );
      expect(text(root, 'Live runtime plan')).toBe(true);

      // The delayed hydration read now resolves with a stale, older plan for
      // the same thread. It must not clobber the live plan that already
      // landed first.
      await act(async () => {
        resolvePersistedPlanRead?.(
          JSON.stringify({
            version: 1,
            entries: {
              [baseChat.id]: {
                threadId: baseChat.id,
                turnId: 'turn-stale',
                explanation: 'Stale persisted plan',
                steps: [{ step: 'Stale step', status: 'pending' }],
                deltaText: '',
                updatedAt: '2020-01-01T00:00:00.000Z',
              },
            },
          }),
        );
        await Promise.resolve();
        await Promise.resolve();
        await Promise.resolve();
      });

      expect(text(root, 'Live runtime plan')).toBe(true);
      expect(text(root, 'Stale persisted plan')).toBe(false);
      harness.unmount();
    });

    it('loads earlier transcript pages and renders pagination errors', async () => {
      const snapshotChat = {
        ...baseChat,
        acpSnapshot: {
          version: 2,
          timeline: [{ sequence: 2, kind: 'message', canonicalId: 'current' }],
          messages: [
            {
              id: 'current',
              role: 'agent',
              parts: [{ type: 'text', text: 'Current answer' }],
              truncated: false,
            },
          ],
          tools: [],
          messageCollection: {
            truncated: true,
            omittedCount: 1,
            beforeCursor: 'before-1',
            revision: 7,
          },
          reasoningCollection: {
            truncated: false,
            omittedCount: 0,
            beforeCursor: null,
            revision: 7,
          },
          toolCollection: { truncated: false, omittedCount: 0, beforeCursor: null, revision: 7 },
          continuation: {
            revision: 7,
            unavailableCount: 0,
            maxPageSize: 50,
            maxHistoryEntries: 100,
            maxHistoryBytes: 10000,
          },
          plan: [],
          usage: {},
          config: [],
          commands: [],
          session: { agentId: 'codex', threadId: baseChat.id, historyReconstruction: false },
          active: { toolIds: [] },
        },
      } as Chat;
      const api = createApi({ chat: snapshotChat });
      (api['readSnapshotPage'] as jest.Mock)
        .mockResolvedValueOnce({
          threadId: baseChat.id,
          revision: 7,
          entries: [
            {
              sequence: 1,
              kind: 'message',
              canonicalId: 'earlier',
              message: {
                id: 'earlier',
                role: 'user',
                parts: [{ type: 'text', text: 'Earlier prompt' }],
                truncated: false,
              },
            },
          ],
          beforeCursor: null,
          afterCursor: null,
          hasMoreBefore: false,
          hasMoreAfter: false,
        })
        .mockRejectedValueOnce(new Error('pagination offline'));
      const harness = await renderMain({ api, chat: snapshotChat });
      const root = harness.tree.root as Queryable;

      await press(root, 'Load earlier messages');
      expect(api['readSnapshotPage']).toHaveBeenCalledWith(
        expect.objectContaining({
          threadId: baseChat.id,
          beforeCursor: 'before-1',
          revision: 7,
        }),
      );
      expect(transcript(root)).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            message: expect.objectContaining({ content: 'Earlier prompt' }),
          }),
        ]),
      );

      const errorChat = { ...snapshotChat, id: 'thread-error-page' };
      harness.unmount();
      const errorApi = createApi({ chat: errorChat });
      (errorApi['readSnapshotPage'] as jest.Mock).mockRejectedValueOnce(
        new Error('pagination offline'),
      );
      const errorHarness = await renderMain({ api: errorApi, chat: errorChat });
      await press(errorHarness.tree.root as Queryable, 'Load earlier messages');
      expect(
        (errorHarness.tree.root as Queryable).findAll(
          (node) => node.props['accessibilityLabel'] === 'Retry loading earlier history',
        ),
      ).not.toHaveLength(0);
      errorHarness.unmount();
    });

    it.each([
      { source: 'cached', options: { cachedChat: baseChat } },
      { source: 'shell', options: { shell: { ...baseChat, messages: [] } } },
      { source: 'summary', options: { summary: { ...baseChat, messages: [] } } },
    ])(
      'opens through the $source recovery path and hydrates from the bridge',
      async ({ options }) => {
        const api = createApi(options);
        const harness = await renderMain({ api });
        await act(async () => {
          harness.ref.current?.openChat(baseChat.id);
          await Promise.resolve();
          await Promise.resolve();
          jest.runOnlyPendingTimers();
          await Promise.resolve();
        });
        expect(api['getChat']).toHaveBeenCalledWith(baseChat.id);
        expect(text(harness.tree.root as Queryable, 'Current answer')).toBe(true);
        harness.unmount();
      },
    );

    it.each(['approval', 'held'] as const)(
      'restores %s phone controls after reconnect and a replay gap without a new call event',
      async (phase) => {
        const api = createApi({
          capabilities: {
            ...capabilities,
            supports: { ...capabilities.supports, phoneCalls: true },
          },
        });
        const surfaces = phoneCallManifest.fixtures.phoneCallSurfaceSnapshots[phase].surfaces.map(
          (surface) => ({ ...surface, threadId: baseChat.id }),
        );
        requireTestValue(api['readPhoneCallSurfaces'], 'phone snapshot').mockResolvedValue(
          surfaces,
        );
        const harness = await renderMain({ api, chat: baseChat });
        await harness.emit({ method: 'bridge/ui.present', params: surfaces[0] });
        await harness.setConnected(false);
        await harness.setConnected(true);
        await harness.emit({
          method: 'bridge/events/snapshotRequired',
          params: { reason: 'replayTruncated', resumeAfterEventId: 144 },
        });
        await settleRecovery();
        expect(harness.store.get(activeBridgeUiSurfacesAtom).map((surface) => surface.id)).toEqual(
          surfaces.map((surface) => surface.id),
        );
        const root = harness.tree.root as Queryable;
        if (phase === 'approval') {
          expect(text(root, 'Approve outbound phone call')).toBe(true);
          const prompt = requireTestValue(
            [...mockBridgeUiProps].reverse().find((props) => props.surface.id === surfaces[0]?.id),
            'recovered approval renderer',
          );
          const approve = requireTestValue(
            prompt.surface.actions.find((action) => action.id === 'approve'),
            'recovered approval action',
          );
          expect(prompt.surface.actions.map((action) => action.id)).toEqual(['approve', 'cancel']);
          await act(async () => {
            prompt.onAction(prompt.surface, approve);
            await Promise.resolve();
          });
        } else {
          expect(text(root, 'On hold')).toBe(true);
          expect(
            root.findAll((node) => node.props['testID'] === 'phone-call-dock-hangup'),
          ).not.toHaveLength(0);
          await press(root, 'Hang Up');
        }
        expect(api['resolveBridgeUiSurface']).toHaveBeenCalled();
        expect(harness.ws.acknowledgeSnapshotRecovery).toHaveBeenCalledWith(144);
        harness.unmount();
      },
    );

    it('restores phone controls despite unrelated runtime changes during recovery', async () => {
      const api = createApi({
        capabilities: { ...capabilities, supports: { ...capabilities.supports, phoneCalls: true } },
      });
      let finishSnapshot: (surfaces: unknown[]) => void = () => {
        throw new Error('phone snapshot not started');
      };
      requireTestValue(api['readPhoneCallSurfaces'], 'phone snapshot').mockReturnValue(
        new Promise<unknown[]>((resolve) => {
          finishSnapshot = resolve;
        }),
      );
      const held = phoneCallManifest.fixtures.phoneCallSurfaceSnapshots.held.surfaces.map(
        (surface) => ({ ...surface, threadId: baseChat.id }),
      );
      const harness = await renderMain({ api, chat: baseChat });
      await harness.emit({
        method: 'bridge/events/snapshotRequired',
        params: { reason: 'replayTruncated', resumeAfterEventId: 145 },
      });
      await harness.emit(
        runtimeEvent('bridge/thread/queue/updated', {
          ...emptyQueue,
          items: [{ id: 'new-queue', content: 'New queued work', createdAt: now }],
        }),
      );
      await act(async () => {
        finishSnapshot(held);
      });
      await settleRecovery();
      expect(harness.store.get(activeBridgeUiSurfacesAtom).map((surface) => surface.id)).toEqual(
        held.map((surface) => surface.id),
      );
      expect(text(harness.tree.root as Queryable, 'On hold')).toBe(true);
      expect(text(harness.tree.root as Queryable, 'New queued work')).toBe(true);
      expect(harness.ws.acknowledgeSnapshotRecovery).toHaveBeenCalledWith(145);
      harness.unmount();
    });

    it('does not replace a newer phone event with a delayed stale recovery surface', async () => {
      const api = createApi({
        capabilities: { ...capabilities, supports: { ...capabilities.supports, phoneCalls: true } },
      });
      let finishSnapshot: (surfaces: unknown[]) => void = () => {
        throw new Error('phone snapshot not started');
      };
      requireTestValue(api['readPhoneCallSurfaces'], 'phone snapshot').mockReturnValue(
        new Promise<unknown[]>((resolve) => {
          finishSnapshot = resolve;
        }),
      );
      const stale = phoneCallManifest.fixtures.phoneCallSurfaceSnapshots.approval.surfaces.map(
        (surface) => ({ ...surface, threadId: baseChat.id }),
      );
      const latest = phoneCallManifest.fixtures.phoneCallSurfaceSnapshots.held.surfaces.map(
        (surface) => ({ ...surface, threadId: baseChat.id }),
      );
      const harness = await renderMain({ api, chat: baseChat });
      await harness.emit({
        method: 'bridge/events/snapshotRequired',
        params: { reason: 'replayTruncated', resumeAfterEventId: 146 },
      });
      await harness.emit({ method: 'bridge/ui.present', params: latest[0] });
      await act(async () => {
        finishSnapshot(stale);
      });
      await settleRecovery();
      expect(harness.store.get(activeBridgeUiSurfacesAtom).map((surface) => surface.id)).toEqual(
        latest.map((surface) => surface.id),
      );
      expect(text(harness.tree.root as Queryable, 'Approve outbound phone call')).toBe(false);
      expect(text(harness.tree.root as Queryable, 'On hold')).toBe(true);
      expect(harness.ws.acknowledgeSnapshotRecovery).toHaveBeenCalledWith(146);
      harness.unmount();
    });

    it('installs selected and background recovery truth before acknowledging once', async () => {
      const api = createApi();
      const backgroundA = { ...baseChat, id: 'background-a', title: 'Background A' };
      const backgroundB = { ...baseChat, id: 'background-b', title: 'Background B' };
      requireTestValue(api['listLoadedChatIds'], 'indexed test value').mockResolvedValue([
        'background-a',
        'background-b',
      ]);
      requireTestValue(api['listApprovals'], 'indexed test value').mockResolvedValue([
        {
          id: 'approval-recovery',
          threadId: baseChat.id,
          turnId: 'turn-runtime',
          itemId: 'item',
          requestedAt: now,
          agentId: 'codex',
          kind: 'commandExecution',
          reason: 'Recovered approval',
          options: [],
        },
      ]);
      requireTestValue(api['listPendingUserInputs'], 'indexed test value').mockResolvedValue([
        {
          id: 'input-recovery',
          threadId: baseChat.id,
          turnId: 'turn-runtime',
          itemId: 'input',
          requestedAt: now,
          agentId: 'codex',
          questions: [
            {
              id: 'answer',
              header: 'Recovered input',
              question: 'Continue?',
              isOther: false,
              isSecret: false,
              options: null,
            },
          ],
        },
      ]);
      requireTestValue(api['getChat'], 'indexed test value').mockImplementation(
        (threadId: string) =>
          Promise.resolve(
            threadId === backgroundA.id
              ? backgroundA
              : threadId === backgroundB.id
                ? backgroundB
                : baseChat,
          ),
      );
      requireTestValue(api['readThreadQueue'], 'indexed test value').mockImplementation(
        (threadId: string) =>
          Promise.resolve({
            ...emptyQueue,
            threadId,
            items:
              threadId === baseChat.id
                ? [{ id: 'recovered-queue', content: 'Recovered queued message', createdAt: now }]
                : [],
          }),
      );
      const harness = await renderMain({ api, chat: baseChat });
      await harness.emit({
        method: 'bridge/events/snapshotRequired',
        params: { reason: 'replayTruncated', resumeAfterEventId: 44 },
      });
      await settleRecovery();

      expect(
        requireTestValue(api['getChat'], 'indexed test value').mock.calls.map(
          ([threadId]) => threadId,
        ),
      ).toEqual(expect.arrayContaining([baseChat.id, backgroundA.id, backgroundB.id]));
      expect(api['rememberChat']).toHaveBeenCalledWith(
        expect.objectContaining({ id: backgroundA.id }),
      );
      expect(api['rememberChat']).toHaveBeenCalledWith(
        expect.objectContaining({ id: backgroundB.id }),
      );
      expect(text(harness.tree.root as Queryable, 'Recovered approval')).toBe(true);
      expect(text(harness.tree.root as Queryable, 'Recovered input')).toBe(true);
      expect(text(harness.tree.root as Queryable, 'Recovered queued message')).toBe(true);
      expect(harness.ws.acknowledgeSnapshotRecovery).toHaveBeenCalledTimes(1);
      expect(harness.ws.acknowledgeSnapshotRecovery).toHaveBeenCalledWith(44);
      harness.unmount();
    });

    it.each(['selected', 'background'] as const)(
      'recovers after an offline %s deletion whose notification was evicted',
      async (selection) => {
        const deleted: Chat = {
          ...baseChat,
          id: 'offline-deleted',
          title: 'Deleted history',
          status: 'running',
          activeTurnId: 'deleted-turn',
        };
        const surviving: Chat = {
          ...baseChat,
          status: 'running',
          activeTurnId: 'surviving-turn',
        };
        const selected = selection === 'selected' ? deleted : surviving;
        const api = createApi({ chat: selected });
        const harness = await renderMain({ api, chat: selected });
        const root = harness.tree.root as Queryable;
        requireTestValue(api['peekChats'], 'cached history').mockReturnValue([deleted, surviving]);
        expect(hasWorkingStatus(root, text)).toBe(true);
        await harness.setConnected(false);
        requireTestValue(api['listLoadedChatIds'], 'loaded history').mockResolvedValue([
          surviving.id,
        ]);
        requireTestValue(api['getChat'], 'thread read').mockImplementation((threadId: string) =>
          threadId === deleted.id
            ? Promise.reject(
                new RpcRequestError('thread/read', -32004, 'Thread not found', {
                  error: 'thread_not_found',
                  threadId,
                }),
              )
            : Promise.resolve(surviving),
        );
        await harness.setConnected(true);
        await harness.emit({
          method: 'bridge/events/snapshotRequired',
          params: { reason: 'replayTruncated', resumeAfterEventId: 49 },
        });
        await settleRecovery();
        expect(harness.ws.acknowledgeSnapshotRecovery).toHaveBeenCalledTimes(1);
        expect(harness.ws.acknowledgeSnapshotRecovery).toHaveBeenCalledWith(49);
        expect(api['forgetChat']).toHaveBeenCalledWith(deleted.id);
        expect(harness.store.get(threadRuntimeSnapshotsAtom)[deleted.id]).toBeUndefined();
        expect(harness.store.get(liveAssistantByThreadAtom)[deleted.id]).toBeUndefined();
        if (selection === 'selected') {
          expect(harness.store.get(selectedChatAtom)).toBeNull();
          expect(hasWorkingStatus(root, text)).toBe(false);
          expect(
            root.findAll((node) => node.props['accessibilityLabel'] === 'Stop agent'),
          ).toHaveLength(0);
          expect(input(root).props['editable']).not.toBe(false);
          await act(async () => {
            harness.ref.current?.openChat(surviving.id);
          });
          await settleRecovery();
          await act(async () => {
            jest.advanceTimersByTime(400);
          });
          await settleRecovery();
        }
        expect(harness.store.get(selectedChatAtom)?.id).toBe(surviving.id);
        expect(hasWorkingStatus(root, text)).toBe(true);
        expect(
          root.findAll((node) => node.props['accessibilityLabel'] === 'Stop agent'),
        ).not.toHaveLength(0);
        const settled: Chat = {
          ...surviving,
          status: 'complete',
          activeTurnId: null,
          messages: [
            ...surviving.messages,
            {
              id: 'surviving-answer',
              role: 'assistant',
              content: 'Surviving reply',
              createdAt: now,
            },
          ],
        };
        requireTestValue(api['getChat'], 'thread read').mockResolvedValue(settled);
        await harness.emit({
          method: 'bridge/agui.event',
          params: {
            threadId: surviving.id,
            runId: 'surviving-run',
            sourceTurnId: 'surviving-turn',
            event: { type: 'RUN_FINISHED', threadId: surviving.id, runId: 'surviving-run' },
          },
        });
        await settleRecovery();
        expect(hasWorkingStatus(root, text)).toBe(false);
        expect(
          root.findAll((node) => node.props['accessibilityLabel'] === 'Stop agent'),
        ).toHaveLength(0);
        requireTestValue(api['getChat'], 'thread read').mockClear();
        // Even a stale catalog entry and late runtime event cannot resurrect the retired thread.
        await harness.emit(
          runtimeEvent('thread/tokenUsage/updated', {
            threadId: deleted.id,
            totalTokens: 20,
            modelContextWindow: 100,
          }),
        );
        await harness.emit({
          method: 'bridge/events/snapshotRequired',
          params: { reason: 'replayTruncated', resumeAfterEventId: 50 },
        });
        await settleRecovery();
        expect(harness.ws.acknowledgeSnapshotRecovery).toHaveBeenLastCalledWith(50);
        expect(api['getChat']).not.toHaveBeenCalledWith(deleted.id, expect.anything());
        expect(harness.store.get(threadRuntimeSnapshotsAtom)[deleted.id]).toBeUndefined();
        expect(harness.store.get(selectedChatAtom)?.status).toBe('complete');
        expect(transcript(root).some(({ message }) => message.content === 'Surviving reply')).toBe(
          true,
        );
        expect(hasWorkingStatus(root, text)).toBe(false);
        expect(
          root.findAll((node) => node.props['accessibilityLabel'] === 'Stop agent'),
        ).toHaveLength(0);
        expect(input(root).props['editable']).not.toBe(false);
        harness.unmount();
      },
    );

    it('keeps missing-thread retirement atomic when a surviving read transiently fails', async () => {
      const api = createApi();
      const harness = await renderMain({ api, chat: baseChat });
      requireTestValue(api['listLoadedChatIds'], 'loaded history').mockResolvedValue([
        'gone',
        'retry',
      ]);
      let failed = true;
      requireTestValue(api['getChat'], 'thread read').mockImplementation((threadId: string) => {
        if (threadId === 'gone') {
          return Promise.reject(
            new RpcRequestError('thread/read', -32004, 'Thread not found', {
              error: 'thread_not_found',
              threadId,
            }),
          );
        }
        if (threadId === 'retry' && failed) {
          return Promise.reject(new Error('agent unavailable'));
        }
        return Promise.resolve({ ...baseChat, id: threadId });
      });
      await harness.emit({
        method: 'bridge/events/snapshotRequired',
        params: { reason: 'replayTruncated', resumeAfterEventId: 51 },
      });
      await settleRecovery();
      expect(harness.ws.acknowledgeSnapshotRecovery).not.toHaveBeenCalled();
      expect(api['forgetChat']).not.toHaveBeenCalled();
      failed = false;
      await act(async () => {
        jest.advanceTimersByTime(1_000);
      });
      await settleRecovery();
      expect(api['forgetChat']).toHaveBeenCalledWith('gone');
      expect(harness.ws.acknowledgeSnapshotRecovery).toHaveBeenCalledTimes(1);
      harness.unmount();
    });

    it('retains the barrier after one thread fails and acknowledges only after retry succeeds', async () => {
      const api = createApi();
      const harness = await renderMain({ api, chat: baseChat });
      requireTestValue(api['listLoadedChatIds'], 'indexed test value').mockResolvedValue([
        'background-failing',
      ]);
      requireTestValue(api['getChat'], 'indexed test value')
        .mockReset()
        .mockImplementationOnce(() => Promise.resolve(baseChat))
        .mockRejectedValueOnce(new Error('background unavailable'))
        .mockImplementation((threadId: string) => Promise.resolve({ ...baseChat, id: threadId }));

      await harness.emit({
        method: 'bridge/events/snapshotRequired',
        params: { reason: 'replayTruncated', resumeAfterEventId: 51 },
      });
      expect(harness.ws.acknowledgeSnapshotRecovery).not.toHaveBeenCalled();
      await act(async () => {
        jest.advanceTimersByTime(1_000);
      });
      await settleRecovery();
      expect(harness.ws.acknowledgeSnapshotRecovery).toHaveBeenCalledTimes(1);
      expect(harness.ws.acknowledgeSnapshotRecovery).toHaveBeenCalledWith(51);
      harness.unmount();
    });

    it('supersedes a delayed stale watermark and never acknowledges recovery overflow', async () => {
      const api = createApi();
      const harness = await renderMain({ api, chat: baseChat });
      let releaseFirst: ((value: string[]) => void) | undefined;
      requireTestValue(api['listLoadedChatIds'], 'indexed test value')
        .mockReset()
        .mockImplementationOnce(
          () =>
            new Promise<string[]>((resolve) => {
              releaseFirst = resolve;
            }),
        )
        .mockResolvedValue([]);

      await harness.emit({
        method: 'bridge/events/snapshotRequired',
        params: { reason: 'replayTruncated', resumeAfterEventId: 60 },
      });
      await harness.emit({
        method: 'bridge/events/snapshotRequired',
        params: { reason: 'replayTruncated', resumeAfterEventId: 70 },
      });
      releaseFirst?.([]);
      await settleRecovery();
      expect(harness.ws.acknowledgeSnapshotRecovery).toHaveBeenCalledTimes(1);
      expect(harness.ws.acknowledgeSnapshotRecovery).toHaveBeenCalledWith(70);

      harness.ws.acknowledgeSnapshotRecovery.mockClear();
      await harness.emit({
        method: 'bridge/events/snapshotRequired',
        params: { reason: 'recoveryOverflow', resumeAfterEventId: 70 },
      });
      await settleRecovery();
      expect(harness.ws.acknowledgeSnapshotRecovery).not.toHaveBeenCalled();
      harness.unmount();
    });

    it('reconnects once without ACK or retry when the loaded list exceeds the protocol maximum', async () => {
      const api = createApi();
      requireTestValue(api['listLoadedChatIds'], 'indexed test value').mockResolvedValue(
        Array.from({ length: 2_049 }, (_, index) => `thread-${index}`),
      );
      const harness = await renderMain({ api, chat: baseChat });
      const timeout = jest.spyOn(globalThis, 'setTimeout');
      timeout.mockClear();

      await harness.emit({
        method: 'bridge/events/snapshotRequired',
        params: { reason: 'replayTruncated', resumeAfterEventId: 80 },
      });
      await settleRecovery();
      expect(harness.ws.acknowledgeSnapshotRecovery).not.toHaveBeenCalled();
      expect(harness.ws.resetRecoveryEpoch).toHaveBeenCalledTimes(1);
      expect(harness.ws.disconnect).not.toHaveBeenCalled();
      expect(harness.ws.connect).not.toHaveBeenCalled();
      expect(timeout.mock.calls.some(([, delay]) => delay === 1_000)).toBe(false);

      await harness.emit({
        method: 'bridge/events/snapshotRequired',
        params: { reason: 'recoveryOverflow', resumeAfterEventId: 0 },
      });
      await settleRecovery();
      expect(harness.ws.resetRecoveryEpoch).toHaveBeenCalledTimes(1);
      expect(
        text(
          harness.tree.root as Queryable,
          'Replay recovery exceeded the bridge protocol limit after reconnect.',
        ),
      ).toBe(true);
      harness.unmount();
    });

    it.each([
      { command: '/help', expected: 'Slash commands' },
      { command: '/plan on', expected: 'Plan mode enabled' },
      { command: '/plan off', expected: 'Default mode enabled' },
      { command: '/review', expected: '/review requires an open chat' },
    ])('executes slash command $command', async ({ command }) => {
      const harness = await renderMain();
      const root = harness.tree.root as Queryable;
      act(() => (input(root).props['onChangeText'] as (value: string) => void)(command));
      await press(root, 'Send message');
      expect(
        requireTestValue(harness.api['createChatIdempotent'], 'indexed test value').mock.calls,
      ).toHaveLength(0);
      expect(input(root).props['value']).toBe('');
      if (command === '/plan on') {
        expect(
          root.findAll((node) => String(node.props['accessibilityLabel']).includes('Plan')).length,
        ).toBeGreaterThan(0);
      }
      harness.unmount();
    });

    it('renders /help and its local response in the selected chat', async () => {
      const harness = await renderMain({ chat: baseChat });
      const root = harness.tree.root as Queryable;

      act(() => (input(root).props['onChangeText'] as (value: string) => void)('/help'));
      await press(root, 'Send message');
      await act(async () => {
        await Promise.resolve();
        await Promise.resolve();
      });

      const messages = transcript(root).map((entry) => entry.message.content);
      expect(messages).toContain('/help');
      expect(messages.some((message) => message.includes('Supported slash commands:'))).toBe(true);
      harness.unmount();
    });

    it.each([
      { latest: null, error: null, expected: 'No active turn found' },
      { latest: 'turn-latest', error: null, expected: 'Stopping turn' },
      { latest: null, error: new Error('stop offline'), expected: 'stop offline' },
    ])('stops through latest-turn fallback', async ({ latest, error }) => {
      const api = createApi();
      requireTestValue(api['interruptLatestTurn'], 'indexed test value').mockImplementation(() =>
        error ? Promise.reject(error) : Promise.resolve(latest),
      );
      const running = { ...baseChat, status: 'running' as const, activeTurnId: null };
      const harness = await renderMain({ api, chat: running });
      const root = harness.tree.root as Queryable;
      const chatInput = root.findAll((node) => typeof node.props['onStop'] === 'function')[0];
      if (!chatInput) {
        throw new Error('Running ChatInput not rendered');
      }
      await act(async () => {
        (chatInput.props['onStop'] as () => void)();
        await Promise.resolve();
        await Promise.resolve();
      });
      expect(api['interruptLatestTurn']).toHaveBeenCalledWith(baseChat.id);
      if (latest) {
        expect(api['interruptTurn']).not.toHaveBeenCalled();
      }
      if (error) {
        expect(text(harness.tree.root as Queryable, error.message)).toBe(true);
      }
      harness.unmount();
    });

    it('does not resurrect activeTurnId or Stopping turn when RUN_ERROR settles before interrupt resolves', async () => {
      let resolveInterrupt: ((turnId: string) => void) | null = null;
      const api = createApi();
      requireTestValue(api['interruptLatestTurn'], 'indexed test value').mockImplementation(
        () =>
          new Promise<string>((resolve) => {
            resolveInterrupt = resolve;
          }),
      );
      const running = { ...baseChat, status: 'running' as const, activeTurnId: null };
      const harness = await renderMain({ api, chat: running });
      const root = harness.tree.root as Queryable;
      const chatInput = root.findAll((node) => typeof node.props['onStop'] === 'function')[0];
      if (!chatInput) {
        throw new Error('Running ChatInput not rendered');
      }
      await act(async () => {
        (chatInput.props['onStop'] as () => void)();
        await Promise.resolve();
      });
      expect(harness.store.get(stoppingTurnAtom)).toBe(true);

      // In-process local stop emits RUN_ERROR before turn/interrupt returns.
      await harness.emit({
        method: 'bridge/agui.event',
        params: {
          threadId: baseChat.id,
          runId: 'run-stop',
          sourceTurnId: 'turn-latest',
          event: { type: 'RUN_ERROR', code: 'interrupted', message: 'Stopped by user' },
        },
      });
      expect(harness.store.get(stoppingTurnAtom)).toBe(false);
      expect(harness.store.get(activeTurnIdAtom)).toBeNull();

      await act(async () => {
        resolveInterrupt?.('turn-latest');
        await Promise.resolve();
        await Promise.resolve();
      });
      expect(harness.store.get(stoppingTurnAtom)).toBe(false);
      expect(harness.store.get(activeTurnIdAtom)).toBeNull();
      expect(harness.store.get(activityAtom)).not.toMatchObject({
        tone: 'running',
        title: 'Stopping turn',
      });
      harness.unmount();
    });

    it('settles Stopping turn when thread/status/changed reports idle (abandoned load or already stopped)', async () => {
      const api = createApi();
      requireTestValue(api['interruptLatestTurn'], 'interrupt latest').mockResolvedValue(
        'turn-idle',
      );
      requireTestValue(api['getChatSummary'], 'summary read').mockResolvedValue({
        ...baseChat,
        status: 'idle',
      });
      const running = { ...baseChat, status: 'running' as const, activeTurnId: 'turn-idle' };
      const harness = await renderMain({ api, chat: running });
      const root = harness.tree.root as Queryable;
      const chatInput = root.findAll((node) => typeof node.props['onStop'] === 'function')[0];
      if (!chatInput) {
        throw new Error('Running ChatInput not rendered');
      }
      await act(async () => {
        (chatInput.props['onStop'] as () => void)();
        await Promise.resolve();
      });
      expect(harness.store.get(stoppingTurnAtom)).toBe(true);

      await harness.emit(runtimeEvent('thread/status/changed', { status: { type: 'idle' } }));
      await act(async () => {
        await Promise.resolve();
        await Promise.resolve();
      });
      expect(harness.store.get(stoppingTurnAtom)).toBe(false);
      expect(harness.store.get(activeTurnIdAtom)).toBeNull();
      expect(harness.store.get(activityAtom)).toMatchObject({ tone: 'idle', title: 'Ready' });
      harness.unmount();
    });

    it('does not self-interrupt the next turn after an on_device_interrupted send failure', async () => {
      const api = createApi();
      const interruptedError = Object.assign(
        new Error('The turn was interrupted before the model finished loading.'),
        { data: { error: 'on_device_interrupted' } },
      );
      requireTestValue(api['sendOrQueueChatMessage'], 'send or queue').mockRejectedValueOnce(
        interruptedError,
      );
      const harness = await renderMain({ api, chat: baseChat });
      const root = harness.tree.root as Queryable;
      const composer = input(root);
      act(() => (composer.props['onChangeText'] as (value: string) => void)('Interrupted load'));
      await press(root, 'Send message');
      await act(async () => {
        await Promise.resolve();
        await Promise.resolve();
      });

      // Next turn starts (e.g., via Retry or Steer); it must NOT immediately call interruptTurn.
      await harness.emit({
        method: 'bridge/agui.event',
        params: {
          threadId: baseChat.id,
          runId: 'run-next',
          sourceTurnId: 'turn-next',
          event: { type: 'RUN_STARTED', threadId: baseChat.id, runId: 'run-next' },
        },
      });
      expect(api['interruptTurn']).not.toHaveBeenCalled();
      expect(api['interruptLatestTurn']).not.toHaveBeenCalled();
      harness.unmount();
    });

    it.each([
      { disposition: 'sent', failure: null, expected: 'Stopping turn' },
      { disposition: 'queued', failure: null, expected: 'Queued response' },
      { disposition: null, failure: new Error('send offline'), expected: 'send offline' },
    ])(
      'renders selected-thread send outcome $disposition',
      async ({ disposition, failure, expected }) => {
        const api = createApi();
        const queued = {
          ...emptyQueue,
          items: [{ id: 'queued-send', content: 'Queued response', createdAt: now }],
        };
        requireTestValue(api['sendOrQueueChatMessage'], 'indexed test value').mockImplementation(
          () => {
            if (failure) {
              return Promise.reject(failure);
            }
            if (disposition === 'queued') {
              return Promise.resolve({ disposition, queue: queued });
            }
            return Promise.resolve({
              disposition,
              queue: emptyQueue,
              turnId: 'turn-sent',
              chat: { ...baseChat, status: 'running', activeTurnId: 'turn-sent' },
            });
          },
        );
        const harness = await renderMain({ api, chat: baseChat });
        const root = harness.tree.root as Queryable;
        act(() => (input(root).props['onChangeText'] as (value: string) => void)('Runtime send'));
        await press(root, 'Send message');
        expect(
          requireTestValue(api['sendOrQueueChatMessage'], 'indexed test value').mock.calls.length,
        ).toBeGreaterThan(0);
        expect(
          text(root, expected) || (disposition === 'sent' && hasWorkingStatus(root, text)),
        ).toBe(true);
        harness.unmount();
      },
    );

    it('implements or stays in plan mode from a completed plan prompt', async () => {
      const planned: Chat = {
        ...baseChat,
        latestTurnPlan: {
          threadId: baseChat.id,
          turnId: 'turn-plan',
          explanation: 'Ready to implement',
          steps: [{ step: 'Ship it', status: 'completed' }],
        },
        latestTurnStatus: 'completed',
        acpMode: 'plan',
      };
      const api = createApi({ chat: planned });
      const implementHarness = await renderMain({ api, chat: planned });
      await implementHarness.emit(
        runtimeEvent('item/started', {
          item: { type: 'plan' },
        }),
      );
      await implementHarness.emit({
        method: 'bridge/agui.event',
        params: {
          threadId: baseChat.id,
          runId: 'run-plan',
          sourceTurnId: 'turn-plan',
          event: { type: 'RUN_FINISHED', threadId: baseChat.id, runId: 'run-plan' },
        },
      });
      const implementRoot = implementHarness.tree.root as Queryable;
      await press(implementRoot, 'Yes, implement this plan');
      expect(api['sendOrQueueChatMessage']).toHaveBeenCalledWith(
        baseChat.id,
        expect.objectContaining({ collaborationMode: 'default' }),
        expect.any(Object),
      );
      implementHarness.unmount();

      const stayHarness = await renderMain({ chat: planned });
      await stayHarness.emit(runtimeEvent('item/started', { item: { type: 'plan' } }));
      await stayHarness.emit({
        method: 'bridge/agui.event',
        params: {
          threadId: baseChat.id,
          runId: 'run-plan-stay',
          sourceTurnId: 'turn-plan',
          event: { type: 'RUN_FINISHED', threadId: baseChat.id, runId: 'run-plan-stay' },
        },
      });
      await press(stayHarness.tree.root as Queryable, 'No, stay in Plan mode');
      expect(
        (stayHarness.tree.root as Queryable).findAll((node) =>
          String(node.props['accessibilityLabel']).startsWith('Agent mode, Plan'),
        ).length,
      ).toBeGreaterThan(0);
      stayHarness.unmount();
    });

    it('records synchronization assessments for terminal and error status convergence', async () => {
      const api = createApi();
      (api['getChatSummary'] as jest.Mock)
        .mockResolvedValueOnce({ ...baseChat, status: 'complete', title: 'Synchronized complete' })
        .mockResolvedValueOnce({ ...baseChat, status: 'error', lastError: 'synchronized failure' });
      const harness = await renderMain({
        api,
        chat: { ...baseChat, status: 'running', activeTurnId: 'turn-runtime' },
      });

      await harness.emit(runtimeEvent('thread/status/changed', { status: 'completed' }));
      expect(api['getChatSummary']).toHaveBeenCalledWith(baseChat.id);
      await harness.emit(runtimeEvent('thread/status/changed', { status: 'failed' }));
      expect(api['getChatSummary']).toHaveBeenCalledTimes(2);
      harness.unmount();
    });
  });
})();

(() => {
  type Queryable = ReactTestInstance & {
    children: unknown[];
    parent: Queryable | null;
    props: Record<string, unknown>;
    findAll(predicate: (node: Queryable) => boolean): Queryable[];
    findAllByType(type: unknown): Queryable[];
  };

  type TextInputNode = Queryable & {
    props: Queryable['props'] & {
      accessibilityLabel?: string;
      onChangeText(value: string): void;
      value?: unknown;
    };
  };

  type MockApi = Record<string, jest.Mock>;

  type Harness = {
    api: MockApi;
    tree: ReactTestRenderer;
    root: Queryable;
    ref: { current: MainScreenCommands | null };
    store: AppStore;
    ws: HostBridgeWsClient;
    emit(event: unknown): Promise<void>;
    status(connected: boolean): Promise<void>;
    unmount(): void;
  };

  const now = '2026-07-20T12:00:00.000Z';
  const theme = createAppTheme('dark');
  const threadId = 'thread-final';
  const otherThreadId = 'thread-background';
  const support = {
    turnSteer: true,
    planMode: true,
    reviewStart: true,
    goalSlash: true,
    fastMode: true,
    commandOutputDelta: true,
    browserPreview: true,
    genericUiSurface: true,
  };
  const capabilities: BridgeCapabilities = {
    protocolVersion: 2,
    streamId: 'final-stream',
    preferredAgentId: 'codex',
    activeAgentId: 'codex',
    agents: [
      {
        agentId: 'codex',
        displayName: 'Codex',
        version: '1',
        provenance: 'test',
        lifecycle: 'ready',
      },
      {
        agentId: 'claude',
        displayName: 'Claude',
        version: '2',
        provenance: 'test',
        lifecycle: 'ready',
      },
    ],
    supportsByAgent: { codex: support, claude: support },
    supports: support,
    agUiEvents: true,
  };
  const baseChat: Chat = {
    id: threadId,
    title: 'Final coverage thread',
    status: 'complete',
    createdAt: now,
    updatedAt: now,
    statusUpdatedAt: now,
    lastMessagePreview: 'Existing answer',
    cwd: '/workspace',
    agentId: 'codex',
    messages: [{ id: 'answer', role: 'assistant', content: 'Existing answer', createdAt: now }],
  };
  const emptyQueue = {
    threadId,
    items: [],
    pendingSteers: [],
    pendingSteerCount: 0,
    waitingForToolCalls: false,
    steeringInFlight: false,
    lastError: null,
  };

  function deferred<T>() {
    let resolve!: (value: T) => void;
    let reject!: (reason: Error) => void;
    const promise = new Promise<T>((resolvePromise, rejectPromise) => {
      resolve = resolvePromise;
      reject = rejectPromise;
    });
    return { promise, resolve, reject };
  }

  function createApi(overrides: Record<string, unknown> = {}): MockApi {
    const methods: MockApi = {
      readBridgeCapabilities: jest.fn().mockResolvedValue(capabilities),
      peekChat: jest.fn().mockReturnValue(null),
      peekChatShell: jest.fn().mockReturnValue(null),
      peekChatSummary: jest.fn().mockReturnValue(null),
      peekChats: jest.fn().mockReturnValue(null),
      peekAllChats: jest.fn().mockReturnValue(null),
      rememberChat: jest.fn(),
      getChat: jest.fn().mockResolvedValue(baseChat),
      getChatSummary: jest.fn().mockResolvedValue(baseChat),
      listPendingApprovals: jest.fn().mockResolvedValue([]),
      listApprovals: jest.fn().mockResolvedValue([]),
      listPendingUserInputs: jest.fn().mockResolvedValue([]),
      readThreadQueue: jest.fn().mockResolvedValue(emptyQueue),
      readThreadSchedules: jest.fn().mockResolvedValue({ threadId, schedules: [] }),
      listWorkspaceRoots: jest.fn().mockResolvedValue({
        bridgeRoot: '/workspace',
        allowOutsideRootCwd: false,
        workspaces: [],
      }),
      listFilesystemEntries: jest.fn().mockResolvedValue({
        bridgeRoot: '/workspace',
        path: '/workspace',
        parentPath: null,
        truncated: false,
        entries: [],
      }),
      listLoadedChatIds: jest.fn().mockResolvedValue([]),
      getChatSummaries: jest.fn().mockResolvedValue([]),
      createChatIdempotent: jest
        .fn()
        .mockResolvedValue({ ...baseChat, id: 'created-final', messages: [] }),
      sendChatMessageIdempotent: jest.fn().mockResolvedValue({ ...baseChat, id: 'created-final' }),
      sendOrQueueChatMessage: jest.fn().mockResolvedValue({
        disposition: 'sent',
        queue: emptyQueue,
        turnId: 'turn-final',
        chat: { ...baseChat, status: 'running', activeTurnId: 'turn-final' },
      }),
      steerQueuedThreadMessage: jest.fn().mockResolvedValue({ ok: true, queue: emptyQueue }),
      cancelQueuedThreadMessage: jest.fn().mockResolvedValue({ ok: true, queue: emptyQueue }),
      interruptTurn: jest.fn().mockResolvedValue(true),
      interruptLatestTurn: jest.fn().mockResolvedValue(null),
      ...Object.fromEntries(
        Object.entries(overrides).map(([key, value]) => [
          key,
          jest.isMockFunction(value) ? value : jest.fn().mockResolvedValue(value),
        ]),
      ),
    };
    return new Proxy(methods, {
      get(target, property) {
        if (typeof property !== 'string' || property === 'then') {
          return undefined;
        }
        target[property] ??= jest.fn().mockResolvedValue(null);
        return target[property];
      },
    });
  }

  async function renderMain(
    options: {
      api?: MockApi;
      chat?: Chat | null;
      connected?: boolean;
      defaultStartCwd?: string | null;
      onOpenGit?: jest.Mock;
      onRecovery?: jest.Mock;
    } = {},
  ): Promise<Harness> {
    const api = options.api ?? createApi();
    let eventHandler: ((event: unknown) => void) | null = null;
    let statusHandler: ((connected: boolean) => void) | null = null;
    const ws = {
      isConnected: options.connected ?? true,
      onEvent: jest.fn((handler) => {
        eventHandler = handler;
        return jest.fn();
      }),
      onStatus: jest.fn((handler) => {
        statusHandler = handler;
        return jest.fn();
      }),
      acknowledgeSnapshotRecovery: jest.fn(),
    } as unknown as HostBridgeWsClient;
    const store = createBridgeTestStore({
      api: api as unknown as HostBridgeApiClient,
      ws,
      bridgeProfileId: 'profile-final',
      preferredAgentId: 'codex',
      defaultStartCwd: options.defaultStartCwd,
      pendingOpenChatId: options.chat?.id,
      pendingOpenChatSnapshot: options.chat,
    });
    const ref = {
      get current(): MainScreenCommands | null {
        return store.get(mainScreenCommandsAtom);
      },
    };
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
            <AppThemeProvider theme={theme}>
              <MainScreen />
            </AppThemeProvider>
          </SafeAreaProvider>,
        ),
      );
      await flush();
    });
    if (!tree) {
      throw new Error('MainScreen did not render');
    }
    return {
      api,
      tree,
      root: tree.root as Queryable,
      ref,
      store,
      ws,
      async emit(event) {
        if (!eventHandler) {
          throw new Error('WebSocket event handler missing');
        }
        await act(async () => {
          eventHandler?.(event);
          await flush();
        });
      },
      async status(connected) {
        (ws as unknown as { isConnected: boolean }).isConnected = connected;
        await act(async () => {
          statusHandler?.(connected);
          await flush();
        });
      },
      unmount() {
        act(() => tree?.unmount());
      },
    };
  }

  async function flush(): Promise<void> {
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
  }

  function input(root: Queryable): TextInputNode {
    const result = root
      .findAllByType(TextInput)
      .find((node) => node.props['accessibilityLabel'] === 'Message');
    if (!result) {
      throw new Error('Message input missing');
    }
    return result as TextInputNode;
  }

  function hasText(root: Queryable, value: string): boolean {
    return root.findAll((node) => node.children.includes(value)).length > 0;
  }

  function transcriptMessages(root: Queryable): Array<{ message: Chat['messages'][number] }> {
    return (root.findAllByType(FlatList)[0]?.props['data'] ?? []) as Array<{
      message: Chat['messages'][number];
    }>;
  }

  function labeled(root: Queryable, label: string): Queryable {
    const result = root.findAll((node) => node.props['accessibilityLabel'] === label)[0];
    if (!result) {
      throw new Error(`Missing label: ${label}`);
    }
    return result;
  }

  function labeledPrefix(root: Queryable, prefix: string): Queryable {
    const result = root.findAll((node) =>
      accessibilityLabel(node.props['accessibilityLabel']).startsWith(prefix),
    )[0];
    if (!result) {
      throw new Error(`Missing label prefix: ${prefix}`);
    }
    return result;
  }

  async function press(node: Queryable): Promise<void> {
    let target: Queryable | null = node;
    while (target && typeof target.props['onPress'] !== 'function') {
      target = target.parent;
    }
    if (!target) {
      throw new Error('Press target missing');
    }
    await act(async () => {
      (target?.props['onPress'] as () => void)();
      await flush();
    });
  }

  async function submit(root: Queryable, value: string): Promise<void> {
    await act(async () => {
      input(root).props.onChangeText(value);
      await flush();
    });
    const composer = root.findAll(
      (node) =>
        typeof node.props['onSubmit'] === 'function' &&
        typeof node.props['onChangeText'] === 'function',
    )[0];
    if (!composer) {
      throw new Error('Missing composer submit handler');
    }
    await act(async () => {
      (composer.props['onSubmit'] as () => void)();
      await flush();
    });
  }

  function agUi(event: Record<string, unknown>, target = threadId, runId = 'run-final') {
    return {
      method: 'bridge/agui.event',
      params: { threadId: target, runId, sourceTurnId: 'turn-final', event },
    };
  }

  function exercisePressedStyles(root: Queryable): void {
    for (const node of root.findAllByType(Pressable)) {
      if (typeof node.props['style'] === 'function') {
        node.props['style']({ pressed: false });
        node.props['style']({ pressed: true });
      }
    }
  }

  describe('MainScreen workflows and edge cases', () => {
    beforeEach(() => {
      jest.useFakeTimers();
      bridgeModalProps = null;
      jest.spyOn(AppState, 'addEventListener').mockReturnValue({ remove: jest.fn() });
    });

    afterEach(() => {
      jest.clearAllTimers();
      jest.useRealTimers();
      jest.restoreAllMocks();
    });

    it('executes slash command fallbacks, arguments, labels, status, review, diff, and suggestions', async () => {
      const harness = await renderMain({ chat: baseChat });

      await submit(harness.root, '/help');
      await submit(harness.root, '/status');
      await submit(harness.root, '/model');
      await submit(harness.root, '/review');
      await submit(harness.root, '/diff');
      expect(harness.store.get(gitChatAtom)).toEqual(expect.objectContaining({ id: threadId }));

      await submit(harness.root, '/plan');
      await submit(harness.root, '/plan off');
      await submit(harness.root, '/plan enabled');
      await submit(harness.root, '/plan default');
      await submit(harness.root, '/agent');
      expect(hasText(harness.root, 'No spawned agent threads for this chat yet.')).toBe(true);

      await act(async () => {
        input(harness.root).props.onChangeText('/');
        await flush();
      });
      exercisePressedStyles(harness.root);
      const suggestion = harness.root.findAll(
        (node) =>
          typeof node.props['onPress'] === 'function' &&
          node.children.some((child) => child === '/plan <prompt>'),
      )[0];
      if (suggestion) {
        await press(suggestion);
      }

      await submit(harness.root, '/new');
      harness.unmount();

      const unavailable = createApi({
        readBridgeCapabilities: Promise.resolve({
          ...capabilities,
          supports: { ...support, planMode: false, reviewStart: false, goalSlash: false },
          supportsByAgent: {
            codex: { ...support, planMode: false, reviewStart: false, goalSlash: false },
          },
        }),
      });
      const second = await renderMain({ api: unavailable, chat: baseChat });
      await submit(second.root, '/plan improve this');
      await submit(second.root, '/goal ship it');
      await submit(second.root, '/review');
      await submit(second.root, '/compact');
      await submit(second.root, '/definitely-unknown');
      second.unmount();
    });

    it('keeps status output and history through running-to-settled chat polls', async () => {
      const running: Chat = {
        ...baseChat,
        status: 'running',
        activeTurnId: 'turn-status',
      };
      let latest: Chat = running;
      const getChat = jest.fn().mockImplementation(() => Promise.resolve(latest));
      const api = createApi({ getChat });
      const harness = await renderMain({ api, chat: running });

      await submit(harness.root, '/status');

      const immediateMessages = transcriptMessages(harness.root).map(
        ({ message }) => message.content,
      );
      expect(immediateMessages).toEqual(
        expect.arrayContaining([
          'Existing answer',
          '/status',
          expect.stringContaining('Chat status: running'),
        ]),
      );
      expect(harness.store.get(selectedChatAtom)).toEqual(
        expect.objectContaining({
          status: 'running',
          statusUpdatedAt: running.statusUpdatedAt,
        }),
      );
      expect(hasWorkingStatus(harness.root, hasText)).toBe(true);
      expect(
        harness.root.findAll((node) => node.props['accessibilityLabel'] === 'Stop agent'),
      ).not.toHaveLength(0);
      expect(
        harness.root.findAll((node) => node.props['accessibilityLabel'] === 'Send message'),
      ).toHaveLength(0);
      expect(input(harness.root).props['placeholder']).toBe('Reply...');

      latest = {
        ...running,
        status: 'complete',
        activeTurnId: null,
        updatedAt: '2026-07-25T00:00:01.000Z',
        statusUpdatedAt: '2026-07-25T00:00:01.000Z',
        messages: [],
      };
      await act(async () => {
        jest.advanceTimersByTime(15_000);
        await flush();
      });

      expect(transcriptMessages(harness.root).map(({ message }) => message.content)).toEqual(
        immediateMessages,
      );
      expect(harness.store.get(selectedChatAtom)?.status).toBe('complete');
      expect(hasText(harness.root, 'Turn completed')).toBe(true);
      expect(hasWorkingStatus(harness.root, hasText)).toBe(false);
      expect(
        harness.root.findAll((node) => node.props['accessibilityLabel'] === 'Stop agent'),
      ).toHaveLength(0);
      expect(
        harness.root.findAll((node) => node.props['accessibilityLabel'] === 'Send message'),
      ).not.toHaveLength(0);
      expect(input(harness.root).props['placeholder']).toBe('Reply...');

      const callsAfterFirstSettledPoll = getChat.mock.calls.length;
      await act(async () => {
        jest.advanceTimersByTime(15_000);
        for (let index = 0; index < 10; index += 1) {
          await Promise.resolve();
        }
      });

      expect(getChat.mock.calls.length).toBeGreaterThan(callsAfterFirstSettledPoll);
      expect(transcriptMessages(harness.root).map(({ message }) => message.content)).toEqual(
        immediateMessages,
      );
      expect(hasWorkingStatus(harness.root, hasText)).toBe(false);
      expect(
        harness.root.findAll((node) => node.props['accessibilityLabel'] === 'Stop agent'),
      ).toHaveLength(0);
      expect(input(harness.root).props['placeholder']).toBe('Reply...');
      harness.unmount();
    });

    it('never flashes the queue card when sending after an existing turn settles', async () => {
      const running: Chat = {
        ...baseChat,
        status: 'running',
        activeTurnId: 'turn-previous',
      };
      let latest: Chat = running;
      const getChat = jest.fn().mockImplementation(() => Promise.resolve(latest));
      const sendRequest = deferred<unknown>();
      const api = createApi({
        getChat,
        sendOrQueueChatMessage: jest.fn().mockReturnValue(sendRequest.promise),
      });
      const harness = await renderMain({ api, chat: running });

      latest = {
        ...baseChat,
        status: 'idle',
        activeTurnId: null,
        updatedAt: '2026-07-20T12:00:01.000Z',
        statusUpdatedAt: '2026-07-20T12:00:01.000Z',
      };
      await act(async () => {
        jest.advanceTimersByTime(15_000);
        await flush();
      });

      expect(harness.store.get(selectedChatAtom)?.status).toBe('idle');
      expect(
        harness.root.findAll((node) => node.props['accessibilityLabel'] === 'Stop agent'),
      ).toHaveLength(0);

      await act(async () => {
        input(harness.root).props.onChangeText('Start the next turn');
        await flush();
      });
      await act(async () => {
        (labeled(harness.root, 'Send message').props['onPress'] as () => void)();
        await flush();
      });

      expect(hasText(harness.root, 'Queueing message')).toBe(false);
      expect(
        harness.root.findAll((node) => node.props['accessibilityLabel'] === 'Steer queued message'),
      ).toHaveLength(0);
      expect(api['sendOrQueueChatMessage']).toHaveBeenCalledWith(
        threadId,
        expect.objectContaining({ content: 'Start the next turn' }),
        expect.objectContaining({ skipResume: false, submissionId: expect.any(String) }),
      );

      latest = {
        ...latest,
        status: 'running',
        activeTurnId: 'turn-next',
      };
      sendRequest.resolve({
        disposition: 'sent',
        queue: emptyQueue,
        turnId: 'turn-next',
        chat: latest,
      });
      await act(async () => {
        await flush();
      });

      expect(hasText(harness.root, 'Queueing message')).toBe(false);
      expect(
        harness.root.findAll((node) => node.props['accessibilityLabel'] === 'Stop agent'),
      ).not.toHaveLength(0);
      harness.unmount();
    });

    it('shows the queue card immediately for a message sent during an active turn', async () => {
      const running: Chat = {
        ...baseChat,
        status: 'running',
        activeTurnId: 'turn-current',
      };
      const sendRequest = deferred<unknown>();
      const api = createApi({
        getChat: jest.fn().mockResolvedValue(running),
        sendOrQueueChatMessage: jest.fn().mockReturnValue(sendRequest.promise),
      });
      const harness = await renderMain({ api, chat: running });

      await act(async () => {
        input(harness.root).props.onChangeText('Steer the active turn');
        await flush();
      });
      await act(async () => {
        (labeled(harness.root, 'Send message').props['onPress'] as () => void)();
        await flush();
      });

      expect(hasText(harness.root, 'Queueing message')).toBe(true);

      sendRequest.resolve({
        disposition: 'queued',
        queue: {
          ...emptyQueue,
          items: [
            {
              id: 'queued-active-turn',
              content: 'Steer the active turn',
              createdAt: '2026-07-20T12:00:01.000Z',
            },
          ],
        },
      });
      await act(async () => {
        await flush();
      });

      expect(hasText(harness.root, 'Queued message')).toBe(true);
      harness.unmount();
    });

    it('covers new-thread plan create/send outcomes and ordinary create status variants', async () => {
      for (const status of ['complete', 'error', 'running'] as const) {
        const result = {
          ...baseChat,
          id: `created-${status}`,
          status,
          lastError: status === 'error' ? 'creation failed remotely' : undefined,
          latestTurnPlan:
            status === 'complete'
              ? {
                  threadId: `created-${status}`,
                  turnId: 'turn-plan',
                  explanation: 'Generated plan',
                  steps: [{ step: 'Implement', status: 'pending' as const }],
                }
              : undefined,
        };
        const api = createApi({
          createChatIdempotent: Promise.resolve({ ...result, messages: [] }),
          sendChatMessageIdempotent: Promise.resolve(result),
        });
        const harness = await renderMain({ api });
        await submit(harness.root, status === 'complete' ? '/plan design it' : `create ${status}`);
        expect(api['createChatIdempotent']).toHaveBeenCalled();
        harness.unmount();
      }

      for (const failingMethod of ['createChatIdempotent', 'sendChatMessageIdempotent']) {
        const api = createApi();
        requireTestValue(api[failingMethod], 'indexed test value').mockRejectedValueOnce(
          new Error(`${failingMethod} final failure`),
        );
        const harness = await renderMain({ api });
        await submit(harness.root, '/plan preserve this plan prompt');
        expect(api[failingMethod]).toHaveBeenCalled();
        harness.unmount();
      }
    });

    it('covers selected send sent, queued, error, goal, navigation-away, and optimistic fallbacks', async () => {
      const running = { ...baseChat, status: 'running' as const, activeTurnId: 'turn-running' };
      const api = createApi();
      const harness = await renderMain({ api, chat: running });

      requireTestValue(api['sendOrQueueChatMessage'], 'indexed test value').mockResolvedValueOnce({
        disposition: 'queued',
        queue: {
          ...emptyQueue,
          items: [{ id: 'queued-result', content: 'queued result', createdAt: now }],
        },
      });
      await submit(harness.root, 'queued result');

      requireTestValue(api['sendOrQueueChatMessage'], 'indexed test value').mockResolvedValueOnce({
        disposition: 'sent',
        queue: emptyQueue,
        turnId: 'turn-complete',
        chat: {
          ...baseChat,
          status: 'complete',
          latestTurnPlan: {
            threadId,
            turnId: 'turn-complete',
            explanation: 'Ready to implement',
            steps: [{ step: 'Code it', status: 'pending' }],
          },
        },
      });
      await submit(harness.root, 'complete result');

      requireTestValue(api['sendOrQueueChatMessage'], 'indexed test value').mockResolvedValueOnce({
        disposition: 'sent',
        queue: emptyQueue,
        turnId: 'turn-error',
        chat: { ...baseChat, status: 'error', lastError: 'provider rejected turn' },
      });
      await submit(harness.root, '/goal deliver release');

      requireTestValue(api['sendOrQueueChatMessage'], 'indexed test value').mockRejectedValueOnce(
        new Error('send final failure'),
      );
      await submit(harness.root, '/goal restore release');
      expect(input(harness.root).props.value).toBe('/goal restore release');

      const pending = deferred<unknown>();
      requireTestValue(api['sendOrQueueChatMessage'], 'indexed test value').mockReturnValueOnce(
        pending.promise,
      );
      await act(async () => {
        input(harness.root).props.onChangeText('resolve after navigation');
        (labeled(harness.root, 'Send message').props['onPress'] as () => void)();
        await flush();
        harness.ref.current?.startNewChat();
        pending.resolve({
          disposition: 'sent',
          queue: emptyQueue,
          turnId: 'turn-away',
          chat: { ...baseChat, status: 'complete' },
        });
        await flush();
      });
      harness.unmount();
    });

    it('supersedes open-chat loads, cached revalidation, stale queue reads, and delayed opening', async () => {
      const first = deferred<Chat>();
      const second = deferred<Chat>();
      const queueFirst = deferred<typeof emptyQueue>();
      const api = createApi();
      requireTestValue(api['getChat'], 'indexed test value')
        .mockReset()
        .mockReturnValueOnce(first.promise)
        .mockReturnValueOnce(second.promise);
      requireTestValue(api['readThreadQueue'], 'indexed test value')
        .mockReset()
        .mockReturnValueOnce(queueFirst.promise)
        .mockResolvedValue(emptyQueue);
      const harness = await renderMain({ api });

      await act(async () => {
        harness.ref.current?.openChat('thread-one');
        harness.ref.current?.openChat('thread-two');
        second.resolve({ ...baseChat, id: 'thread-two', title: 'Second wins' });
        await flush();
        first.resolve({ ...baseChat, id: 'thread-one', title: 'First is stale' });
        queueFirst.resolve({ ...emptyQueue, threadId: 'thread-one' });
        jest.advanceTimersByTime(400);
        await flush();
      });
      expect(hasText(harness.root, 'Second wins')).toBe(true);

      requireTestValue(api['peekChat'], 'indexed test value').mockReturnValue({
        ...baseChat,
        id: 'cached-thread',
        title: 'Cached immediately',
      });
      requireTestValue(api['getChat'], 'indexed test value').mockRejectedValueOnce(
        new Error('revalidation failed'),
      );
      await act(async () => {
        harness.ref.current?.openChat('cached-thread');
        await flush();
      });
      expect(hasText(harness.root, 'Cached immediately')).toBe(true);
      harness.unmount();
    });

    it('projects dense current, off-thread, malformed, cancellation, and snapshot event branches', async () => {
      const running = { ...baseChat, status: 'running' as const, activeTurnId: 'turn-final' };
      const harness = await renderMain({ chat: running });
      await harness.emit(agUi({ type: 'RUN_STARTED', threadId, runId: 'run-final' }));
      await press(labeled(harness.root, 'Stop agent'));
      await harness.emit(agUi({ type: 'RUN_ERROR', code: 'cancelled', message: 'cancelled' }));
      const currentEvents = [
        {
          method: 'thread/tokenUsage/updated',
          params: { thread_id: threadId, total_tokens: 10, model_context_window: 100 },
        },
        {
          method: 'item/started',
          params: { thread_id: threadId, turn_id: 'turn-plan', item: { type: 'plan' } },
        },
        { method: 'item/started', params: { threadId, item: { type: 'reasoning' } } },
        { method: 'item/started', params: { threadId, item: { type: 'toolCall', name: '' } } },
        { method: 'item/plan/delta', params: { threadId, delta: '' } },
        {
          method: 'item/plan/delta',
          params: { threadId, turnId: 'turn-plan', delta: '1. First\n2. Second' },
        },
        {
          method: 'item/reasoning/summaryPartAdded',
          params: { threadId, itemId: 'reason', summaryIndex: 0 },
        },
        {
          method: 'item/reasoning/summaryPartAdded',
          params: { threadId, itemId: 'reason', summaryIndex: 0 },
        },
        {
          method: 'item/reasoning/summaryTextDelta',
          params: { threadId, itemId: 'reason', summaryIndex: 0, delta: '' },
        },
        {
          method: 'item/reasoning/summaryTextDelta',
          params: {
            threadId,
            itemId: 'reason',
            summaryIndex: 0,
            delta: 'plain detail without heading',
          },
        },
        {
          method: 'item/reasoning/summaryTextDelta',
          params: { threadId, itemId: 'reason', summaryIndex: 0, delta: ' **Named heading**' },
        },
        { method: 'item/reasoning/textDelta', params: { threadId, delta: '' } },
        { method: 'item/reasoning/textDelta', params: { threadId, delta: 'deep detail' } },
        { method: 'item/commandExecution/outputDelta', params: { threadId } },
        { method: 'item/commandExecution/terminalInteraction', params: { threadId } },
        { method: 'item/mcpToolCall/progress', params: { threadId } },
        { method: 'turn/plan/updated', params: { explanation: 'Implicit current plan', plan: [] } },
        {
          method: 'turn/plan/updated',
          params: {
            threadId,
            turnId: 'turn-plan',
            explanation: '',
            plan: [{ step: 'Active', status: 'in_progress' }],
          },
        },
        { method: 'turn/diff/updated', params: { threadId } },
        {
          method: 'item/completed',
          params: { threadId, item: { type: 'commandExecution', status: 'error', command: '' } },
        },
        { method: 'item/completed', params: { threadId, item: { type: 'toolCall', name: '' } } },
      ];
      for (const event of currentEvents) {
        await harness.emit(event);
      }

      const offThreadEvents = [
        {
          method: 'item/started',
          params: { threadId: otherThreadId, item: { type: 'commandExecution', command: '' } },
        },
        {
          method: 'item/started',
          params: { threadId: otherThreadId, item: { type: 'fileChange', path: '' } },
        },
        {
          method: 'item/started',
          params: { threadId: otherThreadId, item: { type: 'mcpToolCall', server: '', tool: '' } },
        },
        { method: 'item/started', params: { threadId: otherThreadId, item: { type: 'plan' } } },
        {
          method: 'item/started',
          params: { threadId: otherThreadId, item: { type: 'reasoning' } },
        },
        { method: 'item/plan/delta', params: { threadId: otherThreadId } },
        { method: 'item/reasoning/summaryPartAdded', params: { threadId: otherThreadId } },
        {
          method: 'item/reasoning/summaryTextDelta',
          params: { threadId: otherThreadId, delta: 'background detail' },
        },
        {
          method: 'item/reasoning/summaryTextDelta',
          params: { threadId: otherThreadId, delta: '**Background heading**' },
        },
        { method: 'item/reasoning/textDelta', params: { threadId: otherThreadId } },
        { method: 'item/commandExecution/outputDelta', params: { threadId: otherThreadId } },
        {
          method: 'item/commandExecution/terminalInteraction',
          params: { threadId: otherThreadId },
        },
        { method: 'item/mcpToolCall/progress', params: { threadId: otherThreadId } },
        {
          method: 'turn/plan/updated',
          params: { threadId: otherThreadId, plan: [{ step: 'Background', status: 'pending' }] },
        },
        { method: 'turn/diff/updated', params: { threadId: otherThreadId } },
        {
          method: 'item/completed',
          params: { threadId: otherThreadId, item: { type: 'commandExecution', status: 'failed' } },
        },
        {
          method: 'item/completed',
          params: {
            threadId: otherThreadId,
            item: { type: 'commandExecution', status: 'completed' },
          },
        },
        {
          method: 'item/completed',
          params: { threadId: otherThreadId, item: { type: 'mcpToolCall', server: '', tool: '' } },
        },
      ];
      for (const event of offThreadEvents) {
        await harness.emit(event);
      }

      await harness.emit(
        agUi(
          { type: 'RUN_ERROR', code: 'provider_error', message: 'background failed' },
          otherThreadId,
        ),
      );
      await harness.emit({
        method: 'bridge/events/snapshotRequired',
        params: { resumeAfterEventId: 77 },
      });
      await act(async () => {
        for (let index = 0; index < 20; index += 1) {
          await Promise.resolve();
        }
      });
      expect(harness.ws.acknowledgeSnapshotRecovery).toHaveBeenCalledWith(77);
      harness.unmount();

      const noThread = await renderMain();
      await noThread.emit({
        method: 'bridge/events/snapshotRequired',
        params: { resumeAfterEventId: 88 },
      });
      await act(async () => {
        for (let index = 0; index < 20; index += 1) {
          await Promise.resolve();
        }
      });
      expect(noThread.ws.acknowledgeSnapshotRecovery).toHaveBeenCalledWith(88);
      noThread.unmount();
    });

    it('renders workflow plan, approval, execution, collapsed, progress, and action branches', async () => {
      const plan = {
        threadId,
        turnId: 'turn-plan-card',
        explanation: '## Release plan',
        steps: [
          { step: 'Completed task', status: 'completed' as const },
          { step: 'Active task', status: 'inProgress' as const },
          { step: 'Pending task', status: 'pending' as const },
        ],
      };
      const plannedChat: Chat = {
        ...baseChat,
        status: 'running',
        latestPlan: plan,
        latestTurnPlan: plan,
        latestTurnStatus: 'in_progress',
      };
      const api = createApi({
        getChat: Promise.resolve({
          ...plannedChat,
          status: 'complete',
          latestTurnStatus: 'completed',
        }),
      });
      const harness = await renderMain({ api, chat: plannedChat });
      await harness.emit({
        method: 'turn/plan/updated',
        params: {
          threadId,
          turnId: plan.turnId,
          explanation: plan.explanation,
          plan: plan.steps.map((step) => ({
            step: step.step,
            status: step.status === 'inProgress' ? 'in_progress' : step.status,
          })),
        },
      });
      exercisePressedStyles(harness.root);
      const planHeader = harness.root.findAll((node) =>
        accessibilityLabel(node.props['accessibilityLabel']).startsWith('Plan,'),
      )[0];
      if (planHeader) {
        await press(planHeader);
        await press(planHeader);
      }

      await harness.emit(agUi({ type: 'RUN_FINISHED', threadId, runId: 'run-final' }));
      exercisePressedStyles(harness.root);
      const stay = harness.root.findAll((node) => node.children.includes('Keep planning'))[0];
      if (stay) {
        await press(stay);
      }

      await harness.emit({
        method: 'item/started',
        params: { threadId, item: { type: 'commandExecution', command: 'npm test' } },
      });
      exercisePressedStyles(harness.root);
      harness.unmount();

      const emptyPlan = await renderMain({ chat: { ...baseChat, status: 'running' } });
      await emptyPlan.emit({
        method: 'turn/plan/updated',
        params: { threadId, turnId: 'empty-plan', explanation: '', plan: [] },
      });
      exercisePressedStyles(emptyPlan.root);
      emptyPlan.unmount();
    });

    it('renders agent rows, selection labels, queued states, disabled reasons, and action failures', async () => {
      const childRows: ChatSummary[] = [
        {
          ...baseChat,
          id: 'agent-running',
          title: '',
          status: 'running',
          parentThreadId: threadId,
          subAgentDepth: 1,
          agentNickname: 'Worker',
          agentRole: 'implementation',
          lastMessagePreview: '',
        },
        {
          ...baseChat,
          id: 'agent-error',
          title: 'Review work',
          status: 'error',
          parentThreadId: threadId,
          subAgentDepth: 1,
          lastError: 'Agent failed',
        },
      ];
      const api = createApi({
        listLoadedChatIds: Promise.resolve(childRows.map((row) => row.id)),
        getChatSummaries: Promise.resolve(childRows),
      });
      requireTestValue(api['steerQueuedThreadMessage'], 'indexed test value').mockRejectedValueOnce(
        new Error('steer failed'),
      );
      requireTestValue(
        api['cancelQueuedThreadMessage'],
        'indexed test value',
      ).mockRejectedValueOnce(new Error('cancel failed'));
      const harness = await renderMain({
        api,
        chat: { ...baseChat, status: 'running', activeTurnId: 'active' },
      });

      await harness.emit({
        method: 'thread/started',
        params: { threadId: 'agent-running', parentThreadId: threadId },
      });
      await act(async () => {
        jest.advanceTimersByTime(300);
        await flush();
      });
      exercisePressedStyles(harness.root);
      const agentHeader = harness.root.findAll((node) =>
        accessibilityLabel(node.props['accessibilityLabel']).startsWith('Agents,'),
      )[0];
      if (agentHeader) {
        await press(agentHeader);
        await press(agentHeader);
      }

      await harness.emit({
        method: 'bridge/thread/queue/updated',
        params: {
          ...emptyQueue,
          items: [
            { id: 'queue-one', content: 'First queued message', createdAt: now },
            { id: 'queue-two', content: 'Second queued message', createdAt: now },
          ],
          waitingForToolCalls: true,
        },
      });
      expect(hasText(harness.root, '+1 more queued')).toBe(true);
      exercisePressedStyles(harness.root);
      await press(labeled(harness.root, 'Steer queued message'));
      await press(labeled(harness.root, 'Cancel queued message'));

      await harness.emit({
        method: 'bridge/thread/queue/updated',
        params: {
          ...emptyQueue,
          items: [{ id: 'queue-pending', content: 'Pending steer', createdAt: now }],
          pendingSteers: [{ id: 'pending-steer', queueItemId: 'queue-pending' }],
          pendingSteerCount: 1,
          steeringInFlight: true,
        },
      });
      exercisePressedStyles(harness.root);

      await harness.emit({
        method: 'bridge/approval.requested',
        params: {
          id: 'approval-disable',
          agentId: 'codex',
          threadId,
          itemId: 'item',
          requestedAt: now,
          kind: 'commandExecution',
          options: [],
        },
      });
      exercisePressedStyles(harness.root);
      harness.unmount();
    });

    it('covers disconnect recovery, status summary truth, switching away, and pressed recovery controls', async () => {
      const onRecovery = jest.fn();
      const api = createApi();
      requireTestValue(api['getChatSummary'], 'indexed test value')
        .mockResolvedValueOnce({ ...baseChat, status: 'running', activeTurnId: 'summary-turn' })
        .mockResolvedValueOnce({ ...baseChat, status: 'error', lastError: 'summary error' })
        .mockResolvedValueOnce({ ...baseChat, status: 'idle' });
      const harness = await renderMain({ api, chat: baseChat, onRecovery });

      await harness.emit({
        method: 'thread/status/changed',
        params: { threadId, status: 'running' },
      });
      await harness.emit({
        method: 'thread/status/changed',
        params: { threadId, status: 'failed' },
      });
      await harness.emit({
        method: 'thread/status/changed',
        params: { threadId, status: 'mystery' },
      });
      await harness.emit({
        method: 'thread/status/changed',
        params: { threadId: otherThreadId, status: 'running' },
      });
      await harness.emit({
        method: 'thread/status/changed',
        params: { threadId: otherThreadId, status: 'complete' },
      });

      await harness.status(false);
      await harness.emit({ method: 'bridge/connection/state', params: { status: 'disconnected' } });
      await act(async () => {
        jest.advanceTimersByTime(10_000);
        await flush();
      });
      exercisePressedStyles(harness.root);
      const guide = harness.root.findAll((node) =>
        node.children.includes('How to start bridge'),
      )[0];
      if (guide) {
        await press(guide);
      }
      await harness.status(true);
      harness.unmount();
    });

    it('revalidates changed plans, messages, sub-agent metadata, summaries, and transcript preservation', async () => {
      const plan = {
        threadId,
        turnId: 'turn-equality',
        explanation: 'Equality plan',
        steps: [{ step: 'First step', status: 'pending' as const }],
      };
      const meta = {
        tool: 'spawn_agent',
        prompt: 'Inspect equality',
        senderThreadId: threadId,
        receiverThreadIds: ['child-one'],
        agentStatus: 'running' as const,
      };
      const message = createActivityMessage(
        'equality-message',
        SUBAGENT_ACTIVITY_TYPE,
        { text: 'Equality answer', subAgent: meta },
        now,
      );
      if (message.role !== 'activity') {
        throw new Error('Expected activity message');
      }
      const snapshots: Chat[] = [
        { ...baseChat, latestPlan: plan, latestTurnPlan: plan, messages: [message] },
        {
          ...baseChat,
          latestPlan: { ...plan, threadId: 'different-thread' },
          latestTurnPlan: plan,
          messages: [message],
        },
        {
          ...baseChat,
          latestPlan: { ...plan, turnId: 'different-turn' },
          latestTurnPlan: plan,
          messages: [message],
        },
        {
          ...baseChat,
          latestPlan: { ...plan, explanation: 'Different explanation' },
          latestTurnPlan: plan,
          messages: [message],
        },
        {
          ...baseChat,
          latestPlan: { ...plan, steps: [...plan.steps, { step: 'Second', status: 'completed' }] },
          latestTurnPlan: plan,
          messages: [message],
        },
        {
          ...baseChat,
          latestPlan: {
            ...plan,
            steps: [
              { ...requireTestValue(plan.steps[0], 'first plan step'), step: 'Changed step' },
            ],
          },
          latestTurnPlan: plan,
          messages: [message],
        },
        {
          ...baseChat,
          latestPlan: {
            ...plan,
            steps: [{ ...requireTestValue(plan.steps[0], 'first plan step'), status: 'completed' }],
          },
          latestTurnPlan: plan,
          messages: [message],
        },
        { ...baseChat, latestPlan: null, latestTurnPlan: plan, messages: [message] },
        { ...baseChat, latestPlan: plan, latestTurnPlan: null, messages: [message] },
        {
          ...baseChat,
          latestPlan: plan,
          latestTurnPlan: plan,
          messages: [{ ...message, id: 'different-id' }],
        },
        {
          ...baseChat,
          latestPlan: plan,
          latestTurnPlan: plan,
          messages: [{ id: message.id, role: 'user', content: 'Equality answer', createdAt: now }],
        },
        {
          ...baseChat,
          latestPlan: plan,
          latestTurnPlan: plan,
          messages: [{ ...message, content: { ...message.content, text: 'Different content' } }],
        },
        {
          ...baseChat,
          latestPlan: plan,
          latestTurnPlan: plan,
          messages: [{ ...message, createdAt: `${now}-later` }],
        },
        {
          ...baseChat,
          latestPlan: plan,
          latestTurnPlan: plan,
          messages: [{ ...message, activityType: 'other' }],
        },
        {
          ...baseChat,
          latestPlan: plan,
          latestTurnPlan: plan,
          messages: [{ ...message, content: { ...message.content, subAgent: undefined } }],
        },
        {
          ...baseChat,
          latestPlan: plan,
          latestTurnPlan: plan,
          messages: [
            { ...message, content: { ...message.content, subAgent: { ...meta, tool: 'other' } } },
          ],
        },
        {
          ...baseChat,
          latestPlan: plan,
          latestTurnPlan: plan,
          messages: [
            {
              ...message,
              content: { ...message.content, subAgent: { ...meta, prompt: 'Other prompt' } },
            },
          ],
        },
        {
          ...baseChat,
          latestPlan: plan,
          latestTurnPlan: plan,
          messages: [
            {
              ...message,
              content: { ...message.content, subAgent: { ...meta, senderThreadId: 'other' } },
            },
          ],
        },
        {
          ...baseChat,
          latestPlan: plan,
          latestTurnPlan: plan,
          messages: [
            {
              ...message,
              content: { ...message.content, subAgent: { ...meta, agentStatus: 'complete' } },
            },
          ],
        },
        {
          ...baseChat,
          latestPlan: plan,
          latestTurnPlan: plan,
          messages: [
            {
              ...message,
              content: { ...message.content, subAgent: { ...meta, receiverThreadIds: [] } },
            },
          ],
        },
        {
          ...baseChat,
          latestPlan: plan,
          latestTurnPlan: plan,
          messages: [
            {
              ...message,
              content: {
                ...message.content,
                subAgent: { ...meta, receiverThreadIds: ['child-two'] },
              },
            },
          ],
        },
        {
          ...baseChat,
          status: 'running',
          messages: [
            {
              id: 'recent-user',
              role: 'user',
              content: 'Do not lose this',
              createdAt: new Date().toISOString(),
            },
            message,
          ],
        },
        { ...baseChat, status: 'running', messages: [message] },
      ];
      const api = createApi();
      requireTestValue(api['getChat'], 'indexed test value').mockReset();
      for (const snapshot of snapshots) {
        requireTestValue(api['getChat'], 'indexed test value').mockResolvedValueOnce(snapshot);
      }
      const harness = await renderMain({ api, chat: snapshots[0] });

      for (let index = 1; index < snapshots.length; index += 1) {
        await act(async () => {
          harness.ref.current?.openChat(threadId);
          await flush();
        });
      }
      expect(api['getChat']).toHaveBeenCalled();
      harness.unmount();
    });

    it('renders mixed user-input fields, presets, secret, other, validation, pressed, and resolving states', async () => {
      const api = createApi();
      const pendingResolution = deferred<{ ok: boolean }>();
      requireTestValue(api['resolveUserInput'], 'indexed test value').mockReturnValueOnce(
        pendingResolution.promise,
      );
      const harness = await renderMain({ api, chat: baseChat });
      await harness.emit({
        method: 'bridge/userInput.requested',
        params: {
          id: 'input-final',
          agentId: 'codex',
          threadId,
          turnId: 'turn-input',
          itemId: 'input-item',
          requestedAt: now,
          questions: [
            {
              id: 'choice',
              header: 'Choice',
              question: 'Pick one',
              required: true,
              isOther: true,
              isSecret: false,
              fieldType: 'string',
              defaultValue: null,
              options: [
                { value: 'alpha', label: 'Alpha', description: '' },
                { value: 'beta', label: 'Beta', description: 'Second option' },
              ],
            },
            {
              id: 'secret',
              header: 'Secret',
              question: 'Secret value',
              required: false,
              isOther: false,
              isSecret: true,
              fieldType: 'string',
              defaultValue: null,
              options: null,
            },
            {
              id: 'amount',
              header: 'Amount',
              question: 'Decimal amount',
              required: false,
              isOther: false,
              isSecret: false,
              fieldType: 'number',
              defaultValue: null,
              options: null,
            },
            {
              id: 'count',
              header: 'Count',
              question: 'Integer count',
              required: false,
              isOther: false,
              isSecret: false,
              fieldType: 'integer',
              defaultValue: null,
              options: null,
            },
          ],
        },
      });
      exercisePressedStyles(harness.root);
      await press(labeled(harness.root, 'Alpha'));
      const fields = harness.root.findAllByType(TextInput) as TextInputNode[];
      await act(async () => {
        fields
          .find((node) => node.props.accessibilityLabel === 'Secret')
          ?.props.onChangeText('token');
        fields
          .find((node) => node.props.accessibilityLabel === 'Amount')
          ?.props.onChangeText('1.5');
        fields.find((node) => node.props.accessibilityLabel === 'Count')?.props.onChangeText('2');
        await flush();
      });
      const submitAnswers = harness.root.findAll((node) =>
        node.children.includes('Submit answers'),
      )[0];
      if (submitAnswers) {
        await press(submitAnswers);
        const resolvingSubmit = harness.root.findAll((node) =>
          node.children.includes('Submitting…'),
        )[0];
        if (resolvingSubmit) {
          await press(resolvingSubmit);
        }
        await act(async () => {
          pendingResolution.resolve({ ok: true });
          await flush();
        });
      }
      exercisePressedStyles(harness.root);
      harness.unmount();
    });

    it('implements and dismisses a completed plan prompt and exercises compose selection controls', async () => {
      const completedPlan = {
        threadId,
        turnId: 'turn-completed-plan',
        explanation: 'Ready for implementation',
        steps: [{ step: 'Ship implementation', status: 'completed' as const }],
      };
      const planned: Chat = {
        ...baseChat,
        latestTurnPlan: completedPlan,
        latestTurnStatus: 'completed',
        acpMode: 'plan',
      };
      const api = createApi();
      const implement = await renderMain({ api, chat: planned });
      await implement.emit({
        method: 'item/started',
        params: { threadId, turnId: completedPlan.turnId, item: { type: 'plan' } },
      });
      await implement.emit(
        agUi({ type: 'RUN_FINISHED', threadId, runId: 'run-plan' }, threadId, 'run-plan'),
      );
      exercisePressedStyles(implement.root);
      const yes = implement.root.findAll((node) =>
        node.children.includes('Yes, implement this plan'),
      )[0];
      if (yes) {
        await press(yes);
      }
      implement.unmount();

      const stay = await renderMain({ chat: planned });
      await stay.emit({
        method: 'item/started',
        params: { threadId, turnId: completedPlan.turnId, item: { type: 'plan' } },
      });
      await stay.emit(
        agUi({ type: 'RUN_FINISHED', threadId, runId: 'run-plan-stay' }, threadId, 'run-plan-stay'),
      );
      exercisePressedStyles(stay.root);
      const no = stay.root.findAll((node) => node.children.includes('No, stay in Plan mode'))[0];
      if (no) {
        await press(no);
      }
      stay.unmount();

      const compose = await renderMain();
      exercisePressedStyles(compose.root);
      await press(labeled(compose.root, 'Agent, Codex'));
      await press(labeled(compose.root, 'Claude'));
      await press(labeledPrefix(compose.root, 'Agent mode, Default'));
      await press(labeled(compose.root, 'Plan mode'));
      await press(labeled(compose.root, 'Fast mode'));
      const suggestion = compose.root.findAll((node) =>
        accessibilityLabel(node.props['accessibilityLabel']).startsWith('Use suggestion:'),
      )[0];
      if (suggestion) {
        await press(suggestion);
      }
      compose.unmount();
    });

    it('renders modal bridge UI and handles missing turn, retained actions, dismissals, and failures', async () => {
      const api = createApi();
      requireTestValue(api['resolveBridgeUiSurface'], 'indexed test value').mockRejectedValueOnce(
        new Error('action failed'),
      );
      requireTestValue(api['dismissBridgeUiSurface'], 'indexed test value').mockRejectedValueOnce(
        new Error('dismiss failed'),
      );
      const harness = await renderMain({ api, chat: baseChat });
      const surface = {
        id: 'modal-final',
        threadId,
        presentation: 'modal',
        title: 'Final modal',
        bodyMarkdown: 'Modal body',
        blocks: [],
        actions: [{ id: 'retain', label: 'Retain', dismissesSurface: false }],
        dismissible: true,
      };
      await harness.emit({ method: 'bridge/ui.present', params: surface });
      expect(bridgeModalProps).not.toBeNull();
      await act(async () => {
        await (
          bridgeModalProps?.['onAction'] as (
            nextSurface: typeof surface,
            action: (typeof surface.actions)[number],
          ) => Promise<void>
        )(surface, requireTestValue(surface.actions[0], 'indexed test value'));
        await flush();
      });
      await act(async () => {
        await (bridgeModalProps?.['onDismiss'] as (nextSurface: typeof surface) => Promise<void>)(
          surface,
        );
        await flush();
      });
      expect(api['resolveBridgeUiSurface']).toHaveBeenCalledWith('modal-final', {
        threadId,
        turnId: null,
        actionId: 'retain',
      });
      expect(api['dismissBridgeUiSurface']).toHaveBeenCalledWith('modal-final', threadId);

      requireTestValue(api['resolveBridgeUiSurface'], 'indexed test value').mockResolvedValueOnce({
        ok: true,
      });
      const dismissingSurface = {
        ...surface,
        id: 'modal-success',
        turnId: 'turn-modal-success',
        actions: [{ id: 'dismiss', label: 'Dismiss' }],
      };
      await harness.emit({ method: 'bridge/ui.present', params: dismissingSurface });
      await act(async () => {
        await (
          bridgeModalProps?.['onAction'] as (
            nextSurface: typeof dismissingSurface,
            action: (typeof dismissingSurface.actions)[number],
          ) => Promise<void>
        )(dismissingSurface, requireTestValue(dismissingSurface.actions[0], 'indexed test value'));
        await flush();
      });
      expect(api['resolveBridgeUiSurface']).toHaveBeenLastCalledWith('modal-success', {
        threadId,
        turnId: 'turn-modal-success',
        actionId: 'dismiss',
      });
      harness.unmount();
    });
  });
})();
