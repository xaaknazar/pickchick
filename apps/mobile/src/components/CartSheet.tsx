import { Text, TextInput } from './LocalizedText';
import { localize, t, useLocale } from '../i18n';
import { useEffect, useRef, useState, type ReactNode } from 'react';
import {
  AccessibilityInfo,
  Keyboard,
  Platform,
  ScrollView,
  StyleSheet,
  View,
  useWindowDimensions,
} from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import Animated, { useAnimatedStyle, useSharedValue, withSpring } from 'react-native-reanimated';
import type { DiningMode, MobileModel } from '../model';
import { KASPI_PAY, brandSlotParts, cartPayTitle } from '../cart-payment';
import { paymentMethodLabel, paymentPayAction, type PaymentMethodId } from '../payment-method';
import { usePaymentMethod } from '../usePaymentMethod';
import { bannerAnnouncement } from '../payment-availability';
import { MotionPressable, spring, useReducedMotion } from './Motion';
import { SheetModal } from './MotionSheets';
import { PaymentMark, markSpellsName } from './PaymentChoice';
import { Body, Caption, CloseButton, Heading, Icon, IconButton, type IconName } from './UI';
import { colors, font, themed, tc } from '../theme';

/**
 * Cart sheet, owner 27.10.2026 (Drinkit reference): the restaurant point with a pin in the
 * centre. Owner 23.11.2026: the close X always on the left as on iOS, the red trash on the
 * right. No big «Корзина» title: the sheet keeps its name for accessibility.
 */
export function CartTopBar({
  restaurant,
  onClose,
  onClear,
  clearDisabled,
}: {
  restaurant?: string;
  onClose(): void;
  onClear(): void;
  clearDisabled: boolean;
}) {
  useLocale();
  const name = localize(restaurant ?? 'Ресторан PickChick');
  return (
    <View style={s.topBar}>
      <CloseButton label={t('Закрыть корзину')} onPress={onClose} testID="cart-close" />
      <View
        testID="cart-restaurant"
        style={s.point}
        accessible
        accessibilityLabel={localize(t('Заказ в ресторане {p0}', { p0: name }))}
      >
        <Icon name="location-sharp" size={20} color={colors.accentIcon} />
        <Text style={s.pointName} numberOfLines={1} maxFontSizeMultiplier={1.4}>
          {name}
        </Text>
      </View>
      <IconButton
        name="trash-outline"
        tone="danger"
        label={t('Очистить корзину')}
        testID="cart-clear"
        disabled={clearDisabled}
        onPress={onClear}
      />
    </View>
  );
}

/**
 * Why the cart cannot pay right now (owner 28.10.2026, Drinkit reference): a red rounded banner
 * right under the top bar with the reason and an (!) mark, e.g. «откроемся в 10:00». An alert for
 * screen readers; the pay button below is grey and disabled at the same time. `message` null
 * renders nothing: the banner stays mounted with the cart, so a reason that appears or changes
 * while the cart is open (00:00, the connection drops) is announced. Android reads it through
 * the live region and the web through role alert; iOS VoiceOver has neither for a new view, so
 * it gets an explicit announcement.
 */
export function CartUnavailableBanner({ message }: { message: string | null }) {
  useLocale();
  const text = message ? localize(message) : null;
  const shown = useRef<string | null | undefined>(undefined);
  useEffect(() => {
    const announce = bannerAnnouncement(shown.current, text);
    shown.current = text;
    if (announce && Platform.OS === 'ios') AccessibilityInfo.announceForAccessibility(announce);
  }, [text]);
  if (!text) return null;
  return (
    <View
      testID="cart-unavailable"
      role="alert"
      accessible
      accessibilityRole="alert"
      accessibilityLabel={text}
      accessibilityLiveRegion="polite"
      style={s.unavailable}
    >
      <Text style={s.unavailableText} maxFontSizeMultiplier={1.6}>
        {text}
      </Text>
      <Icon name="alert-circle-outline" size={24} color={colors.pure} />
    </View>
  );
}

const diningModes: { mode: DiningMode; label: string; icon: IconName }[] = [
  { mode: 'dine_in', label: 'В зале', icon: 'restaurant-outline' },
  { mode: 'takeaway', label: 'С собой', icon: 'bag-handle-outline' },
];

/** Where the order is served, in place of Drinkit's «приготовим за N мин». Also the switch. */
export function DiningModePill({
  value,
  onChange,
  disabled = false,
}: {
  value: DiningMode;
  onChange(mode: DiningMode): void;
  disabled?: boolean;
}) {
  useLocale();
  const reduced = useReducedMotion();
  const { width, fontScale } = useWindowDimensions();
  // 320 pt or large text: the words need the room (Kazakh «Мейрамханада»), icons step aside.
  const icons = width >= 360 && fontScale <= 1.3;
  const selectedIndex = value === 'takeaway' ? 1 : 0;
  const [segmentWidth, setSegmentWidth] = useState(0);
  const progress = useSharedValue(selectedIndex);
  useEffect(() => {
    progress.value = reduced ? selectedIndex : withSpring(selectedIndex, spring.snappy);
  }, [selectedIndex, reduced, progress]);
  const thumbStyle = useAnimatedStyle(() => ({
    transform: [{ translateX: progress.value * (segmentWidth + 4) }],
  }));
  return (
    <View
      testID="cart-dining-mode"
      style={s.pill}
      accessibilityRole="radiogroup"
      accessibilityLabel={t('Способ получения')}
    >
      {segmentWidth > 0 ? (
        <Animated.View
          pointerEvents="none"
          style={[s.segmentThumb, s.segmentSelected, { width: segmentWidth }, thumbStyle]}
        />
      ) : null}
      {diningModes.map(({ mode, label, icon }, index) => {
        const selected = value === mode;
        return (
          <MotionPressable
            key={mode}
            testID={`cart-dining-${mode}`}
            accessibilityRole="radio"
            accessibilityLabel={localize(label)}
            aria-checked={selected}
            accessibilityState={{ selected, checked: selected, disabled }}
            disabled={disabled}
            onPress={() => onChange(mode)}
            onLayout={
              index === 0
                ? (event) => {
                    const nextWidth = event.nativeEvent.layout.width;
                    if (nextWidth > 0) setSegmentWidth(nextWidth);
                  }
                : undefined
            }
            style={[s.segment, segmentWidth === 0 && selected && s.segmentSelected]}
          >
            {icons ? (
              <Icon name={icon} size={18} color={selected ? colors.white : colors.muted} />
            ) : null}
            <Text
              style={[s.segmentText, selected && s.segmentTextSelected]}
              maxFontSizeMultiplier={1.6}
            >
              {localize(label)}
            </Text>
          </MotionPressable>
        );
      })}
    </View>
  );
}

/** Kitchen comment, moved from the old checkout page to the bottom of the cart. */
export function CartOrderComment({
  model,
  editable = true,
}: {
  model: Pick<MobileModel, 'orderComment' | 'setOrderComment'>;
  editable?: boolean;
}) {
  useLocale();
  const [focused, setFocused] = useState(false);
  return (
    <View style={s.comment}>
      <View style={s.commentHeading}>
        <Icon name="chatbubble-outline" size={20} color={colors.muted} />
        <Body style={s.commentLabel}>{t('Комментарий к заказу')}</Body>
      </View>
      <TextInput
        testID="checkout-comment-input"
        accessibilityLabel={t('Комментарий к заказу')}
        accessibilityHint={t('Необязательно, до 60 символов')}
        value={model.orderComment}
        onChangeText={model.setOrderComment}
        editable={editable}
        onFocus={() => setFocused(true)}
        onBlur={() => setFocused(false)}
        maxLength={60}
        multiline
        returnKeyType="done"
        submitBehavior="blurAndSubmit"
        onSubmitEditing={Keyboard.dismiss}
        numberOfLines={3}
        textAlignVertical="top"
        placeholder={t('Например, соус отдельно')}
        placeholderTextColor={colors.muted}
        style={[
          s.commentInput,
          focused && { borderColor: colors.accent },
          !editable && { opacity: 0.6 },
        ]}
      />
      <Caption testID="checkout-comment-count" style={s.commentCount}>
        {localize(model.orderComment.length)}/60
      </Caption>
    </View>
  );
}

function methodIcon(id: string): IconName {
  return id === 'card' ? 'card-outline' : id === 'google_pay' ? 'logo-google' : 'logo-apple';
}

/**
 * «Способ оплаты» (owner 27.10.2026, item 6b): opens preselected with the customer's last used
 * method (the one the cart bar handle shows); choosing a method remembers it for the account.
 * Only Kaspi.kz pays today, so the App Store build lists Kaspi.kz alone (owner 29.10.2026). The
 * disabled «скоро» rows of wallets and cards appear only with EXPO_PUBLIC_UPCOMING_PAYMENTS=1.
 */
export function PaymentMethodSelector() {
  useLocale();
  const [open, setOpen] = useState(false);
  const insets = useSafeAreaInsets();
  const payment = usePaymentMethod();
  const name = localize(t(paymentMethodLabel(payment.method)));
  const close = () => setOpen(false);
  return (
    <>
      <MotionPressable
        testID="cart-payment-method"
        accessibilityRole="button"
        accessibilityLabel={localize(t('Способ оплаты: {p0}, изменить', { p0: name }))}
        accessibilityState={{ expanded: open }}
        onPress={() => setOpen(true)}
        style={s.method}
      >
        <Caption style={s.methodCaption} maxFontSizeMultiplier={1.4}>
          {t('Способ оплаты')}
        </Caption>
        <View style={s.methodRow}>
          <PaymentMark method={payment.method} size={markSpellsName(payment.method) ? 28 : 24} />
          {markSpellsName(payment.method) ? null : (
            <Text
              testID="cart-payment-method-name"
              style={s.methodName}
              numberOfLines={1}
              maxFontSizeMultiplier={1.4}
            >
              {name}
            </Text>
          )}
          <Icon name="chevron-down" size={18} color={colors.muted} />
        </View>
      </MotionPressable>
      <SheetModal
        visible={open}
        onClose={close}
        closeLabel={t('Закрыть способы оплаты')}
        style={s.sheetFrame}
      >
        <View
          testID="cart-payment-sheet"
          role="dialog"
          aria-modal
          accessibilityViewIsModal
          accessibilityLabel={t('Способ оплаты')}
          style={[s.sheet, { paddingBottom: Math.max(insets.bottom, 18) }]}
        >
          <ScrollView contentContainerStyle={s.sheetContent} bounces={false}>
            <View style={s.sheetHeader}>
              <CloseButton
                label={t('Закрыть способы оплаты')}
                testID="cart-payment-close"
                onPress={close}
              />
              <Heading small style={s.sheetTitle}>
                {t('Способ оплаты')}
              </Heading>
            </View>
            <View accessibilityRole="radiogroup" style={s.options}>
              {payment.methods.map((method) =>
                method.available ? (
                  <MotionPressable
                    key={method.id}
                    testID={`cart-payment-${method.id}`}
                    accessibilityRole="radio"
                    accessibilityLabel={localize(t(method.label))}
                    aria-checked={method.id === payment.method}
                    accessibilityState={{
                      checked: method.id === payment.method,
                      selected: method.id === payment.method,
                    }}
                    onPress={() => {
                      payment.choose(method.id);
                      close();
                    }}
                    style={[s.option, method.id === payment.method && s.optionSelected]}
                  >
                    <PaymentMark method={method.id} size={36} />
                    <Body style={s.optionName}>{localize(t(method.label))}</Body>
                    {method.id === payment.method ? (
                      <Icon name="checkmark-circle" size={24} color={colors.accentIcon} />
                    ) : null}
                  </MotionPressable>
                ) : (
                  <View
                    key={method.id}
                    testID={`cart-payment-${method.id}`}
                    accessible
                    accessibilityRole="radio"
                    aria-disabled
                    aria-checked={false}
                    accessibilityState={{ disabled: true, checked: false }}
                    accessibilityLabel={localize(t('{p0}, скоро', { p0: t(method.label) }))}
                    style={[s.option, s.optionDisabled]}
                  >
                    <View style={s.optionIcon}>
                      <Icon name={methodIcon(method.id)} size={21} color={tc('#899BBC')} />
                    </View>
                    <Body style={[s.optionName, s.optionNameDisabled]}>
                      {localize(t(method.label))}
                    </Body>
                    <Text style={s.soon}>{t('СКОРО')}</Text>
                  </View>
                ),
              )}
            </View>
          </ScrollView>
        </View>
      </SheetModal>
    </>
  );
}

/**
 * Footer of the cart in the Kaspi build: payment method and «Итого» side by side, then the
 * white «Оплатить с [mark] Kaspi.kz» button (the active method). Pressing it runs the guarded
 * checkout submit.
 */
export function CartPaymentFooter({
  totalMinor,
  totalText,
  busy,
  disabled,
  onPay,
  notices,
  method,
  unavailable,
}: {
  totalMinor: string;
  totalText: string;
  busy: boolean;
  disabled: boolean;
  onPay(): void;
  notices?: ReactNode;
  /** The method the button pays with (the customer's active method, item 6b). */
  method: PaymentMethodId;
  /**
   * Paying is not possible right now (owner 28.10.2026): the button is grey, disabled and says
   * why in a few words («Пока не работаем», «Оплата недоступна», «Нет связи»).
   */
  unavailable?: string | null;
}) {
  useLocale();
  const title = cartPayTitle({ busy, totalMinor });
  const branded = title === KASPI_PAY;
  // «Оплатить с [mark] Kaspi.kz»; a card reads «Оплатить [card] картой» (paymentPayAction).
  const action = paymentPayAction(method);
  const name = localize(t(action.name));
  // The brand stands where the language puts it (KK: «[Kaspi.kz] арқылы төлеу»).
  const words = branded
    ? brandSlotParts(t(action.template))
    : { before: localize(t(title)), after: '' };
  const label = !branded
    ? t(title)
    : method === 'kaspi'
      ? t('Оплатить с Kaspi.kz, {p0}', { p0: totalText })
      : `${t(action.template, { p0: name })}, ${totalText}`;
  return (
    <>
      {notices}
      <View style={s.summary}>
        <PaymentMethodSelector />
        <View style={s.total}>
          <Caption style={s.totalLabel} maxFontSizeMultiplier={1.4}>
            {t('Итого')}
          </Caption>
          <Text testID="cart-total" style={s.totalAmount} maxFontSizeMultiplier={1.4}>
            {localize(totalText)}
          </Text>
        </View>
      </View>
      {unavailable ? (
        <MotionPressable
          testID="cart-pay"
          accessibilityRole="button"
          accessibilityLabel={localize(unavailable)}
          accessibilityState={{ disabled: true }}
          aria-disabled
          disabled
          onPress={() => {}}
          style={[s.pay, s.payUnavailable]}
        >
          <Text
            testID="cart-pay-unavailable"
            style={[s.payText, s.payUnavailableText]}
            numberOfLines={2}
            maxFontSizeMultiplier={1.5}
          >
            {localize(unavailable)}
          </Text>
        </MotionPressable>
      ) : (
        <MotionPressable
          testID="cart-pay"
          feedback="scale"
          accessibilityRole="button"
          accessibilityLabel={localize(label)}
          accessibilityState={{ disabled, busy }}
          disabled={disabled}
          onPress={onPay}
          style={[s.pay, disabled && s.payDisabled]}
        >
          {words.before ? (
            <Text style={s.payText} maxFontSizeMultiplier={1.5}>
              {words.before}
            </Text>
          ) : null}
          {branded ? (
            <View style={s.payBrand}>
              <PaymentMark method={method} size={markSpellsName(method) ? 34 : 30} />
              {markSpellsName(method) ? null : (
                <Text style={[s.payText, s.payBrandText]} maxFontSizeMultiplier={1.5}>
                  {name}
                </Text>
              )}
            </View>
          ) : null}
          {words.after ? (
            <Text style={s.payText} maxFontSizeMultiplier={1.5}>
              {words.after}
            </Text>
          ) : null}
        </MotionPressable>
      )}
    </>
  );
}

const s = themed(() =>
  StyleSheet.create({
    topBar: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: 10,
      paddingHorizontal: 16,
      paddingBottom: 12,
      width: '100%',
      maxWidth: 760,
      alignSelf: 'center',
    },
    point: {
      flex: 1,
      minWidth: 0,
      minHeight: 44,
      flexDirection: 'row',
      alignItems: 'center',
      justifyContent: 'center',
      gap: 6,
    },
    pointName: {
      flexShrink: 1,
      fontFamily: font.medium,
      fontSize: 17,
      lineHeight: 23,
      color: colors.white,
    },
    pill: {
      flexDirection: 'row',
      gap: 4,
      padding: 4,
      borderRadius: 26,
      overflow: 'hidden',
      backgroundColor: tc('#020C24'),
      borderWidth: StyleSheet.hairlineWidth,
      borderColor: tc('#FFFFFF14'),
    },
    segmentThumb: {
      position: 'absolute',
      top: 4,
      bottom: 4,
      left: 4,
      borderRadius: 22,
      borderWidth: StyleSheet.hairlineWidth * 2,
    },
    segment: {
      flex: 1,
      minWidth: 0,
      minHeight: 48,
      paddingVertical: 10,
      borderRadius: 22,
      paddingHorizontal: 8,
      flexDirection: 'row',
      alignItems: 'center',
      justifyContent: 'center',
      gap: 8,
      borderWidth: StyleSheet.hairlineWidth * 2,
      borderColor: 'transparent',
    },
    // «Светлая»: a white pill on the pale track (the mapped ink veil read as switched off).
    segmentSelected:
      colors.scheme === 'light'
        ? { backgroundColor: '#FFFFFF', borderColor: '#0F1B3D1F' }
        : { backgroundColor: '#FFFFFF1F', borderColor: '#FFFFFF2E' },
    segmentText: {
      flexShrink: 1,
      fontFamily: font.medium,
      fontSize: 17,
      lineHeight: 24,
      textAlign: 'center',
      color: colors.muted,
    },
    segmentTextSelected: { color: colors.white },
    comment: {
      gap: 8,
      padding: 14,
      marginTop: 6,
      borderRadius: 22,
      backgroundColor: tc('#141B2B'),
      borderWidth: 1,
      borderColor: tc('#FFFFFF0F'),
    },
    commentHeading: { flexDirection: 'row', alignItems: 'center', gap: 12 },
    commentLabel: { flex: 1, fontSize: 15, lineHeight: 21, color: colors.white },
    commentInput: {
      minHeight: 82,
      borderRadius: 14,
      borderWidth: 1,
      borderColor: tc('#FFFFFF33'),
      backgroundColor: colors.background,
      color: colors.white,
      fontFamily: font.body,
      fontSize: 16,
      lineHeight: 23,
      paddingHorizontal: 12,
      paddingVertical: 10,
    },
    commentCount: {
      textAlign: 'right',
      fontSize: 12,
      lineHeight: 18,
      color: colors.muted,
      fontVariant: ['tabular-nums'],
    },
    summary: {
      flexDirection: 'row',
      flexWrap: 'wrap',
      alignItems: 'center',
      justifyContent: 'space-between',
      gap: 12,
    },
    method: {
      flexShrink: 1,
      minWidth: 150,
      minHeight: 60,
      paddingHorizontal: 14,
      paddingVertical: 8,
      borderRadius: 18,
      justifyContent: 'center',
      gap: 2,
      backgroundColor: tc('#FFFFFF0F'),
      borderWidth: StyleSheet.hairlineWidth * 2,
      borderColor: tc('#FFFFFF1A'),
    },
    methodCaption: { fontSize: 12, lineHeight: 17, color: colors.muted },
    methodRow: { flexDirection: 'row', alignItems: 'center', gap: 8 },
    methodName: {
      flexShrink: 1,
      fontFamily: font.medium,
      fontSize: 16,
      lineHeight: 22,
      color: colors.white,
    },
    total: { marginLeft: 'auto', alignItems: 'flex-end' },
    totalLabel: { fontSize: 14, lineHeight: 20, color: colors.muted },
    totalAmount: {
      fontFamily: font.heading,
      fontSize: 30,
      lineHeight: 40,
      color: colors.white,
      fontVariant: ['tabular-nums'],
    },
    pay: {
      minHeight: 60,
      borderRadius: 30,
      paddingHorizontal: 22,
      paddingVertical: 12,
      backgroundColor: colors.white,
      flexDirection: 'row',
      flexWrap: 'wrap',
      alignItems: 'center',
      justifyContent: 'center',
      columnGap: 10,
      rowGap: 4,
    },
    payDisabled: { opacity: 0.5 },
    // Drinkit's «Пока не работаем»: a grey pill with grey text, clearly not a payment action.
    payUnavailable: {
      backgroundColor: tc('#FFFFFF24'),
      borderWidth: StyleSheet.hairlineWidth * 2,
      borderColor: tc('#FFFFFF1F'),
    },
    payUnavailableText: { color: tc('#FFFFFF8C'), textAlign: 'center' },
    unavailable: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: 12,
      minHeight: 48,
      paddingVertical: 10,
      paddingLeft: 20,
      paddingRight: 14,
      borderRadius: 24,
      // Drinkit red, a shade deeper so pure white text keeps WCAG AA contrast (4.8:1) in every theme.
      backgroundColor: '#D92D20',
    },
    unavailableText: {
      flex: 1,
      minWidth: 0,
      fontFamily: font.medium,
      fontSize: 17,
      lineHeight: 23,
      color: colors.pure,
    },
    payText: { fontFamily: font.heading, fontSize: 19, lineHeight: 26, color: colors.background },
    payBrand: { flexDirection: 'row', alignItems: 'center', gap: 8 },
    payBrandText: { fontFamily: font.display },
    sheetFrame: { maxWidth: 720, maxHeight: '90%' },
    sheet: {
      width: '100%',
      maxWidth: 720,
      alignSelf: 'center',
      borderTopLeftRadius: 28,
      borderTopRightRadius: 28,
      backgroundColor: colors.surface,
    },
    sheetContent: { padding: 18, gap: 14 },
    sheetHeader: { flexDirection: 'row', alignItems: 'center', gap: 12 },
    sheetTitle: { flex: 1, fontFamily: font.heading, fontSize: 22, lineHeight: 30 },
    options: { gap: 10 },
    option: {
      minHeight: 64,
      paddingHorizontal: 14,
      paddingVertical: 10,
      borderRadius: 18,
      flexDirection: 'row',
      alignItems: 'center',
      gap: 12,
      borderWidth: 1.5,
      borderColor: tc('#FFFFFF14'),
      backgroundColor: tc('#141B2B'),
    },
    optionSelected: { borderColor: colors.accent, backgroundColor: tc('#FF69001A') },
    optionDisabled: { opacity: 0.85 },
    optionIcon: {
      width: 36,
      height: 36,
      borderRadius: 11,
      backgroundColor: tc('#FFFFFF0A'),
      alignItems: 'center',
      justifyContent: 'center',
    },
    optionName: { flex: 1, fontFamily: font.medium, fontSize: 16, lineHeight: 22 },
    optionNameDisabled: { color: tc('#899BBC') },
    soon: {
      fontFamily: font.bold,
      fontSize: 11,
      lineHeight: 16,
      color: colors.muted,
      backgroundColor: tc('#FFFFFF0F'),
      paddingHorizontal: 8,
      paddingVertical: 3,
      borderRadius: 8,
      overflow: 'hidden',
    },
  }),
);
