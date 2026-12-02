import React from 'react';
import { Menu } from '@expo/ui/swift-ui';
import { Provider, createStore } from 'jotai';
import { Dimensions, I18nManager, ScrollView, StyleSheet } from 'react-native';
import { SafeAreaProvider } from 'react-native-safe-area-context';
import renderer, { act, type ReactTestInstance, type ReactTestRenderer } from 'react-test-renderer';

import type { BridgeUiSurface, Chat } from '@bridge/types/types';
import { AppThemeProvider, createAppTheme } from '@shared/theme';
import { CircularToolbarButton } from '@shared/ui/CircularToolbarButton';
import { CLOSED_DUO_SAFE_AREA, CLOSED_DUO_TRAITS } from '@shared/testing/foldableLayout';
import { LAPTOP_RAIL_WIDTH, resolveReadableColumnInset } from '@shell/layout/windowLayout';
import { sidebarHiddenAtom } from '@shell/state/appState/settings';
import { createTestStore } from '@shell/state/testing';
import { windowTraitsAtom } from '@shell/state/layout/atoms';
import { requireTestValue } from '@shared/testing/requireTestValue';
import {
  getRenderedGlassViewProps,
  setMockGlassEffectAPIAvailable,
  setMockLiquidGlassAvailable,
} from '@shared/testing/glassEffectMock';
import { formatCompactTokenCount, MainScreenHeaderAndWorkflow } from './HeaderAndWorkflow';
import { computeTopCardsViewportBudget } from './TopCardsRow';
import { ChatSceneToolbar } from './chatToolbar';
import { resolveTranscriptHorizontalPadding } from '../transcript/viewChrome';
import { SESSION_META_CHIP_HEIGHT } from '../styles/sessionMetaChip';
import { composerHeightAtom, keyboardInsetAtom, keyboardVisibleAtom } from '../state/composer';
import type {
  MainScreenPanelCollapseCoordinatorContext,
  MainScreenPanelCollapseCoordinatorResult,
} from './panelCollapseCoordinator';

jest.mock('react-native-reanimated', () => jest.requireActual('@shared/testing/reanimatedMock'));
jest.mock('@expo/vector-icons', () => {
  const mockReact = jest.requireActual('react');
  return {
    Ionicons: ({ name, color }: { name: string; color: string }) =>
      mockReact.createElement('ionicon', { name, color }),
  };
});

jest.mock('expo-haptics', () => ({
  __esModule: true,
  NotificationFeedbackType: { Success: 'success', Warning: 'warning', Error: 'error' },
  ImpactFeedbackStyle: { Light: 'light', Medium: 'medium', Heavy: 'heavy' },
  selectionAsync: jest.fn().mockResolvedValue(undefined),
  impactAsync: jest.fn().mockResolvedValue(undefined),
  notificationAsync: jest.fn().mockResolvedValue(undefined),
}));

import * as Haptics from 'expo-haptics';

const mockHaptics = Haptics as unknown as { selectionAsync: jest.Mock };

type Context = MainScreenPanelCollapseCoordinatorContext & MainScreenPanelCollapseCoordinatorResult;

type QueryableInstance = Omit<ReactTestInstance, 'props' | 'children' | 'findAll'> & {
  type: unknown;
  props: Record<string, unknown>;
  children: Array<QueryableInstance | string>;
  findAll(predicate: (node: QueryableInstance) => boolean): QueryableInstance[];
};

const theme = createAppTheme('dark');
const safeAreaMetrics = {
  frame: { x: 0, y: 0, width: 390, height: 844 },
  insets: { top: 47, left: 0, right: 0, bottom: 34 },
};

const chat: Chat = {
  id: 'thread',
  title: 'Session',
  status: 'complete',
  createdAt: '2026-07-20T00:00:00.000Z',
  updatedAt: '2026-07-20T00:00:00.000Z',
  statusUpdatedAt: '2026-07-20T00:00:00.000Z',
  lastMessagePreview: 'latest',
  messages: [],
};

function baseContext(overrides: Partial<Context> = {}): Context {
  return {
    onOpenDrawer: jest.fn(),
    headerTitle: 'Session',
    activeAgent: null,
    selectedChat: chat,
    openTitleEditor: jest.fn(),
    handleOpenGit: jest.fn(),
    isOpeningChat: false,
    modelOptions: [{ id: 'model-a', label: 'Model A' }],
    openModelModal: jest.fn(),
    activeModelLabel: 'Model A',
    activeModelEffortOptions: [{ id: 'high', label: 'High' }],
    openEffortModal: jest.fn(),
    activeEffortLabel: 'High',
    openCollaborationModeMenu: jest.fn(),
    collaborationModeLabel: 'Default mode',
    collaborationModeOptions: [
      { key: 'default', title: 'Default mode', onPress: jest.fn() },
      { key: 'plan', title: 'Plan mode', onPress: jest.fn() },
    ],
    activeAgentSupports: null,
    showAgentThreadChip: true,
    openAgentThreadSelector: jest.fn().mockResolvedValue(undefined),
    agentThreadChipLabel: 'Agent threads, 2',
    supportsFastMode: true,
    fastModeEnabled: false,
    fastModeControlDisabled: false,
    toggleFastMode: jest.fn().mockResolvedValue(undefined),
    showTopCardsRow: false,
    workflowBridgeUiSurfaces: [],
    windowHeight: 800,
    handleBridgeUiAction: jest.fn(),
    dismissBridgeUiSurface: jest.fn(),
    workflowCardMode: null,
    selectedThreadPlan: null,
    planPanelCollapsed: false,
    toggleSelectedPlanPanel: jest.fn(),
    implementPlan: jest.fn().mockResolvedValue(undefined),
    stayInPlanMode: jest.fn(),
    ...overrides,
  } as unknown as Context;
}

function render(context: Context): ReactTestRenderer {
  let tree: ReactTestRenderer | undefined;
  act(() => {
    tree = renderer.create(
      <SafeAreaProvider initialMetrics={safeAreaMetrics}>
        <AppThemeProvider theme={theme}>
          <MainScreenHeaderAndWorkflow context={context} />
        </AppThemeProvider>
      </SafeAreaProvider>,
    );
  });
  if (!tree) {
    throw new Error('Component did not render');
  }
  return tree;
}

function queryRoot(tree: ReactTestRenderer): QueryableInstance {
  return tree.root as QueryableInstance;
}

function findPressableByLabelPrefix(root: QueryableInstance, prefix: string): QueryableInstance {
  const match = root.findAll(
    (node) =>
      typeof node.props['onPress'] === 'function' &&
      typeof node.props['accessibilityLabel'] === 'string' &&
      node.props['accessibilityLabel'].startsWith(prefix),
  )[0];
  if (!match) {
    throw new Error(`Missing pressable starting with: ${prefix}`);
  }
  return match;
}

function invokeProp(node: QueryableInstance, name: string, ...args: unknown[]): unknown {
  const callback = node.props[name];
  if (typeof callback !== 'function') {
    throw new Error(`Missing callback: ${name}`);
  }
  return callback(...args);
}

describe('MainScreenHeaderAndWorkflow in laptop pose', () => {
  const laptop = {
    horizontalSizeClass: 'regular' as const,
    verticalSizeClass: 'regular' as const,
    divisions: [{ x: 0, y: 455.5, width: 669, height: 40 }],
  };

  afterEach(() => {
    act(() => {
      Dimensions.set({
        window: { width: 750, height: 1334, scale: 2, fontScale: 1 },
        screen: { width: 750, height: 1334, scale: 2, fontScale: 1 },
      });
    });
  });

  it('stands the header buttons up on a trailing rail above the hinge and lays them back down flat', () => {
    act(() => {
      Dimensions.set({
        window: { width: 669, height: 951, scale: 3, fontScale: 1 },
        screen: { width: 466, height: 678, scale: 3, fontScale: 1 },
      });
    });
    const store = createStore();
    store.set(windowTraitsAtom, laptop);
    const context = baseContext();
    let tree!: ReactTestRenderer;
    act(() => {
      tree = renderer.create(
        <SafeAreaProvider
          initialMetrics={{
            frame: { x: 0, y: 0, width: 669, height: 951 },
            insets: { top: 82, left: 0, right: 0, bottom: 20 },
          }}
        >
          <Provider store={store}>
            <AppThemeProvider theme={theme}>
              <MainScreenHeaderAndWorkflow context={context} />
              <ChatSceneToolbar context={context} />
            </AppThemeProvider>
          </Provider>
        </SafeAreaProvider>,
      );
    });
    const root = queryRoot(tree);
    const container = (testID: string) =>
      root.findAll((node) => node.props['testID'] === testID && typeof node.type !== 'string')[0];
    const buttonsIn = (testID: string) =>
      container(testID)
        ?.findAll((node) => node.type === CircularToolbarButton)
        .map((button) => button.props['accessibilityLabel']) ?? [];
    const headerButtons = ['Open navigation drawer', 'Edit session title', 'Open Git', 'New chat'];

    expect(buttonsIn('chat-header-row')).toEqual([]);
    expect(buttonsIn('scene-vertical-toolbar')).toEqual(headerButtons);
    const rail = StyleSheet.flatten(container('scene-vertical-toolbar')?.props['style']) as {
      top: number;
      height: number;
    };
    expect(rail).toMatchObject({ top: 82, right: 0, width: LAPTOP_RAIL_WIDTH });
    expect(rail.top + rail.height).toBe(laptop.divisions[0]!.y);
    // The title and selectors keep clear of the rail instead of running under it.
    expect(StyleSheet.flatten(container('session-meta-row')?.props['style'])).toMatchObject({
      paddingRight: LAPTOP_RAIL_WIDTH,
    });

    act(() => store.set(windowTraitsAtom, { ...laptop, divisions: [] }));
    expect(container('scene-vertical-toolbar')).toBeUndefined();
    expect(buttonsIn('chat-header-row')).toEqual(headerButtons);
    expect(StyleSheet.flatten(container('session-meta-row')?.props['style'])).toMatchObject({
      paddingRight: 0,
    });
    act(() => tree.unmount());
  });

  it('moves new chat into rail overflow when the closed Duo keyboard crowds the rail', () => {
    act(() => {
      Dimensions.set({
        window: { width: 466, height: 678, scale: 3, fontScale: 1 },
        screen: { width: 466, height: 678, scale: 3, fontScale: 1 },
      });
    });
    const store = createStore();
    store.set(windowTraitsAtom, {
      horizontalSizeClass: 'compact',
      verticalSizeClass: 'regular',
      verticalBarEdge: 'trailing',
      divisions: [],
      occlusions: [{ x: 382, y: 0, width: 84, height: 174 }],
      statusBar: null,
    });
    store.set(keyboardVisibleAtom, true);
    const context = baseContext({
      shouldShowComposer: true,
      composerOverlayInset: 320,
      composerSafeAreaBottomInset: 20,
    });
    let tree!: ReactTestRenderer;
    act(() => {
      tree = renderer.create(
        <SafeAreaProvider
          initialMetrics={{
            frame: { x: 0, y: 0, width: 466, height: 678 },
            insets: { top: 0, left: 0, right: 84, bottom: 20 },
          }}
        >
          <Provider store={store}>
            <AppThemeProvider theme={theme}>
              <MainScreenHeaderAndWorkflow context={context} />
              <ChatSceneToolbar context={context} />
            </AppThemeProvider>
          </Provider>
        </SafeAreaProvider>,
      );
    });
    const root = queryRoot(tree);
    const buttonsIn = (testID: string) =>
      root
        .findAll((node) => node.props['testID'] === testID && typeof node.type !== 'string')[0]
        ?.findAll((node) => node.type === CircularToolbarButton || node.type === Menu)
        .map((button) => button.props['accessibilityLabel'] ?? button.props['label']);

    expect(buttonsIn('chat-header-row')).toEqual([]);
    expect(buttonsIn('scene-vertical-toolbar')).toEqual(['Open navigation drawer', 'More']);
    act(() => tree.unmount());
  });

  it('moves title and hamburger into the top safe-area band and model picker onto the action row in iPhone Duo open portrait', () => {
    act(() => {
      Dimensions.set({
        window: { width: 669, height: 951, scale: 3, fontScale: 1 },
        screen: { width: 669, height: 951, scale: 3, fontScale: 1 },
      });
    });
    const duoPortrait = {
      horizontalSizeClass: 'regular' as const,
      verticalSizeClass: 'regular' as const,
      verticalBarEdge: 'unspecified' as const,
      divisions: [],
      occlusions: [{ x: 525, y: 0, width: 144, height: 82 }],
      statusBar: { x: 0, y: 0, width: 669, height: 2 },
      topBarLayout: { x: 16, y: 24, width: 509, height: 48 },
    };
    const store = createStore();
    store.set(windowTraitsAtom, duoPortrait);
    const renderWithContext = (ctx: Context) => (
      <SafeAreaProvider
        initialMetrics={{
          frame: { x: 0, y: 0, width: 669, height: 951 },
          insets: { top: 82, left: 0, right: 0, bottom: 34 },
        }}
      >
        <Provider store={store}>
          <AppThemeProvider theme={theme}>
            <MainScreenHeaderAndWorkflow context={ctx} />
            <ChatSceneToolbar context={ctx} />
          </AppThemeProvider>
        </Provider>
      </SafeAreaProvider>
    );
    let tree!: ReactTestRenderer;
    act(() => {
      tree = renderer.create(renderWithContext(baseContext()));
    });
    const root = queryRoot(tree);
    const findNode = (testID: string) =>
      root.findAll((node) => node.props['testID'] === testID && typeof node.type !== 'string')[0];
    const buttonsIn = (testID: string) =>
      findNode(testID)
        ?.findAll((node) => node.type === CircularToolbarButton)
        .map((button) => button.props['accessibilityLabel']) ?? [];

    // Row 1 holds only the hamburger button and title, positioned beside the top-right occlusion,
    // and consumes the remaining 10pt top safe-area gap (24 + 48 + 10 = 82).
    expect(StyleSheet.flatten(findNode('chat-header-top-bar')?.props['style'])).toMatchObject({
      paddingTop: 24,
      paddingBottom: 10,
    });
    expect(StyleSheet.flatten(findNode('chat-header-row')?.props['style'])).toMatchObject({
      minHeight: 48,
      paddingLeft: 4,
      paddingRight: 144,
    });
    expect(buttonsIn('chat-header-row')).toEqual(['Open navigation drawer']);

    // Row 2 sits immediately below the 82pt top band with the model picker on the left and
    // chat header actions on the right.
    const secondaryRow = findNode('chat-header-secondary-row');
    expect(secondaryRow).toBeDefined();
    expect(StyleSheet.flatten(secondaryRow?.props['style'])).toMatchObject({
      flexDirection: 'row',
      alignItems: 'center',
      paddingLeft: 0,
      paddingRight: theme.spacing.xs,
    });
    const metaRowStyle = StyleSheet.flatten(findNode('session-meta-row')?.props['style']) as {
      flex?: number;
      marginTop?: number;
    };
    expect(metaRowStyle.flex).toBe(1);
    expect(metaRowStyle.marginTop).toBeUndefined();
    expect(findPressableByLabelPrefix(secondaryRow!, 'Model,')).toBeTruthy();
    expect(buttonsIn('chat-header-secondary-row')).toEqual([
      'Edit session title',
      'Open Git',
      'New chat',
    ]);

    // Compose screen (no chat yet): Row 2 keeps the model picker with compact bottom spacing.
    act(() => {
      tree.update(renderWithContext(baseContext({ selectedChat: null, readyAgents: [] })));
    });
    expect(buttonsIn('chat-header-secondary-row')).toEqual([]);
    expect(StyleSheet.flatten(findNode('chat-header-secondary-row')?.props['style'])).toMatchObject(
      {
        marginBottom: theme.spacing.xs,
      },
    );

    // Opening a chat without selectors or actions still keeps the full 82pt top safe-area band.
    act(() => {
      tree.update(
        renderWithContext(
          baseContext({ selectedChat: null, readyAgents: [], isOpeningChat: true }),
        ),
      );
    });
    expect(findNode('chat-header-secondary-row')).toBeUndefined();
    expect(StyleSheet.flatten(findNode('chat-header-top-bar')?.props['style'])).toMatchObject({
      paddingTop: 24,
      paddingBottom: 10,
    });

    // Laptop pose with the same top-right occlusion keeps title in Row 1 and selectors in Row 2
    // padded clear of the trailing laptop rail.
    act(() => {
      store.set(windowTraitsAtom, {
        ...duoPortrait,
        divisions: [{ x: 0, y: 455.5, width: 669, height: 40 }],
      });
      tree.update(renderWithContext(baseContext()));
    });
    expect(buttonsIn('chat-header-row')).toEqual([]);
    expect(StyleSheet.flatten(findNode('chat-header-top-bar')?.props['style'])).toMatchObject({
      paddingTop: 24,
      paddingBottom: 10,
      paddingRight: LAPTOP_RAIL_WIDTH,
    });
    expect(StyleSheet.flatten(findNode('chat-header-row')?.props['style'])).toMatchObject({
      paddingLeft: 16,
      paddingRight: 144 - LAPTOP_RAIL_WIDTH,
    });
    expect(StyleSheet.flatten(findNode('chat-header-secondary-row')?.props['style'])).toMatchObject(
      {
        paddingLeft: 0,
        paddingRight: LAPTOP_RAIL_WIDTH,
      },
    );
    expect(buttonsIn('scene-vertical-toolbar')).toEqual([
      'Open navigation drawer',
      'Edit session title',
      'Open Git',
      'New chat',
    ]);

    // Returning to a standard portrait phone restores the two-row SafeAreaView header.
    act(() => {
      Dimensions.set({
        window: { width: 390, height: 844, scale: 3, fontScale: 1 },
        screen: { width: 390, height: 844, scale: 3, fontScale: 1 },
      });
      store.set(windowTraitsAtom, {
        horizontalSizeClass: 'compact',
        verticalSizeClass: 'regular',
        verticalBarEdge: 'unspecified',
        divisions: [],
        occlusions: [],
        statusBar: { x: 0, y: 0, width: 390, height: 47 },
      });
    });
    expect(findNode('chat-header-secondary-row')).toBeUndefined();
    expect(buttonsIn('chat-header-row')).toEqual([
      'Open navigation drawer',
      'Edit session title',
      'Open Git',
      'New chat',
    ]);
    expect(StyleSheet.flatten(findNode('session-meta-row')?.props['style'])).toMatchObject({
      marginTop: -theme.spacing.sm,
    });

    act(() => tree.unmount());
  });

  it('preserves physical occlusion and laptop-rail clearance when RTL swaps horizontal padding', () => {
    const previousIsRTL = I18nManager.isRTL;
    const previousSwap = I18nManager.doLeftAndRightSwapInRTL;
    Object.defineProperty(I18nManager, 'isRTL', { configurable: true, value: true });
    Object.defineProperty(I18nManager, 'doLeftAndRightSwapInRTL', {
      configurable: true,
      value: true,
    });
    act(() => {
      Dimensions.set({
        window: { width: 669, height: 951, scale: 3, fontScale: 1 },
        screen: { width: 669, height: 951, scale: 3, fontScale: 1 },
      });
    });
    const duoPortrait = {
      horizontalSizeClass: 'regular' as const,
      verticalSizeClass: 'regular' as const,
      verticalBarEdge: 'unspecified' as const,
      divisions: [],
      occlusions: [{ x: 525, y: 0, width: 144, height: 82 }],
      statusBar: { x: 0, y: 0, width: 669, height: 2 },
      topBarLayout: { x: 16, y: 24, width: 509, height: 48 },
    };
    const store = createStore();
    store.set(windowTraitsAtom, duoPortrait);
    let tree!: ReactTestRenderer;
    try {
      const ctx = baseContext();
      act(() => {
        tree = renderer.create(
          <SafeAreaProvider
            initialMetrics={{
              frame: { x: 0, y: 0, width: 669, height: 951 },
              insets: { top: 82, left: 0, right: 0, bottom: 34 },
            }}
          >
            <Provider store={store}>
              <AppThemeProvider theme={theme}>
                <MainScreenHeaderAndWorkflow context={ctx} />
              </AppThemeProvider>
            </Provider>
          </SafeAreaProvider>,
        );
      });
      const root = queryRoot(tree);
      const findNode = (testID: string) =>
        root.findAll((node) => node.props['testID'] === testID && typeof node.type !== 'string')[0];

      // In RTL with left/right swap, `paddingLeft` applies to physical RIGHT (where the hamburger
      // and the 144pt top-right occlusion sit) and `paddingRight` applies to physical LEFT (16pt).
      expect(StyleSheet.flatten(findNode('chat-header-row')?.props['style'])).toMatchObject({
        paddingLeft: 144,
        paddingRight: 16,
      });
      // Row 2 puts actions at logical end (physical LEFT -> `paddingRight` under RTL swap).
      expect(
        StyleSheet.flatten(findNode('chat-header-secondary-row')?.props['style']),
      ).toMatchObject({
        paddingLeft: 0,
        paddingRight: theme.spacing.xs,
      });

      // Laptop pose: physical right 64pt rail maps to `paddingLeft: 64` in RTL, leaving 80pt on
      // Row 1 (`paddingLeft: 80`, total 144pt physical right) and 16pt physical left (`paddingRight`).
      act(() => {
        store.set(windowTraitsAtom, {
          ...duoPortrait,
          divisions: [{ x: 0, y: 455.5, width: 669, height: 40 }],
        });
      });
      expect(StyleSheet.flatten(findNode('chat-header-top-bar')?.props['style'])).toMatchObject({
        paddingLeft: LAPTOP_RAIL_WIDTH,
        paddingRight: 0,
      });
      expect(StyleSheet.flatten(findNode('chat-header-row')?.props['style'])).toMatchObject({
        paddingLeft: 144 - LAPTOP_RAIL_WIDTH,
        paddingRight: 16,
      });
      expect(
        StyleSheet.flatten(findNode('chat-header-secondary-row')?.props['style']),
      ).toMatchObject({
        paddingLeft: LAPTOP_RAIL_WIDTH,
        paddingRight: 0,
      });

      // When RTL disables left/right swapping, physical right stays on `paddingRight` and physical
      // left stays on `paddingLeft` in both open portrait and laptop pose.
      Object.defineProperty(I18nManager, 'doLeftAndRightSwapInRTL', {
        configurable: true,
        value: false,
      });
      act(() => {
        store.set(windowTraitsAtom, duoPortrait);
      });
      expect(StyleSheet.flatten(findNode('chat-header-row')?.props['style'])).toMatchObject({
        paddingLeft: 16,
        paddingRight: 144,
      });
      expect(
        StyleSheet.flatten(findNode('chat-header-secondary-row')?.props['style']),
      ).toMatchObject({
        paddingLeft: theme.spacing.xs,
        paddingRight: 0,
      });

      act(() => {
        store.set(windowTraitsAtom, {
          ...duoPortrait,
          divisions: [{ x: 0, y: 455.5, width: 669, height: 40 }],
        });
      });
      expect(StyleSheet.flatten(findNode('chat-header-top-bar')?.props['style'])).toMatchObject({
        paddingLeft: 0,
        paddingRight: LAPTOP_RAIL_WIDTH,
      });
      expect(StyleSheet.flatten(findNode('chat-header-row')?.props['style'])).toMatchObject({
        paddingLeft: 16,
        paddingRight: 144 - LAPTOP_RAIL_WIDTH,
      });
      expect(
        StyleSheet.flatten(findNode('chat-header-secondary-row')?.props['style']),
      ).toMatchObject({
        paddingLeft: 0,
        paddingRight: LAPTOP_RAIL_WIDTH,
      });
      act(() => tree.unmount());
    } finally {
      Object.defineProperty(I18nManager, 'isRTL', { configurable: true, value: previousIsRTL });
      Object.defineProperty(I18nManager, 'doLeftAndRightSwapInRTL', {
        configurable: true,
        value: previousSwap,
      });
    }
  });
});

describe('MainScreenHeaderAndWorkflow session meta chips', () => {
  beforeEach(() => {
    mockHaptics.selectionAsync.mockClear();
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  it('renders model, thinking, agent mode, agent thread, and fast controls at composer height', () => {
    const context = baseContext();
    const tree = render(context);
    const root = queryRoot(tree);

    for (const prefix of [
      'Model,',
      'Thinking level,',
      'Agent mode,',
      'Agent threads,',
      'Fast mode',
    ]) {
      const chip = findPressableByLabelPrefix(root, prefix);
      const hitSlop = chip.props['hitSlop'] as
        { top: number; bottom: number; left: number; right: number } | undefined;
      expect(hitSlop).toBeDefined();
      const chipStyle = chip.props['style'] as (state: { pressed: boolean }) => unknown;
      expect(StyleSheet.flatten(chipStyle({ pressed: false }) as never)).toMatchObject({
        minHeight: SESSION_META_CHIP_HEIGHT,
      });
      // The chip box is shorter than a touch target, so the vertical slop makes up the difference
      // while staying capped so it cannot swallow the header buttons above.
      const expectedVerticalSlop = Math.min(8, (44 - SESSION_META_CHIP_HEIGHT) / 2);
      expect(hitSlop!.top).toBe(expectedVerticalSlop);
      expect(hitSlop!.bottom).toBe(expectedVerticalSlop);
      expect(SESSION_META_CHIP_HEIGHT + hitSlop!.top + hitSlop!.bottom).toBeGreaterThanOrEqual(44);
    }
    act(() => tree.unmount());
  });

  it('fires a selection haptic and opens the model modal when the model chip is pressed', () => {
    const context = baseContext();
    const tree = render(context);
    const root = queryRoot(tree);

    invokeProp(findPressableByLabelPrefix(root, 'Model,'), 'onPress');

    expect(mockHaptics.selectionAsync).toHaveBeenCalledTimes(1);
    expect(context.openModelModal).toHaveBeenCalledTimes(1);
    act(() => tree.unmount());
  });

  it('keeps every session control on the chip row before a chat exists', () => {
    // The compose screen used to stack these as full-width rows in its own body. They now live on
    // the one chip row, so the row has to render without a selected chat.
    const context = baseContext({
      selectedChat: null,
      headerTitle: 'New chat',
      readyAgents: [
        { id: 'codex', label: 'Codex' },
        { id: 'claude', label: 'Claude' },
      ],
      activeAgentLabel: 'Codex',
      openAgentModal: jest.fn(),
    } as unknown as Partial<Context>);
    const tree = render(context);
    const root = queryRoot(tree);

    expect(
      root.findAll((node) => node.props['testID'] === 'session-meta-row').length,
    ).toBeGreaterThan(0);
    for (const prefix of ['Agent,', 'Model,', 'Thinking level,', 'Agent mode,', 'Fast mode']) {
      expect(() => findPressableByLabelPrefix(root, prefix)).not.toThrow();
    }

    invokeProp(findPressableByLabelPrefix(root, 'Agent,'), 'onPress');
    expect(context.openAgentModal).toHaveBeenCalledTimes(1);
    act(() => tree.unmount());
  });

  it('drops the agent chip once a chat is bound to the agent that created it', () => {
    const context = baseContext({
      readyAgents: [
        { id: 'codex', label: 'Codex' },
        { id: 'claude', label: 'Claude' },
      ],
      activeAgentLabel: 'Codex',
      openAgentModal: jest.fn(),
    } as unknown as Partial<Context>);
    const tree = render(context);
    const root = queryRoot(tree);

    expect(() => findPressableByLabelPrefix(root, 'Agent,')).toThrow();
    // The agent-thread chip also starts with "Agent", so the row itself must still be there.
    expect(
      root.findAll((node) => node.props['testID'] === 'session-meta-row').length,
    ).toBeGreaterThan(0);
    act(() => tree.unmount());
  });

  it('offers no agent chip when only one agent is ready to run', () => {
    const context = baseContext({
      selectedChat: null,
      readyAgents: [{ id: 'codex', label: 'Codex' }],
      activeAgentLabel: 'Codex',
      openAgentModal: jest.fn(),
    } as unknown as Partial<Context>);
    const tree = render(context);
    const root = queryRoot(tree);

    expect(() => findPressableByLabelPrefix(root, 'Agent,')).toThrow();
    act(() => tree.unmount());
  });

  it('leaves the opening placeholder without a chip row to configure', () => {
    const context = baseContext({ selectedChat: null, isOpeningChat: true });
    const tree = render(context);
    const root = queryRoot(tree);

    expect(root.findAll((node) => node.props['testID'] === 'session-meta-row')).toHaveLength(0);
    act(() => tree.unmount());
  });

  it('fires a selection haptic and opens the agent mode menu when the mode chip is pressed', () => {
    const context = baseContext();
    const tree = render(context);
    const root = queryRoot(tree);

    invokeProp(findPressableByLabelPrefix(root, 'Agent mode,'), 'onPress');

    expect(mockHaptics.selectionAsync).toHaveBeenCalledTimes(1);
    expect(context.openCollaborationModeMenu).toHaveBeenCalledTimes(1);
    act(() => tree.unmount());
  });

  it('hides the agent mode chip when the agent offers only one mode', () => {
    const tree = render(
      baseContext({
        collaborationModeOptions: [{ key: 'default', title: 'Default mode', onPress: jest.fn() }],
        activeAgentSupports: {
          reviewStart: false,
          goalSlash: false,
          planMode: false,
          agentList: false,
          turnSteer: false,
          threadFork: false,
          threadDelete: true,
          commandOutputDelta: false,
          fastMode: false,
          browserPreview: false,
          genericUiSurface: false,
        },
      }),
    );
    const root = queryRoot(tree);

    expect(
      root.findAll(
        (node) =>
          typeof node.props['accessibilityLabel'] === 'string' &&
          node.props['accessibilityLabel'].startsWith('Agent mode,'),
      ),
    ).toHaveLength(0);
    expect(findPressableByLabelPrefix(root, 'Model,')).toBeTruthy();
    act(() => tree.unmount());
  });

  it('fires a selection haptic and toggles fast mode when the fast chip is pressed', () => {
    const context = baseContext();
    const tree = render(context);
    const root = queryRoot(tree);

    invokeProp(findPressableByLabelPrefix(root, 'Fast mode'), 'onPress');

    expect(mockHaptics.selectionAsync).toHaveBeenCalledTimes(1);
    expect(context.toggleFastMode).toHaveBeenCalledTimes(1);
    act(() => tree.unmount());
  });

  it('uses primary text color for the top session selector controls', () => {
    const context = baseContext({ fastModeEnabled: true });
    const tree = render(context);
    const root = queryRoot(tree);
    const fastChip = findPressableByLabelPrefix(root, 'Fast mode');
    const fastText = fastChip.findAll((node) => node.children.includes('Fast'))[0];
    const fastIcon = fastChip.findAll((node) => node.type === 'ionicon')[0];

    expect(StyleSheet.flatten(fastText?.props['style'] as never)).toMatchObject({
      color: theme.colors.textPrimary,
    });
    expect(fastIcon?.props['color']).toBe(theme.colors.textPrimary);
    act(() => tree.unmount());
  });
});

describe('MainScreenHeaderAndWorkflow top workflow cards', () => {
  afterEach(() => {
    act(() => {
      Dimensions.set({
        window: { width: 750, height: 1334, scale: 2, fontScale: 1 },
        screen: { width: 750, height: 1334, scale: 2, fontScale: 1 },
      });
    });
  });

  function workflowSurface(id: string, title: string): BridgeUiSurface {
    return {
      id,
      threadId: 'thread',
      turnId: null,
      kind: 'goal',
      presentation: 'workflowCard',
      tone: 'neutral',
      title,
      subtitle: 'Details',
      bodyMarkdown: null,
      blocks: [
        {
          type: 'keyValue',
          items: [
            { label: 'Status', value: 'Ended' },
            {
              label: 'Objective',
              value:
                'Long workflow objective text that would fill the viewport if stacked without a height cap.',
            },
          ],
        },
      ],
      actions: [],
      dismissible: true,
    };
  }

  it('clears the closed iPhone Duo side rail, aligns with messages, and caps height for page scrolling', () => {
    act(() => {
      Dimensions.set({
        window: { width: 466, height: 678, scale: 3, fontScale: 1 },
        screen: { width: 466, height: 678, scale: 3, fontScale: 1 },
      });
    });
    const store = createStore();
    store.set(windowTraitsAtom, CLOSED_DUO_TRAITS);
    store.set(composerHeightAtom, 84);
    const surfaces = [
      workflowSurface('wf-1', 'First card'),
      workflowSurface('wf-2', 'Second card'),
      workflowSurface('wf-3', 'Third card'),
    ];
    const context = baseContext({
      showTopCardsRow: true,
      workflowBridgeUiSurfaces: surfaces,
      windowHeight: 678,
    });
    let tree!: ReactTestRenderer;
    act(() => {
      tree = renderer.create(
        <SafeAreaProvider initialMetrics={CLOSED_DUO_SAFE_AREA}>
          <Provider store={store}>
            <AppThemeProvider theme={theme}>
              <MainScreenHeaderAndWorkflow context={context} />
            </AppThemeProvider>
          </Provider>
        </SafeAreaProvider>,
      );
    });
    const root = queryRoot(tree);
    const glass = root.findAll(
      (node) =>
        node.props['testID'] === 'chat-top-chrome-glass-surface' &&
        typeof node.props['onLayout'] === 'function',
    )[0];
    act(() => {
      (glass!.props['onLayout'] as (event: unknown) => void)({
        nativeEvent: { layout: { height: 105 } },
      });
    });

    const container = root.findAll(
      (node) =>
        node.props['testID'] === 'chat-top-cards-container' && typeof node.type !== 'string',
    )[0];
    expect(StyleSheet.flatten(container?.props['style'] as never)).toMatchObject({
      paddingLeft: 0,
      paddingRight: 84,
    });

    const scroll = root.findAll(
      (node) => node.props['testID'] === 'chat-top-cards' && node.type === ScrollView,
    )[0];
    expect(scroll).toBeDefined();
    const scrollStyle = StyleSheet.flatten(scroll?.props['style'] as never) as {
      maxHeight?: number;
      flexGrow?: number;
    };
    const contentStyle = StyleSheet.flatten(scroll?.props['contentContainerStyle'] as never) as {
      paddingHorizontal?: number;
    };
    expect(contentStyle.paddingHorizontal).toBe(theme.spacing.lg);
    expect(scrollStyle.flexGrow).toBe(0);
    // 678 - 105 header - (84 + 8) composer = 481 reading space; 45% leaves > 50% for the transcript.
    expect(scrollStyle.maxHeight).toBe(Math.floor(481 * 0.45));
    expect(481 - (scrollStyle.maxHeight ?? 0)).toBeGreaterThan(240);

    // Earlier stacked cards start collapsed, newest starts expanded, with no competing nested scroll views.
    const toggles = root.findAll(
      (node) =>
        typeof node.props['onPress'] === 'function' &&
        (node.props['accessibilityLabel'] === 'Expand surface' ||
          node.props['accessibilityLabel'] === 'Collapse surface'),
    );
    expect(toggles.map((toggle) => toggle.props['accessibilityLabel'])).toEqual([
      'Expand surface',
      'Expand surface',
      'Collapse surface',
    ]);
    const nestedScrollViews = scroll!.findAll((node) => node.type === ScrollView);
    expect(nestedScrollViews).toHaveLength(1);
    act(() => tree.unmount());
  });

  it('clears the laptop-pose rail and shrinks the top-card budget when the keyboard is open', () => {
    act(() => {
      Dimensions.set({
        window: { width: 669, height: 951, scale: 3, fontScale: 1 },
        screen: { width: 669, height: 951, scale: 3, fontScale: 1 },
      });
    });
    const store = createStore();
    store.set(windowTraitsAtom, {
      horizontalSizeClass: 'regular',
      verticalSizeClass: 'regular',
      divisions: [{ x: 0, y: 455.5, width: 669, height: 40 }],
    });
    store.set(composerHeightAtom, 84);
    store.set(keyboardVisibleAtom, true);
    store.set(keyboardInsetAtom, 492);
    const context = baseContext({
      showTopCardsRow: true,
      workflowBridgeUiSurfaces: [workflowSurface('wf-laptop', 'Laptop card')],
      windowHeight: 951,
    });
    let tree!: ReactTestRenderer;
    act(() => {
      tree = renderer.create(
        <SafeAreaProvider
          initialMetrics={{
            frame: { x: 0, y: 0, width: 669, height: 951 },
            insets: { top: 82, left: 0, right: 0, bottom: 20 },
          }}
        >
          <Provider store={store}>
            <AppThemeProvider theme={theme}>
              <MainScreenHeaderAndWorkflow context={context} />
            </AppThemeProvider>
          </Provider>
        </SafeAreaProvider>,
      );
    });
    const root = queryRoot(tree);
    const container = root.findAll(
      (node) =>
        node.props['testID'] === 'chat-top-cards-container' && typeof node.type !== 'string',
    )[0];
    expect(StyleSheet.flatten(container?.props['style'] as never)).toMatchObject({
      paddingLeft: 0,
      paddingRight: LAPTOP_RAIL_WIDTH,
    });
    const scroll = root.findAll(
      (node) => node.props['testID'] === 'chat-top-cards' && node.type === ScrollView,
    )[0];
    const maxHeight = (
      StyleSheet.flatten(scroll?.props['style'] as never) as { maxHeight?: number }
    ).maxHeight;
    // 951 - 112 default header - (84 + 492 + 8) composer/keyboard = 255 reading space.
    expect(maxHeight).toBe(Math.floor(255 * 0.45));
    act(() => tree.unmount());
  });

  it('aligns top workflow cards with the readable message column on wide windows with a side rail', () => {
    act(() => {
      Dimensions.set({
        window: { width: 951, height: 669, scale: 3, fontScale: 1 },
        screen: { width: 951, height: 669, scale: 3, fontScale: 1 },
      });
    });
    const store = createTestStore();
    store.set(sidebarHiddenAtom, true);
    const context = baseContext({
      showTopCardsRow: true,
      workflowBridgeUiSurfaces: [workflowSurface('wf-wide', 'Wide card')],
      windowHeight: 669,
    });
    let tree!: ReactTestRenderer;
    act(() => {
      tree = renderer.create(
        <SafeAreaProvider
          initialMetrics={{
            frame: { x: 0, y: 0, width: 951, height: 669 },
            insets: { top: 0, left: 0, right: 84, bottom: 20 },
          }}
        >
          <Provider store={store}>
            <AppThemeProvider theme={theme}>
              <MainScreenHeaderAndWorkflow context={context} />
            </AppThemeProvider>
          </Provider>
        </SafeAreaProvider>,
      );
    });
    const root = queryRoot(tree);
    const container = root.findAll(
      (node) =>
        node.props['testID'] === 'chat-top-cards-container' && typeof node.type !== 'string',
    )[0];
    const scroll = root.findAll(
      (node) => node.props['testID'] === 'chat-top-cards' && node.type === ScrollView,
    )[0];
    const readable = resolveReadableColumnInset(951 - 84);
    const expectedMessageInset = resolveTranscriptHorizontalPadding(
      theme.spacing.lg,
      readable,
      true,
    );

    expect(StyleSheet.flatten(container?.props['style'] as never)).toMatchObject({
      paddingLeft: 0,
      paddingRight: 84,
    });
    expect(StyleSheet.flatten(scroll?.props['contentContainerStyle'] as never)).toMatchObject({
      paddingHorizontal: expectedMessageInset,
    });
    act(() => tree.unmount());
  });

  it('computes viewport budgets that disable inner card scrolling when multiple cards stack', () => {
    const single = computeTopCardsViewportBudget({
      windowHeight: 844,
      headerChromeHeight: 112,
      bottomReservedHeight: 92,
      workflowCardMode: 'plan',
      cardCount: 1,
    });
    expect(single.topCardsMaxHeight).toBe(Math.floor(640 * 0.45));
    expect(single.bridgeSurfaceScrollMaxHeight).toBe(single.topCardsMaxHeight - 84);
    expect(single.workflowCardScrollMaxHeight).toBe(single.topCardsMaxHeight - 84);

    const multi = computeTopCardsViewportBudget({
      windowHeight: 844,
      headerChromeHeight: 112,
      bottomReservedHeight: 92,
      workflowCardMode: 'plan',
      cardCount: 3,
    });
    expect(multi.topCardsMaxHeight).toBe(single.topCardsMaxHeight);
    expect(multi.bridgeSurfaceScrollMaxHeight).toBeNull();
    expect(multi.workflowCardScrollMaxHeight).toBeNull();
  });

  it('renders the header and flat selectors on one full-width glass plane', () => {
    setMockLiquidGlassAvailable(true);
    setMockGlassEffectAPIAvailable(true);

    const tree = render(baseContext());
    const glassProps = getRenderedGlassViewProps().find(
      (props) => props.testID === 'chat-top-chrome-glass-surface',
    );

    expect(glassProps?.glassEffectStyle).toBe(theme.glass.chrome.glassEffectStyle);
    expect(glassProps?.tintColor).toBe(theme.glass.chrome.tintColor);
    expect(StyleSheet.flatten(glassProps?.style)).not.toHaveProperty('borderRadius');

    const root = queryRoot(tree);
    expect(
      root.findAll((node) => node.props['testID'] === 'session-meta-glass-surface'),
    ).toHaveLength(0);
    const selectorScrollView = root.findAll(
      (node) => node.props['testID'] === 'session-meta-selectors',
    )[0];
    expect(
      StyleSheet.flatten(
        requireTestValue(selectorScrollView, 'selector scroll view').props[
          'contentContainerStyle'
        ] as never,
      ),
    ).toMatchObject({ minHeight: SESSION_META_CHIP_HEIGHT });

    const modelChip = findPressableByLabelPrefix(root, 'Model,');
    const modelChipStyle = modelChip.props['style'] as (state: { pressed: boolean }) => unknown;
    const flatModelChipStyle = StyleSheet.flatten(modelChipStyle({ pressed: false }) as never);
    expect(flatModelChipStyle).toMatchObject({ minHeight: SESSION_META_CHIP_HEIGHT });
    expect(flatModelChipStyle).not.toHaveProperty('backgroundColor');
    expect(flatModelChipStyle).not.toHaveProperty('borderRadius');
    expect(flatModelChipStyle).not.toHaveProperty('borderWidth');
    expect(root.findAll((node) => node.props['testID'] === 'session-meta-divider')).toHaveLength(0);
    act(() => tree.unmount());
  });

  it('tightens the gap above the selectors without cutting the space below them', () => {
    const tree = render(baseContext());
    const root = queryRoot(tree);

    const metaRow = root.findAll((node) => node.props['testID'] === 'session-meta-row')[0];
    const metaRowStyle = StyleSheet.flatten(
      requireTestValue(metaRow, 'session meta row').props['style'] as never,
    ) as { marginTop?: number; marginBottom?: number; paddingBottom?: number };

    // The 48pt circular buttons leave dead space under the title. The selector row reclaims it by
    // overlapping upward, which must not come out of its own bottom breathing room.
    expect(metaRowStyle.marginTop).toBeLessThan(0);
    expect(metaRowStyle.marginBottom ?? 0).toBeGreaterThan(0);

    const headerRow = root.findAll((node) => node.props['testID'] === 'chat-header-row')[0];

    // The header has to stay above the overlapping selector row so the leading button keeps its
    // full touch target.
    const headerStyle = StyleSheet.flatten(
      requireTestValue(headerRow, 'header row').props['style'] as never,
    ) as {
      zIndex?: number;
      minHeight?: number;
    };
    expect(headerStyle.minHeight).toBe(48);
    expect(headerStyle.zIndex).toBeGreaterThan(0);
    act(() => tree.unmount());
  });

  it('does not render session meta chips while a chat is opening', () => {
    const context = baseContext({ isOpeningChat: true });
    const tree = render(context);
    const root = queryRoot(tree);

    expect(
      root.findAll(
        (node) =>
          typeof node.props['accessibilityLabel'] === 'string' &&
          node.props['accessibilityLabel'].startsWith('Model,'),
      ),
    ).toHaveLength(0);
    act(() => tree.unmount());
  });

  it('keeps token usage unavailable when the connected agent has not reported totals', () => {
    const tree = render(baseContext());
    const root = queryRoot(tree);

    expect(
      root.findAll(
        (node) => node.props['accessibilityLabel'] === 'Token usage, 507,800 tokens this session',
      ),
    ).toHaveLength(0);
    expect(
      root.findAll((node) => node.props['accessibilityLabel'] === 'Session tokens'),
    ).toHaveLength(0);
    act(() => tree.unmount());
  });

  it('renders the token chip and opens a ledger that omits unreported categories', () => {
    const tokenTotals = {
      turns: 14,
      inputTokens: 48200,
      outputTokens: 12400,
      reasoningTokens: null,
      cachedReadTokens: 386000,
      cachedWriteTokens: null,
      totalTokens: 507800,
    };
    const tree = render(
      baseContext({
        selectedChat: {
          ...chat,
          tokenTotals,
          acpUsage: { used: null, size: null, cost: '$4.20' },
        },
      }),
    );
    const root = queryRoot(tree);
    const chip = findPressableByLabelPrefix(root, 'Token usage,');

    expect(chip.props['accessibilityLabel']).toBe('Token usage, 507,800 tokens this session');
    expect(chip.findAll((node) => node.children.includes('508k tk'))).toHaveLength(1);
    act(() => {
      invokeProp(chip, 'onPress');
    });

    expect(root.findAll((node) => node.children.includes('Session tokens'))).toHaveLength(1);
    expect(
      root.findAll((node) => node.children.includes('Prompt, context and cache traffic')),
    ).toHaveLength(1);
    expect(
      root.findAll((node) => node.children.includes('Everything the model generated')),
    ).toHaveLength(1);
    expect(
      root
        .findAll((node) => node.props['testID'] === 'token-sent-subtotal')[0]
        ?.findAll((node) => node.children.includes('434,200')),
    ).toHaveLength(1);
    expect(
      root
        .findAll((node) => node.props['testID'] === 'token-received-subtotal')[0]
        ?.findAll((node) => node.children.includes('12,400')),
    ).toHaveLength(1);
    expect(root.findAll((node) => node.children.includes('Cache read'))).toHaveLength(1);
    expect(root.findAll((node) => node.children.includes('Cache write'))).toHaveLength(0);
    expect(root.findAll((node) => node.children.includes('Reasoning'))).toHaveLength(0);
    expect(root.findAll((node) => node.children.includes('Session cost '))).toHaveLength(1);
    act(() => tree.unmount());
  });
});

describe('formatCompactTokenCount', () => {
  it.each([
    [0, '0 tk'],
    [940, '940 tk'],
    [999, '999 tk'],
    [1_000, '1k tk'],
    [8_200, '8.2k tk'],
    [9_400, '9.4k tk'],
    [99_999, '100k tk'],
    [100_000, '100k tk'],
    [507_800, '508k tk'],
    [1_200_000, '1.2m tk'],
    [5_400_000, '5.4m tk'],
    [12_000_000, '12m tk'],
    [125_000_000, '125m tk'],
  ])('formats %i as %s', (value, expected) => {
    expect(formatCompactTokenCount(value)).toBe(expected);
  });
});
