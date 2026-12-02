import { TABLET_LAYOUT_MIN_WIDTH, TABLET_SIDEBAR_WIDTH } from '@shell/boot/appConstants';

export type SizeClass = 'compact' | 'regular' | 'unspecified';

export interface LayoutRect {
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
}

export type VerticalBarEdge = 'leading' | 'trailing' | 'unspecified';

/** Window traits React Native cannot observe on its own, reported by the native observer. */
export interface WindowTraits {
  readonly horizontalSizeClass: SizeClass;
  readonly verticalSizeClass: SizeClass;
  /**
   * Where the system lays out bars vertically, inside that edge's safe-area inset. `unspecified`
   * means bars stay horizontal: most devices, or a pose with room for them.
   */
  readonly verticalBarEdge?: VerticalBarEdge;
  /** Active regions that split the window, such as the hinge of a partially folded device. */
  readonly divisions: readonly LayoutRect[];
  /** Active regions that cover the window, such as a camera. */
  readonly occlusions?: readonly LayoutRect[];
  /** The status bar, which shares a vertical bar's column when bars are vertical. */
  readonly statusBar?: LayoutRect | null;
  /** UIKit's bar layout region, which need not be centered in the side safe-area inset. */
  readonly verticalBarLayout?: LayoutRect;
  /** UIKit's top-edge bar layout region when bars are horizontal. */
  readonly topBarLayout?: LayoutRect;
  /** Corner-aware horizontal content region while toolbar buttons occupy a side rail. */
  readonly headerLayout?: LayoutRect;
  /** Window size in points when this trait snapshot was measured natively. */
  readonly windowSize?: WindowSize;
  /** Docked keyboard overlap from the window's bottom edge, measured in the window's own frame. */
  readonly keyboardOverlap?: number;
}

export interface WindowSize {
  readonly width: number;
  readonly height: number;
}

export interface ShellLayout {
  /**
   * How the session list is presented:
   * - `docked`: beside the chat on a wide window.
   * - `collapsed`: a wide window where the user hid the docked list; the toggle docks it again.
   * - `overlay`: slides over the chat when opened.
   */
  readonly sidebarMode: 'docked' | 'collapsed' | 'overlay';
  readonly sidebarWidth: number;
  /** The session list spans the whole window, so every safe-area edge applies to it. */
  readonly sidebarSpansWindow: boolean;
  /**
   * Where scene toolbar buttons go:
   * - `top`: the header row, as on most devices.
   * - `leading`/`trailing`: a vertical bar in that edge's safe-area column, where the system puts
   *   its own bars (iPhone Duo closed, open in landscape, or one side of a split view), or a
   *   trailing rail above the hinge of a device folded like a laptop.
   */
  readonly toolbarPlacement: 'top' | 'leading' | 'trailing';
  /** A hinge splitting the window into side-by-side pages; tappable controls should avoid it. */
  readonly fold: LayoutRect | null;
  /** A hinge across a device folded like a laptop; the keyboard owns the lower half. */
  readonly tabletopFold: LayoutRect | null;
}

/** Narrowest pane either side of a fold may leave before the fold is ignored for the split. */
export const MIN_FOLD_PANE_WIDTH = 240;

/** The app's own toolbar rail in laptop pose: a 48pt button with an 8pt gutter on each side. */
export const LAPTOP_RAIL_WIDTH = 64;

const SIZE_CLASSES: readonly SizeClass[] = ['compact', 'regular', 'unspecified'];

/** True when `traits` was measured against the same window size (or reported no size). */
export function traitsMatchWindowSize(traits: WindowTraits | null, window: WindowSize): boolean {
  const reported = traits?.windowSize;
  if (!reported) {
    return true;
  }
  return (
    Math.abs(reported.width - window.width) <= 1 && Math.abs(reported.height - window.height) <= 1
  );
}

export function resolveShellLayout(
  window: WindowSize,
  traits: WindowTraits | null,
  sidebarHidden = false,
): ShellLayout {
  const activeTraits = traitsMatchWindowSize(traits, window) ? traits : null;
  const tabletopFold = findTabletopFold(window, activeTraits);
  const toolbarPlacement = resolveToolbarPlacement(activeTraits, tabletopFold);
  const fold = activeTraits?.divisions.find((division) =>
    isPaneSplittingFold(division, window.width),
  );
  if (fold) {
    // The chat matters most, so it keeps the full width. The session list waits behind the menu
    // and, when opened, covers only the leading page, stopping before the hinge.
    return {
      sidebarMode: 'overlay',
      sidebarWidth: fold.x,
      sidebarSpansWindow: false,
      toolbarPlacement,
      fold,
      tabletopFold,
    };
  }
  // Docking needs real width on every platform; a compact size class can still veto it.
  const wide =
    window.width >= TABLET_LAYOUT_MIN_WIDTH && activeTraits?.horizontalSizeClass !== 'compact';
  if (!wide) {
    return {
      sidebarMode: 'overlay',
      sidebarWidth: window.width,
      sidebarSpansWindow: true,
      toolbarPlacement,
      fold: null,
      tabletopFold,
    };
  }
  return {
    sidebarMode: sidebarHidden ? 'collapsed' : 'docked',
    sidebarWidth: TABLET_SIDEBAR_WIDTH,
    sidebarSpansWindow: false,
    toolbarPlacement,
    fold: null,
    tabletopFold,
  };
}

function resolveToolbarPlacement(
  traits: WindowTraits | null,
  tabletopFold: LayoutRect | null,
): ShellLayout['toolbarPlacement'] {
  const edge = traits?.verticalBarEdge;
  if (edge === 'leading' || edge === 'trailing') {
    return edge;
  }
  // Folded like a laptop the upper half is short and wide, so a side rail spends less of it.
  return tabletopFold ? 'trailing' : 'top';
}

function findTabletopFold(window: WindowSize, traits: WindowTraits | null): LayoutRect | null {
  return traits?.divisions.find((division) => isTabletopFold(division, window.height)) ?? null;
}

function isPaneSplittingFold(division: LayoutRect, windowWidth: number): boolean {
  return (
    division.height > division.width &&
    division.x >= MIN_FOLD_PANE_WIDTH &&
    windowWidth - (division.x + division.width) >= MIN_FOLD_PANE_WIDTH
  );
}

function isTabletopFold(division: LayoutRect, windowHeight: number): boolean {
  return (
    division.width > division.height &&
    division.y >= MIN_FOLD_PANE_WIDTH &&
    windowHeight - (division.y + division.height) >= MIN_FOLD_PANE_WIDTH
  );
}

export interface EdgeInsets {
  readonly top: number;
  readonly right: number;
  readonly bottom: number;
  readonly left: number;
}

/** Gap between the system's own items (status bar, camera) and the first app control. */
export const VERTICAL_BAR_SYSTEM_GAP = 8;

/**
 * The column a vertical toolbar may occupy, in window points: the native bar region, falling back
 * to the safe-area inset (or, folded like a laptop, the app's own rail ending at the hinge), below
 * whatever the system already shows at the top of that column.
 */
export function resolveVerticalBarFrame(
  window: WindowSize,
  traits: WindowTraits | null,
  insets: EdgeInsets,
  edge: 'leading' | 'trailing',
): LayoutRect | null {
  const activeTraits = traitsMatchWindowSize(traits, window) ? traits : null;
  const { verticalBarLayout, statusBar, occlusions } = activeTraits ?? {};
  const region =
    verticalBarLayout && fitsWindow(verticalBarLayout, window) ? verticalBarLayout : null;
  const hinge = findTabletopFold(window, activeTraits);
  const { x, width } = region ?? resolveBarColumn(window.width, insets, edge, hinge !== null);
  if (width <= 0) {
    return null;
  }
  const systemItems = [statusBar, ...(occlusions ?? [])].filter(
    (item): item is LayoutRect =>
      item !== undefined && item !== null && item.x < x + width && item.x + item.width > x,
  );
  const top = Math.max(
    insets.top,
    region ? region.y + VERTICAL_BAR_SYSTEM_GAP : 0,
    ...systemItems.map((item) => item.y + item.height + VERTICAL_BAR_SYSTEM_GAP),
  );
  const bottom = Math.min(
    window.height - insets.bottom,
    region ? region.y + region.height : window.height,
    hinge ? hinge.y : window.height,
  );
  return bottom > top ? { x, y: top, width, height: bottom - top } : null;
}

/**
 * The bar's column without a native region: the side safe-area inset, or, folded like a laptop
 * where the system keeps its bars horizontal, the app's own rail just inside that inset.
 */
function resolveBarColumn(
  windowWidth: number,
  insets: EdgeInsets,
  edge: 'leading' | 'trailing',
  appRail: boolean,
): { readonly x: number; readonly width: number } {
  const sideInset = edge === 'trailing' ? insets.right : insets.left;
  const width = appRail ? LAPTOP_RAIL_WIDTH : sideInset;
  const offset = appRail ? sideInset : 0;
  return { x: edge === 'trailing' ? windowWidth - offset - width : offset, width };
}

function fitsWindow(rect: LayoutRect, window: WindowSize): boolean {
  return (
    rect.width > 0 &&
    rect.height > 0 &&
    rect.x >= 0 &&
    rect.y >= 0 &&
    rect.x + rect.width <= window.width &&
    rect.y + rect.height <= window.height
  );
}

export interface TopBarFrame extends LayoutRect {
  /** True when a system occlusion sits on the physical left edge beside the bar. */
  readonly leftOccluded: boolean;
  /** True when a system occlusion sits on the physical right edge beside the bar. */
  readonly rightOccluded: boolean;
}

/** Standard height of a top header bar and its circular toolbar buttons. */
export const TOP_BAR_HEIGHT = 48;

/** Clearance kept below a top bar recessed into the top safe area, matching UIKit's top bar. */
const TOP_BAR_BOTTOM_GAP = 10;

/** Horizontal corner clearance when the native top bar region is unavailable. */
const TOP_BAR_CORNER_INSET = 16;

/**
 * A horizontal bar frame inside the top safe area when a corner occlusion leaves an unobstructed
 * span beside it (as on the open iPhone Duo in portrait), or `null` when the header belongs below
 * the top safe area. Prefers UIKit's `.bar(onEdge: .top, extent: 48)` region and falls back to
 * top-edge occlusions for older native binaries.
 */
export function resolveTopBarFrame(
  window: WindowSize,
  traits: WindowTraits | null,
  insets: EdgeInsets,
): TopBarFrame | null {
  if (
    !traits ||
    insets.top <= 0 ||
    !traitsMatchWindowSize(traits, window) ||
    isVerticalBarEdge(traits.verticalBarEdge)
  ) {
    return null;
  }
  const statusBarBottom = resolveTopStatusBarBottom(traits.statusBar, insets.top);
  const topOcclusions = (traits.occlusions ?? []).filter(
    (item) =>
      item.width > 0 &&
      item.height > 0 &&
      item.y < insets.top &&
      item.y + item.height > statusBarBottom,
  );

  const nativeRegion = traits.topBarLayout;
  if (nativeRegion && fitsWindow(nativeRegion, window)) {
    return resolveNativeTopBarFrame(window, nativeRegion, insets, statusBarBottom, topOcclusions);
  }
  return resolveFallbackTopBarFrame(window, insets, statusBarBottom, topOcclusions);
}

function isVerticalBarEdge(edge: VerticalBarEdge | undefined): boolean {
  return edge === 'leading' || edge === 'trailing';
}

function resolveTopStatusBarBottom(
  statusBar: LayoutRect | null | undefined,
  topInset: number,
): number {
  if (!statusBar || statusBar.y >= topInset) {
    return 0;
  }
  return Math.max(0, statusBar.y + statusBar.height);
}

function resolveNativeTopBarFrame(
  window: WindowSize,
  region: LayoutRect,
  insets: EdgeInsets,
  statusBarBottom: number,
  topOcclusions: readonly LayoutRect[],
): TopBarFrame | null {
  const fitsTopBand =
    region.y >= statusBarBottom &&
    region.y + region.height <= insets.top &&
    region.height >= TOP_BAR_HEIGHT &&
    region.width >= MIN_FOLD_PANE_WIDTH;
  if (!fitsTopBand || topOcclusions.some((occlusion) => rectsOverlap(region, occlusion))) {
    return null;
  }
  const leftOccluded =
    region.x > insets.left + TOP_BAR_CORNER_INSET ||
    topOcclusions.some((occlusion) => occlusion.x + occlusion.width <= region.x);
  const rightOccluded =
    region.x + region.width < window.width - insets.right - TOP_BAR_CORNER_INSET ||
    topOcclusions.some((occlusion) => occlusion.x >= region.x + region.width);
  return { ...region, leftOccluded, rightOccluded };
}

function resolveFallbackTopBarFrame(
  window: WindowSize,
  insets: EdgeInsets,
  statusBarBottom: number,
  topOcclusions: readonly LayoutRect[],
): TopBarFrame | null {
  const availableHeight = insets.top - statusBarBottom;
  if (topOcclusions.length === 0 || availableHeight < TOP_BAR_HEIGHT) {
    return null;
  }
  const span = widestUnobstructedSpan(insets.left, window.width - insets.right, topOcclusions);
  if (!span) {
    return null;
  }
  const leftOccluded = topOcclusions.some(
    (occlusion) =>
      occlusion.x + occlusion.width <= span.start && occlusion.x + occlusion.width > insets.left,
  );
  const rightOccluded = topOcclusions.some(
    (occlusion) => occlusion.x >= span.end && occlusion.x < window.width - insets.right,
  );
  const x =
    span.start === 0 && insets.left === 0 && !leftOccluded ? TOP_BAR_CORNER_INSET : span.start;
  const end =
    span.end === window.width && insets.right === 0 && !rightOccluded
      ? window.width - TOP_BAR_CORNER_INSET
      : span.end;
  const width = end - x;
  if (width < MIN_FOLD_PANE_WIDTH) {
    return null;
  }
  const y =
    availableHeight >= TOP_BAR_HEIGHT + TOP_BAR_BOTTOM_GAP
      ? insets.top - TOP_BAR_HEIGHT - TOP_BAR_BOTTOM_GAP
      : statusBarBottom + Math.floor((availableHeight - TOP_BAR_HEIGHT) / 2);
  return { x, y, width, height: TOP_BAR_HEIGHT, leftOccluded, rightOccluded };
}

function rectsOverlap(a: LayoutRect, b: LayoutRect): boolean {
  return a.x < b.x + b.width && a.x + a.width > b.x && a.y < b.y + b.height && a.y + a.height > b.y;
}

function widestUnobstructedSpan(
  start: number,
  end: number,
  occlusions: readonly LayoutRect[],
): { readonly start: number; readonly end: number } | null {
  if (end <= start) {
    return null;
  }
  const sorted = [...occlusions].sort((a, b) => a.x - b.x);
  let cursor = start;
  let best: { readonly start: number; readonly end: number } | null = null;
  for (const occlusion of sorted) {
    const occStart = Math.max(start, occlusion.x);
    const occEnd = Math.min(end, occlusion.x + occlusion.width);
    if (occEnd <= occStart) {
      continue;
    }
    if (occStart > cursor && (!best || occStart - cursor > best.end - best.start)) {
      best = { start: cursor, end: occStart };
    }
    cursor = Math.max(cursor, occEnd);
  }
  if (end > cursor && (!best || end - cursor > best.end - best.start)) {
    best = { start: cursor, end };
  }
  return best;
}

export function resolveHeaderInsets(
  window: WindowSize,
  traits: WindowTraits | null,
  insets: EdgeInsets,
): Pick<EdgeInsets, 'left' | 'right'> {
  if (!traitsMatchWindowSize(traits, window)) {
    return { left: 0, right: 0 };
  }
  const region = traits?.headerLayout;
  if (!region || !fitsWindow(region, window) || region.y < insets.top) {
    return { left: 0, right: 0 };
  }
  return {
    left: Math.max(0, region.x - insets.left),
    right: Math.max(0, window.width - region.x - region.width - insets.right),
  };
}

export function parseWindowTraits(value: unknown): WindowTraits | null {
  if (!isRecord(value)) {
    return null;
  }
  const { horizontalSizeClass, verticalSizeClass, verticalBarEdge, divisions, occlusions } = value;
  if (!isSizeClass(horizontalSizeClass) || !isSizeClass(verticalSizeClass)) {
    return null;
  }
  return {
    horizontalSizeClass,
    verticalSizeClass,
    verticalBarEdge: VERTICAL_BAR_EDGES.includes(verticalBarEdge as VerticalBarEdge)
      ? (verticalBarEdge as VerticalBarEdge)
      : 'unspecified',
    divisions: Array.isArray(divisions) ? divisions.filter(isLayoutRect) : [],
    occlusions: Array.isArray(occlusions) ? occlusions.filter(isLayoutRect) : [],
    statusBar: isLayoutRect(value['statusBar']) ? value['statusBar'] : null,
    verticalBarLayout: isLayoutRect(value['verticalBarLayout'])
      ? value['verticalBarLayout']
      : undefined,
    topBarLayout: isLayoutRect(value['topBarLayout']) ? value['topBarLayout'] : undefined,
    headerLayout: isLayoutRect(value['headerLayout']) ? value['headerLayout'] : undefined,
    windowSize: isWindowSize(value['windowSize']) ? value['windowSize'] : undefined,
    keyboardOverlap: isNonNegativeNumber(value['keyboardOverlap'])
      ? value['keyboardOverlap']
      : undefined,
  };
}

const VERTICAL_BAR_EDGES: readonly VerticalBarEdge[] = ['leading', 'trailing', 'unspecified'];

function isSizeClass(value: unknown): value is SizeClass {
  return SIZE_CLASSES.includes(value as SizeClass);
}

function isNonNegativeNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0;
}

function isWindowSize(value: unknown): value is WindowSize {
  return (
    isRecord(value) &&
    typeof value['width'] === 'number' &&
    Number.isFinite(value['width']) &&
    value['width'] > 0 &&
    typeof value['height'] === 'number' &&
    Number.isFinite(value['height']) &&
    value['height'] > 0
  );
}

function isLayoutRect(value: unknown): value is LayoutRect {
  return (
    isRecord(value) &&
    [value['x'], value['y'], value['width'], value['height']].every(
      (coordinate) => typeof coordinate === 'number' && Number.isFinite(coordinate),
    )
  );
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

/** Widest the chat column grows: Apple's readable content width plus the transcript gutters. */
export const READABLE_COLUMN_WIDTH = 704;

/** Room to leave on each side of a scene's content so lines stay a readable length. */
export function resolveReadableColumnInset(contentWidth: number): number {
  return Math.max(0, (contentWidth - READABLE_COLUMN_WIDTH) / 2);
}

/** Widest a sheet grows; larger windows center it, as the system does on large displays. */
export const SHEET_MAX_WIDTH = 600;

/**
 * Horizontal margins for a sheet presented over the whole window. Over a fold the sheet slides
 * onto the trailing page instead of resting on the hinge.
 */
export function resolveSheetMargins(
  windowWidth: number,
  fold: LayoutRect | null,
): { readonly marginLeft: number; readonly marginRight: number } {
  if (fold) {
    return { marginLeft: fold.x + fold.width, marginRight: 0 };
  }
  const margin = Math.max(0, (windowWidth - SHEET_MAX_WIDTH) / 2);
  return { marginLeft: margin, marginRight: margin };
}
