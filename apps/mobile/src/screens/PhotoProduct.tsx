import { Text } from '../components/LocalizedText';
import { localize, t, useLocale } from '../i18n';
import { ProductMenuNotice } from '../components/ProductMenuNotice';
import { useEffect, useRef, useState } from 'react';
import { retainSelections } from '../cart-reprice';
import {
  Platform,
  ScrollView,
  StyleSheet,
  View,
  useWindowDimensions,
  type ViewStyle,
} from 'react-native';
import { Image } from 'expo-image';
import { StatusBar } from 'expo-status-bar';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import type { CartLine, ModifierGroup, Product, ScreenProps, Selection } from '../model';
import { defaultSelections, lineUnitPrice, money, validSelections } from '../domain';
import {
  comboSlots,
  comboSlotCount,
  isComboProduct,
  setPhotoChoice,
  replaceComboSlot,
  setExtraQuantity,
  recommendedExtras,
  comboCompanions,
  photoCartLimit,
} from '../product-photo-selection';
import { optionPhotos, extraPhotos, heroCutoutIds } from '../product-photo-assets';
import { catalogLogo } from '../catalog';
import { hasNutrition } from '../nutrition';
import { ProductPhoto, isDrinkCutout, productPhoto } from '../components/ProductPhoto';
import { MotionModal, MotionPressable as Pressable, useReducedMotion } from '../components/Motion';
import { SheetModal } from '../components/MotionSheets';
import { CloseButton, Icon, Row } from '../components/UI';
import { GlassFill } from '../components/GlassButton';
import { colors, currentTheme, font, tc, themed } from '../theme';

type Props = ScreenProps & {
  product: Product;
  editing?: CartLine;
  onSave?(selections: Selection[], quantity: number): void;
};
type Picker = { group: ModifierGroup; index: number; chosen: string | null };
const ink = '#271C15';
const paper = '#FFF8EE';
const priceButton = { surface: colors.accent, ink: colors.orangeInk };
/** Navy over the glass of «Настроить комбо», so white text reads on the light photo. */
const photoActionTint = 'rgba(10, 32, 80, 0.7)';
const gradient = 'linear-gradient(180deg, rgba(255,248,238,0) 0%, #FFF8EE 100%)';
/**
 * Owner 25.11.2026: the page follows the app theme, and the photo stands on warm white «как в
 * кола», not on blue. HERO_PAPER is the backdrop of the bundled warm-white photographs, so they
 * and the transparent cut-outs share one sheet, which melts into the page colour of the look.
 */
const HERO_PAPER = '#FEFAF3';
const navyLook = () => currentTheme() === 'blue';
const rgbOf = (hex: string) => [1, 3, 5].map((at) => parseInt(hex.slice(at, at + 2), 16)).join(',');
/** Over an opaque photograph: its bottom edge fades into the page colour. */
const blueGradient = () => {
  const page = colors.background;
  return `linear-gradient(180deg, rgba(${rgbOf(page)},0) 0%, rgba(${rgbOf(page)},0.55) 50%, ${page} 100%)`;
};
const blueBlend = () =>
  (Platform.OS === 'web'
    ? { backgroundImage: blueGradient() }
    : { experimental_backgroundImage: blueGradient() }) as ViewStyle;
const blend = (
  Platform.OS === 'web' ? { backgroundImage: gradient } : { experimental_backgroundImage: gradient }
) as ViewStyle;

export function PhotoProduct(props: Props) {
  useLocale();
  const { product } = props;
  const insets = useSafeAreaInsets();
  const { width, height, fontScale } = useWindowDimensions();
  const reduced = useReducedMotion();
  const scroll = useRef<ScrollView>(null);
  const choicesY = useRef(0);
  const [selections, setSelections] = useState<Selection[]>(
    () => props.editing?.selections ?? defaultSelections(product),
  );
  const [quantity, setQuantity] = useState(props.editing?.quantity ?? 1);
  const [picker, setPicker] = useState<Picker | null>(null);
  const [pickerVisible, setPickerVisible] = useState(false);
  const afterPickerDismiss = useRef<(() => void) | null>(null);
  const [info, setInfo] = useState(false);
  const [footerHeight, setFooterHeight] = useState(110);
  const [companionsChanged, setCompanionsChanged] = useState(false);
  const [companionCounts, setCompanionCounts] = useState<Record<string, number>>({});
  useEffect(() => {
    setSelections((previous) => retainSelections(product, previous));
    setPicker((previous) => {
      if (!previous) return previous;
      const group = product.modifierGroups?.find((candidate) => candidate.id === previous.group.id);
      if (!group) return null;
      return {
        ...previous,
        group,
        chosen: group.options.some(
          (option) => option.id === previous.chosen && option.available !== false,
        )
          ? previous.chosen
          : null,
      };
    });
  }, [product]);
  const combo = isComboProduct(product.id);
  // Owner 29.10: extras and drinks use the same blue page palette as combos.
  const blue = true;
  const s = blue ? blueStyles : warmStyles;
  const pageInk = blue ? colors.white : ink;
  const replaceInk = replaceColor(blue);
  const heroHeight = Math.min(width, height * 0.61, 600);
  // Colour review 25.11.2026: on the dark looks the warm-white photo sheet ends in a clean rounded
  // edge (the fade to navy went through a grey haze); «Светлая» keeps the soft fade.
  const cardHero = colors.scheme !== 'light';
  const lightLook = colors.scheme === 'light';
  const pageGradient = `linear-gradient(180deg, ${HERO_PAPER} 0px, ${HERO_PAPER} ${heroHeight - 150}px, ${colors.background} ${heroHeight}px, ${colors.background} 100%)`;
  const gradientSurface = (
    Platform.OS === 'web'
      ? { backgroundImage: pageGradient }
      : { experimental_backgroundImage: pageGradient }
  ) as ViewStyle;
  const extraWidth = Math.min(160, Math.max(144, width * 0.39));
  const title = product.name.replace(/,?\s*1 шт\.?$/, '');
  const columns = fontScale > 1.3 || width < 375 ? 2 : 3;
  const optionWidth = (Math.min(width, 768) - 24 - (columns - 1) * 8) / columns;
  const drinkPhotoSize = Math.min(180, optionWidth - 16);
  const unit = lineUnitPrice({ product, selections });
  const companions = comboCompanions(product.id, props.model.products);
  useEffect(() => {
    const available = new Set(
      comboCompanions(product.id, props.model.products).map((line) => line.product.id),
    );
    setCompanionCounts((previous) => {
      if (Object.entries(previous).every(([id, count]) => count === 0 || available.has(id)))
        return previous;
      setCompanionsChanged(true);
      return Object.fromEntries(Object.entries(previous).filter(([id]) => available.has(id)));
    });
  }, [product.id, props.model.products]);
  const companionLines = (counts = companionCounts): CartLine[] =>
    companions
      .filter((line) => (counts[line.product.id] ?? 0) > 0)
      .map((line) => ({ ...line, quantity: (counts[line.product.id] ?? 0) * quantity }));
  const selectedCompanions = companionLines();
  const totalPrice = (
    BigInt(unit) * BigInt(quantity) +
    selectedCompanions.reduce(
      (sum, line) => sum + BigInt(lineUnitPrice(line)) * BigInt(line.quantity),
      0n,
    )
  ).toString();
  const reasonFor = (choices: Selection[]) =>
    (product.available === false ? 'Сейчас нет в наличии' : null) ??
    photoCartLimit(
      props.model.cart,
      { product, selections: choices, quantity },
      props.editing,
      selectedCompanions,
    ) ??
    (!validSelections(product, choices)
      ? 'Завершите выбор состава и доступных вариантов.'
      : null) ??
    (Object.entries(companionCounts).some(
      ([id, count]) => count > 0 && !companions.some((line) => line.product.id === id),
    )
      ? 'Одно из дополнений сейчас недоступно. Откройте блюдо заново.'
      : null);
  const reason = reasonFor(selections);
  const replacement = picker?.chosen
    ? replaceComboSlot(selections, picker.group, picker.index, picker.chosen)
    : null;
  const replacementReason = props.editing && replacement ? reasonFor(replacement) : null;
  const save = (choices: Selection[]) => {
    if (reasonFor(choices)) return;
    if (props.onSave) props.onSave(choices, quantity);
    else props.model.addToCart(product.id, choices, quantity);
    for (const line of selectedCompanions)
      props.model.addToCart(line.product.id, line.selections, line.quantity);
    if (!props.onSave) props.goBack();
  };
  const companionCard = (line: CartLine) => {
    const id = line.product.id;
    const count = companionCounts[id] ?? 0;
    const label = id === 'sauce' ? 'Фирменный соус, 300 мл' : 'Бургер';
    return (
      <View
        key={id}
        testID={`photo-extra-${id === 'sauce' ? 'large-sauce' : id}`}
        style={[s.extraCard, { width: extraWidth }, count > 0 && s.extraSelected]}
      >
        <ProductPhoto
          photo={productPhoto(line.product, 'card', 'hero')}
          contentFit="contain"
          style={{
            width: extraWidth - 24,
            height: 104,
            borderRadius: 12,
            backgroundColor: colors.photo,
          }}
          accessible={false}
        />
        <Text style={s.extraName}>{localize(label)}</Text>
        <Text style={s.choiceLabel}>+{localize(money(lineUnitPrice(line)))}</Text>
        <View style={s.extraControls}>
          <Counter
            blue={blue}
            value={count}
            name={label}
            minus={() =>
              setCompanionCounts((current) => ({
                ...current,
                [id]: Math.max(0, (current[id] ?? 0) - 1),
              }))
            }
            plus={() =>
              setCompanionCounts((current) => ({
                ...current,
                [id]: Math.min(20, (current[id] ?? 0) + 1),
              }))
            }
            minusDisabled={!count}
            plusDisabled={
              !!photoCartLimit(
                props.model.cart,
                { product, selections, quantity },
                props.editing,
                companionLines({ ...companionCounts, [id]: count + 1 }),
              )
            }
          />
        </View>
      </View>
    );
  };
  // Owner 25.11.2026: sauce and drink are picked the same way, each in its own block, sauce first.
  // The finger sets' larger optional sauce groups stay counters below.
  const groups = (product.modifierGroups ?? [])
    .filter((g) => ['drink', 'sauce'].includes(g.id) && comboSlotCount(g) > 0)
    .sort((a, b) => Number(a.id === 'drink') - Number(b.id === 'drink'));
  // Owner 22.11: drinks are a paid upsell on the finger sets, shown as cards like the extras.
  const drinkExtra = product.modifierGroups?.find((g) => g.id === 'drink-extra');
  const otherGroups = (product.modifierGroups ?? []).filter(
    (g) => g.id !== 'extras' && g !== drinkExtra && !groups.includes(g),
  );
  const extras = product.modifierGroups?.find((g) => g.id === 'extras');
  const sizeGroup = product.modifierGroups?.find((g) => g.id === 'size');
  const chosenSize = sizeGroup?.options.find((o) =>
    selections.some((v) => v.group_id === sizeGroup.id && v.option_id === o.id),
  );
  const servingLabel = chosenSize?.label ?? product.servingLabel;
  const resolvedHero = productPhoto(product, 'hero', 'hero');
  // The seed sauce hero shows the small bottle while the included size is chosen.
  const hero =
    resolvedHero.kind === 'id' &&
    product.id === 'sauce' &&
    chosenSize?.price_delta_minor === '0' &&
    optionPhotos.pick
      ? { kind: 'id' as const, source: optionPhotos.pick }
      : resolvedHero;
  // A transparent bottle needs no backdrop blend: show it whole, clear of the close button.
  const drinkCutout = isDrinkCutout(hero);
  // A transparent photo stands straight on the sheet; only an opaque photograph needs the fade.
  const transparentHero =
    drinkCutout ||
    (hero.kind === 'remote' && !!product.media?.cutout) ||
    (hero === resolvedHero && hero.kind === 'id' && heroCutoutIds.has(product.id));
  const closeTop = Math.max(0, insets.top - 16);
  // Owner 23.11.2026: КБЖУ is not filled in anywhere yet. The field stays in the catalogue, but
  // missing or zero values are not shown: no «Пищевая ценность» button and no zero grid.
  const nutritionKnown = hasNutrition(product.nutrition);
  const nutritionMultiplier =
    product.nutrition?.basis === 'per_serving' ? (chosenSize?.nutrition_multiplier ?? 1) : 1;
  const infoContent = (
    <View style={s.infoCopy}>
      <Text style={s.modalMuted}>
        {localize(servingLabel)} ·{localize(' ')}
        {localize(product.nutrition?.basis === 'per_100_g' ? 'На 100 г' : 'На выбранную порцию')}
      </Text>
      {nutritionKnown && product.nutrition ? (
        <View style={s.nutritionGrid}>
          {[
            [product.nutrition.energy_kcal, 'ккал'],
            [product.nutrition.protein_g, 'Белки, г'],
            [product.nutrition.fat_g, 'Жиры, г'],
            [product.nutrition.carbs_g, 'Углеводы, г'],
          ].map(([value, label]) => (
            <View key={String(label)} style={s.nutrient}>
              <Text style={s.nutrientValue}>
                {localize(
                  typeof value === 'number'
                    ? Math.round(value * nutritionMultiplier * 10) / 10
                    : value,
                )}
              </Text>
              <Text style={s.modalMuted}>{localize(label)}</Text>
            </View>
          ))}
        </View>
      ) : (
        <Text style={s.modalMuted}>{t('Пищевая ценность не указана.')}</Text>
      )}
      <Text style={s.modalMuted}>{t('Без учёта дополнительных опций.')}</Text>
      <Text style={s.modalMuted}>
        {localize(
          product.allergens?.length
            ? t('Аллергены: {p0}', { p0: product.allergens.join(', ') })
            : 'Уточните аллергены у сотрудников ресторана.',
        )}
      </Text>
    </View>
  );
  return (
    <View style={s.page} testID={`photo-product-${product.id}`}>
      <StatusBar style={(pickerVisible || info) && colors.scheme !== 'light' ? 'light' : 'dark'} />
      <View
        style={{ flex: 1 }}
        aria-hidden={pickerVisible || info}
        accessibilityElementsHidden={pickerVisible || info}
        importantForAccessibility={pickerVisible || info ? 'no-hide-descendants' : 'auto'}
      >
        <ScrollView
          ref={scroll}
          showsVerticalScrollIndicator={false}
          contentContainerStyle={[
            { paddingBottom: footerHeight + 24, flexGrow: 1 },
            blue && !cardHero && gradientSurface,
          ]}
          testID="photo-product-scroll"
        >
          <View
            style={[
              { height: heroHeight, backgroundColor: blue ? 'transparent' : paper },
              cardHero && {
                backgroundColor: HERO_PAPER,
                borderBottomLeftRadius: 32,
                borderBottomRightRadius: 32,
                overflow: 'hidden',
              },
            ]}
          >
            {hero ? (
              <ProductPhoto
                photo={hero}
                style={[StyleSheet.absoluteFill, drinkCutout && { top: closeTop + 12, bottom: 12 }]}
                contentFit="contain"
                accessibilityLabel={localize(title)}
              />
            ) : (
              <View
                style={[
                  StyleSheet.absoluteFill,
                  { alignItems: 'center', justifyContent: 'center', gap: 12 },
                ]}
              >
                {/* Review 29.10.2026: a missing photo shows the PickChick mark, not a grey «Без
                    фото» placeholder (App Review 2.1). */}
                <Image
                  testID="product-photo-brand"
                  source={catalogLogo}
                  contentFit="contain"
                  style={s.brandMark}
                  accessible={false}
                />
              </View>
            )}
            {transparentHero || cardHero ? null : (
              <View pointerEvents="none" style={[s.blend, blue ? blueBlend() : blend]} />
            )}
            {combo ? (
              <Pressable
                style={s.photoAction}
                accessibilityRole="button"
                testID="photo-configure"
                onPress={() =>
                  scroll.current?.scrollTo({ y: choicesY.current, animated: !reduced })
                }
              >
                {/* Owner 15.11.2026: a control over the photo is Apple's glass, like the close
                    button; a navy tint keeps the white label readable on the light photo. */}
                <GlassFill
                  radius={28}
                  place="header"
                  tint={lightLook ? undefined : photoActionTint}
                  interactive
                />
                <Icon
                  name="options-outline"
                  color={lightLook ? colors.text : colors.pure}
                  size={20}
                />
                <Text style={[s.photoActionText, lightLook && { color: colors.text }]}>
                  {t('Настроить комбо')}
                </Text>
              </Pressable>
            ) : null}
          </View>
          <View style={[s.intro, cardHero && { paddingTop: 22 }]}>
            <ProductMenuNotice
              product={product}
              selections={selections}
              totalChanged={companionsChanged}
              onDismiss={() => setCompanionsChanged(false)}
            />
            <Text style={s.title} testID="photo-product-title">
              {localize(title)}
            </Text>
            <Text style={s.description}>{localize(product.description)}</Text>
            <View style={s.productMeta}>
              <Text style={s.serving}>
                {localize(servingLabel)}
                {localize(product.category === 'На двоих' ? ' · На двоих' : '')}
              </Text>
              {nutritionKnown ? (
                <Pressable
                  accessibilityRole="button"
                  testID="photo-nutrition-open"
                  style={s.nutritionTrigger}
                  onPress={() => setInfo(true)}
                >
                  <Icon name="information-circle-outline" color={pageInk} size={16} />
                  <Text style={s.nutritionLabel}>{t('Пищевая ценность')}</Text>
                </Pressable>
              ) : null}
            </View>
          </View>
          <View
            style={s.choices}
            onLayout={(e) => {
              choicesY.current = e.nativeEvent.layout.y;
            }}
          >
            {combo ? (
              <View style={{ gap: 6 }}>
                <Text style={s.sectionTitle}>{t('Ваше комбо')}</Text>
                <Text style={s.choiceLabel}>
                  {localize(
                    groups.length
                      ? 'Включённые позиции уже выбраны. Можно заменить каждую отдельно.'
                      : 'Настройте состав под себя.',
                  )}
                </Text>
              </View>
            ) : null}
            {otherGroups.map((group) => {
              const total = selections
                .filter((v) => v.group_id === group.id)
                .reduce((n, v) => n + v.quantity, 0);
              return (
                <View key={group.id} style={{ gap: 10 }}>
                  <Text style={s.sectionTitle}>{localize(group.title)}</Text>
                  {group.max > 1 ? (
                    <Text style={s.choiceLabel}>
                      {t('Выбрано {p0} из {p1}', { p0: total, p1: group.max })}
                    </Text>
                  ) : null}
                  {group.options.map((option) => {
                    const count =
                      selections.find((v) => v.group_id === group.id && v.option_id === option.id)
                        ?.quantity ?? 0;
                    const change = (delta: number) =>
                      setSelections((current) => {
                        const previous =
                          current.find((v) => v.group_id === group.id && v.option_id === option.id)
                            ?.quantity ?? 0;
                        return setPhotoChoice(
                          current,
                          group,
                          option.id,
                          group.max === 1 ? 1 : previous + delta,
                        );
                      });
                    return group.max === 1 ? (
                      <Pressable
                        key={option.id}
                        accessibilityRole="radio"
                        aria-checked={count > 0}
                        accessibilityState={{
                          checked: count > 0,
                          disabled: option.available === false,
                        }}
                        disabled={option.available === false}
                        onPress={() => change(1)}
                        testID={`photo-choice-${group.id}-${option.id}`}
                        style={[s.choice, count > 0 && s.variantSelected]}
                      >
                        <View style={{ flex: 1, gap: 4 }}>
                          <Text style={s.choiceName}>{localize(option.label)}</Text>
                          <Text style={s.choiceLabel}>
                            {localize(
                              option.available === false
                                ? 'Временно нет'
                                : option.price_delta_minor === '0'
                                  ? 'Включено'
                                  : `+${money(option.price_delta_minor)}`,
                            )}
                          </Text>
                        </View>
                        <Icon
                          name={count ? 'radio-button-on' : 'radio-button-off'}
                          color={blue ? colors.accent : '#9A3F00'}
                          size={24}
                        />
                      </Pressable>
                    ) : (
                      <View key={option.id} style={[s.choice, { flexWrap: 'wrap' }]}>
                        <OptionImage products={props.model.products} id={option.id} size={54} />
                        <View style={{ flex: 1 }}>
                          <Text style={s.choiceName}>{localize(option.label)}</Text>
                          <Text style={s.choiceLabel}>
                            {localize(
                              option.available === false
                                ? 'Временно нет'
                                : option.price_delta_minor === '0'
                                  ? 'Включено'
                                  : `+${money(option.price_delta_minor)}`,
                            )}
                          </Text>
                        </View>
                        <View
                          style={
                            width < 375 || fontScale > 1.3
                              ? { width: '100%', alignItems: 'flex-end' }
                              : undefined
                          }
                        >
                          <Counter
                            blue={blue}
                            value={count}
                            name={option.label}
                            minus={() => change(-1)}
                            plus={() => change(1)}
                            minusDisabled={!count}
                            plusDisabled={
                              option.available === false ||
                              total >= group.max ||
                              count >= (option.max_quantity ?? group.max)
                            }
                          />
                        </View>
                      </View>
                    );
                  })}
                </View>
              );
            })}
            {groups.map((group) => {
              const slots = comboSlots(group, selections);
              return (
                <View key={group.id} style={s.slotBlock} testID={`photo-slots-${group.id}`}>
                  <Text style={s.slotTitle}>{localize(group.title)}</Text>
                  {slots.map((optionId, index) => {
                    const option = group.options.find((o) => o.id === optionId);
                    return (
                      <Pressable
                        key={`${group.id}-${index}`}
                        style={s.choice}
                        accessibilityRole="button"
                        accessibilityLabel={localize(
                          t('Заменить {p0} {p1}: {p2}', {
                            p0: t(group.id === 'drink' ? 'напиток' : 'соус'),
                            p1: index + 1,
                            p2: t(option?.label ?? 'не выбран'),
                          }),
                        )}
                        testID={`photo-replace-${group.id}-${index}`}
                        onPress={() => {
                          setPicker({ group, index, chosen: optionId });
                          setPickerVisible(true);
                        }}
                      >
                        <OptionImage products={props.model.products} id={optionId} size={72} />
                        <View style={{ flex: 1, gap: 3 }}>
                          {slots.length > 1 ? (
                            <Text style={s.choiceLabel}>
                              {t('{p0} {p1} из {p2}', {
                                p0: localize(group.id === 'drink' ? 'Напиток' : 'Соус'),
                                p1: index + 1,
                                p2: slots.length,
                              })}
                            </Text>
                          ) : null}
                          <Text style={s.choiceName}>{localize(option?.label ?? 'Не выбран')}</Text>
                          {option ? (
                            <Text style={s.choiceLabel}>
                              {localize(
                                option.price_delta_minor === '0'
                                  ? 'Входит в комбо'
                                  : t('Доплата +{p0}', { p0: money(option.price_delta_minor) }),
                              )}
                            </Text>
                          ) : null}
                        </View>
                        <View style={s.replacePill}>
                          <Text style={s.replace}>{t(option ? 'Заменить' : 'Выбрать')}</Text>
                          <Icon name="chevron-forward" color={replaceInk} size={14} />
                        </View>
                      </Pressable>
                    );
                  })}
                </View>
              );
            })}
          </View>
          {extras ? (
            <View style={s.extrasSection}>
              <Text style={[s.sectionTitle, { paddingHorizontal: 20 }]}>
                {t('Добавить к комбо')}
              </Text>
              <ScrollView
                horizontal
                showsHorizontalScrollIndicator={false}
                directionalLockEnabled
                nestedScrollEnabled
                decelerationRate="fast"
                snapToInterval={extraWidth + 12}
                snapToAlignment="start"
                contentContainerStyle={s.extrasTrack}
                testID="photo-extras-track"
                accessibilityLabel={t('Дополнения к комбо, горизонтальный список')}
              >
                {companions.filter((line) => line.product.id === 'burger').map(companionCard)}
                {recommendedExtras(extras, selections).map((option) => {
                  const count =
                    selections.find((v) => v.group_id === extras.id && v.option_id === option.id)
                      ?.quantity ?? 0;
                  const total = selections
                    .filter((v) => v.group_id === extras.id)
                    .reduce((n, v) => n + v.quantity, 0);
                  const unavailable = option.available === false;
                  const change = (delta: number) =>
                    setSelections((current) => {
                      const previous =
                        current.find((v) => v.group_id === extras.id && v.option_id === option.id)
                          ?.quantity ?? 0;
                      return setExtraQuantity(current, extras, option.id, previous + delta);
                    });
                  return (
                    <View
                      key={option.id}
                      testID={`photo-extra-${option.id}`}
                      style={[s.extraCard, { width: extraWidth }, count > 0 && s.extraSelected]}
                    >
                      <OptionImage
                        products={props.model.products}
                        id={option.id}
                        size={extraWidth - 24}
                        height={104}
                        extra
                      />
                      <Text style={s.extraName}>{localize(option.label)}</Text>
                      <Text style={s.choiceLabel}>
                        {localize(
                          unavailable ? 'Временно нет' : `+${money(option.price_delta_minor)}`,
                        )}
                      </Text>
                      <View style={s.extraControls}>
                        <Counter
                          blue={blue}
                          value={count}
                          name={option.label}
                          minus={() => change(-1)}
                          plus={() => change(1)}
                          minusDisabled={!count}
                          plusDisabled={
                            unavailable ||
                            count >= (option.max_quantity ?? extras.max) ||
                            total >= extras.max
                          }
                        />
                      </View>
                    </View>
                  );
                })}
                {companions.filter((line) => line.product.id !== 'burger').map(companionCard)}
              </ScrollView>
            </View>
          ) : null}
          {drinkExtra ? (
            <View style={s.extrasSection}>
              <Text style={[s.sectionTitle, { paddingHorizontal: 20 }]}>
                {localize(drinkExtra.title)}
              </Text>
              <ScrollView
                horizontal
                showsHorizontalScrollIndicator={false}
                directionalLockEnabled
                nestedScrollEnabled
                decelerationRate="fast"
                snapToInterval={extraWidth + 12}
                snapToAlignment="start"
                contentContainerStyle={s.extrasTrack}
                testID="photo-drink-extra-track"
                accessibilityLabel={t('Напитки к сету, горизонтальный список')}
              >
                {drinkExtra.options.map((option) => {
                  const count =
                    selections.find(
                      (v) => v.group_id === drinkExtra.id && v.option_id === option.id,
                    )?.quantity ?? 0;
                  const total = selections
                    .filter((v) => v.group_id === drinkExtra.id)
                    .reduce((n, v) => n + v.quantity, 0);
                  const unavailable = option.available === false;
                  const change = (delta: number) =>
                    setSelections((current) => {
                      const previous =
                        current.find(
                          (v) => v.group_id === drinkExtra.id && v.option_id === option.id,
                        )?.quantity ?? 0;
                      return setExtraQuantity(current, drinkExtra, option.id, previous + delta);
                    });
                  return (
                    <View
                      key={option.id}
                      testID={`photo-drink-extra-${option.id}`}
                      style={[s.extraCard, { width: extraWidth }, count > 0 && s.extraSelected]}
                    >
                      <OptionImage
                        products={props.model.products}
                        id={option.id}
                        size={extraWidth - 24}
                        height={104}
                      />
                      <Text style={s.extraName}>{localize(option.label)}</Text>
                      <Text style={s.choiceLabel}>
                        {localize(
                          unavailable ? 'Временно нет' : `+${money(option.price_delta_minor)}`,
                        )}
                      </Text>
                      <View style={s.extraControls}>
                        <Counter
                          blue={blue}
                          value={count}
                          name={option.label}
                          minus={() => change(-1)}
                          plus={() => change(1)}
                          minusDisabled={!count}
                          plusDisabled={
                            unavailable ||
                            count >= (option.max_quantity ?? drinkExtra.max) ||
                            total >= drinkExtra.max
                          }
                        />
                      </View>
                    </View>
                  );
                })}
              </ScrollView>
            </View>
          ) : null}
          <View style={s.choices}>
            <View style={s.moreRow}>
              <Text style={s.choiceName}>{t('Количество')}</Text>
              <Counter
                blue={blue}
                value={quantity}
                minus={() => setQuantity(quantity - 1)}
                plus={() => setQuantity(quantity + 1)}
                minusDisabled={quantity <= 1}
                plusDisabled={quantity >= 20}
                name={product.name}
              />
            </View>
          </View>
        </ScrollView>
        <View
          pointerEvents="box-none"
          onLayout={(e) => setFooterHeight(e.nativeEvent.layout.height)}
          style={[s.footer, { paddingBottom: Math.max(16, insets.bottom) }]}
        >
          {reason ? (
            <Text accessibilityLiveRegion="polite" style={s.reason}>
              {localize(reason)}
            </Text>
          ) : null}
          <Pressable
            // Main actions shrink under the finger instead of dimming (Emil Kowalski: scale 0.97).
            feedback="scale"
            testID="product-add"
            accessibilityRole="button"
            accessibilityLabel={localize(
              `${t(props.editing ? 'Сохранить' : 'Добавить в корзину')}: ${money(totalPrice)}`,
            )}
            accessibilityState={{ disabled: !!reason }}
            disabled={!!reason}
            style={[s.add, !!reason && { opacity: 0.5 }]}
            onPress={() => save(selections)}
          >
            {/* The main action is Apple's tinted («prominent») glass in the brand orange. */}
            <GlassFill
              radius={30}
              place="button"
              tint={priceButton.surface}
              interactive={!reason}
            />
            <Icon name={props.editing ? 'checkmark' : 'add'} color={priceButton.ink} size={27} />
            <Text style={[s.addText, { color: priceButton.ink }]}>
              {localize(money(totalPrice))}
            </Text>
          </Pressable>
        </View>
        <CloseButton
          testID="product-close"
          label={t('Закрыть блюдо')}
          onPress={props.goBack}
          style={[s.close, { top: closeTop, left: 16 }]}
        />
      </View>
      <MotionModal
        visible={pickerVisible}
        transparent
        animationType="slide"
        onRequestClose={() => setPickerVisible(false)}
        onDismiss={() => {
          const complete = afterPickerDismiss.current;
          afterPickerDismiss.current = null;
          complete?.();
        }}
      >
        {/* Keep the outgoing content mounted until the native dismissal finishes. */}
        {picker ? (
          <View
            style={[s.modal, { paddingTop: insets.top }]}
            accessibilityViewIsModal
            testID="photo-replacement-dialog"
          >
            <Row style={s.modalHeader}>
              <CloseButton
                label={t('Закрыть замену без сохранения')}
                onPress={() => setPickerVisible(false)}
              />
              <Text style={s.modalTitle}>
                {/* One sentence, like the slot row: «Напиток 1 из 1», not «1из 1» (review 29.10). */}
                {t('{p0} {p1} из {p2}', {
                  p0: localize(picker.group.id === 'drink' ? 'Напиток' : 'Соус'),
                  p1: picker.index + 1,
                  p2: comboSlotCount(picker.group) || picker.group.min,
                })}
              </Text>
            </Row>
            <ScrollView contentContainerStyle={s.grid} showsVerticalScrollIndicator={false}>
              {picker.group.options.map((option) => {
                const chosen = option.id === picker.chosen;
                const possible = replaceComboSlot(
                  selections,
                  picker.group,
                  picker.index,
                  option.id,
                );
                const unavailable =
                  option.available === false ||
                  comboSlots(picker.group, possible)[picker.index] !== option.id;
                return (
                  <Pressable
                    key={option.id}
                    testID={`photo-option-${option.id}`}
                    accessibilityRole="radio"
                    // Each part in the app language (review 29.10.2026: «…, без доплаты» in English).
                    accessibilityLabel={`${localize(option.label)}, ${option.price_delta_minor === '0' ? t('без доплаты') : '+' + money(option.price_delta_minor)}`}
                    accessibilityState={{ checked: chosen, disabled: unavailable }}
                    aria-checked={chosen}
                    disabled={unavailable}
                    onPress={() => setPicker({ ...picker, chosen: option.id })}
                    style={[
                      s.tile,
                      { width: optionWidth },
                      chosen && s.tileSelected,
                      unavailable && { opacity: 0.4 },
                    ]}
                  >
                    <OptionImage
                      products={props.model.products}
                      id={option.id}
                      size={drinkPhotoSize}
                    />
                    <Text style={[s.tileName, chosen && { color: colors.orangeInk }]}>
                      {localize(option.label)}
                    </Text>
                    <Text style={[s.tilePrice, chosen && { color: colors.orangeInk }]}>
                      {localize(
                        unavailable
                          ? 'Временно нет'
                          : option.price_delta_minor === '0' && chosen
                            ? 'В комбо'
                            : `+${money(option.price_delta_minor)}`,
                      )}
                    </Text>
                    {chosen ? (
                      <View style={s.check}>
                        <Icon name="checkmark-circle" color={colors.orangeInk} size={23} />
                      </View>
                    ) : null}
                  </Pressable>
                );
              })}
            </ScrollView>
            <View style={[s.modalFooter, { paddingBottom: Math.max(insets.bottom, 16) }]}>
              {replacement ? (
                <Text
                  accessibilityLiveRegion="polite"
                  style={{ fontFamily: font.medium, color: colors.text, textAlign: 'center' }}
                >
                  {t('Комбо с выбором ·')}
                  {localize(' ')}
                  {localize(
                    money(
                      (
                        BigInt(lineUnitPrice({ product, selections: replacement })) *
                          BigInt(quantity) +
                        selectedCompanions.reduce(
                          (sum, line) => sum + BigInt(lineUnitPrice(line)) * BigInt(line.quantity),
                          0n,
                        )
                      ).toString(),
                    ),
                  )}
                </Text>
              ) : null}
              {replacementReason ? (
                <Text accessibilityLiveRegion="polite" style={s.reason}>
                  {localize(replacementReason)}
                </Text>
              ) : null}
              <Pressable
                feedback="scale"
                testID="photo-replacement-apply"
                accessibilityRole="button"
                disabled={!replacement || !!replacementReason}
                accessibilityState={{ disabled: !replacement || !!replacementReason }}
                style={[s.add, (!replacement || !!replacementReason) && { opacity: 0.5 }]}
                onPress={() => {
                  if (!replacement || replacementReason) return;
                  setSelections(replacement);
                  setPickerVisible(false);
                  // iOS must dismiss its modal before saving unmounts the editor.
                  if (props.editing && props.onSave) {
                    if (Platform.OS === 'ios') afterPickerDismiss.current = () => save(replacement);
                    else save(replacement);
                  }
                }}
              >
                <GlassFill
                  radius={30}
                  place="button"
                  tint={priceButton.surface}
                  interactive={!!replacement && !replacementReason}
                />
                <Text style={s.addText}>{t('Готово')}</Text>
              </Pressable>
            </View>
          </View>
        ) : null}
      </MotionModal>
      <SheetModal
        visible={info}
        onClose={() => setInfo(false)}
        closeLabel={t('Закрыть пищевую ценность')}
        dim="#00000080"
        style={{ maxWidth: 600, maxHeight: '82%' }}
      >
        <View
          style={[s.nutritionWindow, { paddingBottom: Math.max(insets.bottom, 16) }]}
          role="dialog"
          aria-modal
          accessibilityViewIsModal
          accessibilityLabel={t('Пищевая ценность')}
          testID="photo-nutrition-dialog"
        >
          <Row style={s.modalHeader}>
            <CloseButton
              label={t('Закрыть окно пищевой ценности')}
              onPress={() => setInfo(false)}
            />
            <Text style={s.modalTitle}>{t('Пищевая ценность')}</Text>
          </Row>
          <ScrollView>{infoContent}</ScrollView>
        </View>
      </SheetModal>
    </View>
  );
}
function OptionImage({
  id,
  size,
  extra = false,
  height,
  products = [],
}: {
  id: string | null;
  size: number;
  extra?: boolean;
  height?: number;
  products?: Product[];
}) {
  useLocale();
  const s = warmStyles;
  const source = id ? (extra ? extraPhotos[id] : optionPhotos[id]) : undefined;
  // No bundled option photo: use the back-office photo of the product with the same id
  // (catalog options carry linked_product_id null, so option.id == product.id), e.g. fuse-lemon.
  const linked = !source && id ? products.find((p) => p.id === id) : undefined;
  const uploaded = linked ? productPhoto(linked, 'card', 'menu') : null;
  return (
    <View style={[s.optionPhoto, { width: size, height: height ?? size }]}>
      {uploaded?.kind === 'remote' ? (
        <ProductPhoto
          photo={uploaded}
          contentFit="contain"
          style={StyleSheet.absoluteFill}
          accessible={false}
          testID="option-photo-uploaded"
        />
      ) : source ? (
        <Image
          source={source}
          contentFit="contain"
          style={StyleSheet.absoluteFill}
          accessible={false}
        />
      ) : (
        <Image
          testID="option-photo-brand"
          source={catalogLogo}
          contentFit="contain"
          style={{ width: size * 0.56, height: size * 0.56, opacity: 0.85 }}
          accessible={false}
        />
      )}
    </View>
  );
}
function Counter({
  blue = false,
  value,
  minus,
  plus,
  minusDisabled,
  plusDisabled,
  name,
}: {
  blue?: boolean;
  value: number;
  minus(): void;
  plus(): void;
  minusDisabled: boolean;
  plusDisabled: boolean;
  name: string;
}) {
  useLocale();
  const s = blue ? blueStyles : warmStyles;
  const counterInk = blue ? colors.white : ink;
  return (
    <Row style={s.counter}>
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={localize(t('Уменьшить: {p0}', { p0: t(name) }))}
        disabled={minusDisabled}
        accessibilityState={{ disabled: minusDisabled }}
        style={[s.countButton, minusDisabled && { opacity: 0.35 }]}
        onPress={minus}
      >
        <Icon name="remove" color={counterInk} />
      </Pressable>
      <Text style={s.count}>{localize(value)}</Text>
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={localize(t('Увеличить: {p0}', { p0: t(name) }))}
        disabled={plusDisabled}
        accessibilityState={{ disabled: plusDisabled }}
        style={[s.countButton, plusDisabled && { opacity: 0.35 }]}
        onPress={plus}
      >
        <Icon name="add" color={counterInk} />
      </Pressable>
    </Row>
  );
}
const replaceColor = (blue: boolean) =>
  blue
    ? colors.scheme === 'light'
      ? colors.accentText
      : navyLook()
        ? '#FF9A5C'
        : tc('#FF8A4C')
    : '#A33B00';

function makeStyles(blue: boolean) {
  // Light and dark: the rows are the app's cards on the page colour; «Синяя» keeps navy rows.
  const light = colors.scheme === 'light';
  const navy = navyLook();
  const ink = blue ? colors.white : '#271C15';
  const paper = blue ? '#0047BB' : '#FFF8EE';
  const muted = blue ? (navy ? tc('#D4E5FF') : colors.muted) : '#594635';
  const row = (blueRow: string) => (navy ? tc(blueRow) : colors.surface);
  return StyleSheet.create({
    page: { flex: 1, backgroundColor: blue ? colors.background : paper },
    blend: { position: 'absolute', bottom: -1, left: 0, right: 0, height: 150 },
    close: { position: 'absolute' },
    photoAction: {
      position: 'absolute',
      bottom: 22,
      right: 20,
      borderRadius: 28,
      paddingHorizontal: 18,
      paddingVertical: 14,
      flexDirection: 'row',
      gap: 8,
      alignItems: 'center',
      minHeight: 48,
    },
    photoActionText: { fontFamily: font.bold, fontSize: 14, color: colors.pure },
    intro: {
      paddingHorizontal: 24,
      paddingTop: 6,
      paddingBottom: 24,
      gap: 10,
      alignItems: 'center',
    },
    title: {
      fontFamily: font.display,
      fontSize: 34,
      lineHeight: 41,
      color: ink,
      textAlign: 'center',
    },
    description: {
      fontFamily: font.body,
      fontSize: 15,
      lineHeight: 23,
      color: ink,
      textAlign: 'center',
      maxWidth: 560,
    },
    serving: { fontFamily: font.medium, fontSize: 13, color: muted },
    choices: { paddingHorizontal: 18, gap: 10, maxWidth: 760, width: '100%', alignSelf: 'center' },
    sectionTitle: {
      fontFamily: font.heading,
      fontSize: 21,
      lineHeight: 28,
      color: ink,
    },
    choice: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: 12,
      backgroundColor: blue ? row('#073987') : '#EADBC5',
      padding: 12,
      borderRadius: 16,
    },
    choiceLabel: { fontFamily: font.body, fontSize: 12, lineHeight: 18, color: muted },
    choiceName: { fontFamily: font.medium, fontSize: 14, lineHeight: 21, color: ink },
    replace: { fontFamily: font.bold, fontSize: 13, lineHeight: 18, color: replaceColor(blue) },
    // One block per choice (owner 25.11.2026): «Соус на выбор», then «Напиток на выбор».
    slotBlock: { gap: 8, marginTop: 6 },
    slotTitle: { fontFamily: font.heading, fontSize: 17, lineHeight: 24, color: ink },
    replacePill: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: 2,
      minHeight: 36,
      paddingLeft: 12,
      paddingRight: 8,
      borderRadius: 18,
      backgroundColor: light ? '#FFF1E6' : tc('#FF8A4C1F'),
    },
    moreRow: {
      flexDirection: 'row',
      alignItems: 'center',
      justifyContent: 'space-between',
      gap: 12,
      minHeight: 60,
      paddingVertical: 10,
    },
    productMeta: {
      flexDirection: 'row',
      flexWrap: 'wrap',
      justifyContent: 'center',
      alignItems: 'center',
      columnGap: 12,
    },
    nutritionLabel: { fontFamily: font.medium, fontSize: 12, lineHeight: 18, color: ink },
    extrasSection: { gap: 14, marginTop: 24 },
    extrasTrack: { gap: 12, paddingHorizontal: 18, paddingBottom: 4 },
    extraCard: {
      padding: 10,
      gap: 6,
      borderRadius: 16,
      backgroundColor: blue ? row('#0C2B5D') : '#EADBC5',
      borderWidth: 1,
      borderColor: 'transparent',
    },
    extraSelected: { borderColor: colors.accent },
    variantSelected: { borderWidth: 1, borderColor: blue ? colors.accent : '#9A3F00' },
    extraControls: { alignItems: 'center', marginTop: 'auto', paddingTop: 4 },
    extraName: { fontFamily: font.medium, fontSize: 13, lineHeight: 18, color: ink },
    footer: {
      paddingTop: 12,
      paddingHorizontal: 24,
      backgroundColor: 'transparent',
      position: 'absolute',
      bottom: 0,
      left: 0,
      right: 0,
      gap: 8,
    },
    add: {
      minHeight: 56,
      borderRadius: 30,
      flexDirection: 'row',
      gap: 8,
      alignItems: 'center',
      justifyContent: 'center',
      paddingHorizontal: 24,
      paddingVertical: 14,
      width: '100%',
      maxWidth: 540,
      alignSelf: 'center',
    },
    addText: { fontFamily: font.bold, fontSize: 20, lineHeight: 28, color: colors.orangeInk },
    reason: { fontFamily: font.medium, color: ink, fontSize: 13, textAlign: 'center' },
    counter: {
      backgroundColor: blue
        ? navy
          ? tc('#133668')
          : light
            ? '#D6E2F6'
            : colors.raised
        : '#F2DFC7',
      borderRadius: 25,
      gap: 0,
    },
    countButton: { width: 48, height: 48, alignItems: 'center', justifyContent: 'center' },
    count: {
      fontFamily: font.bold,
      fontSize: 15,
      minWidth: 18,
      textAlign: 'center',
      color: ink,
      fontVariant: ['tabular-nums'],
    },
    modal: { flex: 1, backgroundColor: colors.background },
    modalHeader: { paddingHorizontal: 16, paddingVertical: 14, gap: 14 },
    modalTitle: {
      fontFamily: font.heading,
      fontSize: 22,
      lineHeight: 28,
      color: colors.text,
      flex: 1,
    },
    grid: {
      flexDirection: 'row',
      flexWrap: 'wrap',
      gap: 8,
      paddingHorizontal: 12,
      paddingBottom: 20,
      alignItems: 'stretch',
      maxWidth: 760,
      alignSelf: 'center',
      width: '100%',
    },
    tile: {
      borderRadius: 22,
      backgroundColor: colors.surface,
      paddingHorizontal: 8,
      paddingVertical: 16,
      gap: 12,
      alignItems: 'center',
      minHeight: 260,
    },
    tileSelected: { backgroundColor: colors.accent },
    tileName: {
      fontFamily: font.medium,
      fontSize: 13,
      lineHeight: 19,
      textAlign: 'center',
      color: colors.text,
    },
    tilePrice: {
      fontFamily: font.bold,
      fontSize: 14,
      lineHeight: 20,
      textAlign: 'center',
      color: colors.text,
      marginTop: 'auto',
      paddingTop: 8,
      fontVariant: ['tabular-nums'],
    },
    check: { position: 'absolute', top: 7, right: 7 },
    optionPhoto: {
      backgroundColor: colors.photo,
      borderRadius: 12,
      overflow: 'hidden',
      alignItems: 'center',
      justifyContent: 'center',
      gap: 5,
      maxWidth: '100%',
    },
    brandMark: { width: 132, height: 132, opacity: 0.9 },
    modalFooter: { paddingHorizontal: 24, paddingTop: 12 },
    nutritionTrigger: {
      flexDirection: 'row',
      alignItems: 'center',
      justifyContent: 'center',
      gap: 5,
      paddingHorizontal: 4,
      minHeight: 48,
    },
    nutritionOverlay: { flex: 1, backgroundColor: tc('#00000080'), justifyContent: 'flex-end' },
    nutritionWindow: {
      backgroundColor: colors.background,
      borderTopLeftRadius: 28,
      borderTopRightRadius: 28,
      width: '100%',
      maxWidth: 600,
      alignSelf: 'center',
    },
    nutritionGrid: { flexDirection: 'row', flexWrap: 'wrap', gap: 12 },
    nutrient: {
      flexGrow: 1,
      flexBasis: '42%',
      backgroundColor: colors.surface,
      borderRadius: 16,
      padding: 16,
      gap: 4,
    },
    nutrientValue: {
      fontFamily: font.display,
      fontSize: 30,
      lineHeight: 38,
      color: colors.text,
    },
    infoCopy: { padding: 24, gap: 18 },
    modalMuted: { fontFamily: font.body, fontSize: 14, lineHeight: 22, color: colors.muted },
  });
}
// Built again on every theme switch: these used to be frozen in the look the app started in.
const warmStyles = themed(() => makeStyles(false));
const blueStyles = themed(() => makeStyles(true));
