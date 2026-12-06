import { localize, t, useLocale } from '../i18n';
import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type ReactNode,
} from 'react';
import {
  BackHandler,
  Platform,
  Pressable,
  StyleSheet,
  View,
  useWindowDimensions,
} from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { Gesture, GestureDetector, GestureHandlerRootView } from 'react-native-gesture-handler';
import Animated, {
  cancelAnimation,
  runOnJS,
  useAnimatedReaction,
  useAnimatedStyle,
  useSharedValue,
  withSpring,
  withTiming,
} from 'react-native-reanimated';
import { useIsFocused } from 'expo-router';
import { project, spring, useReducedMotion } from './Motion';
import { rubberBand } from './MotionSheets';
import { useSheetStack } from './SheetStack';
import { useTapsSettled } from './useTapGuard';
import { colors, themed, tc } from '../theme';
import { createBackLayers, type BackLayer } from '../back-layers';

// Keyboard events use window coordinates; children are laid out inside this sheet.
export const SheetKeyboardOffsetContext = createContext(0);

const SheetDismissalContext = createContext<(owner: symbol, blocked: boolean) => void>(() => {});

const SheetBackContext = createContext<((layer: BackLayer) => () => void) | null>(null);

/**
 * Hardware Back (Android) for a layer on top of a sheet's content (back-layers.ts): `onBack`
 * returns true when it handled Back. Inside a sheet the sheet asks it before closing itself;
 * outside a sheet (the payment screen of the «Заказы» tab) it listens to Back itself, only while
 * its screen is focused. Escape on the web is unchanged (it closes an unlocked sheet).
 */
export function useSheetBack(onBack: BackLayer, enabled = true) {
  const add = useContext(SheetBackContext);
  const focused = useIsFocused();
  const latest = useRef(onBack);
  latest.current = onBack;
  useEffect(() => {
    if (!enabled) return;
    if (add) return add(() => latest.current());
    if (Platform.OS !== 'android' || !focused) return;
    const subscription = BackHandler.addEventListener('hardwareBackPress', () => latest.current());
    return () => subscription.remove();
  }, [add, enabled, focused]);
}

/** Renders nothing; while mounted, Back runs `onBack` instead of closing the sheet. */
export function SheetBackLayer({ onBack }: { onBack(): void }) {
  useSheetBack(() => {
    onBack();
    return true;
  });
  return null;
}

/** The payment owns its dismissal lock; closing a sheet never cancels a bank invoice. */
export function useSheetDismissalLock(blocked: boolean) {
  const setBlocked = useContext(SheetDismissalContext);
  const owner = useRef(Symbol('sheet-dismissal'));
  useLayoutEffect(() => {
    const token = owner.current;
    setBlocked(token, blocked);
    return () => setBlocked(token, false);
  }, [blocked, setBlocked]);
}

/**
 * Tap outside closes the sheet, but only once it has opened (sheetEnter is 360 ms): the second
 * tap of a double tap on the header profile button lands here when a guest opens sign-in.
 * Its own component, so arming it re-renders only the backdrop, never the sheet content.
 */
function SheetBackdrop({ label, onPress }: { label: string; onPress(): void }) {
  const armed = useTapsSettled();
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={label}
      disabled={!armed}
      onPress={onPress}
      style={StyleSheet.absoluteFill}
    />
  );
}

/** One bounded surface; only the handle drags so scrolling a long cart never dismisses it. */
export function OrderSheet({
  children,
  name,
  onClose,
  raised = false,
  productHeight = false,
  auth = false,
  checkout = false,
  onDismissBlockedChange,
}: {
  children(close: () => void): ReactNode;
  name: string;
  onClose(): void;
  raised?: boolean;
  productHeight?: boolean;
  auth?: boolean;
  checkout?: boolean;
  onDismissBlockedChange?(blocked: boolean): void;
}) {
  useLocale();
  const { height, width } = useWindowDimensions();
  const insets = useSafeAreaInsets();
  const reduced = useReducedMotion();
  const top = auth
    ? Math.max(insets.top + 10, Math.min(62, height * 0.08))
    : checkout
      ? Math.max(insets.top + 8, Math.min(62, height * 0.08))
      : productHeight
        ? Math.max(20, insets.top + 8)
        : Math.max(
            insets.top + (raised ? 12 : 16),
            Math.min(raised ? 76 : 116, height * (width > height ? 0.08 : raised ? 0.085 : 0.13)),
          );
  const travel = height - top;
  const y = useSharedValue(reduced ? 0 : travel);
  const gestureStart = useSharedValue(0);
  const closing = useSharedValue(false);
  const exiting = useRef(false);
  const dialog = useRef<View>(null);
  const locks = useRef(new Set<symbol>());
  const [blocked, setBlocked] = useState(false);
  const blockDismissal = useCallback((owner: symbol, value: boolean) => {
    if (value) locks.current.add(owner);
    else locks.current.delete(owner);
    setBlocked(locks.current.size > 0);
  }, []);
  useLayoutEffect(() => {
    onDismissBlockedChange?.(blocked);
    if (blocked) {
      cancelAnimation(y);
      exiting.current = false;
      closing.value = false;
      y.value = 0;
    }
  }, [blocked, onDismissBlockedChange, y, closing]);
  // Apple's sheet: a spring without bounce both ways, and a flick keeps the finger's speed.
  const close = useCallback(
    (velocity?: unknown) => {
      if (exiting.current || locks.current.size) return;
      exiting.current = true;
      closing.value = true;
      const done = (finished?: boolean) => {
        'worklet';
        if (finished) runOnJS(onClose)();
      };
      y.value = reduced
        ? withTiming(travel, { duration: 0 }, done)
        : withSpring(
            travel,
            { ...spring.exit, velocity: typeof velocity === 'number' ? velocity : 0 },
            done,
          );
    },
    [closing, onClose, reduced, travel, y],
  );
  useEffect(() => {
    y.value = reduced ? withTiming(0, { duration: 0 }) : withSpring(0, spring.smooth);
  }, [reduced, y]);
  // Back asks the layers on top first (the payment X, an overlay, the OTP step); a locked sheet
  // (close() is a no-op then) keeps Back, so a running payment never leaves the app.
  const [layers] = useState(createBackLayers);
  const back = useCallback(() => {
    if (!layers.dispatch()) close();
    return true;
  }, [close, layers]);
  // Only while this sheet's screen is on top: a game opened from the order tracker sits above the
  // order-status sheet, and its Back (not playing) must leave the game, not slide away the hidden
  // sheet underneath and leave an invisible route over the tabs.
  const focused = useIsFocused();
  useEffect(() => {
    if (Platform.OS !== 'android' || !focused) return;
    const sub = BackHandler.addEventListener('hardwareBackPress', back);
    return () => sub.remove();
  }, [back, focused]);
  useEffect(() => {
    if (Platform.OS !== 'web') return;
    const node = dialog.current as unknown as HTMLElement;
    const previous = document.activeElement as HTMLElement | null;
    const controls = () =>
      Array.from(
        node.querySelectorAll<HTMLElement>('button, input, [tabindex="0"], [role="button"]'),
      ).filter((el) => el.getAttribute('aria-disabled') !== 'true' && el.getClientRects().length);
    controls()[0]?.focus();
    const key = (event: KeyboardEvent) => {
      // The web keeps Escape = close (a locked sheet stays): layers are an Android Back matter.
      if (event.key === 'Escape') {
        event.preventDefault();
        close();
      }
      if (event.key !== 'Tab') return;
      const items = controls();
      const first = items[0];
      const last = items[items.length - 1];
      if (event.shiftKey && document.activeElement === first) {
        event.preventDefault();
        last?.focus();
      } else if (!event.shiftKey && document.activeElement === last) {
        event.preventDefault();
        first?.focus();
      }
    };
    node.addEventListener('keydown', key);
    return () => {
      node.removeEventListener('keydown', key);
      previous?.focus();
    };
  }, [close]);
  const pan = Gesture.Pan()
    .enabled(!blocked)
    .activeOffsetY([-10, 10])
    .onStart(() => {
      if (closing.value) return;
      cancelAnimation(y);
      gestureStart.value = y.value;
    })
    .onUpdate((e) => {
      if (closing.value) return;
      const next = gestureStart.value + e.translationY;
      // Pulled up past the top: the sheet gives a little and resists (rubber band).
      y.value = next < 0 ? rubberBand(next, travel) : Math.min(travel, next);
    })
    .onEnd((e) => {
      if (closing.value) return;
      // A flick that would carry the sheet past 90 pt closes it, however short the drag was.
      if (y.value + project(e.velocityY, 0.99) > 90 && e.velocityY > -200) {
        closing.value = true;
        runOnJS(close)(e.velocityY);
      }
    })
    .onFinalize((e) => {
      if (!closing.value)
        y.value = reduced
          ? withTiming(0, { duration: 0 })
          : withSpring(0, { ...spring.release, velocity: e.velocityY });
    });
  // The screen underneath steps back while this sheet is open (iOS page sheet).
  const stack = useSheetStack();
  useAnimatedReaction(
    () => Math.max(0, Math.min(1, 1 - y.value / travel)),
    (open) => {
      if (stack) stack.value = open;
    },
  );
  useEffect(
    () => () => {
      if (stack) stack.value = 0;
    },
    [stack],
  );
  const position = useAnimatedStyle(() => ({ transform: [{ translateY: y.value }] }));
  const scrim = useAnimatedStyle(() => ({ opacity: Math.max(0, 1 - y.value / travel) }));
  return (
    <GestureHandlerRootView style={s.root}>
      <Animated.View style={[StyleSheet.absoluteFill, s.scrim, scrim]} />
      {!blocked ? (
        <SheetBackdrop label={localize(t('Закрыть: {p0}', { p0: t(name) }))} onPress={close} />
      ) : null}
      <Animated.View
        ref={dialog}
        testID={auth ? 'auth-sheet' : 'order-sheet'}
        accessibilityViewIsModal
        accessibilityLabel={localize(name)}
        role="dialog"
        aria-modal
        style={[
          s.sheet,
          { height: travel },
          checkout && { borderTopLeftRadius: 36, borderTopRightRadius: 36 },
          auth && { maxWidth: 520, borderTopLeftRadius: 36, borderTopRightRadius: 36 },
          position,
        ]}
      >
        {!blocked ? (
          <GestureDetector gesture={pan}>
            <View
              testID="sheet-handle"
              style={[s.handleArea, auth && s.authHandleArea]}
              accessible={false}
            >
              <View style={s.handle} />
            </View>
          </GestureDetector>
        ) : null}
        <SheetKeyboardOffsetContext.Provider value={top}>
          <SheetDismissalContext.Provider value={blockDismissal}>
            <SheetBackContext.Provider value={layers.add}>
              {children(close)}
            </SheetBackContext.Provider>
          </SheetDismissalContext.Provider>
        </SheetKeyboardOffsetContext.Provider>
      </Animated.View>
    </GestureHandlerRootView>
  );
}
const s = themed(() =>
  StyleSheet.create({
    root: { flex: 1, justifyContent: 'flex-end', alignItems: 'center' },
    scrim: { backgroundColor: tc('#00000066') },
    sheet: {
      width: '100%',
      maxWidth: 720,
      overflow: 'hidden',
      borderTopLeftRadius: 28,
      borderTopRightRadius: 28,
      backgroundColor: colors.background,
    },
    handleArea: { height: 34, alignItems: 'center', justifyContent: 'center' },
    authHandleArea: {
      position: 'absolute',
      top: 0,
      alignSelf: 'center',
      width: 96,
      height: 16,
      zIndex: 5,
    },
    handle: { width: 36, height: 4, borderRadius: 2, backgroundColor: colors.muted, opacity: 0.7 },
  }),
);
