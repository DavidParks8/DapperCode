import MaskedView from '@react-native-masked-view/masked-view';
import { Platform, StyleSheet, Text, type TextLayoutLine } from 'react-native';
import renderer, { act, type ReactTestInstance, type ReactTestRenderer } from 'react-test-renderer';

import { AppThemeProvider, createAppTheme } from '@shared/theme';
import { createMarkdownRules } from './markdownRules';
import {
  REASONING_PREVIEW_LINES,
  REASONING_PREVIEW_MAX_HEIGHT,
  ReasoningEntryCard,
  sliceReasoningPreviewTail,
} from './ReasoningCard';
import { summarizeReasoningPreview } from './timelineHelpers';
import type { TimelineEntry } from './types';

jest.mock('@expo/vector-icons', () => ({ Ionicons: () => null }));

type Queryable = ReactTestInstance & {
  type: unknown;
  props: Record<string, unknown>;
  children: unknown[];
  findAll(predicate: (node: Queryable) => boolean): Queryable[];
  findAllByProps(props: Record<string, unknown>): Queryable[];
  findAllByType(type: unknown): Queryable[];
};
type QueryableRenderer = ReactTestRenderer & { root: Queryable };

const theme = createAppTheme('dark');
const markdownRules = createMarkdownRules(null, null, undefined, { selectable: false });

function renderCard(entry: TimelineEntry, pending: boolean): QueryableRenderer {
  let tree: ReactTestRenderer | undefined;
  act(() => {
    tree = renderer.create(
      <AppThemeProvider theme={theme}>
        <ReasoningEntryCard entry={entry} pending={pending} markdownRules={markdownRules} />
      </AppThemeProvider>,
    );
  });
  if (!tree) {
    throw new Error('Expected rendered ReasoningEntryCard');
  }
  return tree as QueryableRenderer;
}

function updateCard(tree: QueryableRenderer, entry: TimelineEntry, pending: boolean): void {
  act(() => {
    tree.update(
      <AppThemeProvider theme={theme}>
        <ReasoningEntryCard entry={entry} pending={pending} markdownRules={markdownRules} />
      </AppThemeProvider>,
    );
  });
}

function flattenText(node: Queryable): string {
  return node.children
    .map((child) =>
      typeof child === 'string' || typeof child === 'number'
        ? String(child)
        : flattenText(child as Queryable),
    )
    .join('');
}

function hasText(root: Queryable, text: string): boolean {
  return root.findAll((node) => node.type === Text && flattenText(node).includes(text)).length > 0;
}

function findMeasurer(root: Queryable): Queryable {
  const node = root.findAll(
    (candidate) => candidate.type === Text && typeof candidate.props['onTextLayout'] === 'function',
  )[0];
  if (!node) {
    throw new Error('Expected hidden reasoning preview measurer');
  }
  return node;
}

function emitTextLayout(root: Queryable, lines: Array<Partial<TextLayoutLine>>): void {
  const measurer = findMeasurer(root);
  act(() => {
    (measurer.props['onTextLayout'] as (event: { nativeEvent: { lines: unknown[] } }) => void)({
      nativeEvent: { lines },
    });
  });
}

function emitMeasureLayout(root: Queryable, height: number): void {
  const measurer = findMeasurer(root);
  act(() => {
    (
      measurer.props['onLayout'] as (event: { nativeEvent: { layout: { height: number } } }) => void
    )({
      nativeEvent: { layout: { height } },
    });
  });
}

function makeLines(count: number, lineHeight = 17): Array<Partial<TextLayoutLine>> {
  return Array.from({ length: count }, (_, index) => ({
    text: `line ${String(index + 1)}`,
    x: 0,
    y: index * lineHeight,
    width: 300,
    height: lineHeight,
  }));
}

describe('ReasoningEntryCard sticky-end sliding window', () => {
  it('anchors overflowing pending reasoning to the bottom of the sliding window instead of head-truncating', () => {
    const entry: TimelineEntry = {
      title: 'Reasoning',
      details: [
        'Beginning of the reasoning trace that should scroll out of view as newer reasoning arrives at the tail.',
      ],
    };
    const tree = renderCard(entry, true);
    const root = tree.root;

    // Short measurement: 2 lines, stays unclipped and non-interactive.
    emitTextLayout(root, makeLines(2));
    const initialText = root.findAllByProps({ testID: 'reasoning-preview-text' })[0];
    expect(initialText?.props['numberOfLines']).toBeUndefined();
    expect(StyleSheet.flatten(initialText?.props['style'])).not.toMatchObject({
      position: 'absolute',
      bottom: 0,
    });
    expect(root.findAllByType(MaskedView)).toHaveLength(0);
    expect(hasText(root, 'Tap to show thinking')).toBe(false);

    // Overflowing measurement: 6 lines -> switches to a bottom-sticky 3-line window with top fade.
    emitMeasureLayout(root, 6 * 17);
    emitTextLayout(root, makeLines(6));

    const previewText = root.findAllByProps({ testID: 'reasoning-preview-text' })[0];
    expect(previewText?.props['numberOfLines']).toBeUndefined();
    expect(StyleSheet.flatten(previewText?.props['style'])).toMatchObject({
      position: 'absolute',
      left: 0,
      right: 0,
      bottom: 0,
    });

    const viewport = root.findAllByProps({ testID: 'reasoning-preview-viewport' })[0];
    expect(StyleSheet.flatten(viewport?.props['style'])).toMatchObject({
      overflow: 'hidden',
      height: REASONING_PREVIEW_MAX_HEIGHT,
    });
    expect(root.findAllByType(MaskedView)).toHaveLength(1);
    expect(hasText(root, 'Tap to show thinking')).toBe(true);

    const card = root.findAllByProps({ testID: 'reasoning-card' })[0];
    expect(card?.props['accessibilityState']).toEqual({ disabled: false, expanded: false });

    act(() => tree.unmount());
  });

  it('keeps the sliding window sticky to the end without flickering as new reasoning deltas stream in', () => {
    const firstEntry: TimelineEntry = {
      title: 'Reasoning',
      details: ['Step 1: inspect snapshot. Step 2: check delta ordering.'],
    };
    const tree = renderCard(firstEntry, true);
    const root = tree.root;

    emitTextLayout(root, makeLines(5));
    expect(hasText(root, 'Tap to show thinking')).toBe(true);

    // Stream a newer delta; before re-measurement fires, the window must stay sticky and toggleable.
    const nextEntry: TimelineEntry = {
      title: 'Reasoning',
      details: [
        'Step 1: inspect snapshot. Step 2: check delta ordering. Step 3: latest streamed tail.',
      ],
    };
    updateCard(tree, nextEntry, true);

    const midStreamText = root.findAllByProps({ testID: 'reasoning-preview-text' })[0];
    expect(flattenText(midStreamText as Queryable)).toContain('Step 3: latest streamed tail.');
    expect(StyleSheet.flatten(midStreamText?.props['style'])).toMatchObject({
      position: 'absolute',
      bottom: 0,
    });
    expect(hasText(root, 'Tap to show thinking')).toBe(true);

    // Re-measure with 7 lines at a scaled Dynamic Type line height (24px -> 72px 3-line window).
    emitMeasureLayout(root, 7 * 24);
    emitTextLayout(root, makeLines(7, 24));
    const viewport = root.findAllByProps({ testID: 'reasoning-preview-viewport' })[0];
    expect(StyleSheet.flatten(viewport?.props['style'])).toMatchObject({
      height: REASONING_PREVIEW_LINES * 24,
    });

    // Tapping expands full reasoning; tapping again returns to the live sticky-end window.
    const card = root.findAllByProps({ testID: 'reasoning-card' })[0];
    act(() => {
      (card?.props['onPress'] as () => void)();
    });
    expect(root.findAllByProps({ testID: 'reasoning-preview-viewport' })).toHaveLength(0);
    expect(root.findAllByProps({ testID: 'reasoning-detail' }).length).toBeGreaterThan(0);
    expect(hasText(root, 'Tap to hide thinking')).toBe(true);

    act(() => {
      (card?.props['onPress'] as () => void)();
    });
    expect(root.findAllByProps({ testID: 'reasoning-preview-viewport' }).length).toBeGreaterThan(0);
    expect(hasText(root, 'Tap to show thinking')).toBe(true);
    expect(
      StyleSheet.flatten(
        root.findAllByProps({ testID: 'reasoning-preview-text' })[0]?.props['style'],
      ),
    ).toMatchObject({ position: 'absolute', bottom: 0 });

    act(() => tree.unmount());
  });

  it('measures overflow via onLayout and uses a CSS top fade instead of MaskedView on web', () => {
    const originalOs = Platform.OS;
    Object.defineProperty(Platform, 'OS', { value: 'web', configurable: true });
    try {
      const tree = renderCard(
        { title: 'Reasoning', details: ['Streaming long trace on web viewport.'] },
        true,
      );
      const root = tree.root;

      emitMeasureLayout(root, REASONING_PREVIEW_MAX_HEIGHT + 34);

      expect(root.findAllByType(MaskedView)).toHaveLength(0);
      const viewport = root.findAllByProps({ testID: 'reasoning-preview-viewport' })[0];
      expect(StyleSheet.flatten(viewport?.props['style'])).toMatchObject({
        overflow: 'hidden',
        height: REASONING_PREVIEW_MAX_HEIGHT,
      });
      const previewText = root.findAllByProps({ testID: 'reasoning-preview-text' })[0];
      expect(StyleSheet.flatten(previewText?.props['style'])).toMatchObject({
        position: 'absolute',
        bottom: 0,
      });
      expect(hasText(root, 'Tap to show thinking')).toBe(true);

      act(() => tree.unmount());
    } finally {
      Object.defineProperty(Platform, 'OS', { value: originalOs, configurable: true });
    }
  });

  it('bounds very long reasoning previews to their trailing suffix and collapses blank lines', () => {
    const longPrefix = `${'earlier thought '.repeat(180)}`;
    const tailMarker = 'final trailing conclusion';
    const sliced = sliceReasoningPreviewTail(`${longPrefix}${tailMarker}`);

    expect(sliced.truncatedHead).toBe(true);
    expect(sliced.text.endsWith(tailMarker)).toBe(true);
    expect(sliced.text.length).toBeLessThanOrEqual(2000);

    expect(summarizeReasoningPreview(['First paragraph\n\n\nSecond paragraph\n\n'])).toBe(
      'First paragraph\nSecond paragraph',
    );
  });

  it('activates sticky-end clipping immediately for >2000 character traces before layout fires', () => {
    const longTrace = `${'earlier reasoning step '.repeat(140)}FINAL-TRAILING-STEP`;
    const tree = renderCard({ title: 'Reasoning', details: [longTrace] }, true);
    const root = tree.root;

    const previewText = root.findAllByProps({ testID: 'reasoning-preview-text' })[0];
    expect(flattenText(previewText as Queryable).endsWith('FINAL-TRAILING-STEP')).toBe(true);
    expect(StyleSheet.flatten(previewText?.props['style'])).toMatchObject({
      position: 'absolute',
      bottom: 0,
    });
    expect(hasText(root, 'Tap to show thinking')).toBe(true);

    act(() => tree.unmount());
  });

  it('handles Fabric onTextLayout -> onLayout ordering, mid-line streaming, resize, and Dynamic Type changes without stale height jumps', () => {
    const entry: TimelineEntry = {
      title: 'Reasoning',
      details: ['Streaming reasoning content across multiple lines.'],
    };
    const tree = renderCard(entry, true);
    const root = tree.root;

    // Fabric order: onTextLayout fires first (8 lines @ 17px = 136px), then onLayout reports 138px
    // (2px CoreText trailing descent). Window height refines from 51 -> 53 cleanly.
    emitTextLayout(root, makeLines(8, 17));
    expect(
      StyleSheet.flatten(
        root.findAllByProps({ testID: 'reasoning-preview-viewport' })[0]?.props['style'],
      ),
    ).toMatchObject({ height: 51 });
    emitMeasureLayout(root, 138);
    expect(
      StyleSheet.flatten(
        root.findAllByProps({ testID: 'reasoning-preview-viewport' })[0]?.props['style'],
      ),
    ).toMatchObject({ height: 53 });

    // Mid-line streaming token: text grows without wrapping, so onLayout does not re-fire.
    // Window height must stay 53 instead of oscillating back to 51, and maskElement stays memoized.
    const maskBefore = root.findAllByType(MaskedView)[0]?.props['maskElement'];
    updateCard(
      tree,
      { title: 'Reasoning', details: ['Streaming reasoning content across multiple lines..'] },
      true,
    );
    emitTextLayout(root, makeLines(8, 17));
    expect(
      StyleSheet.flatten(
        root.findAllByProps({ testID: 'reasoning-preview-viewport' })[0]?.props['style'],
      ),
    ).toMatchObject({ height: 53 });
    expect(root.findAllByType(MaskedView)[0]?.props['maskElement']).toBe(maskBefore);

    // Orientation / split-view widen with unchanged text: 8 lines -> 4 lines (onTextLayout arrives
    // while stale contentHeight is still 138). Must stay at 51 instead of jumping to 138 - 17 = 121.
    emitTextLayout(root, makeLines(4, 17));
    expect(
      StyleSheet.flatten(
        root.findAllByProps({ testID: 'reasoning-preview-viewport' })[0]?.props['style'],
      ),
    ).toMatchObject({ height: 51 });

    // Orientation narrow with unchanged text: onLayout (136) arrives before onTextLayout (8 lines)
    // while tailGeometry is still from 4 lines (lastVisibleBottom = 68). Must ignore stale pairing.
    emitMeasureLayout(root, 136);
    expect(
      StyleSheet.flatten(
        root.findAllByProps({ testID: 'reasoning-preview-viewport' })[0]?.props['style'],
      ),
    ).toMatchObject({ height: 51 });

    // Dynamic Type increase with unchanged text: 6 lines @ 17px (102) -> 6 lines @ 24px (144).
    // Stale contentHeight 102 must NOT clip windowHeight to 102 - 72 = 30.
    emitTextLayout(root, makeLines(6, 17));
    emitMeasureLayout(root, 102);
    emitTextLayout(root, makeLines(6, 24));
    expect(
      StyleSheet.flatten(
        root.findAllByProps({ testID: 'reasoning-preview-viewport' })[0]?.props['style'],
      ),
    ).toMatchObject({ height: 72 });

    // 1-line widen (9 -> 8 lines @ 17px, stale contentHeight = 153): must stay 51, not 68.
    emitTextLayout(root, makeLines(9, 17));
    emitMeasureLayout(root, 153);
    emitTextLayout(root, makeLines(8, 17));
    expect(
      StyleSheet.flatten(
        root.findAllByProps({ testID: 'reasoning-preview-viewport' })[0]?.props['style'],
      ),
    ).toMatchObject({ height: 51 });

    // 1-line narrow (8 -> 9 lines @ 17px, onLayout = 153 arrives before onTextLayout): must stay 51.
    emitMeasureLayout(root, 136);
    emitMeasureLayout(root, 153);
    expect(
      StyleSheet.flatten(
        root.findAllByProps({ testID: 'reasoning-preview-viewport' })[0]?.props['style'],
      ),
    ).toMatchObject({ height: 51 });

    // Small Dynamic Type decrease (4 lines @ 21px = 84 -> 4 lines @ 17px = 68): must be 51, not 67.
    emitTextLayout(root, makeLines(4, 21));
    emitMeasureLayout(root, 84);
    emitTextLayout(root, makeLines(4, 17));
    expect(
      StyleSheet.flatten(
        root.findAllByProps({ testID: 'reasoning-preview-viewport' })[0]?.props['style'],
      ),
    ).toMatchObject({ height: 51 });

    act(() => tree.unmount());
  });

  it('preserves full natural height and CoreText trailing descent for unclipped 1-3 line previews and marks measurer aria-hidden', () => {
    const tree = renderCard(
      { title: 'Reasoning', details: ['Line one\nLine two\nLine three 🚀'] },
      true,
    );
    const root = tree.root;

    const measurer = findMeasurer(root);
    expect(measurer.props['aria-hidden']).toBe(true);

    // 3 standard 17px lines with +2px CoreText trailing descent (contentHeight = 53):
    // maxHeight must expand to 53 so descenders on line 3 are never clipped.
    emitTextLayout(root, makeLines(3, 17));
    emitMeasureLayout(root, 53);
    expect(
      StyleSheet.flatten(
        root.findAllByProps({ testID: 'reasoning-preview-viewport' })[0]?.props['style'],
      ),
    ).toMatchObject({ maxHeight: 53 });
    expect(hasText(root, 'Tap to show thinking')).toBe(false);

    // Taller emoji line on row 3 still reserves enough height without clipping.
    emitTextLayout(root, [
      { text: 'Line one', x: 0, y: 0, width: 200, height: 17 },
      { text: 'Line two', x: 0, y: 17, width: 200, height: 17 },
      { text: 'Line three 🚀', x: 0, y: 34, width: 200, height: 24 },
    ]);

    const viewport = root.findAllByProps({ testID: 'reasoning-preview-viewport' })[0];
    const style = StyleSheet.flatten(viewport?.props['style']) as { maxHeight?: number };
    expect(style.maxHeight).toBeGreaterThanOrEqual(58);
    expect(hasText(root, 'Tap to show thinking')).toBe(false);

    act(() => tree.unmount());
  });

  it('unclips on web when a viewport resize brings content height back within three lines', () => {
    const originalOs = Platform.OS;
    Object.defineProperty(Platform, 'OS', { value: 'web', configurable: true });
    try {
      const tree = renderCard(
        { title: 'Reasoning', details: ['Responsive reasoning trace on web.'] },
        true,
      );
      const root = tree.root;

      emitMeasureLayout(root, REASONING_PREVIEW_MAX_HEIGHT + 34);
      expect(hasText(root, 'Tap to show thinking')).toBe(true);

      // Widening the viewport reduces wrapped height to 2 lines -> unclips and disables toggle.
      emitMeasureLayout(root, 34);
      expect(hasText(root, 'Tap to show thinking')).toBe(false);
      expect(
        StyleSheet.flatten(
          root.findAllByProps({ testID: 'reasoning-preview-text' })[0]?.props['style'],
        ),
      ).not.toMatchObject({ position: 'absolute', bottom: 0 });

      act(() => tree.unmount());
    } finally {
      Object.defineProperty(Platform, 'OS', { value: originalOs, configurable: true });
    }
  });
});
