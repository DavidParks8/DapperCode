import { pendingApprovalAtom, stoppingTurnAtom } from '../state/turn';
import {
  composerHeightAtom,
  keyboardVisibleAtom,
  openPhoneCallSurfaceIdAtom,
  queueActionItemIdAtom,
  queueActionKindAtom,
} from '../state/composer';
import { useAtom, useAtomValue, useSetAtom } from 'jotai';
import { useMemo, type ComponentProps } from 'react';
import {
  useSceneContentInsets,
  useSceneHorizontalInsets,
  useShellLayout,
  useTrailingActionRail,
} from '@shell/layout/useShellLayout';
import { Ionicons } from '@expo/vector-icons';
import { Pressable, Text, View, useWindowDimensions, type LayoutChangeEvent } from 'react-native';
import Animated, { FadeIn, FadeOut, ReduceMotion } from 'react-native-reanimated';
import { ApprovalBanner } from '../approvals/ApprovalBanner';
import { BridgeUiBanner } from '../approvals/BridgeUiSurface';
import { PhoneCallDock } from '../approvals/PhoneCallDock';
import { resolvePhoneCallStageLayout } from '../phoneCall/stageLayout';
import { ChatInput } from './ChatInput';
import { decorativeAccessibilityProps } from '@shared/accessibility';
import { computeHitSlop } from '@shared/ui/touchTarget';
import { motion } from '@shared/theme';
import { isPendingChatId } from '@shell/session/interruptedChatCreation';
import { activeProfileFeaturesAtom } from '@shell/state/bridge/atoms';
import { QueuedMessageDockView } from './QueuedMessageDockView';
import { ScheduledPromptDock } from '../workflow/ScheduledPromptDock';
import { useFailedTurnRetry, type FailedTurnRetry } from '../turn/turnRetry';
import type {
  MainScreenWorkflowQueueStateContext,
  MainScreenWorkflowQueueStateResult,
} from '../workflow/queueState';

export type MainScreenComposerRendererContext = MainScreenWorkflowQueueStateContext &
  MainScreenWorkflowQueueStateResult;

type ComposerPendingApproval = ComponentProps<typeof ApprovalBanner>['approval'];
type BridgeRecoveryBannerButtonHitSlop = NonNullable<ComponentProps<typeof Pressable>['hitSlop']>;

function resolveComposerMargins(options: {
  callSplitPaneActive: boolean;
  contentInsets: ReturnType<typeof useSceneContentInsets>;
  sceneInsets: ReturnType<typeof useSceneHorizontalInsets>;
}) {
  if (options.callSplitPaneActive) {
    return { marginLeft: 0, marginRight: 0 };
  }
  if (options.contentInsets.foldLeading > 0) {
    return { marginLeft: options.contentInsets.foldLeading, marginRight: 0 };
  }
  const centeringOffset = Math.max(
    -options.contentInsets.readable,
    Math.min(
      options.contentInsets.readable,
      (options.sceneInsets.paddingRight - options.sceneInsets.paddingLeft) / 2,
    ),
  );
  return {
    marginLeft: options.contentInsets.readable + centeringOffset,
    marginRight: options.contentInsets.readable - centeringOffset,
  };
}

function isCallSplitPaneOpen(options: {
  stageMode: ReturnType<typeof resolvePhoneCallStageLayout>['mode'];
  openSurfaceId: string | null;
  surfaces: readonly { id: string }[];
}): boolean {
  return (
    options.stageMode === 'split-pane' &&
    options.openSurfaceId !== null &&
    options.surfaces.some((surface) => surface.id === options.openSurfaceId)
  );
}

export function useMainScreenComposerRenderer(context: MainScreenComposerRendererContext) {
  const {
    activeAgentLabel,
    attachmentControlsDisabled,
    attachmentController,
    bannerBridgeUiSurfaces,
    callBridgeUiSurfaces,
    supersededCallBridgeUiSurfaces,
    canCancelQueuedMessage,
    canEditQueuedMessage,
    canSteerQueuedMessage,
    composerAttachments,
    composerOverlayInset,
    composerSafeAreaBottomInset,
    dismissBridgeUiSurface,
    draft,
    editingQueuedMessage,
    draftController,
    handleBridgeUiAction,
    handleCancelQueuedMessage,
    handleCancelQueuedMessageEdit,
    handleComposerFocus,
    handleEditQueuedMessage,
    handleResolveApproval,
    handleSteerQueuedMessage,
    handleStopTurn,
    handleSubmit,
    isLoading,
    isTurnLikelyRunning,
    isTurnLoading,
    oldestQueuedMessage,
    oldestQueuedMessageIsPendingSteer,
    onOpenBridgeRecoveryGuide,
    openAttachmentMenu,
    queuedMessageSteerDisabledReason,
    remainingQueuedMessagesCount,
    removeComposerAttachment,
    selectedChat,
    selectedScheduledPrompts,
    selectedThreadRuntimeSnapshot,
    showBridgeRecoveryBanner,
    showQueuedMessageDock,
    showSlashSuggestions,
    showingOptimisticQueuedMessage,
    slashSuggestions,
    slashSuggestionsMaxHeight,
    styles,
    theme,
    visibleError,
  } = context;
  const pendingApproval = useAtomValue(pendingApprovalAtom);
  const stoppingTurn = useAtomValue(stoppingTurnAtom);
  const keyboardVisible = useAtomValue(keyboardVisibleAtom);
  const queueActionItemId = useAtomValue(queueActionItemIdAtom);
  const queueActionKind = useAtomValue(queueActionKindAtom);
  const setComposerHeight = useSetAtom(composerHeightAtom);
  const [openPhoneCallSurfaceId, setOpenPhoneCallSurfaceId] = useAtom(openPhoneCallSurfaceIdAtom);
  const contentInsets = useSceneContentInsets();
  const sceneInsets = useSceneHorizontalInsets();
  const shellLayout = useShellLayout();
  const { width: windowWidth } = useWindowDimensions();
  const stageLayout = resolvePhoneCallStageLayout({
    windowWidth,
    layout: shellLayout,
    sceneInsets,
  });
  const callSplitPaneActive = isCallSplitPaneOpen({
    stageMode: stageLayout.mode,
    openSurfaceId: openPhoneCallSurfaceId,
    surfaces: callBridgeUiSurfaces,
  });
  const composerMargins = resolveComposerMargins({
    callSplitPaneActive,
    contentInsets,
    sceneInsets,
  });
  // Send moves onto a trailing bar, lined up with the bar's buttons. The scene ends at the window's
  // trailing edge, so the composer ends where the scene's padding and its own margin begin.
  const actionRail = useTrailingActionRail();
  const composerTrailingEdge = windowWidth - sceneInsets.paddingRight - composerMargins.marginRight;
  const actionColumn =
    actionRail && actionRail.x >= composerTrailingEdge
      ? {
          offset: actionRail.x - composerTrailingEdge,
          width: actionRail.width,
        }
      : null;
  const bridgeRecoveryBannerButtonHitSlop = useMemo(
    () => computeHitSlop({ width: 160, height: 32 }),
    [],
  );
  const handleOverlayLayout = (event: LayoutChangeEvent) => {
    const nextHeight = Math.ceil(event.nativeEvent.layout.height);
    setComposerHeight((previous) => (previous === nextHeight ? previous : nextHeight));
  };
  const submitDisabled =
    isPendingChatId(selectedChat?.id) ||
    context.uploadingAttachment ||
    context.hasFailedAttachmentUploads ||
    queueActionKind === 'editStart' ||
    queueActionKind === 'editCommit' ||
    queueActionKind === 'editCancel';
  // Profiles without an attachment upload endpoint (the local profile) still support workspace
  // file references via +, while device uploads and image paste stay disabled.
  const attachmentsSupported = useAtomValue(activeProfileFeaturesAtom).attachments;
  const editingQueued = editingQueuedMessage || queueActionKind === 'editStart';
  const pasteDisabled = !attachmentsSupported || editingQueued;
  const turnActive = isTurnLoading || isTurnLikelyRunning || stoppingTurn;
  const showStopButton = !isPendingChatId(selectedChat?.id) && turnActive;
  const failedTurnRetry = useFailedTurnRetry({
    selectedChat,
    visibleError,
    running: turnActive,
    lifecycle: context,
  });

  const renderComposer = (overlay: boolean) => (
    <View
      onLayout={overlay ? handleOverlayLayout : undefined}
      style={[
        styles.composerContainer,
        overlay ? styles.composerContainerOverlay : null,
        composerMargins,
        overlay ? { bottom: composerOverlayInset } : null,
        !overlay && !keyboardVisible ? styles.composerContainerResting : null,
      ]}
    >
      {callBridgeUiSurfaces.map((surface) => (
        <PhoneCallDock
          key={surface.id}
          surface={surface}
          stageOpen={openPhoneCallSurfaceId === surface.id}
          onOpenStage={(nextSurface) => {
            setOpenPhoneCallSurfaceId((current) =>
              current === nextSurface.id ? null : nextSurface.id,
            );
          }}
          onAction={handleBridgeUiAction}
          onDismiss={(nextSurface) => {
            setOpenPhoneCallSurfaceId((current) => (current === nextSurface.id ? null : current));
            // Older results are superseded by this one; retire them together so none resurfaces.
            for (const retired of [nextSurface, ...supersededCallBridgeUiSurfaces]) {
              void dismissBridgeUiSurface(retired);
            }
          }}
        />
      ))}
      <ComposerErrorAlert
        visibleError={visibleError}
        retry={failedTurnRetry}
        styles={styles}
        theme={theme}
      />
      <BridgeRecoveryBannerView
        showBridgeRecoveryBanner={showBridgeRecoveryBanner}
        onOpenBridgeRecoveryGuide={onOpenBridgeRecoveryGuide}
        bridgeRecoveryBannerButtonHitSlop={bridgeRecoveryBannerButtonHitSlop}
        styles={styles}
        theme={theme}
      />
      <BridgeUiBannerList
        showBridgeRecoveryBanner={showBridgeRecoveryBanner}
        bannerBridgeUiSurfaces={bannerBridgeUiSurfaces}
        handleBridgeUiAction={handleBridgeUiAction}
        dismissBridgeUiSurface={dismissBridgeUiSurface}
      />
      <PendingApprovalView pendingApproval={pendingApproval} onResolve={handleResolveApproval} />
      <ScheduledPromptDock scheduledPrompts={selectedScheduledPrompts} />
      <QueuedMessageDockView
        showQueuedMessageDock={showQueuedMessageDock}
        oldestQueuedMessage={oldestQueuedMessage}
        remainingQueuedMessagesCount={remainingQueuedMessagesCount}
        showingOptimisticQueuedMessage={showingOptimisticQueuedMessage}
        canSteerQueuedMessage={canSteerQueuedMessage}
        canCancelQueuedMessage={canCancelQueuedMessage}
        canEditQueuedMessage={
          canEditQueuedMessage &&
          !context.uploadingAttachment &&
          !context.hasFailedAttachmentUploads
        }
        queueActionItemId={queueActionItemId}
        queueActionKind={queueActionKind}
        oldestQueuedMessageIsPendingSteer={oldestQueuedMessageIsPendingSteer}
        editingQueuedMessage={editingQueuedMessage}
        selectedThreadRuntimeSnapshot={selectedThreadRuntimeSnapshot}
        queuedMessageSteerDisabledReason={queuedMessageSteerDisabledReason}
        handleCancelQueuedMessage={handleCancelQueuedMessage}
        handleCancelQueuedMessageEdit={handleCancelQueuedMessageEdit}
        handleEditQueuedMessage={handleEditQueuedMessage}
        handleSteerQueuedMessage={handleSteerQueuedMessage}
      />
      <SlashSuggestionsView
        showSlashSuggestions={showSlashSuggestions}
        slashSuggestions={slashSuggestions}
        slashSuggestionsMaxHeight={slashSuggestionsMaxHeight}
        setDraft={draftController.editDraft}
        styles={styles}
      />
      <ChatInput
        value={draft}
        onChangeText={draftController.editDraft}
        onFocus={handleComposerFocus}
        onSubmit={() => void handleSubmit()}
        onStop={() => handleStopTurn()}
        showStopButton={showStopButton}
        isStopping={stoppingTurn}
        onAttachPress={
          attachmentsSupported ? openAttachmentMenu : attachmentController.openPathModal
        }
        pasteScopeKey={attachmentController.pasteScopeKey}
        onPasteImage={({ nativeEvent }) => {
          void attachmentController.pasteImage(nativeEvent, !pasteDisabled);
        }}
        onPasteBusy={({ nativeEvent }) => {
          if (!pasteDisabled) {
            attachmentController.setPasteBusy(nativeEvent);
          }
        }}
        onPasteError={({ nativeEvent }) => {
          if (!pasteDisabled) {
            attachmentController.pasteError(nativeEvent);
          }
        }}
        attachDisabled={attachmentControlsDisabled || editingQueued}
        pasteDisabled={pasteDisabled}
        attachments={composerAttachments}
        onRemoveAttachment={removeComposerAttachment}
        isLoading={isLoading}
        isUploading={context.uploadingAttachment}
        submitLabel={editingQueuedMessage ? 'Save queued message' : undefined}
        submitHint={editingQueuedMessage ? 'Saves changes to the queued message' : undefined}
        submitDisabled={submitDisabled}
        placeholder={
          editingQueuedMessage
            ? 'Edit queued message...'
            : selectedChat
              ? 'Reply...'
              : `Message ${activeAgentLabel}...`
        }
        safeAreaBottomInset={composerSafeAreaBottomInset}
        keyboardVisible={keyboardVisible}
        reserveFooterSpace={false}
        footer={null}
        actionColumn={actionColumn}
      />
    </View>
  );

  return {
    renderComposer,
  };
}

export type MainScreenComposerRendererResult = ReturnType<typeof useMainScreenComposerRenderer>;

function ComposerErrorAlert({
  visibleError,
  retry,
  styles,
  theme,
}: {
  visibleError: string | null;
  retry: FailedTurnRetry | null;
  styles: MainScreenComposerRendererContext['styles'];
  theme: MainScreenComposerRendererContext['theme'];
}) {
  if (retry) {
    return (
      <View style={styles.errorAlertWithAction} testID="composer-turn-failure">
        <Text
          accessibilityRole="alert"
          accessibilityLiveRegion="assertive"
          style={styles.errorAlertMessage}
          numberOfLines={4}
        >
          {retry.message}
        </Text>
        <Pressable
          accessibilityRole="button"
          accessibilityLabel="Retry turn"
          accessibilityHint="Continues the failed turn without sending your message again."
          accessibilityState={{ disabled: retry.retrying, busy: retry.retrying }}
          disabled={retry.retrying}
          onPress={retry.retry}
          hitSlop={computeHitSlop({ width: 72, height: 32 })}
          style={({ pressed }) => [
            styles.errorAlertAction,
            pressed && styles.errorAlertActionPressed,
          ]}
          testID="composer-retry-turn"
        >
          <Ionicons
            {...decorativeAccessibilityProps}
            name="refresh"
            size={14}
            color={theme.colors.textPrimary}
          />
          <Text style={styles.errorAlertActionText}>{retry.retrying ? 'Retrying…' : 'Retry'}</Text>
        </Pressable>
      </View>
    );
  }
  if (!visibleError) {
    return null;
  }

  return (
    <Text accessibilityRole="alert" accessibilityLiveRegion="assertive" style={styles.errorText}>
      {visibleError}
    </Text>
  );
}

function BridgeRecoveryBannerView({
  showBridgeRecoveryBanner,
  onOpenBridgeRecoveryGuide,
  bridgeRecoveryBannerButtonHitSlop,
  styles,
  theme,
}: {
  showBridgeRecoveryBanner: boolean;
  onOpenBridgeRecoveryGuide: MainScreenComposerRendererContext['onOpenBridgeRecoveryGuide'];
  bridgeRecoveryBannerButtonHitSlop: BridgeRecoveryBannerButtonHitSlop;
  styles: MainScreenComposerRendererContext['styles'];
  theme: MainScreenComposerRendererContext['theme'];
}) {
  if (!showBridgeRecoveryBanner) {
    return null;
  }

  return (
    <Animated.View
      entering={FadeIn.duration(motion.duration.routine).reduceMotion(ReduceMotion.System)}
      exiting={FadeOut.duration(motion.duration.immediate).reduceMotion(ReduceMotion.System)}
      style={styles.bridgeRecoveryBanner}
      accessibilityRole="alert"
      accessibilityLiveRegion="assertive"
    >
      <View style={styles.bridgeRecoveryBannerTopRow}>
        <View style={styles.bridgeRecoveryBannerIconWrap}>
          <Ionicons
            {...decorativeAccessibilityProps}
            name="warning-outline"
            size={16}
            color={theme.colors.warning}
          />
        </View>
        <View style={styles.bridgeRecoveryBannerCopy}>
          <Text style={styles.bridgeRecoveryBannerTitle}>Bridge disconnected</Text>
          <Text style={styles.bridgeRecoveryBannerBody}>
            Start the bridge on your computer to continue. The app will reconnect automatically.
          </Text>
        </View>
      </View>
      {onOpenBridgeRecoveryGuide ? (
        <Pressable
          onPress={onOpenBridgeRecoveryGuide}
          hitSlop={bridgeRecoveryBannerButtonHitSlop}
          style={({ pressed }) => [
            styles.bridgeRecoveryBannerButton,
            pressed && styles.bridgeRecoveryBannerButtonPressed,
          ]}
        >
          <Text style={styles.bridgeRecoveryBannerButtonText}>How to start bridge</Text>
        </Pressable>
      ) : null}
    </Animated.View>
  );
}

function BridgeUiBannerList({
  showBridgeRecoveryBanner,
  bannerBridgeUiSurfaces,
  handleBridgeUiAction,
  dismissBridgeUiSurface,
}: {
  showBridgeRecoveryBanner: boolean;
  bannerBridgeUiSurfaces: MainScreenComposerRendererContext['bannerBridgeUiSurfaces'];
  handleBridgeUiAction: MainScreenComposerRendererContext['handleBridgeUiAction'];
  dismissBridgeUiSurface: MainScreenComposerRendererContext['dismissBridgeUiSurface'];
}) {
  if (showBridgeRecoveryBanner) {
    return null;
  }

  return (
    <>
      {bannerBridgeUiSurfaces.map((surface) => (
        <BridgeUiBanner
          key={surface.id}
          surface={surface}
          onAction={(nextSurface, action) => {
            void handleBridgeUiAction(nextSurface, action);
          }}
          onDismiss={(nextSurface) => {
            void dismissBridgeUiSurface(nextSurface);
          }}
        />
      ))}
    </>
  );
}

function PendingApprovalView({
  pendingApproval,
  onResolve,
}: {
  pendingApproval: ComposerPendingApproval | null;
  onResolve: MainScreenComposerRendererContext['handleResolveApproval'];
}) {
  return pendingApproval ? (
    <ApprovalBanner approval={pendingApproval} onResolve={onResolve} />
  ) : null;
}

function SlashSuggestionsView({
  showSlashSuggestions,
  slashSuggestions,
  slashSuggestionsMaxHeight,
  setDraft,
  styles,
}: {
  showSlashSuggestions: boolean;
  slashSuggestions: MainScreenComposerRendererContext['slashSuggestions'];
  slashSuggestionsMaxHeight: number;
  setDraft: MainScreenComposerRendererContext['setDraft'];
  styles: MainScreenComposerRendererContext['styles'];
}) {
  if (!showSlashSuggestions) {
    return null;
  }

  return (
    <Animated.ScrollView
      entering={FadeIn.duration(motion.duration.routine).reduceMotion(ReduceMotion.System)}
      exiting={FadeOut.duration(motion.duration.immediate).reduceMotion(ReduceMotion.System)}
      style={[styles.slashSuggestions, { maxHeight: slashSuggestionsMaxHeight }]}
      contentContainerStyle={styles.slashSuggestionsContent}
      keyboardShouldPersistTaps="handled"
      nestedScrollEnabled
    >
      {slashSuggestions.map((command, index) => {
        const suffix = command.argsHint ? ` ${command.argsHint}` : '';
        return (
          <Pressable
            key={`${command.name}-${String(index)}`}
            onPress={() => setDraft(`/${command.name}${command.argsHint ? ' ' : ''}`)}
            style={({ pressed }) => [
              styles.slashSuggestionItem,
              index === slashSuggestions.length - 1 && styles.slashSuggestionItemLast,
              pressed && styles.slashSuggestionItemPressed,
            ]}
          >
            <Text style={styles.slashSuggestionTitle}>{`/${command.name}${suffix}`}</Text>
            <Text style={styles.slashSuggestionSummary} numberOfLines={1}>
              {command.mobileSupported ? command.summary : `${command.summary} · CLI only`}
            </Text>
          </Pressable>
        );
      })}
    </Animated.ScrollView>
  );
}
