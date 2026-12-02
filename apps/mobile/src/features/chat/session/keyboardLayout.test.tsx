import { Provider, createStore } from 'jotai';
import { Dimensions, Keyboard, Platform, type KeyboardEvent } from 'react-native';
import renderer, { act, type ReactTestRenderer } from 'react-test-renderer';

import { windowTraitsAtom } from '@shell/state/layout/atoms';
import {
  resolveKeyboardInset,
  resolveNativeKeyboardInset,
  useKeyboardFrameTracking,
} from './keyboardLayout';

describe('resolveKeyboardInset', () => {
  it('uses the keyboard top edge to preserve the actual app overlap', () => {
    // Captured by the iPhone 17e Appium regression: screen 844, keyboard begins at y=553.
    expect(resolveKeyboardInset(844, 553, 233)).toBe(291);
  });

  it('falls back to the reported keyboard height when its top edge is unavailable', () => {
    expect(resolveKeyboardInset(844, undefined, 233)).toBe(233);
  });

  it('never produces a negative inset from an off-screen keyboard frame', () => {
    expect(resolveKeyboardInset(844, 900, 233)).toBe(0);
  });

  it('treats a zero-height keyboard frame as hidden even if screenY is stale', () => {
    expect(resolveKeyboardInset(669, 466, 0)).toBe(0);
  });
});

describe('resolveNativeKeyboardInset', () => {
  it('keeps the composer above a laptop fold while the keyboard is shown and clears when hidden', () => {
    const fold = { x: 0, y: 455.5, width: 669, height: 40 };
    expect(resolveNativeKeyboardInset(951, 395.7, fold)).toBe(495.5);
    expect(resolveNativeKeyboardInset(951, 495.5, fold)).toBe(495.5);
    expect(resolveNativeKeyboardInset(951, 0, fold)).toBe(0);
    expect(resolveNativeKeyboardInset(951, 311, null)).toBe(311);
  });
});

describe('useKeyboardFrameTracking', () => {
  const handlers = new Map<string, (event: KeyboardEvent) => void>();
  const setVisible = jest.fn();
  const setInset = jest.fn();
  const originalPlatformOs = Platform.OS;

  function Probe() {
    useKeyboardFrameTracking(setVisible, setInset);
    return null;
  }

  beforeEach(() => {
    handlers.clear();
    setVisible.mockClear();
    setInset.mockClear();
    jest.spyOn(Keyboard, 'addListener').mockImplementation((name, handler) => {
      handlers.set(name, handler);
      return {
        remove: jest.fn(() => {
          handlers.delete(name);
        }),
      } as unknown as ReturnType<typeof Keyboard.addListener>;
    });
  });

  afterEach(() => {
    Object.defineProperty(Platform, 'OS', { configurable: true, value: originalPlatformOs });
    jest.restoreAllMocks();
    Dimensions.set({
      window: { width: 750, height: 1334, scale: 2, fontScale: 1 },
      screen: { width: 750, height: 1334, scale: 2, fontScale: 1 },
    });
  });

  it('keeps the composer above the keyboard when the main screen is another display', () => {
    // An open iPhone Duo in the laptop pose: the app window is the 669x951 inner display, React
    // Native's main screen is the 466x678 outer display, and the keyboard fills the lower half
    // from the fold down.
    Dimensions.set({
      window: { width: 669, height: 951, scale: 3, fontScale: 1 },
      screen: { width: 466, height: 678, scale: 3, fontScale: 1 },
    });
    const store = createStore();
    let tree!: ReactTestRenderer;
    act(() => {
      tree = renderer.create(
        <Provider store={store}>
          <Probe />
        </Provider>,
      );
    });

    act(() => {
      handlers.get('keyboardWillShow')?.({
        endCoordinates: { screenX: 0, screenY: 455.5, width: 669, height: 495.5 },
      } as KeyboardEvent);
    });
    expect(setVisible).toHaveBeenLastCalledWith(true);
    expect(setInset).toHaveBeenLastCalledWith(495.5);

    act(() => {
      handlers.get('keyboardWillHide')?.({} as KeyboardEvent);
    });
    expect(setVisible).toHaveBeenLastCalledWith(false);
    expect(setInset).toHaveBeenLastCalledWith(0);

    act(() => tree.unmount());
  });

  it('tracks native iOS keyboardOverlap across Closed -> Laptop -> Flat Open -> Landscape Open', () => {
    // Reproduced on the Xcode 27 iPhone Duo simulator:
    // 1. Opening Closed -> Portrait Open sweeps through Laptop pose (fold y=455.5, inset 495.5)
    //    and then flattens to Portrait Open where the keyboard shrinks to 311pt.
    // 2. Closing and reopening in Landscape Open (951x669) with no keyboard previously left the
    //    composer floating 203pt up (669 - 466) from a cross-display Keyboard frame event.
    Object.defineProperty(Platform, 'OS', { configurable: true, value: 'ios' });
    Dimensions.set({
      window: { width: 466, height: 678, scale: 3, fontScale: 1 },
      screen: { width: 466, height: 678, scale: 3, fontScale: 1 },
    });
    const store = createStore();
    store.set(windowTraitsAtom, {
      horizontalSizeClass: 'compact',
      verticalSizeClass: 'regular',
      verticalBarEdge: 'trailing',
      divisions: [],
      windowSize: { width: 466, height: 678 },
      keyboardOverlap: 0,
    });
    let tree!: ReactTestRenderer;
    act(() => {
      tree = renderer.create(
        <Provider store={store}>
          <Probe />
        </Provider>,
      );
    });

    // Native keyboardOverlap owns iOS tracking, so RCTKeyboardObserver listeners stay detached.
    expect(handlers.size).toBe(0);
    expect(setVisible).toHaveBeenLastCalledWith(false);
    expect(setInset).toHaveBeenLastCalledWith(0);

    // Mid-unfold sweep through Laptop pose: composer rises above the fold even if the keyboard's
    // own keys begin below the fold gap (395.7pt overlap -> 495.5pt to clear fold.y=455.5).
    act(() => {
      Dimensions.set({
        window: { width: 669, height: 951, scale: 3, fontScale: 1 },
        screen: { width: 466, height: 678, scale: 3, fontScale: 1 },
      });
      store.set(windowTraitsAtom, {
        horizontalSizeClass: 'regular',
        verticalSizeClass: 'regular',
        verticalBarEdge: 'unspecified',
        divisions: [{ x: 0, y: 455.5, width: 669, height: 40 }],
        windowSize: { width: 669, height: 951 },
        keyboardOverlap: 395.7,
      });
    });
    expect(setVisible).toHaveBeenLastCalledWith(true);
    expect(setInset).toHaveBeenLastCalledWith(495.5);

    // Unfolding completes to Flat Open portrait: fold disappears and keyboard shrinks to 311pt.
    act(() => {
      store.set(windowTraitsAtom, {
        horizontalSizeClass: 'regular',
        verticalSizeClass: 'regular',
        verticalBarEdge: 'unspecified',
        divisions: [],
        windowSize: { width: 669, height: 951 },
        keyboardOverlap: 311,
      });
    });
    expect(setVisible).toHaveBeenLastCalledWith(true);
    expect(setInset).toHaveBeenLastCalledWith(311);

    // Closing and opening into Landscape Open (951x669) with no keyboard resets cleanly to 0.
    act(() => {
      Dimensions.set({
        window: { width: 951, height: 669, scale: 3, fontScale: 1 },
        screen: { width: 466, height: 678, scale: 3, fontScale: 1 },
      });
      store.set(windowTraitsAtom, {
        horizontalSizeClass: 'regular',
        verticalSizeClass: 'regular',
        verticalBarEdge: 'trailing',
        divisions: [],
        windowSize: { width: 951, height: 669 },
        keyboardOverlap: 0,
      });
    });
    expect(setVisible).toHaveBeenLastCalledWith(false);
    expect(setInset).toHaveBeenLastCalledWith(0);

    act(() => tree.unmount());
  });

  it('settles on keyboardDidChangeFrame and ignores stale frames emitted after keyboardWillHide', () => {
    Object.defineProperty(Platform, 'OS', { configurable: true, value: 'ios' });
    Dimensions.set({
      window: { width: 669, height: 951, scale: 3, fontScale: 1 },
      screen: { width: 466, height: 678, scale: 3, fontScale: 1 },
    });
    const store = createStore();
    let tree!: ReactTestRenderer;
    act(() => {
      tree = renderer.create(
        <Provider store={store}>
          <Probe />
        </Provider>,
      );
    });

    // Laptop pose keyboard rises, then Flat Open settles at 311pt via keyboardDidChangeFrame.
    act(() => {
      handlers.get('keyboardWillShow')?.({
        endCoordinates: { screenX: 0, screenY: 455.5, width: 669, height: 495.5 },
      } as KeyboardEvent);
    });
    expect(setInset).toHaveBeenLastCalledWith(495.5);

    act(() => {
      handlers.get('keyboardDidChangeFrame')?.({
        endCoordinates: { screenX: 0, screenY: 640, width: 669, height: 311 },
      } as KeyboardEvent);
    });
    expect(setVisible).toHaveBeenLastCalledWith(true);
    expect(setInset).toHaveBeenLastCalledWith(311);

    // Keyboard hides across a display switch to 951x669: a stale outer-display frame (screenY=466)
    // arriving after keyboardWillHide must not re-raise the composer to 669 - 466 = 203.
    act(() => {
      Dimensions.set({
        window: { width: 951, height: 669, scale: 3, fontScale: 1 },
        screen: { width: 466, height: 678, scale: 3, fontScale: 1 },
      });
      handlers.get('keyboardWillHide')?.({} as KeyboardEvent);
      handlers.get('keyboardWillChangeFrame')?.({
        endCoordinates: { screenX: 0, screenY: 466, width: 678, height: 227 },
      } as KeyboardEvent);
      handlers.get('keyboardDidHide')?.({} as KeyboardEvent);
    });
    expect(setVisible).toHaveBeenLastCalledWith(false);
    expect(setInset).toHaveBeenLastCalledWith(0);

    // The next genuine show clears the hiding guard and tracks normally.
    act(() => {
      handlers.get('keyboardWillShow')?.({
        endCoordinates: { screenX: 0, screenY: 442, width: 951, height: 227 },
      } as KeyboardEvent);
    });
    expect(setVisible).toHaveBeenLastCalledWith(true);
    expect(setInset).toHaveBeenLastCalledWith(227);

    act(() => tree.unmount());
  });
});
