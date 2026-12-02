import { requireTestValue } from '@shared/testing/requireTestValue';
import React from 'react';
import { Dimensions, Platform, StyleSheet, type StyleProp, type ViewStyle } from 'react-native';
import { SafeAreaInsetsContext } from 'react-native-safe-area-context';
import renderer, { act, type ReactTestInstance, type ReactTestRenderer } from 'react-test-renderer';
import { ReduceMotion } from 'react-native-reanimated';

import { AppThemeProvider, createAppTheme } from '@shared/theme';
import { CLOSED_DUO_TRAITS } from '@shared/testing/foldableLayout';
import { READABLE_COLUMN_WIDTH, type WindowTraits } from '@shell/layout/windowLayout';
import { sidebarHiddenAtom } from '@shell/state/appState/settings';
import { windowTraitsAtom } from '@shell/state/layout/atoms';
import { createTestStore, withAppStore } from '@shell/state/testing';
import { createDefaultAppStateData } from '@shell/state/appState';
import { localProfileAvailableAtom } from '@shell/state/bridge/atoms';
import { LOCAL_PROFILE_ID } from '@shell/state/localProfile';
import type { BridgeUiSurface } from '@bridge/types/types';
import type { AppStore } from '@shell/state/types';
import { keyboardVisibleAtom } from '../state/composer';
import { useMainScreenStyles } from '../styles/useStyles';
import { COMPOSER_ACTION_SIZE, resolveComposerActionReach } from './inputLayout';
import { useMainScreenComposerRenderer } from './renderer';
import type { MainScreenComposerRendererContext } from './renderer';
import { ComposerPasteView, type ComposerPasteViewProps } from './ComposerPasteView';

jest.mock('expo-router', () => jest.requireActual('@shared/testing/expoRouterMock'));

jest.mock('react-native-reanimated', () => jest.requireActual('@shared/testing/reanimatedMock'));
jest.mock('@expo/vector-icons', () => ({ Ionicons: () => null }));
jest.mock('react-native-markdown-display', () => 'Markdown');
jest.mock('expo-haptics', () => ({
  __esModule: true,
  NotificationFeedbackType: { Success: 'success', Warning: 'warning', Error: 'error' },
  ImpactFeedbackStyle: { Light: 'light', Medium: 'medium', Heavy: 'heavy' },
  selectionAsync: jest.fn().mockResolvedValue(undefined),
  impactAsync: jest.fn().mockResolvedValue(undefined),
  notificationAsync: jest.fn().mockResolvedValue(undefined),
}));

type QueryableInstance = Omit<ReactTestInstance, 'props' | 'children' | 'findAll'> & {
  type: unknown;
  props: Record<string, unknown>;
  children: Array<QueryableInstance | string>;
  findAll(predicate: (node: QueryableInstance) => boolean): QueryableInstance[];
};

const theme = createAppTheme('dark');

function baseContext(
  overrides: Partial<MainScreenComposerRendererContext> = {},
): Omit<MainScreenComposerRendererContext, 'styles' | 'theme'> {
  return {
    activeAgentLabel: 'Codex',
    attachmentControlsDisabled: false,
    attachmentController: {
      pasteScopeKey: 'test-scope',
      openPathModal: jest.fn(),
      pasteImage: jest.fn(),
      setPasteBusy: jest.fn(),
      pasteError: jest.fn(),
    },
    draftController: { snapshot: () => ({ scopeKey: 'test-scope' }) },
    bannerBridgeUiSurfaces: [],
    callBridgeUiSurfaces: [],
    supersededCallBridgeUiSurfaces: [],
    canCancelQueuedMessage: false,
    canEditQueuedMessage: false,
    canSteerQueuedMessage: false,
    composerAttachments: [],
    composerOverlayInset: 0,
    composerSafeAreaBottomInset: 0,
    dismissBridgeUiSurface: jest.fn(),
    displayedActivity: { tone: 'idle', title: '' },
    draft: '',
    editingQueuedMessage: false,
    handleBridgeUiAction: jest.fn(),
    handleCancelQueuedMessage: jest.fn(),
    handleCancelQueuedMessageEdit: jest.fn(),
    handleComposerFocus: jest.fn(),
    handleEditQueuedMessage: jest.fn(),
    handleResolveApproval: jest.fn(),
    handleSteerQueuedMessage: jest.fn(),
    handleStopTurn: jest.fn(),
    handleSubmit: jest.fn().mockResolvedValue(undefined),
    isLoading: false,
    isTurnLikelyRunning: false,
    isTurnLoading: false,
    oldestQueuedMessage: null,
    oldestQueuedMessageIsPendingSteer: false,
    onOpenBridgeRecoveryGuide: jest.fn(),
    openAttachmentMenu: jest.fn(),
    queuedMessageSteerDisabledReason: null,
    remainingQueuedMessagesCount: 0,
    removeComposerAttachment: jest.fn(),
    selectedChat: null,
    selectedScheduledPrompts: [],
    selectedThreadRuntimeSnapshot: null,
    setDraft: jest.fn(),
    showBridgeRecoveryBanner: false,
    showTranscriptActivity: false,
    showQueuedMessageDock: false,
    showSlashSuggestions: false,
    showingOptimisticQueuedMessage: false,
    slashSuggestions: [],
    slashSuggestionsMaxHeight: 200,
    visibleError: null,
    ...overrides,
  } as unknown as Omit<MainScreenComposerRendererContext, 'styles' | 'theme'>;
}

function Harness({
  context,
  overlay = false,
  resultRef,
}: {
  context: Omit<MainScreenComposerRendererContext, 'styles' | 'theme'>;
  overlay?: boolean;
  resultRef: { current: ReturnType<typeof useMainScreenComposerRenderer> | null };
}) {
  const { theme: resolvedTheme, styles } = useMainScreenStyles();
  const fullContext = {
    ...context,
    theme: resolvedTheme,
    styles,
  } as unknown as MainScreenComposerRendererContext;
  resultRef.current = useMainScreenComposerRenderer(fullContext);
  return resultRef.current.renderComposer(overlay);
}

function render(
  context: Omit<MainScreenComposerRendererContext, 'styles' | 'theme'>,
  overlay = false,
  store: AppStore = createTestStore(),
  insets = { top: 0, right: 0, bottom: 0, left: 0 },
): ReactTestRenderer {
  const resultRef: { current: ReturnType<typeof useMainScreenComposerRenderer> | null } = {
    current: null,
  };
  let tree: ReactTestRenderer | undefined;
  act(() => {
    tree = renderer.create(
      withAppStore(
        store,
        <SafeAreaInsetsContext.Provider value={insets}>
          <AppThemeProvider theme={theme}>
            <Harness context={context} overlay={overlay} resultRef={resultRef} />
          </AppThemeProvider>
        </SafeAreaInsetsContext.Provider>,
      ),
    );
  });
  if (!tree) {
    throw new Error('Component did not render');
  }
  return tree;
}

function root(tree: ReactTestRenderer): QueryableInstance {
  return tree.root as QueryableInstance;
}

function composerStyle(tree: ReactTestRenderer) {
  const composer = root(tree).findAll((node) => {
    const style = StyleSheet.flatten(node.props['style'] as StyleProp<ViewStyle>);
    return typeof style?.marginLeft === 'number' && typeof style.marginRight === 'number';
  })[0];
  return StyleSheet.flatten(composer?.props['style'] as StyleProp<ViewStyle>);
}

describe('mainScreenComposerRenderer suggestion surfaces', () => {
  afterEach(() => {
    act(() => {
      Dimensions.set({
        window: { width: 750, height: 1334, scale: 2, fontScale: 1 },
        screen: { width: 750, height: 1334, scale: 2, fontScale: 1 },
      });
    });
  });

  it.each([
    { width: 951, height: 669, left: 0, right: 84, marginLeft: 123.5, marginRight: 39.5 },
    { width: 951, height: 669, left: 84, right: 0, marginLeft: 39.5, marginRight: 123.5 },
    { width: 951, height: 669, left: 20, right: 84, marginLeft: 103.5, marginRight: 39.5 },
    { width: 466, height: 678, left: 0, right: 84, marginLeft: 0, marginRight: 0 },
  ])('centers the wide composer without shrinking narrow layouts: %p', (layout) => {
    act(() => {
      Dimensions.set({
        window: { width: layout.width, height: layout.height, scale: 3, fontScale: 1 },
        screen: { width: layout.width, height: layout.height, scale: 3, fontScale: 1 },
      });
    });
    const store = createTestStore();
    store.set(sidebarHiddenAtom, true);
    for (const overlay of [true, false]) {
      const tree = render(baseContext(), overlay, store, {
        top: 0,
        bottom: 34,
        left: layout.left,
        right: layout.right,
      });
      expect(composerStyle(tree)).toMatchObject({
        marginLeft: layout.marginLeft,
        marginRight: layout.marginRight,
      });
      act(() => tree.unmount());
    }
  });

  it('keeps the composer in the readable column and off a fold on wide windows', () => {
    act(() => {
      Dimensions.set({
        window: { width: 951, height: 669, scale: 3, fontScale: 1 },
        screen: { width: 951, height: 669, scale: 3, fontScale: 1 },
      });
    });
    const store = createTestStore();
    // A hidden sidebar gives the chat the whole 951pt window.
    store.set(sidebarHiddenAtom, true);
    const flat = render(baseContext(), true, store);
    expect(composerStyle(flat)).toMatchObject({
      marginLeft: (951 - READABLE_COLUMN_WIDTH) / 2,
      marginRight: (951 - READABLE_COLUMN_WIDTH) / 2,
    });
    act(() => flat.unmount());

    // Folded like a book: the composer's controls move onto the trailing page.
    store.set(windowTraitsAtom, {
      horizontalSizeClass: 'regular',
      verticalSizeClass: 'compact',
      divisions: [{ x: 455, y: 0, width: 41, height: 669 }],
    });
    const folded = render(baseContext(), true, store, { top: 0, bottom: 34, left: 0, right: 84 });
    expect(composerStyle(folded)).toMatchObject({ marginLeft: 496, marginRight: 0 });
    act(() => folded.unmount());
    act(() => {
      Dimensions.set({
        window: { width: 750, height: 1334, scale: 2, fontScale: 1 },
        screen: { width: 750, height: 1334, scale: 2, fontScale: 1 },
      });
    });
  });

  it('offsets the overlay composer by the measured iOS keyboard inset', () => {
    const tree = render(baseContext({ composerOverlayInset: 291 }), true);
    const overlay = root(tree).findAll((node) => {
      const style = StyleSheet.flatten(node.props['style'] as never) as {
        bottom?: number;
        position?: string;
      };
      return style?.position === 'absolute' && style?.bottom === 291;
    })[0];

    expect(requireTestValue(overlay, 'composer overlay')).toBeTruthy();
    act(() => tree.unmount());
  });

  it('does not duplicate transcript activity inside the composer overlay', () => {
    const tree = render(
      baseContext({
        displayedActivity: {
          tone: 'running',
          title: 'Working',
          detail: 'Installing dependencies',
        },
        showTranscriptActivity: true,
      }),
      true,
    );

    expect(
      root(tree).findAll((node) => node.children.includes('Installing dependencies')).length,
    ).toBe(0);
    expect(
      root(tree).findAll((node) => node.props['testID'] === 'transcript-activity-event'),
    ).toHaveLength(0);
    act(() => tree.unmount());
  });

  it('docks a live call above the input inside the rail-aware composer column', () => {
    const call: BridgeUiSurface = {
      id: 'phone-call-live:call-1',
      threadId: 'chat-1',
      kind: 'phone-call',
      presentation: 'workflowCard',
      tone: 'success',
      title: 'Phone call · +15551234567',
      subtitle: 'In call',
      blocks: [{ type: 'keyValue', items: [{ label: 'Status', value: 'In call' }] }],
      actions: [{ id: 'hangup', label: 'Hang Up', style: 'destructive' }],
      dismissible: false,
    };
    const tree = render(baseContext({ callBridgeUiSurfaces: [call] }), true);
    const column = root(tree).findAll((node) => {
      const style = StyleSheet.flatten(node.props['style'] as StyleProp<ViewStyle>);
      return typeof style?.marginLeft === 'number' && typeof style.marginRight === 'number';
    })[0];

    expect(
      requireTestValue(column, 'composer column').findAll(
        (node) => node.props['testID'] === 'phone-call-dock',
      ),
    ).not.toHaveLength(0);
    act(() => tree.unmount());
  });

  it('dismissing the docked call result also retires the results it superseded', () => {
    const settled = (id: string): BridgeUiSurface => ({
      id,
      threadId: 'chat-1',
      kind: 'phone-call',
      presentation: 'workflowCard',
      tone: 'neutral',
      title: 'Phone call ended',
      blocks: [{ type: 'keyValue', items: [{ label: 'Status', value: 'Ended' }] }],
      actions: [],
      dismissible: true,
    });
    const older = settled('phone-call-live:a');
    const newest = settled('phone-call-live:b');
    const dismissBridgeUiSurface = jest.fn();
    const tree = render(
      baseContext({
        callBridgeUiSurfaces: [newest],
        supersededCallBridgeUiSurfaces: [older],
        dismissBridgeUiSurface,
      }),
      true,
    );
    const dismiss = root(tree).findAll(
      (node) =>
        node.props['testID'] === 'phone-call-dock-dismiss' &&
        typeof node.props['onPress'] === 'function',
    )[0];

    act(() => (requireTestValue(dismiss, 'dismiss button').props['onPress'] as () => void)());
    expect(dismissBridgeUiSurface.mock.calls).toEqual([[newest], [older]]);
    act(() => tree.unmount());
  });

  it('renders composer errors on an opaque elevated surface', () => {
    const tree = render(baseContext({ visibleError: 'Connection failed' }), true);
    const alert = root(tree).findAll((node) => node.props['accessibilityRole'] === 'alert')[0];
    const style = StyleSheet.flatten(
      requireTestValue(alert, 'composer error alert').props['style'] as never,
    ) as { backgroundColor?: string };

    expect(style.backgroundColor).toBe(theme.colors.bgElevated);
    expect(style.backgroundColor).not.toContain('rgba');
    act(() => tree.unmount());
  });

  it('keeps the disabled Send control in the empty idle chat composer', () => {
    const tree = render(
      baseContext({
        draft: '',
        selectedChat: {
          id: 'chat-1',
          title: 'Chat',
          status: 'idle',
          createdAt: '2026-08-03T00:00:00.000Z',
          updatedAt: '2026-08-03T00:00:00.000Z',
          statusUpdatedAt: '2026-08-03T00:00:00.000Z',
          lastMessagePreview: '',
          messages: [],
        },
      }),
    );
    const send = root(tree).findAll(
      (node) =>
        node.props['accessibilityLabel'] === 'Send message' &&
        (node.props['accessibilityState'] as { disabled?: boolean } | undefined)?.disabled === true,
    );

    expect(send).not.toHaveLength(0);
    expect(
      root(tree).findAll((node) => node.props['testID'] === 'composer-submit-slot'),
    ).not.toHaveLength(0);
    act(() => tree.unmount());
  });

  it('renders slash suggestions with reduce-motion aware entering/exiting animations', () => {
    const enteringSpy = jest.spyOn(
      jest.requireActual('@shared/testing/reanimatedMock').FadeIn,
      'reduceMotion',
    );
    const exitingSpy = jest.spyOn(
      jest.requireActual('@shared/testing/reanimatedMock').FadeOut,
      'reduceMotion',
    );

    const context = baseContext({
      showSlashSuggestions: true,
      slashSuggestions: [
        { name: 'clear', summary: 'Clear the chat', mobileSupported: true, argsHint: undefined },
      ] as unknown as MainScreenComposerRendererContext['slashSuggestions'],
    });
    const tree = render(context);

    expect(enteringSpy).toHaveBeenCalledWith(ReduceMotion.System);
    expect(exitingSpy).toHaveBeenCalledWith(ReduceMotion.System);
    const suggestionText = root(tree).findAll(
      (node) => typeof node.children[0] === 'string' && node.children[0] === '/clear',
    );
    expect(suggestionText.length).toBeGreaterThan(0);

    act(() => tree.unmount());
    enteringSpy.mockRestore();
    exitingSpy.mockRestore();
  });

  it('disables attachments and labels submit as save while editing a queued message', () => {
    const context = baseContext({
      draft: 'Updated queued message',
      editingQueuedMessage: true,
    });
    const tree = render(context);

    expect(
      root(tree).findAll(
        (node) =>
          node.props['accessibilityLabel'] === 'Save queued message' &&
          typeof node.props['onPress'] === 'function',
      ),
    ).toHaveLength(1);
    const paste = tree.root.findByType(ComposerPasteView)
      .props as unknown as ComposerPasteViewProps;
    expect(paste.enabled).toBe(false);
    act(() =>
      paste.onPasteImage?.({
        nativeEvent: { scopeKey: 'test-scope', uri: 'file:///photo.png', width: 10, height: 10 },
      }),
    );
    expect(context.attachmentController.pasteImage).toHaveBeenCalledWith(
      { scopeKey: 'test-scope', uri: 'file:///photo.png', width: 10, height: 10 },
      false,
    );
    expect(
      root(tree).findAll(
        (node) =>
          node.props['accessibilityLabel'] === 'Add attachment' &&
          typeof node.props['onPress'] === 'function' &&
          (node.props['disabled'] === true ||
            (node.props['accessibilityState'] as { disabled?: boolean } | undefined)?.disabled ===
              true),
      ),
    ).toHaveLength(1);
    act(() => tree.unmount());
  });

  it('enables the plus button for workspace paths on device while keeping image paste disabled', () => {
    const data = createDefaultAppStateData();
    data.bridgeProfiles = { activeProfileId: LOCAL_PROFILE_ID, profiles: [] };
    const store = createTestStore({ data });
    store.set(localProfileAvailableAtom, true);
    const context = baseContext({ draft: 'Check this file' });
    const tree = render(context, false, store);

    const addButtons = root(tree).findAll(
      (node) =>
        node.props['accessibilityLabel'] === 'Add attachment' &&
        typeof node.props['onPress'] === 'function',
    );
    expect(addButtons).toHaveLength(1);
    const addButton = requireTestValue(addButtons[0], 'add attachment button');
    expect(addButton.props['disabled']).toBe(false);
    expect(addButton.props['accessibilityState']).toMatchObject({ disabled: false });

    act(() => (addButton.props['onPress'] as () => void)());
    expect(context.attachmentController.openPathModal).toHaveBeenCalledTimes(1);
    expect(context.openAttachmentMenu).not.toHaveBeenCalled();

    const paste = tree.root.findByType(ComposerPasteView)
      .props as unknown as ComposerPasteViewProps;
    expect(paste.enabled).toBe(false);
    act(() =>
      paste.onPasteImage?.({
        nativeEvent: { scopeKey: 'test-scope', uri: 'file:///photo.png', width: 10, height: 10 },
      }),
    );
    expect(context.attachmentController.pasteImage).toHaveBeenCalledWith(
      { scopeKey: 'test-scope', uri: 'file:///photo.png', width: 10, height: 10 },
      false,
    );
    act(() => tree.unmount());
  });

  it('renders the bridge recovery banner button with an effective touch target', () => {
    const context = baseContext({ showBridgeRecoveryBanner: true });
    const tree = render(context);

    const button = requireTestValue(
      root(tree).findAll(
        (node) => typeof node.props['hitSlop'] === 'object' && node.props['hitSlop'] !== null,
      )[0],
      'indexed test value',
    );
    expect(button).toBeDefined();
    const hitSlop = button.props['hitSlop'] as { top: number; bottom: number };
    expect(hitSlop.top).toBeGreaterThan(0);
    expect(hitSlop.bottom).toBeGreaterThan(0);

    act(() => tree.unmount());
  });
});

describe('mainScreenComposerRenderer Send on a trailing bar', () => {
  const DUO_BAR_LAYOUT = { x: 394, y: 174, width: 48, height: 470 };
  const DUO_OPEN: WindowTraits = {
    horizontalSizeClass: 'regular',
    verticalSizeClass: 'compact',
    verticalBarEdge: 'trailing',
    divisions: [],
    occlusions: [{ x: 867, y: 0, width: 84, height: 124 }],
    statusBar: { x: 0, y: 0, width: 951, height: 2 },
    verticalBarLayout: { x: 879, y: 124, width: 48, height: 511 },
  };

  function hostStyle(tree: ReactTestRenderer, predicate: (node: QueryableInstance) => boolean) {
    const node = root(tree).findAll((n) => typeof n.type === 'string' && predicate(n))[0];
    return StyleSheet.flatten(node?.props['style'] as StyleProp<ViewStyle>) ?? {};
  }

  /**
   * Window-space geometry of the composer's input box and trailing action, computed from styles.
   * The chat body pads by the safe-area column, so the composer starts out ending there.
   */
  function composerGeometry(tree: ReactTestRenderer, windowWidth: number, insetRight: number) {
    const composerEnd = windowWidth - insetRight - Number(composerStyle(tree).marginRight);
    const overlay = hostStyle(tree, (node) => {
      const style = StyleSheet.flatten(node.props['style'] as StyleProp<ViewStyle>);
      return style?.position === 'absolute' && typeof style.bottom === 'number';
    });
    const shell = hostStyle(tree, (node) => node.props['testID'] === 'chat-composer');
    const container = hostStyle(
      tree,
      (node) =>
        typeof StyleSheet.flatten(node.props['style'] as StyleProp<ViewStyle>)?.paddingBottom ===
        'number',
    );
    const group = hostStyle(tree, (node) => node.props['testID'] === 'composer-control-groups');
    const column = hostStyle(tree, (node) => node.props['testID'] === 'composer-action-column');
    const rowEnd =
      composerEnd -
      Number(shell.marginRight ?? 0) -
      Number(container.paddingRight ?? container.paddingHorizontal);
    const actionWidth = Number(column.width ?? 48);
    return {
      actionCenter: rowEnd - actionWidth / 2,
      inputEnd: rowEnd - actionWidth - Number(group.gap),
      // The row aligns its bottom edges, so the 48pt action rises this far above the window bottom.
      actionTopAboveBottom:
        Number(overlay.bottom) + Number(container.paddingBottom) + COMPOSER_ACTION_SIZE,
      rowAlignment: group.alignItems,
    };
  }

  function actionColumnSlots(tree: ReactTestRenderer, slot: string): QueryableInstance[] {
    const column = root(tree).findAll(
      (node) => node.props['testID'] === 'composer-action-column',
    )[0];
    return column?.findAll((node) => node.props['testID'] === slot) ?? [];
  }

  function renderIn(
    traits: WindowTraits | null,
    window: { width: number; height: number },
    insetRight: number,
    context = baseContext({ draft: 'Ship it' }),
  ) {
    act(() => {
      Dimensions.set({
        window: { ...window, scale: 3, fontScale: 1 },
        screen: { ...window, scale: 3, fontScale: 1 },
      });
    });
    const store = createTestStore();
    store.set(sidebarHiddenAtom, true);
    store.set(windowTraitsAtom, traits);
    return render(context, true, store, { top: 0, bottom: 20, left: 0, right: insetRight });
  }

  afterEach(() => {
    act(() => {
      Dimensions.set({
        window: { width: 750, height: 1334, scale: 2, fontScale: 1 },
        screen: { width: 750, height: 1334, scale: 2, fontScale: 1 },
      });
    });
  });

  it.each([
    // The simulator reports the bar's own layout guide: buttons are centered at 394 + 24.
    [
      'the bar layout the system reports',
      { ...CLOSED_DUO_TRAITS, verticalBarLayout: DUO_BAR_LAYOUT },
      418,
    ],
    // Without it, the bar fills the 84pt safe-area column from 382.
    ['the safe-area column', CLOSED_DUO_TRAITS, 382 + 42],
  ])('centers Send on the closed Duo bar using %s', (_name, traits, barCenter) => {
    const tree = renderIn(traits, { width: 466, height: 678 }, 84);

    expect(actionColumnSlots(tree, 'composer-submit-slot')).not.toHaveLength(0);
    expect(composerGeometry(tree, 466, 84)).toMatchObject({
      actionCenter: barCenter,
      // The input box keeps its 16pt inset from the composer's edge at the safe-area column.
      inputEnd: 382 - 16,
      rowAlignment: 'flex-end',
    });
    act(() => tree.unmount());
  });

  it.each([
    [false, 0, 20],
    [true, 320, 20],
  ])(
    'puts Send exactly where the bar reserves room with the keyboard visible: %s',
    (keyboardVisible, composerOverlayInset, composerSafeAreaBottomInset) => {
      act(() => {
        Dimensions.set({
          window: { width: 466, height: 678, scale: 3, fontScale: 1 },
          screen: { width: 466, height: 678, scale: 3, fontScale: 1 },
        });
      });
      const store = createTestStore();
      store.set(windowTraitsAtom, { ...CLOSED_DUO_TRAITS, verticalBarLayout: DUO_BAR_LAYOUT });
      store.set(keyboardVisibleAtom, keyboardVisible);
      const tree = render(
        baseContext({ draft: 'Ship it', composerOverlayInset, composerSafeAreaBottomInset }),
        true,
        store,
        { top: 0, bottom: 20, left: 0, right: 84 },
      );

      expect(composerGeometry(tree, 466, 84).actionTopAboveBottom).toBe(
        composerOverlayInset +
          resolveComposerActionReach(Platform.OS, composerSafeAreaBottomInset, keyboardVisible),
      );
      act(() => tree.unmount());
    },
  );

  it('moves Stop onto the bar while a turn runs', () => {
    const tree = renderIn(
      { ...CLOSED_DUO_TRAITS, verticalBarLayout: DUO_BAR_LAYOUT },
      { width: 466, height: 678 },
      84,
      baseContext({
        draft: '',
        isTurnLoading: true,
        selectedChat: {
          id: 'chat-1',
          title: 'Chat',
          status: 'running',
          createdAt: '2026-08-03T00:00:00.000Z',
          updatedAt: '2026-08-03T00:00:00.000Z',
          statusUpdatedAt: '2026-08-03T00:00:00.000Z',
          lastMessagePreview: '',
          messages: [],
        },
      }),
    );

    expect(actionColumnSlots(tree, 'composer-stop-slot')).not.toHaveLength(0);
    act(() => tree.unmount());
  });

  it.each([
    ['open landscape, where the composer is centered away from the bar', DUO_OPEN, 951, 669],
    ['an unknown window', null, 466, 678],
  ])('keeps Send inside the composer in %s', (_name, traits, width, height) => {
    const tree = renderIn(traits, { width, height }, 84);
    const composerEnd = width - 84 - Number(composerStyle(tree).marginRight);

    expect(
      root(tree).findAll((node) => node.props['testID'] === 'composer-action-column'),
    ).toHaveLength(0);
    expect(composerGeometry(tree, width, 84)).toMatchObject({
      actionCenter: composerEnd - 16 - 24,
      inputEnd: composerEnd - 16 - 48 - 8,
    });
    act(() => tree.unmount());
  });

  it('never applies a negative action-column offset when Dimensions opens before native traits', () => {
    const staleClosed: WindowTraits = {
      ...CLOSED_DUO_TRAITS,
      verticalBarLayout: DUO_BAR_LAYOUT,
      windowSize: { width: 466, height: 678 },
    };
    const tree = renderIn(staleClosed, { width: 951, height: 669 }, 84);
    const shell = hostStyle(tree, (node) => node.props['testID'] === 'chat-composer');
    const composerEnd = 951 - 84 - Number(composerStyle(tree).marginRight);

    expect(
      root(tree).findAll((node) => node.props['testID'] === 'composer-action-column'),
    ).toHaveLength(0);
    expect(shell.marginRight).toBeUndefined();
    expect(composerGeometry(tree, 951, 84)).toMatchObject({
      actionCenter: composerEnd - 16 - 24,
      inputEnd: composerEnd - 16 - 48 - 8,
    });
    act(() => tree.unmount());
  });
});
