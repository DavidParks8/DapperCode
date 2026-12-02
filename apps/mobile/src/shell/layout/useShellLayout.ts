import { useAtomValue } from 'jotai';
import { useContext } from 'react';
import { I18nManager, useWindowDimensions } from 'react-native';
import { SafeAreaInsetsContext } from 'react-native-safe-area-context';

import {
  MIN_FOLD_PANE_WIDTH,
  resolveHeaderInsets,
  resolveReadableColumnInset,
  resolveSheetMargins,
  resolveShellLayout,
  resolveTopBarFrame,
  resolveVerticalBarFrame,
  traitsMatchWindowSize,
  type LayoutRect,
  type ShellLayout,
  type TopBarFrame,
} from '@shell/layout/windowLayout';
import { sidebarHiddenAtom } from '@shell/state/appState/settings';
import { windowTraitsAtom } from '@shell/state/layout/atoms';

const NO_INSETS = { top: 0, right: 0, bottom: 0, left: 0 };

export function useShellLayout(): ShellLayout {
  const { width, height } = useWindowDimensions();
  const traits = useAtomValue(windowTraitsAtom);
  const sidebarHidden = useAtomValue(sidebarHiddenAtom);
  return resolveShellLayout({ width, height }, traits, sidebarHidden);
}

/** The window-space column for a vertical toolbar, or `null` when toolbars are horizontal. */
export function useVerticalBarFrame(): LayoutRect | null {
  const { width, height } = useWindowDimensions();
  const traits = useAtomValue(windowTraitsAtom);
  const insets = useContext(SafeAreaInsetsContext) ?? NO_INSETS;
  const { toolbarPlacement } = useShellLayout();
  if (toolbarPlacement !== 'leading' && toolbarPlacement !== 'trailing') {
    return null;
  }
  return resolveVerticalBarFrame({ width, height }, traits, insets, toolbarPlacement);
}

/**
 * The vertical bar column a scene's trailing primary action joins, such as the composer's Send
 * button on a closed iPhone Duo, or `null` when the action stays beside its content. Only compact
 * windows qualify: wider ones center their content away from the bar, which would strand the action.
 */
export function useTrailingActionRail(): LayoutRect | null {
  const { width, height } = useWindowDimensions();
  const traits = useAtomValue(windowTraitsAtom);
  const frame = useVerticalBarFrame();
  const { toolbarPlacement } = useShellLayout();
  return toolbarPlacement === 'trailing' &&
    traitsMatchWindowSize(traits, { width, height }) &&
    traits?.horizontalSizeClass === 'compact'
    ? frame
    : null;
}

/** Horizontal corner clearance beyond the rectangular safe area, without adding header height. */
export function useHeaderInsets() {
  const { width, height } = useWindowDimensions();
  const traits = useAtomValue(windowTraitsAtom);
  const insets = useContext(SafeAreaInsetsContext) ?? NO_INSETS;
  return resolveHeaderInsets({ width, height }, traits, insets);
}

/**
 * Physical left and right window coordinates of the drawer scene's content area after accounting
 * for a docked sidebar (which React Navigation docks on the leading edge: left in LTR, right in
 * RTL) and horizontal scene insets.
 */
export function resolveSceneHorizontalBounds(
  windowWidth: number,
  layout: Pick<ShellLayout, 'sidebarMode' | 'sidebarWidth'>,
  sceneInsets: SceneHorizontalInsets,
): { readonly left: number; readonly right: number } {
  const dockedWidth = layout.sidebarMode === 'docked' ? layout.sidebarWidth : 0;
  const dockedLeft = I18nManager.isRTL ? 0 : dockedWidth;
  const dockedRight = I18nManager.isRTL ? dockedWidth : 0;
  return {
    left: dockedLeft + sceneInsets.paddingLeft,
    right: windowWidth - dockedRight - sceneInsets.paddingRight,
  };
}

/**
 * Top-edge bar region inside the top safe area when a corner occlusion leaves an unobstructed
 * horizontal span beside it (as on the open iPhone Duo in portrait), or `null` when the header
 * stays below the top safe area.
 */
export function useTopBarFrame(): TopBarFrame | null {
  const { width, height } = useWindowDimensions();
  const traits = useAtomValue(windowTraitsAtom);
  const insets = useContext(SafeAreaInsetsContext) ?? NO_INSETS;
  const layout = useShellLayout();
  const sceneInsets = useSceneHorizontalInsets();
  const frame = resolveTopBarFrame({ width, height }, traits, insets);
  if (!frame) {
    return null;
  }
  const sceneBounds = resolveSceneHorizontalBounds(width, layout, sceneInsets);
  const clippedLeft = Math.max(frame.x, sceneBounds.left);
  const clippedRight = Math.min(frame.x + frame.width, sceneBounds.right);
  return clippedRight - clippedLeft >= MIN_FOLD_PANE_WIDTH ? frame : null;
}

/**
 * Side padding beyond the safe area that keeps content clear of a vertical toolbar the system did
 * not reserve a column for, as when the device is folded like a laptop. Safe-area insets are
 * additive on `SafeAreaView`, so this can be added to one directly.
 */
export function useRailClearance(): SceneHorizontalInsets {
  const frame = useVerticalBarFrame();
  const { width } = useWindowDimensions();
  const insets = useContext(SafeAreaInsetsContext) ?? NO_INSETS;
  const { toolbarPlacement } = useShellLayout();
  if (!frame) {
    return { paddingLeft: 0, paddingRight: 0 };
  }
  return toolbarPlacement === 'leading'
    ? { paddingLeft: Math.max(0, frame.x + frame.width - insets.left), paddingRight: 0 }
    : { paddingLeft: 0, paddingRight: Math.max(0, width - frame.x - insets.right) };
}

export interface SceneHorizontalInsets {
  readonly paddingLeft: number;
  readonly paddingRight: number;
}

/**
 * Converts physical left/right window padding into React Native style props so physical
 * occlusions and hardware rails stay on the same side when RTL swaps `paddingLeft`/`paddingRight`.
 */
export function toPhysicalHorizontalPadding(
  physicalLeft: number,
  physicalRight: number,
): SceneHorizontalInsets {
  const swapsInRTL = I18nManager.isRTL && I18nManager.doLeftAndRightSwapInRTL !== false;
  return swapsInRTL
    ? { paddingLeft: physicalRight, paddingRight: physicalLeft }
    : { paddingLeft: physicalLeft, paddingRight: physicalRight };
}

/**
 * Horizontal padding for content in the drawer scene. Side insets appear wherever the system
 * places its status bar, camera, or vertical bar beside the content, as foldables do, and wherever
 * the app adds its own rail. A docked sidebar already owns the leading edge, so the scene only pads
 * it when the sidebar is not docked.
 */
export function useSceneHorizontalInsets(): SceneHorizontalInsets {
  const insets = useContext(SafeAreaInsetsContext);
  const { sidebarMode } = useShellLayout();
  const rail = useRailClearance();
  const dockedLeft = sidebarMode === 'docked' && !I18nManager.isRTL;
  const dockedRight = sidebarMode === 'docked' && I18nManager.isRTL;
  return {
    paddingLeft: dockedLeft ? 0 : (insets?.left ?? 0) + rail.paddingLeft,
    paddingRight: dockedRight ? 0 : (insets?.right ?? 0) + rail.paddingRight,
  };
}

/**
 * Horizontal room for content in the drawer scene:
 * - `readable`: extra space on each side that keeps the chat column a readable width.
 * - `foldLeading`: leading space discrete controls skip so they sit on the trailing page, clear
 *   of a hinge, beside the system's own bar. Scrolling content may cross the hinge.
 */
export function useSceneContentInsets(): {
  readonly readable: number;
  readonly foldLeading: number;
} {
  const { width } = useWindowDimensions();
  const layout = useShellLayout();
  const sceneInsets = useSceneHorizontalInsets();
  const sceneLeft = layout.sidebarMode === 'docked' ? layout.sidebarWidth : 0;
  const contentWidth = width - sceneLeft - sceneInsets.paddingLeft - sceneInsets.paddingRight;
  return {
    readable: resolveReadableColumnInset(contentWidth),
    foldLeading: layout.fold
      ? Math.max(0, layout.fold.x + layout.fold.width - sceneLeft - sceneInsets.paddingLeft)
      : 0,
  };
}

export function useSheetMargins(): { readonly marginLeft: number; readonly marginRight: number } {
  const { width } = useWindowDimensions();
  return resolveSheetMargins(width, useShellLayout().fold);
}
