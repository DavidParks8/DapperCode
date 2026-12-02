import { useAtomValue } from 'jotai';
import { useEffect } from 'react';
import {
  Dimensions,
  Keyboard,
  type KeyboardEvent,
  Platform,
  useWindowDimensions,
} from 'react-native';

import { resolveShellLayout, type LayoutRect } from '@shell/layout/windowLayout';
import { windowTraitsAtom } from '@shell/state/layout/atoms';

export function resolveKeyboardInset(
  windowHeight: number,
  keyboardTop: number | undefined,
  keyboardHeight: number | undefined,
): number {
  const normalizedWindowHeight = Number.isFinite(windowHeight) ? Math.max(0, windowHeight) : 0;
  if (
    typeof keyboardHeight === 'number' &&
    Number.isFinite(keyboardHeight) &&
    keyboardHeight <= 0
  ) {
    return 0;
  }
  if (typeof keyboardTop === 'number' && Number.isFinite(keyboardTop)) {
    return Math.max(0, normalizedWindowHeight - keyboardTop);
  }
  return typeof keyboardHeight === 'number' && Number.isFinite(keyboardHeight)
    ? Math.max(0, keyboardHeight)
    : 0;
}

/**
 * Resolves the composer's bottom inset from UIKit's window-scoped keyboard overlap. While folded
 * like a laptop and the keyboard is shown, the composer stays above the horizontal hinge even if
 * the keyboard's own frame sits below the fold gap.
 */
export function resolveNativeKeyboardInset(
  windowHeight: number,
  keyboardOverlap: number,
  tabletopFold: LayoutRect | null,
): number {
  const overlap = Number.isFinite(keyboardOverlap) ? Math.max(0, keyboardOverlap) : 0;
  if (overlap <= 0) {
    return 0;
  }
  if (tabletopFold && Number.isFinite(windowHeight) && windowHeight > 0) {
    return Math.max(overlap, Math.max(0, windowHeight - tabletopFold.y));
  }
  return overlap;
}

/**
 * Publishes how far the keyboard overlaps the app window. On iOS 17+, `WindowLayoutObserver`
 * reports `keyboardLayoutGuide` overlap directly in the window's own coordinate space so unfolding
 * between displays or poses (such as iPhone Duo laptop to flat open) never mixes outer- and
 * inner-display coordinates or leaves a stale frame behind. Older runtimes and Android fall back
 * to React Native's `Keyboard` events.
 */
export function useKeyboardFrameTracking(
  setKeyboardVisible: (visible: boolean) => void,
  setKeyboardInset: (inset: number) => void,
): void {
  const traits = useAtomValue(windowTraitsAtom);
  const window = useWindowDimensions();
  const nativeOverlap = traits?.keyboardOverlap;
  const hasNativeOverlap =
    Platform.OS === 'ios' && typeof nativeOverlap === 'number' && Number.isFinite(nativeOverlap);
  const layoutWindow = traits?.windowSize ?? window;
  const tabletopFold = hasNativeOverlap
    ? resolveShellLayout(layoutWindow, traits).tabletopFold
    : null;

  useEffect(() => {
    if (!hasNativeOverlap) {
      return;
    }
    const inset = resolveNativeKeyboardInset(layoutWindow.height, nativeOverlap, tabletopFold);
    setKeyboardVisible(inset > 0);
    setKeyboardInset(inset);
  }, [
    hasNativeOverlap,
    layoutWindow.height,
    nativeOverlap,
    setKeyboardInset,
    setKeyboardVisible,
    tabletopFold,
  ]);

  useEffect(() => {
    if (hasNativeOverlap) {
      return;
    }
    let isHiding = false;
    const updateKeyboardFrame = (event: KeyboardEvent, allowWhileHiding: boolean) => {
      if (isHiding && !allowWhileHiding) {
        return;
      }
      if (allowWhileHiding) {
        isHiding = false;
      }
      const inset = resolveKeyboardInset(
        Dimensions.get('window').height,
        event.endCoordinates?.screenY,
        event.endCoordinates?.height,
      );
      setKeyboardVisible(inset > 0);
      setKeyboardInset(inset);
    };
    const hideKeyboard = () => {
      isHiding = true;
      setKeyboardVisible(false);
      setKeyboardInset(0);
    };

    if (Platform.OS === 'ios') {
      const subs = [
        Keyboard.addListener('keyboardWillShow', (event) => updateKeyboardFrame(event, true)),
        Keyboard.addListener('keyboardDidShow', (event) => updateKeyboardFrame(event, true)),
        Keyboard.addListener('keyboardWillChangeFrame', (event) =>
          updateKeyboardFrame(event, false),
        ),
        Keyboard.addListener('keyboardDidChangeFrame', (event) =>
          updateKeyboardFrame(event, false),
        ),
        Keyboard.addListener('keyboardWillHide', hideKeyboard),
        Keyboard.addListener('keyboardDidHide', hideKeyboard),
      ];
      return () => {
        subs.forEach((sub) => sub.remove());
      };
    }

    const showSub = Keyboard.addListener('keyboardDidShow', (event) =>
      updateKeyboardFrame(event, true),
    );
    const hideSub = Keyboard.addListener('keyboardDidHide', hideKeyboard);
    return () => {
      showSub.remove();
      hideSub.remove();
    };
  }, [hasNativeOverlap, setKeyboardInset, setKeyboardVisible]);
}
