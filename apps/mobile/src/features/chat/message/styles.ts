import { StyleSheet } from 'react-native';

import type { AppTheme } from '@shared/theme';

const SUBAGENT_CARD_HEADER_HEIGHT = 20;
const SUBAGENT_CARD_DETAIL_LINE_HEIGHT = 16;
const SUBAGENT_CARD_FOOTER_HEIGHT = 18;
const SUBAGENT_CARD_DETAIL_ROW_GAP = 2;
const SUBAGENT_CARD_DETAIL_ROWS = 2;

export const REASONING_PREVIEW_LINE_HEIGHT = 17;
export const REASONING_PREVIEW_FADE_HEIGHT = 14;

/**
 * A sub-agent card is the same height whatever the sub-agent is doing.
 *
 * Vertical padding (`spacing.sm + 1`, twice) plus the header, the two detail rows and their gap,
 * plus the footer button and the gap above it.
 */
export const SUBAGENT_CARD_HEIGHT =
  (8 + 1) * 2 +
  SUBAGENT_CARD_HEADER_HEIGHT +
  4 +
  SUBAGENT_CARD_DETAIL_LINE_HEIGHT * SUBAGENT_CARD_DETAIL_ROWS +
  SUBAGENT_CARD_DETAIL_ROW_GAP * (SUBAGENT_CARD_DETAIL_ROWS - 1) +
  4 +
  SUBAGENT_CARD_FOOTER_HEIGHT;

export const createStyles = (theme: AppTheme) =>
  StyleSheet.create({
    messageWrapper: { maxWidth: '100%' },
    messageWrapperUser: { alignSelf: 'flex-end', maxWidth: '92%' },
    messageWrapperAssistant: { alignSelf: 'flex-start', width: '100%' },
    messageWrapperFullWidth: { alignSelf: 'stretch', maxWidth: '100%' },
    userBubble: {
      backgroundColor: theme.colors.userBubble,
      borderWidth: StyleSheet.hairlineWidth,
      borderColor: theme.colors.userBubbleBorder,
      borderRadius: theme.radius.lg,
      paddingHorizontal: theme.spacing.lg,
      paddingVertical: theme.spacing.md,
      ...(theme.isDark ? {} : { boxShadow: '0px 3px 10px rgba(15, 31, 54, 0.08)' }),
    },
    userBubbleWithAttachments: { minWidth: 196 },
    userBubbleContent: { gap: theme.spacing.sm },
    assistantContent: { gap: theme.spacing.xs },
    userMessageText: {
      ...theme.typography.body,
      color: theme.colors.userBubbleText,
    },
    userInlineMentionText: {
      color: theme.colors.userBubbleText,
      backgroundColor: theme.colors.userBubbleInset,
      borderColor: theme.colors.userBubbleInset,
      borderWidth: StyleSheet.hairlineWidth,
      borderRadius: theme.radius.sm,
      paddingHorizontal: 3,
      overflow: 'hidden',
    },
    userInlineSlashCommandText: {
      color: theme.colors.userBubbleText,
      backgroundColor: theme.colors.userBubbleInset,
      borderColor: theme.colors.userBubbleInset,
      borderWidth: StyleSheet.hairlineWidth,
      borderRadius: theme.radius.sm,
      paddingHorizontal: 4,
      fontWeight: '600',
      overflow: 'hidden',
    },
    userFileChip: {
      flexDirection: 'row',
      alignItems: 'center',
      alignSelf: 'flex-start',
      gap: theme.spacing.xs,
      borderRadius: theme.radius.sm,
      borderWidth: StyleSheet.hairlineWidth,
      borderColor: theme.colors.userBubbleInset,
      backgroundColor: theme.colors.userBubbleInset,
      paddingHorizontal: theme.spacing.sm,
      paddingVertical: theme.spacing.xs,
      maxWidth: '100%',
    },
    userFileChipText: {
      ...theme.typography.caption,
      lineHeight: 16,
      color: theme.colors.userBubbleSecondaryText,
      flexShrink: 1,
    },
    markdownImage: {
      width: '100%',
      borderRadius: theme.radius.sm,
      marginVertical: theme.spacing.sm,
      backgroundColor: theme.colors.bgInput,
    },
    markdownImagePressable: { alignSelf: 'stretch' },
    markdownImagePressablePressed: { opacity: 0.88 },
    markdownImageFallback: { minHeight: 120, maxHeight: 260 },
    imageViewerModalRoot: { flex: 1, backgroundColor: '#000000' },
    imageViewerCloseButtonFloating: { position: 'absolute', zIndex: 3 },
    imageViewerCloseButton: {
      width: 48,
      height: 48,
      borderRadius: 24,
      alignItems: 'center',
      justifyContent: 'center',
      backgroundColor: 'rgba(255, 255, 255, 0.16)',
      borderWidth: StyleSheet.hairlineWidth,
      borderColor: 'rgba(255, 255, 255, 0.24)',
    },
    imageViewerCloseButtonPressed: { opacity: 0.84 },
    imageViewerScroll: { flex: 1 },
    imageViewerScrollContent: { alignItems: 'center', justifyContent: 'center' },
    imageViewerStage: { alignItems: 'center', justifyContent: 'center' },
    imageViewerImage: { backgroundColor: '#000000' },
    timelineCardStack: { gap: theme.spacing.sm },
    subAgentCardStack: { gap: theme.spacing.xs + 2 },
    reasoningStack: { gap: theme.spacing.xs },
    reasoningCard: {
      borderRadius: theme.radius.md,
      borderWidth: StyleSheet.hairlineWidth,
      borderColor: theme.colors.borderLight,
      backgroundColor: theme.colors.bgCanvasAccent,
      paddingHorizontal: theme.spacing.md,
      paddingVertical: theme.spacing.sm + 1,
    },
    reasoningCardInteractive: { overflow: 'hidden' },
    reasoningCardPressed: { opacity: 0.84 },
    reasoningHeader: { flexDirection: 'row', alignItems: 'center', gap: theme.spacing.sm },
    reasoningTitle: {
      ...theme.typography.caption,
      color: theme.colors.textSecondary,
      letterSpacing: 0,
      textTransform: 'none',
      flex: 1,
    },
    reasoningPreviewContainer: {
      marginTop: theme.spacing.xs,
    },
    reasoningPreviewViewport: {
      overflow: 'hidden',
    },
    reasoningPreviewClip: {
      flex: 1,
      overflow: 'hidden',
    },
    reasoningPreviewMask: {
      flex: 1,
    },
    reasoningPreviewMaskTop: {
      height: REASONING_PREVIEW_FADE_HEIGHT,
    },
    reasoningPreviewMaskBody: {
      flex: 1,
      backgroundColor: 'rgba(0, 0, 0, 1)',
    },
    reasoningPreview: {
      ...theme.typography.caption,
      color: theme.colors.textMuted,
      lineHeight: REASONING_PREVIEW_LINE_HEIGHT,
    },
    reasoningPreviewStickyEnd: {
      position: 'absolute',
      left: 0,
      right: 0,
      bottom: 0,
    },
    reasoningPreviewMeasure: {
      position: 'absolute',
      left: 0,
      right: 0,
      top: 0,
      opacity: 0,
      pointerEvents: 'none',
    },
    reasoningDetailWrap: { marginTop: theme.spacing.xs, gap: theme.spacing.xs },
    reasoningToggleText: {
      ...theme.typography.caption,
      color: theme.colors.textMuted,
      marginTop: theme.spacing.xs,
    },
    messageActionRow: {
      flexDirection: 'row',
      alignItems: 'center',
      alignSelf: 'flex-start',
      marginTop: theme.spacing.xs,
      marginLeft: -theme.spacing.xs,
    },
    messageActionButton: {
      alignItems: 'center',
      justifyContent: 'center',
      width: 30,
      height: 30,
      borderRadius: theme.radius.full,
    },
    messageActionButtonPressed: { opacity: 0.6, backgroundColor: theme.colors.bgItem },
    // Covers the whole screen so the panel can overlay the header and composer, not just the
    // transcript row that owns the info button.
    responseUsageOverlayRoot: {
      position: 'absolute',
      top: 0,
      right: 0,
      bottom: 0,
      left: 0,
      zIndex: 10,
      elevation: 10,
    },
    // Catches a tap anywhere outside the panel. It also blocks scrolling, which keeps the
    // transcript from sliding out from under the anchor the panel was placed against.
    responseUsageBackdrop: { position: 'absolute', top: 0, right: 0, bottom: 0, left: 0 },
    // Positioned against the anchor at runtime; see `resolveResponseUsagePlacement`.
    responseUsagePopover: {
      position: 'absolute',
      boxShadow: theme.isDark
        ? '0 12px 24px rgba(0, 0, 0, 0.36)'
        : '0 10px 22px rgba(15, 31, 54, 0.16)',
    },
    // Parks the first, unmeasured frame off screen. Fading it instead would be fatal: UIKit stops
    // rendering the glass material once the view or an ancestor hits zero opacity.
    responseUsagePopoverMeasuring: { left: -9999 },
    // GlassSurface owns the fill and border here, so this style carries layout only.
    responseUsageCard: {
      paddingVertical: theme.spacing.sm,
      paddingHorizontal: theme.spacing.md,
      borderRadius: theme.radius.lg,
      borderCurve: 'continuous',
      borderWidth: StyleSheet.hairlineWidth,
      overflow: 'hidden',
    },
    // The readings settle into the formed shape separately from it, so they own their own spacing.
    responseUsageContent: {
      gap: theme.spacing.xs,
    },
    responseUsageRow: {
      flexDirection: 'row',
      alignItems: 'baseline',
      gap: theme.spacing.md,
    },
    responseUsageLabel: {
      ...theme.typography.metadata,
      color: theme.colors.textMuted,
      // Keeps the values in one column whatever the label reads.
      width: 52,
    },
    responseUsageValue: {
      ...theme.typography.metadata,
      color: theme.colors.textPrimary,
      flexShrink: 1,
    },
    selectTextRoot: { flex: 1, backgroundColor: theme.colors.bgElevated },
    selectTextHeader: {
      flexDirection: 'row',
      alignItems: 'center',
      justifyContent: 'space-between',
      paddingHorizontal: theme.spacing.lg,
      paddingVertical: theme.spacing.md,
      borderBottomWidth: StyleSheet.hairlineWidth,
      borderBottomColor: theme.colors.borderLight,
    },
    selectTextTitle: { ...theme.typography.headline, color: theme.colors.textPrimary },
    selectTextCloseButton: {
      alignItems: 'center',
      justifyContent: 'center',
      width: 32,
      height: 32,
      borderRadius: theme.radius.full,
    },
    // Selection shows the same prose the transcript shows, so it stays on the app's body face
    // rather than the monospace one reserved for code blocks and terminal output.
    selectTextInput: {
      flex: 1,
      paddingHorizontal: theme.spacing.lg,
      paddingVertical: theme.spacing.md,
      ...theme.typography.body,
      color: theme.colors.textPrimary,
    },
    localPreviewLinkList: { marginTop: theme.spacing.sm, gap: theme.spacing.xs },
    localPreviewLink: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: theme.spacing.sm,
      alignSelf: 'flex-start',
      borderRadius: theme.radius.md,
      borderWidth: StyleSheet.hairlineWidth,
      borderColor: theme.colors.borderLight,
      backgroundColor: theme.colors.bgItem,
      paddingHorizontal: theme.spacing.md,
      paddingVertical: theme.spacing.sm,
      maxWidth: '100%',
    },
    localPreviewLinkPressed: { opacity: 0.84 },
    localPreviewLinkText: {
      ...theme.typography.caption,
      color: theme.colors.textPrimary,
      flexShrink: 1,
    },
    systemNoticeRow: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: theme.spacing.sm,
      alignSelf: 'stretch',
      marginVertical: theme.spacing.xs,
    },
    systemNoticeLine: {
      flex: 1,
      minWidth: 16,
      height: StyleSheet.hairlineWidth,
      backgroundColor: theme.colors.borderLight,
    },
    systemNoticeBadge: {
      flexShrink: 1,
      borderRadius: theme.radius.full,
      borderWidth: StyleSheet.hairlineWidth,
      borderColor: theme.colors.borderLight,
      backgroundColor: theme.colors.bgItem,
      paddingHorizontal: theme.spacing.md,
      paddingVertical: 5,
    },
    systemNoticeText: {
      ...theme.typography.caption,
      color: theme.colors.textMuted,
      fontWeight: '600',
      textAlign: 'center',
    },
    compactionRow: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: theme.spacing.sm,
      alignSelf: 'stretch',
      marginVertical: theme.spacing.xs,
    },
    compactionLine: {
      flex: 1,
      height: StyleSheet.hairlineWidth,
      backgroundColor: theme.colors.borderLight,
    },
    compactionBadge: {
      borderRadius: theme.radius.full,
      borderWidth: StyleSheet.hairlineWidth,
      borderColor: theme.colors.borderLight,
      backgroundColor: theme.colors.bgItem,
      paddingHorizontal: theme.spacing.md,
      paddingVertical: 5,
    },
    compactionText: {
      ...theme.typography.caption,
      color: theme.colors.textMuted,
      fontWeight: '600',
    },
    scrollableRowTextViewport: { flex: 1, minWidth: 0, overflow: 'hidden' },
    scrollableRowTextScroll: { width: '100%' },
    scrollableRowTextContent: { flexDirection: 'row' },
    scrollableRowText: { flex: 0, flexShrink: 0, paddingRight: theme.spacing.lg },
    scrollableRowTextFade: { position: 'absolute', top: 0, bottom: 0, width: 24 },
    scrollableRowTextFadeLeft: { left: 0 },
    scrollableRowTextFadeRight: { right: 0 },
    computerUseTrace: {
      borderRadius: theme.radius.md,
      borderWidth: StyleSheet.hairlineWidth,
      borderColor: theme.colors.borderLight,
      backgroundColor: theme.colors.bgItem,
      paddingHorizontal: theme.spacing.sm + 2,
      paddingVertical: theme.spacing.sm + 2,
      gap: theme.spacing.sm,
    },
    computerUseTraceSummaryRow: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: theme.spacing.xs,
      paddingHorizontal: 2,
    },
    computerUseTraceSummaryText: {
      ...theme.typography.metadata,
      fontWeight: '600',
    },
    computerUseTraceStepList: { gap: theme.spacing.xs + 2 },
    computerUseTraceStep: { gap: theme.spacing.xs },
    computerUseTraceStepBody: { flex: 1, gap: theme.spacing.xs },
    computerUseTraceStepTopRow: {
      flexDirection: 'row',
      alignItems: 'center',
      flexWrap: 'wrap',
      gap: theme.spacing.xs,
    },
    computerUseTraceAction: {
      ...theme.typography.caption,
      color: theme.colors.textPrimary,
      fontWeight: '600',
    },
    computerUseTraceInlineMeta: {
      ...theme.typography.metadata,
      flexShrink: 1,
    },
    subAgentCard: {
      borderRadius: theme.radius.md,
      borderWidth: StyleSheet.hairlineWidth,
      borderColor: theme.colors.subAgentBorder,
      backgroundColor: theme.colors.subAgentBg,
      paddingHorizontal: theme.spacing.md,
      paddingVertical: theme.spacing.sm + 1,
      // Every row below is a fixed height, so a sub-agent streaming progress never resizes the
      // card. A card that grows and shrinks makes the transcript jump and cancels the tap that
      // opens the sub-agent.
      height: SUBAGENT_CARD_HEIGHT,
    },
    // The whole card opens the sub-agent. A footer-sized target is easy to miss on a card that
    // repaints while the sub-agent works, so the press area spans everything except the
    // horizontally scrollable "Latest" row, which owns its own touches.
    subAgentCardBody: { flex: 1 },
    subAgentCardBodyPressed: { opacity: 0.6 },
    subAgentCardError: {
      borderColor: theme.colors.statusError,
      backgroundColor: theme.colors.errorBg,
    },
    subAgentHeader: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: theme.spacing.sm,
      height: SUBAGENT_CARD_HEADER_HEIGHT,
    },
    // A spinner and a status glyph have different intrinsic sizes, so both sit in one fixed slot.
    subAgentHeaderIcon: {
      width: SUBAGENT_CARD_HEADER_HEIGHT,
      height: SUBAGENT_CARD_HEADER_HEIGHT,
      alignItems: 'center',
      justifyContent: 'center',
    },
    subAgentTitle: {
      ...theme.typography.caption,
      color: theme.colors.textPrimary,
      flex: 1,
    },
    subAgentDetailWrap: { marginTop: theme.spacing.xs, paddingLeft: theme.spacing.lg + 2, gap: 2 },
    subAgentDetailRow: {
      flexDirection: 'row',
      minWidth: 0,
      height: SUBAGENT_CARD_DETAIL_LINE_HEIGHT,
    },
    subAgentDetailLine: {
      ...theme.typography.caption,
      color: theme.colors.textMuted,
      lineHeight: SUBAGENT_CARD_DETAIL_LINE_HEIGHT,
      minWidth: 0,
    },
    subAgentOpenHint: {
      flexDirection: 'row',
      alignItems: 'center',
      justifyContent: 'flex-end',
      gap: 3,
      marginTop: 4,
      height: SUBAGENT_CARD_FOOTER_HEIGHT,
    },
    subAgentOpenHintText: {
      ...theme.typography.caption,
      color: theme.colors.subAgentAccent,
      fontWeight: '600',
    },
    timelineCard: {
      borderRadius: theme.radius.md,
      borderWidth: StyleSheet.hairlineWidth,
      borderColor: theme.colors.borderLight,
      backgroundColor: theme.colors.bgItem,
      paddingHorizontal: theme.spacing.md,
      paddingVertical: theme.spacing.sm + 2,
    },
    timelineCardError: {
      borderColor: theme.colors.statusError,
      backgroundColor: theme.colors.errorBg,
    },
    timelineCardInteractive: { overflow: 'hidden' },
    timelineCardPressed: { opacity: 0.82 },
    timelineHeader: { flexDirection: 'row', alignItems: 'center', gap: theme.spacing.sm },
    timelineTitle: {
      ...theme.typography.caption,
      color: theme.colors.textPrimary,
      flex: 1,
    },
    timelineTitleMono: { fontFamily: theme.fonts.monoRegular },
    timelineDetailWrap: {
      marginTop: theme.spacing.xs,
      borderTopWidth: StyleSheet.hairlineWidth,
      borderTopColor: theme.colors.borderLight,
      paddingTop: theme.spacing.xs,
      gap: 2,
    },
    timelineToggleText: {
      ...theme.typography.caption,
      color: theme.colors.textMuted,
      marginTop: theme.spacing.xs,
    },
    timelineDetailLine: {
      ...theme.typography.mono,
      lineHeight: 16,
      color: theme.colors.textSecondary,
    },
  });
