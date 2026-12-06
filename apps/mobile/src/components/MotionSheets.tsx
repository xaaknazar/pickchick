import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react';
import { Modal, Pressable, StyleSheet, View, type StyleProp, type ViewStyle } from 'react-native';
import { Gesture, GestureDetector, GestureHandlerRootView } from 'react-native-gesture-handler';
import Animated, {
  Easing,
  cancelAnimation,
  runOnJS,
  useAnimatedStyle,
  useSharedValue,
  withSpring,
  withTiming,
} from 'react-native-reanimated';
import { curve, motion, project, spring, useReducedMotion } from './Motion';
import { colors, themed, tc } from '../theme';

/** Emil Kowalski's strong ease-out; Reanimated's Easing.out(quad) is too weak to read as a response. */
const EASE_OUT = Easing.bezier(...curve.out);

/** Apple's rubber band: past the edge the content follows the finger less and less. */
export function rubberBand(offset: number, dimension: number) {
  'worklet';
  const c = 0.55;
  return (1 - 1 / ((Math.abs(offset) * c) / dimension + 1)) * dimension * Math.sign(offset);
}

/**
 * Keeps a modal on screen until its exit animation has finished: `visible` turning false starts
 * the exit, the native modal is hidden only after it (so `onDismiss` still comes last).
 */
function usePresence(visible: boolean) {
  const [mounted, setMounted] = useState(visible);
  useEffect(() => {
    if (visible) setMounted(true);
  }, [visible]);
  const unmount = useCallback(() => setMounted(false), []);
  return { mounted, unmount };
}

/**
 * A bottom sheet in Apple's manner (UISheetPresentationController): the dimming fades on its own
 * while the sheet rises on a spring without bounce; the grabber drags it, with rubber band at the
 * top and the finger's speed carried into the close. Replaces `Modal transparent
 * animationType="slide"`, where the whole dark layer slid in with the sheet.
 */
export function SheetModal({
  visible,
  onClose,
  onDismiss,
  closeLabel,
  dim = tc('#00000088'),
  style,
  children,
}: {
  visible: boolean;
  onClose(): void;
  onDismiss?: () => void;
  closeLabel: string;
  dim?: string;
  style?: StyleProp<ViewStyle>;
  children: ReactNode;
}) {
  const reduced = useReducedMotion();
  const { mounted, unmount } = usePresence(visible);
  const heightSV = useSharedValue(0);
  const y = useSharedValue(2000);
  const shade = useSharedValue(0);
  const start = useSharedValue(0);
  const swipingOut = useSharedValue(false);
  const enteredRef = useRef(false);
  const visibleRef = useRef(visible);
  visibleRef.current = visible;
  const finishUnmount = useCallback(() => {
    enteredRef.current = false;
    swipingOut.value = false;
    unmount();
  }, [swipingOut, unmount]);
  const startEnter = useCallback(
    (h: number) => {
      if (enteredRef.current || !h) return;
      enteredRef.current = true;
      swipingOut.value = false;
      if (reduced) {
        y.value = 0;
        shade.value = 1;
        return;
      }
      if (y.value > h) y.value = h;
      y.value = withSpring(0, spring.smooth);
      shade.value = withTiming(1, { duration: motion.dimIn, easing: EASE_OUT });
    },
    [reduced, shade, swipingOut, y],
  );
  useEffect(() => {
    if (!mounted) {
      enteredRef.current = false;
      swipingOut.value = false;
      y.value = 2000;
      shade.value = 0;
      return;
    }
    if (visible) {
      if (heightSV.value > 0) startEnter(heightSV.value);
      return;
    }
    // Swipe-down already started the velocity-preserving exit spring; do not overwrite it.
    if (swipingOut.value) return;
    if (reduced) {
      shade.value = 0;
      finishUnmount();
      return;
    }
    shade.value = withTiming(0, { duration: motion.dimOut, easing: EASE_OUT });
    const done = (finished?: boolean) => {
      'worklet';
      if (finished) runOnJS(finishUnmount)();
    };
    const target = heightSV.value > 0 ? heightSV.value : 600;
    y.value = withSpring(target, spring.exit, done);
  }, [visible, mounted, reduced, heightSV, y, shade, swipingOut, startEnter, finishUnmount]);
  const pan = Gesture.Pan()
    .activeOffsetY([-8, 8])
    .onStart(() => {
      if (swipingOut.value) return;
      cancelAnimation(y);
      start.value = y.value;
    })
    .onUpdate((e) => {
      if (swipingOut.value) return;
      const h = Math.max(1, heightSV.value);
      const next = start.value + e.translationY;
      y.value = next < 0 ? rubberBand(next, h) : next;
      shade.value = Math.max(0, 1 - Math.max(0, next) / h);
    })
    .onEnd((e) => {
      if (swipingOut.value) return;
      const h = Math.max(1, heightSV.value);
      // Where the flick was going decides, not only where the finger let go: a quick short flick
      // closes the sheet, a slow long drag that stops short does not (Apple's projection).
      if (y.value + project(e.velocityY, 0.99) > h * 0.3 && e.velocityY > -200) {
        swipingOut.value = true;
        shade.value = withTiming(0, { duration: motion.dimOut, easing: EASE_OUT });
        y.value = withSpring(h, { ...spring.exit, velocity: e.velocityY }, (finished) => {
          'worklet';
          if (finished) runOnJS(finishUnmount)();
        });
        runOnJS(onClose)();
      } else {
        // The finger gave it momentum, so the snap home may overshoot a touch (spring.release).
        y.value = withSpring(0, { ...spring.release, velocity: e.velocityY });
        shade.value = withTiming(1, { duration: motion.dimIn, easing: EASE_OUT });
      }
    });
  const sheetStyle = useAnimatedStyle(() => ({ transform: [{ translateY: y.value }] }));
  const shadeStyle = useAnimatedStyle(() => ({ opacity: shade.value }));
  return (
    <Modal
      visible={mounted}
      transparent
      animationType="none"
      onRequestClose={onClose}
      onDismiss={onDismiss}
      statusBarTranslucent
    >
      {/* Leaving: taps already go to the screen underneath. */}
      <GestureHandlerRootView style={s.root} pointerEvents={visible ? 'auto' : 'none'}>
        <Animated.View
          pointerEvents="none"
          style={[StyleSheet.absoluteFill, { backgroundColor: dim }, shadeStyle]}
        />
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={closeLabel}
          style={StyleSheet.absoluteFill}
          onPress={onClose}
        />
        <Animated.View
          style={[s.sheet, style, sheetStyle]}
          onLayout={(event) => {
            const nextHeight = event.nativeEvent.layout.height;
            if (nextHeight <= 0) return;
            heightSV.value = nextHeight;
            if (visibleRef.current && !enteredRef.current) startEnter(nextHeight);
          }}
        >
          {children}
          <GestureDetector gesture={pan}>
            <View testID="sheet-grabber" style={s.grabberArea} accessible={false}>
              <View style={s.grabber} />
            </View>
          </GestureDetector>
        </Animated.View>
      </GestureHandlerRootView>
    </Modal>
  );
}

/**
 * A centred dialog as on iOS: the dimming fades in on its own layer and the card settles from
 * slightly larger on a quick spring; it leaves with a short fade and gentle settle.
 */
export function DialogModal({
  visible,
  onRequestClose,
  dim = 'transparent',
  children,
}: {
  visible: boolean;
  onRequestClose(): void;
  /** Optional dimming scrim rendered behind the scaled content so the backdrop never zooms. */
  dim?: string;
  children: ReactNode;
}) {
  const reduced = useReducedMotion();
  const { mounted, unmount } = usePresence(visible);
  const opacity = useSharedValue(0);
  const scale = useSharedValue(1.04);
  useEffect(() => {
    if (!mounted) return;
    if (reduced) {
      cancelAnimation(opacity);
      cancelAnimation(scale);
      if (visible) {
        opacity.value = 1;
        scale.value = 1;
      } else {
        opacity.value = 0;
        unmount();
      }
      return;
    }
    if (visible) {
      cancelAnimation(opacity);
      cancelAnimation(scale);
      opacity.value = withTiming(1, { duration: 200, easing: EASE_OUT });
      scale.value = withSpring(1, spring.snappy);
    } else {
      scale.value = withTiming(0.97, { duration: motion.dialogOut, easing: EASE_OUT });
      opacity.value = withTiming(
        0,
        { duration: motion.dialogOut, easing: EASE_OUT },
        (finished) => {
          'worklet';
          if (finished) runOnJS(unmount)();
        },
      );
    }
  }, [visible, mounted, reduced, opacity, scale, unmount]);
  useEffect(() => {
    if (!mounted) scale.value = 1.04;
  }, [mounted, scale]);
  const scrimStyle = useAnimatedStyle(() => ({ opacity: opacity.value }));
  const cardStyle = useAnimatedStyle(() => ({
    opacity: opacity.value,
    transform: [{ scale: scale.value }],
  }));
  return (
    <Modal
      visible={mounted}
      transparent
      animationType="none"
      onRequestClose={onRequestClose}
      statusBarTranslucent
    >
      <View style={{ flex: 1 }} pointerEvents={visible ? 'auto' : 'none'}>
        {dim !== 'transparent' ? (
          <Animated.View
            pointerEvents="none"
            style={[StyleSheet.absoluteFill, { backgroundColor: dim }, scrimStyle]}
          />
        ) : null}
        <Animated.View style={[{ flex: 1 }, cardStyle]}>{children}</Animated.View>
      </View>
    </Modal>
  );
}

/**
 * A number that changes like SwiftUI's `.contentTransition(.numericText())`: the new value slides
 * in from above when shrinking and below when growing, clipped cleanly inside its box.
 */
export function RollingText({
  value,
  numeric,
  children,
  style,
}: {
  value: string | number;
  numeric: number;
  children: ReactNode;
  style?: StyleProp<ViewStyle>;
}) {
  const reduced = useReducedMotion();
  const previous = useRef({ value, numeric });
  const progress = useSharedValue(1);
  const direction = useSharedValue(1);
  useEffect(() => {
    if (value === previous.current.value) return;
    direction.value = numeric >= previous.current.numeric ? 1 : -1;
    previous.current = { value, numeric };
    if (reduced) return;
    progress.value = 0;
    progress.value = withSpring(1, spring.snappy);
  }, [value, numeric, reduced, direction, progress]);
  const animated = useAnimatedStyle(() => ({
    opacity: Math.min(1, 0.2 + progress.value),
    transform: [{ translateY: (1 - progress.value) * 10 * direction.value }],
  }));
  return (
    <View style={[s.rollingClip, style]}>
      <Animated.View style={animated}>{children}</Animated.View>
    </View>
  );
}

const s = themed(() =>
  StyleSheet.create({
    root: { flex: 1, justifyContent: 'flex-end' },
    sheet: {
      width: '100%',
      alignSelf: 'center',
      borderTopLeftRadius: 28,
      borderTopRightRadius: 28,
      overflow: 'hidden',
    },
    grabberArea: {
      position: 'absolute',
      top: 0,
      left: 68,
      right: 68,
      height: 44,
      paddingTop: 8,
      alignItems: 'center',
      justifyContent: 'flex-start',
    },
    grabber: { width: 36, height: 5, borderRadius: 3, backgroundColor: colors.muted, opacity: 0.6 },
    rollingClip: { overflow: 'hidden' },
  }),
);
