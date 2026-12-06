import { useIsFocused, useRouter } from 'expo-router';
import { View } from 'react-native';
import Animated, { Easing, FadeInDown, FadeOutDown } from 'react-native-reanimated';
import { curve, useReducedMotion } from './Motion';
import { useMobile } from '../store';
import { CartShortcut } from './CartShortcut';
import { PaymentResumeBanner } from './PaymentResumeBanner';

/**
 * The bar rises like a toast: 300 ms strong ease-out, no spring (nothing was thrown), built once
 * at module scope rather than on every render (Emil Kowalski, animate-expo «Toast»).
 * Exits faster than it enters (180 ms).
 */
const DOCK_ENTER = FadeInDown.duration(300).easing(Easing.bezier(...curve.out));
const DOCK_EXIT = FadeOutDown.duration(180).easing(Easing.bezier(...curve.out));

/**
 * The cart bar (quick pay) of Меню, События and Заказы, drawn by the tab bar itself, right on top
 * of the tab capsule (owner 28.10.2026, TestFlight 25: «быстрая оплата иногда застревает за
 * иконками»). Each tab screen used to draw it at a computed distance from the bottom, in the
 * screen's layer, which lies under the tab bar: a taller tab bar (large text) or a screen frame
 * shifted for a moment put the tab bar over it, and its taps went to the tabs. Here the two share
 * one layer above every tab screen and are stacked, so the bar is always fully visible and
 * tappable, a fixed gap above the tabs. Its measured height tells the screens how much to keep
 * free under their content.
 *
 * While a route above the tabs is open (the cart, sign-in, an order status) the bar is not drawn,
 * as before: the sheet covers it, and its last height is kept so the content below stays put.
 * The item count the customer last saw comes from the tab bar (`seenCount`), which outlives this
 * dock: coming back from the cart or the keyboard hiding is not «an item was added».
 *
 * On the menu (`resume`) the dock also carries the payment resume banner above the cart bar
 * (owner 28.10.2026: the app opens on the menu, a saved payment is offered, never pushed).
 */
export function TabCartDock({
  preview = false,
  resume = false,
  onHeightChange,
  seenCount,
}: {
  preview?: boolean;
  /** The menu tab is shown: the payment resume banner may sit above the cart bar. */
  resume?: boolean;
  onHeightChange?: (height: number) => void;
  seenCount?: { current: number };
}) {
  const model = useMobile(preview);
  const router = useRouter();
  const focused = useIsFocused();
  const reduced = useReducedMotion();
  const hasCart = model.cart.length > 0;
  return (
    <View
      testID="tab-cart-dock"
      pointerEvents="box-none"
      onLayout={(event) => {
        if (focused) onHeightChange?.(Math.ceil(event.nativeEvent.layout.height));
      }}
    >
      {focused && resume && !preview ? (
        <PaymentResumeBanner cartBelow={model.cart.length > 0} />
      ) : null}
      {focused && hasCart ? (
        // Mounts when the first item enters the basket and fades down cleanly when cleared.
        <Animated.View
          entering={reduced ? undefined : DOCK_ENTER}
          exiting={reduced ? undefined : DOCK_EXIT}
        >
          <CartShortcut
            model={model}
            aboveTabBar
            seenCount={seenCount}
            // The cart (M09) never requires an account: a guest browses it and signs in to pay.
            onPress={() =>
              router.push({ pathname: '/cart', params: preview ? { preview: '1' } : {} })
            }
          />
        </Animated.View>
      ) : null}
    </View>
  );
}
