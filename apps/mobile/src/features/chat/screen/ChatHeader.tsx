import { Ionicons } from '@expo/vector-icons';
import { type ReactElement, useContext, useEffect, useMemo, useRef } from 'react';
import { I18nManager, ScrollView, StyleSheet, Text, View, useWindowDimensions } from 'react-native';
import { SafeAreaInsetsContext, SafeAreaView } from 'react-native-safe-area-context';
import type { AgentDescriptor } from '@bridge/types/types';
import { AgentIcon } from '@shared/ui/AgentIcon';
import { useAppTheme, type AppTheme } from '@shared/theme';
import { GlassSurface } from '@shared/ui/glass/GlassSurface';
import { HorizontalFadeMask } from '@shared/ui/HorizontalFadeMask';
import { useHorizontalOverflow } from '@shared/ui/useHorizontalOverflow';
import { decorativeAccessibilityProps } from '@shared/accessibility';
import {
  type SceneHorizontalInsets,
  resolveSceneHorizontalBounds,
  toPhysicalHorizontalPadding,
  useHeaderInsets,
  useSceneHorizontalInsets,
  useShellLayout,
  useTopBarFrame,
} from '@shell/layout/useShellLayout';
import type { ShellLayout, TopBarFrame } from '@shell/layout/windowLayout';
import { useNavigationToggleLabel } from '@shell/state/drawer/atoms';
import {
  CIRCULAR_TOOLBAR_BUTTON_SIZE,
  CircularToolbarButton,
} from '@shared/ui/CircularToolbarButton';

// A 48pt circular button centers a 20pt icon with 14pt of internal padding, so letting up to 12pt
// of its transparent touch box sit inside corner clearance keeps the menu icon on the same left
// rail as the content below while staying clear of the rounded display corner.
const CIRCULAR_BUTTON_CORNER_OVERHANG = 12;

interface ChatHeaderProps {
  onOpenDrawer?: () => void;
  title: string;
  agent?: AgentDescriptor | null;
  /** Opens the rename sheet. Rendered as a dedicated button so the title stays draggable. */
  onRenameTitle?: () => void;
  onNewChat?: () => void;
  /** Avoids nesting glass when the header shares a surface with adjacent chrome. */
  embeddedInGlass?: boolean;
  /** Pads for the top safe area; off when the header sits low on the screen. */
  respectsTopSafeArea?: boolean;
  rightIconName?: keyof typeof Ionicons.glyphMap;
  onRightActionPress?: () => void;
}

export function ChatHeader({
  onOpenDrawer,
  title,
  agent,
  onRenameTitle,
  onNewChat,
  embeddedInGlass = false,
  respectsTopSafeArea = true,
  rightIconName,
  onRightActionPress,
}: ChatHeaderProps) {
  const theme = useAppTheme();
  const { colors } = theme;
  const styles = useMemo(() => createStyles(theme), [theme]);
  const titleDisplay = title.trim() || 'New chat';
  const sceneInsets = useSceneHorizontalInsets();
  const headerInsets = useHeaderInsets();
  const shellLayout = useShellLayout();
  const { sidebarMode } = shellLayout;
  const activeTopBarFrame = useTopBarFrame();
  const topBarFrame = respectsTopSafeArea ? activeTopBarFrame : null;
  const safeAreaInsets = useContext(SafeAreaInsetsContext);
  const { width: windowWidth } = useWindowDimensions();
  const navigationLabel = useNavigationToggleLabel();
  const leadingPadding = onOpenDrawer ? theme.spacing.xs : theme.spacing.lg;

  const header: ReactElement = topBarFrame ? (
    <TopBarChatHeader
      topBarFrame={topBarFrame}
      sceneInsets={sceneInsets}
      shellLayout={shellLayout}
      windowWidth={windowWidth}
      topInset={safeAreaInsets?.top ?? 0}
      leadingPadding={leadingPadding}
      trailingMinPadding={theme.spacing.xs}
      navigationLabel={navigationLabel}
      titleDisplay={titleDisplay}
      agent={agent}
      onOpenDrawer={onOpenDrawer}
      onRenameTitle={onRenameTitle}
      rightIconName={rightIconName}
      onRightActionPress={onRightActionPress}
      onNewChat={onNewChat}
      color={colors.textPrimary}
      styles={styles}
    />
  ) : (
    <SafeAreaView edges={respectsTopSafeArea ? ['top'] : []} style={sceneInsets}>
      <View
        style={[
          styles.header,
          { paddingLeft: leadingPadding },
          respectsTopSafeArea && {
            paddingLeft: leadingPadding + (sidebarMode === 'docked' ? 0 : headerInsets.left),
            paddingRight: theme.spacing.xs + headerInsets.right,
          },
        ]}
        testID="chat-header-row"
      >
        {onOpenDrawer ? (
          <CircularToolbarButton onPress={onOpenDrawer} accessibilityLabel={navigationLabel}>
            <Ionicons
              {...decorativeAccessibilityProps}
              name="menu"
              size={20}
              color={colors.textPrimary}
            />
          </CircularToolbarButton>
        ) : null}
        {/*
            The title is a horizontally scrollable surface so a long session name can be read in
            full. It must not sit inside a Pressable: a press wrapper swallows the drag gesture on
            the scroll view and its own press never fires, which made tapping the title a no-op.
            Renaming lives in the dedicated button beside it instead.
          */}
        <View style={styles.titleRow} testID="chat-header-title-row">
          <ScrollableTitle title={titleDisplay} />
          <AgentIcon agent={agent} size={18} />
        </View>
        <View style={styles.headerSpacer} />
        <ChatHeaderActions
          onRenameTitle={onRenameTitle}
          rightIconName={rightIconName}
          onRightActionPress={onRightActionPress}
          onNewChat={onNewChat}
        />
      </View>
    </SafeAreaView>
  );

  if (embeddedInGlass) {
    return header;
  }

  return (
    <GlassSurface role="chrome" style={styles.headerContainer} testID="chat-header-glass-surface">
      {header}
    </GlassSurface>
  );
}

function resolveTopBarStartPadding(
  leadingPadding: number,
  startClearance: number,
  hasDrawerButton: boolean,
  startOccluded: boolean,
): number {
  if (!hasDrawerButton || startOccluded) {
    return Math.max(leadingPadding, startClearance);
  }
  return Math.max(leadingPadding, startClearance - CIRCULAR_BUTTON_CORNER_OVERHANG);
}

function resolveTopBarRowPadding(options: {
  leftClearance: number;
  rightClearance: number;
  leadingPadding: number;
  trailingMinPadding: number;
  hasDrawerButton: boolean;
  leftOccluded: boolean;
  rightOccluded: boolean;
}): SceneHorizontalInsets {
  if (I18nManager.isRTL) {
    const physicalRight = resolveTopBarStartPadding(
      options.leadingPadding,
      options.rightClearance,
      options.hasDrawerButton,
      options.rightOccluded,
    );
    const physicalLeft = Math.max(options.trailingMinPadding, options.leftClearance);
    return toPhysicalHorizontalPadding(physicalLeft, physicalRight);
  }
  const physicalLeft = resolveTopBarStartPadding(
    options.leadingPadding,
    options.leftClearance,
    options.hasDrawerButton,
    options.leftOccluded,
  );
  const physicalRight = Math.max(options.trailingMinPadding, options.rightClearance);
  return toPhysicalHorizontalPadding(physicalLeft, physicalRight);
}

function TopBarChatHeader({
  topBarFrame,
  sceneInsets,
  shellLayout,
  windowWidth,
  topInset,
  leadingPadding,
  trailingMinPadding,
  navigationLabel,
  titleDisplay,
  agent,
  onOpenDrawer,
  onRenameTitle,
  rightIconName,
  onRightActionPress,
  onNewChat,
  color,
  styles,
}: ChatHeaderActionsProps & {
  topBarFrame: TopBarFrame;
  sceneInsets: SceneHorizontalInsets;
  shellLayout: Pick<ShellLayout, 'sidebarMode' | 'sidebarWidth'>;
  windowWidth: number;
  topInset: number;
  leadingPadding: number;
  trailingMinPadding: number;
  navigationLabel: string;
  titleDisplay: string;
  agent?: AgentDescriptor | null;
  onOpenDrawer?: () => void;
  color: string;
  styles: ReturnType<typeof createStyles>;
}) {
  const sceneBounds = resolveSceneHorizontalBounds(windowWidth, shellLayout, sceneInsets);
  const leftClearance = Math.max(0, topBarFrame.x - sceneBounds.left);
  const rightClearance = Math.max(0, sceneBounds.right - (topBarFrame.x + topBarFrame.width));
  const rowHorizontalPadding = resolveTopBarRowPadding({
    leftClearance,
    rightClearance,
    leadingPadding,
    trailingMinPadding,
    hasDrawerButton: Boolean(onOpenDrawer),
    leftOccluded: topBarFrame.leftOccluded,
    rightOccluded: topBarFrame.rightOccluded,
  });
  const outerHorizontalPadding = toPhysicalHorizontalPadding(
    sceneInsets.paddingLeft,
    sceneInsets.paddingRight,
  );
  const hasActions = Boolean(onRenameTitle || rightIconName || onNewChat);
  const topBandGap = Math.max(0, topInset - (topBarFrame.y + topBarFrame.height));

  return (
    <View
      style={[
        outerHorizontalPadding,
        { paddingTop: topBarFrame.y, paddingBottom: hasActions ? 0 : topBandGap },
      ]}
      testID="chat-header-top-bar"
    >
      <View
        style={[styles.header, { minHeight: topBarFrame.height }, rowHorizontalPadding]}
        testID="chat-header-row"
      >
        {onOpenDrawer ? (
          <CircularToolbarButton onPress={onOpenDrawer} accessibilityLabel={navigationLabel}>
            <Ionicons {...decorativeAccessibilityProps} name="menu" size={20} color={color} />
          </CircularToolbarButton>
        ) : null}
        <View style={styles.titleRow} testID="chat-header-title-row">
          <ScrollableTitle title={titleDisplay} />
          <AgentIcon agent={agent} size={18} />
        </View>
        <View style={styles.headerSpacer} />
      </View>
      {hasActions ? (
        <View
          style={[styles.standaloneActionsRow, { marginTop: topBandGap }]}
          testID="chat-header-standalone-actions-row"
        >
          <ChatHeaderActions
            onRenameTitle={onRenameTitle}
            rightIconName={rightIconName}
            onRightActionPress={onRightActionPress}
            onNewChat={onNewChat}
          />
        </View>
      ) : null}
    </View>
  );
}

export type ChatHeaderActionsProps = Pick<
  ChatHeaderProps,
  'onRenameTitle' | 'rightIconName' | 'onRightActionPress' | 'onNewChat'
>;

export function ChatHeaderActions({
  onRenameTitle,
  rightIconName,
  onRightActionPress,
  onNewChat,
}: ChatHeaderActionsProps) {
  const theme = useAppTheme();
  const styles = useMemo(() => createStyles(theme), [theme]);
  const color = theme.colors.textPrimary;

  if (!onRenameTitle && !rightIconName && !onNewChat) {
    return null;
  }
  return (
    <View style={styles.toolbarActions} testID="chat-header-actions">
      {onRenameTitle ? (
        <CircularToolbarButton
          onPress={onRenameTitle}
          accessibilityLabel="Edit session title"
          accessibilityHint="Opens the rename form for this session"
        >
          <Ionicons {...decorativeAccessibilityProps} name="pencil" size={18} color={color} />
        </CircularToolbarButton>
      ) : null}
      {rightIconName ? (
        onRightActionPress ? (
          <CircularToolbarButton onPress={onRightActionPress} accessibilityLabel="Open Git">
            <Ionicons
              {...decorativeAccessibilityProps}
              name={rightIconName}
              size={18}
              color={color}
            />
          </CircularToolbarButton>
        ) : (
          <View style={styles.toolbarPlaceholder}>
            <Ionicons
              {...decorativeAccessibilityProps}
              name={rightIconName}
              size={18}
              color={color}
            />
          </View>
        )
      ) : null}
      {onNewChat ? (
        <CircularToolbarButton onPress={onNewChat} accessibilityLabel="New chat">
          <Ionicons {...decorativeAccessibilityProps} name="add" size={24} color={color} />
        </CircularToolbarButton>
      ) : null}
    </View>
  );
}

function ScrollableTitle({ title }: { title: string }) {
  const theme = useAppTheme();
  const styles = useMemo(() => createStyles(theme), [theme]);
  const scrollRef = useRef<ScrollView>(null);
  const overflow = useHorizontalOverflow();
  const { reset } = overflow;

  useEffect(() => {
    scrollRef.current?.scrollTo({ x: 0, animated: false });
    reset();
  }, [title, reset]);

  return (
    <HorizontalFadeMask
      style={styles.titleViewport}
      active={overflow.overflowing}
      fadeStart={overflow.showStartFade}
      fadeEnd={overflow.showEndFade}
      testID="chat-header-title-overflow"
    >
      <ScrollView
        ref={scrollRef}
        horizontal
        bounces={false}
        scrollEnabled
        showsHorizontalScrollIndicator={false}
        keyboardShouldPersistTaps="always"
        contentContainerStyle={styles.titleScrollContent}
        accessibilityLabel={title}
        onLayout={overflow.onLayout}
        onContentSizeChange={overflow.onContentSizeChange}
        onScroll={overflow.onScroll}
        scrollEventThrottle={16}
      >
        <Text style={styles.modelName}>{title}</Text>
      </ScrollView>
    </HorizontalFadeMask>
  );
}

const createStyles = (theme: AppTheme) =>
  StyleSheet.create({
    headerContainer: {},
    header: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: theme.spacing.xs,
      minHeight: 48,
      paddingHorizontal: theme.spacing.xs,
      // The selector row below is pulled up into this row's dead space, so the header has to win
      // touches in the overlap band or the leading button would lose its bottom edge.
      zIndex: 1,
    },
    titleRow: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: theme.spacing.xs,
      flexShrink: 1,
      minWidth: 0,
    },
    headerSpacer: {
      flexGrow: 1,
      flexShrink: 0,
      minWidth: theme.spacing.sm,
    },
    toolbarActions: {
      flexDirection: 'row',
      alignItems: 'center',
      flexShrink: 0,
    },
    standaloneActionsRow: {
      flexDirection: 'row',
      alignItems: 'center',
      justifyContent: 'flex-end',
      paddingHorizontal: theme.spacing.xs,
    },
    toolbarPlaceholder: {
      width: CIRCULAR_TOOLBAR_BUTTON_SIZE,
      height: CIRCULAR_TOOLBAR_BUTTON_SIZE,
      alignItems: 'center',
      justifyContent: 'center',
    },
    modelName: {
      ...theme.typography.headline,
    },
    titleViewport: {
      flexShrink: 1,
      minWidth: 0,
      height: 48,
      overflow: 'hidden',
    },
    titleScrollContent: {
      minHeight: 48,
      alignItems: 'center',
    },
  });
