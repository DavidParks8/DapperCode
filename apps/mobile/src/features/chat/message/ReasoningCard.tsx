import { Ionicons } from '@expo/vector-icons';
import MaskedView from '@react-native-masked-view/masked-view';
import { LinearGradient } from 'expo-linear-gradient';
import { useMemo, useRef, useState, type ReactNode } from 'react';
import {
  Platform,
  Pressable,
  Text,
  View,
  type LayoutChangeEvent,
  type TextLayoutEvent,
  type TextLayoutLine,
  type ViewStyle,
} from 'react-native';
import Markdown from 'react-native-markdown-display';
import Animated, { FadeIn, FadeOut, LinearTransition, ReduceMotion } from 'react-native-reanimated';

import { controlAccessibilityState, decorativeAccessibilityProps } from '@shared/accessibility';
import { motion, useAppTheme } from '@shared/theme';
import type { createMarkdownRules } from './markdownRules';
import { createReasoningMarkdownStyles } from './markdownStyles';
import { SelectableMessageText } from './Primitives';
import {
  createStyles,
  REASONING_PREVIEW_FADE_HEIGHT,
  REASONING_PREVIEW_LINE_HEIGHT,
} from './styles';
import { stripMarkdownInline } from '../helpers/timeline';
import { summarizeReasoningPreview } from './timelineHelpers';
import type { TimelineEntry } from './types';

export const REASONING_PREVIEW_LINES = 3;
export const REASONING_PREVIEW_MAX_HEIGHT = REASONING_PREVIEW_LINES * REASONING_PREVIEW_LINE_HEIGHT;

const REASONING_PREVIEW_OVERFLOW_EPSILON = 1;
const REASONING_PREVIEW_TAIL_CHAR_LIMIT = 2000;
const MASK_VISIBLE = 'rgba(0, 0, 0, 1)';
const MASK_HIDDEN = 'rgba(0, 0, 0, 0)';
const MASK_COLORS: [string, string] = [MASK_HIDDEN, MASK_VISIBLE];
const VERTICAL_START = { x: 0.5, y: 0 };
const VERTICAL_END = { x: 0.5, y: 1 };
const WEB_TOP_FADE_STYLE = {
  maskImage: `linear-gradient(to bottom, ${MASK_HIDDEN} 0px, ${MASK_VISIBLE} ${String(REASONING_PREVIEW_FADE_HEIGHT)}px, ${MASK_VISIBLE} 100%)`,
  WebkitMaskImage: `linear-gradient(to bottom, ${MASK_HIDDEN} 0px, ${MASK_VISIBLE} ${String(REASONING_PREVIEW_FADE_HEIGHT)}px, ${MASK_VISIBLE} 100%)`,
} as ViewStyle;

interface PreviewWindow {
  text: string;
  truncatedHead: boolean;
}

interface WindowGeometry {
  firstVisibleLineY: number;
  lastVisibleBottom: number;
  lastLineHeight: number;
  minWindowHeight: number;
}

interface PreviewMeasurement {
  text: string;
  clipped: boolean;
  windowHeight: number;
  windowGeometry: WindowGeometry | null;
}

/**
 * Caps very long reasoning traces to a bounded trailing suffix so per-token
 * layout work stays constant while still filling the collapsed sliding window.
 */
export function sliceReasoningPreviewTail(preview: string): PreviewWindow {
  if (preview.length <= REASONING_PREVIEW_TAIL_CHAR_LIMIT) {
    return { text: preview, truncatedHead: false };
  }
  const rawTail = preview.slice(-REASONING_PREVIEW_TAIL_CHAR_LIMIT);
  const firstWhitespace = rawTail.search(/\s/);
  const text =
    firstWhitespace > 0 && firstWhitespace < 80
      ? rawTail.slice(firstWhitespace).trimStart()
      : rawTail;
  return { text: text || rawTail, truncatedHead: true };
}

function resolveReasoningClipped(
  measurement: PreviewMeasurement | null,
  previewWindow: PreviewWindow | null,
): boolean {
  if (previewWindow === null) {
    return false;
  }
  if (previewWindow.truncatedHead) {
    return true;
  }
  if (measurement !== null && measurement.text === previewWindow.text) {
    return measurement.clipped;
  }
  return measurement?.clipped ?? false;
}

/**
 * Uses `contentHeight - firstVisibleLineY` only when `contentHeight` matches the same wrapped
 * layout as `geometry` (within half a line of trailing descent/padding), rejecting 1-line
 * reflow mismatches across resizes, tail-slice shifts, and Dynamic Type changes.
 */
function resolveConsistentWindowHeight(
  geometry: WindowGeometry,
  contentHeight: number | null,
): number {
  const lineSpan = geometry.lastVisibleBottom - geometry.firstVisibleLineY;
  const maxAllowedPadding = Math.min(REASONING_PREVIEW_LINE_HEIGHT, geometry.lastLineHeight) * 0.5;
  const isConsistent =
    contentHeight !== null &&
    contentHeight >= geometry.lastVisibleBottom - REASONING_PREVIEW_OVERFLOW_EPSILON &&
    contentHeight - geometry.lastVisibleBottom <= maxAllowedPadding;
  const rawHeight = isConsistent ? contentHeight - geometry.firstVisibleLineY : lineSpan;
  return Math.max(geometry.minWindowHeight, Math.ceil(rawHeight > 0 ? rawHeight : lineSpan));
}

function readClippedWindowGeometry(lines: readonly TextLayoutLine[]): WindowGeometry | null {
  const firstVisible = lines[lines.length - REASONING_PREVIEW_LINES];
  const lastVisible = lines[lines.length - 1];
  if (
    !firstVisible ||
    !lastVisible ||
    !Number.isFinite(firstVisible.y) ||
    !Number.isFinite(lastVisible.y) ||
    !Number.isFinite(lastVisible.height) ||
    lastVisible.height <= 0
  ) {
    return null;
  }
  const lastVisibleBottom = lastVisible.y + lastVisible.height;
  if (lastVisibleBottom <= firstVisible.y) {
    return null;
  }
  return {
    firstVisibleLineY: firstVisible.y,
    lastVisibleBottom,
    lastLineHeight: lastVisible.height,
    minWindowHeight: 0,
  };
}

function readUnclippedWindowGeometry(lines: readonly TextLayoutLine[]): WindowGeometry | null {
  let maxLineHeight = 0;
  for (const line of lines) {
    if (Number.isFinite(line.height) && line.height > maxLineHeight) {
      maxLineHeight = line.height;
    }
  }
  const lastLine = lines[lines.length - 1];
  if (
    !lastLine ||
    !Number.isFinite(lastLine.y) ||
    !Number.isFinite(lastLine.height) ||
    lastLine.height <= 0
  ) {
    return null;
  }
  const lastVisibleBottom = lastLine.y + lastLine.height;
  const scaledThreeLines = Math.ceil(
    Math.max(REASONING_PREVIEW_LINE_HEIGHT, maxLineHeight) * REASONING_PREVIEW_LINES,
  );
  return {
    firstVisibleLineY: 0,
    lastVisibleBottom,
    lastLineHeight: lastLine.height,
    minWindowHeight: scaledThreeLines,
  };
}

function resolveTextLayoutWindow(
  lines: readonly TextLayoutLine[],
  contentHeight: number | null,
  fallbackWindowHeight: number,
): { windowHeight: number; windowGeometry: WindowGeometry | null } {
  const windowGeometry =
    lines.length > REASONING_PREVIEW_LINES
      ? readClippedWindowGeometry(lines)
      : readUnclippedWindowGeometry(lines);
  if (windowGeometry === null) {
    return { windowHeight: fallbackWindowHeight, windowGeometry: null };
  }
  return {
    windowHeight: resolveConsistentWindowHeight(windowGeometry, contentHeight),
    windowGeometry,
  };
}

function ReasoningCardHeader({
  title,
  canToggle,
  showDetails,
  theme,
  styles,
}: {
  title: string;
  canToggle: boolean;
  showDetails: boolean;
  theme: ReturnType<typeof useAppTheme>;
  styles: ReturnType<typeof createStyles>;
}) {
  return (
    <View style={styles.reasoningHeader}>
      <Ionicons
        {...decorativeAccessibilityProps}
        name="bulb-outline"
        size={13}
        color={theme.colors.textMuted}
      />
      <Text style={styles.reasoningTitle}>{title}</Text>
      {canToggle ? (
        <Ionicons
          {...decorativeAccessibilityProps}
          name={showDetails ? 'chevron-up' : 'chevron-down'}
          size={14}
          color={theme.colors.textMuted}
        />
      ) : null}
    </View>
  );
}

function ReasoningPreviewViewport({
  clipped,
  windowHeight,
  styles,
  children,
}: {
  clipped: boolean;
  windowHeight: number;
  styles: ReturnType<typeof createStyles>;
  children: ReactNode;
}) {
  const maskElement = useMemo(
    () => (
      <View style={styles.reasoningPreviewMask}>
        <LinearGradient
          colors={MASK_COLORS}
          start={VERTICAL_START}
          end={VERTICAL_END}
          style={styles.reasoningPreviewMaskTop}
          testID="reasoning-preview-fade-top"
        />
        <View style={styles.reasoningPreviewMaskBody} />
      </View>
    ),
    [styles],
  );
  if (!clipped) {
    return (
      <View
        testID="reasoning-preview-viewport"
        style={[styles.reasoningPreviewViewport, { maxHeight: windowHeight }]}
      >
        {children}
      </View>
    );
  }
  if (Platform.OS === 'web') {
    return (
      <View
        testID="reasoning-preview-viewport"
        style={[styles.reasoningPreviewViewport, WEB_TOP_FADE_STYLE, { height: windowHeight }]}
      >
        {children}
      </View>
    );
  }
  return (
    <MaskedView
      testID="reasoning-preview-viewport"
      style={[styles.reasoningPreviewViewport, { height: windowHeight }]}
      maskElement={maskElement}
    >
      <View style={styles.reasoningPreviewClip}>{children}</View>
    </MaskedView>
  );
}

function ReasoningCardPreview({
  preview,
  pending,
  showDetails,
  clipped,
  windowHeight,
  onPreviewTextLayout,
  onPreviewMeasureLayout,
  styles,
}: {
  preview: string | null;
  pending: boolean;
  showDetails: boolean;
  clipped: boolean;
  windowHeight: number;
  onPreviewTextLayout: (event: TextLayoutEvent) => void;
  onPreviewMeasureLayout: (event: LayoutChangeEvent) => void;
  styles: ReturnType<typeof createStyles>;
}) {
  if (!pending || showDetails || !preview) {
    return null;
  }
  return (
    <View style={styles.reasoningPreviewContainer}>
      <ReasoningPreviewViewport clipped={clipped} windowHeight={windowHeight} styles={styles}>
        <SelectableMessageText
          testID="reasoning-preview-text"
          style={[styles.reasoningPreview, clipped && styles.reasoningPreviewStickyEnd]}
        >
          {preview}
        </SelectableMessageText>
      </ReasoningPreviewViewport>
      <Text
        {...decorativeAccessibilityProps}
        aria-hidden
        style={[styles.reasoningPreview, styles.reasoningPreviewMeasure]}
        onLayout={onPreviewMeasureLayout}
        onTextLayout={onPreviewTextLayout}
      >
        {preview}
      </Text>
    </View>
  );
}

function ReasoningCardDetails({
  entry,
  showDetails,
  styles,
  markdownStyles,
  markdownRules,
}: {
  entry: TimelineEntry;
  showDetails: boolean;
  styles: ReturnType<typeof createStyles>;
  markdownStyles: ReturnType<typeof createReasoningMarkdownStyles>;
  markdownRules: ReturnType<typeof createMarkdownRules>;
}) {
  if (!showDetails) {
    return null;
  }
  return (
    <Animated.View
      testID="reasoning-detail"
      entering={FadeIn.duration(motion.duration.routine).reduceMotion(ReduceMotion.System)}
      exiting={FadeOut.duration(motion.duration.routine).reduceMotion(ReduceMotion.System)}
      style={styles.reasoningDetailWrap}
    >
      <Markdown style={markdownStyles} rules={markdownRules}>
        {entry.details.join('\n')}
      </Markdown>
    </Animated.View>
  );
}

function isSameWindowGeometry(a: WindowGeometry | null, b: WindowGeometry | null): boolean {
  if (a === b) {
    return true;
  }
  if (a === null || b === null) {
    return false;
  }
  return (
    a.firstVisibleLineY === b.firstVisibleLineY &&
    a.lastVisibleBottom === b.lastVisibleBottom &&
    a.lastLineHeight === b.lastLineHeight &&
    a.minWindowHeight === b.minWindowHeight
  );
}

function useReasoningPreviewMeasurement(previewWindow: PreviewWindow | null) {
  const [measurement, setMeasurement] = useState<PreviewMeasurement | null>(null);
  const latestContentHeightRef = useRef<number | null>(null);

  const onPreviewTextLayout = (event: TextLayoutEvent) => {
    if (previewWindow === null) {
      return;
    }
    const text = previewWindow.text;
    const lines = event.nativeEvent.lines;
    const clippedNow = previewWindow.truncatedHead || lines.length > REASONING_PREVIEW_LINES;
    const contentHeight = latestContentHeightRef.current;
    setMeasurement((previous) => {
      const resolved = resolveTextLayoutWindow(
        lines,
        contentHeight,
        previous?.windowHeight ?? REASONING_PREVIEW_MAX_HEIGHT,
      );
      if (
        previous !== null &&
        previous.text === text &&
        previous.clipped === clippedNow &&
        previous.windowHeight === resolved.windowHeight &&
        isSameWindowGeometry(previous.windowGeometry, resolved.windowGeometry)
      ) {
        return previous;
      }
      return {
        text,
        clipped: clippedNow,
        windowHeight: resolved.windowHeight,
        windowGeometry: resolved.windowGeometry,
      };
    });
  };

  const onPreviewMeasureLayout = (event: LayoutChangeEvent) => {
    if (previewWindow === null) {
      return;
    }
    const contentHeight = event.nativeEvent.layout.height;
    if (!Number.isFinite(contentHeight) || contentHeight <= 0) {
      return;
    }
    const text = previewWindow.text;
    latestContentHeightRef.current = contentHeight;
    if (Platform.OS === 'web') {
      const clippedNow =
        previewWindow.truncatedHead ||
        contentHeight > REASONING_PREVIEW_MAX_HEIGHT + REASONING_PREVIEW_OVERFLOW_EPSILON;
      setMeasurement((previous) =>
        previous !== null &&
        previous.text === text &&
        previous.clipped === clippedNow &&
        previous.windowHeight === REASONING_PREVIEW_MAX_HEIGHT
          ? previous
          : {
              text,
              clipped: clippedNow,
              windowHeight: REASONING_PREVIEW_MAX_HEIGHT,
              windowGeometry: null,
            },
      );
      return;
    }
    setMeasurement((previous) => {
      if (previous === null || previous.text !== text || previous.windowGeometry === null) {
        return previous;
      }
      const nextWindowHeight = resolveConsistentWindowHeight(
        previous.windowGeometry,
        contentHeight,
      );
      if (nextWindowHeight === previous.windowHeight) {
        return previous;
      }
      return { ...previous, windowHeight: nextWindowHeight };
    });
  };

  // While a changed preview is re-measured, keep the previous result so the
  // toggle affordance and sliding window do not flicker mid-stream.
  const clipped = resolveReasoningClipped(measurement, previewWindow);
  const windowHeight = measurement?.windowHeight ?? REASONING_PREVIEW_MAX_HEIGHT;
  return { clipped, windowHeight, onPreviewTextLayout, onPreviewMeasureLayout };
}

export function ReasoningEntryCard({
  entry,
  pending,
  markdownRules,
}: {
  entry: TimelineEntry;
  pending: boolean;
  markdownRules: ReturnType<typeof createMarkdownRules>;
}) {
  const theme = useAppTheme();
  const styles = useMemo(() => createStyles(theme), [theme]);
  const [expanded, setExpanded] = useState(false);

  const rawPreview = entry.details.length > 0 ? summarizeReasoningPreview(entry.details) : null;
  const strippedPreview = rawPreview ? stripMarkdownInline(rawPreview).trim() : '';
  const preview = strippedPreview || null;
  const previewWindow = useMemo(
    () => (preview ? sliceReasoningPreviewTail(preview) : null),
    [preview],
  );
  const markdownStyles = useMemo(() => createReasoningMarkdownStyles(theme), [theme]);
  const { clipped, windowHeight, onPreviewTextLayout, onPreviewMeasureLayout } =
    useReasoningPreviewMeasurement(previewWindow);
  const canToggle = previewWindow !== null && (!pending || clipped);
  const showDetails = expanded && canToggle;

  return (
    <Animated.View
      layout={LinearTransition.duration(motion.duration.layout).reduceMotion(ReduceMotion.System)}
    >
      <Pressable
        testID="reasoning-card"
        disabled={!canToggle}
        onPress={() => setExpanded((previous) => !previous)}
        style={({ pressed }) => [
          styles.reasoningCard,
          canToggle && styles.reasoningCardInteractive,
          pressed && canToggle && styles.reasoningCardPressed,
        ]}
        accessibilityRole="button"
        accessibilityLabel={entry.title}
        accessibilityHint={
          canToggle ? `${showDetails ? 'Hides' : 'Shows'} reasoning details` : undefined
        }
        accessibilityState={controlAccessibilityState({
          disabled: !canToggle,
          expanded: canToggle ? showDetails : undefined,
        })}
      >
        <ReasoningCardHeader
          title={entry.title}
          canToggle={canToggle}
          showDetails={showDetails}
          theme={theme}
          styles={styles}
        />
        <ReasoningCardPreview
          preview={previewWindow?.text ?? null}
          pending={pending}
          showDetails={showDetails}
          clipped={clipped}
          windowHeight={windowHeight}
          onPreviewTextLayout={onPreviewTextLayout}
          onPreviewMeasureLayout={onPreviewMeasureLayout}
          styles={styles}
        />
        <ReasoningCardDetails
          entry={entry}
          showDetails={showDetails}
          styles={styles}
          markdownStyles={markdownStyles}
          markdownRules={markdownRules}
        />
        {pending && canToggle ? (
          <Text style={styles.reasoningToggleText}>
            {showDetails ? 'Tap to hide thinking' : 'Tap to show thinking'}
          </Text>
        ) : null}
      </Pressable>
    </Animated.View>
  );
}
