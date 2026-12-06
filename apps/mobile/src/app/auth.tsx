import { colors } from '../theme';
import { useCallback, useEffect, useRef, useState } from 'react';
import { useLocalSearchParams, useRouter } from 'expo-router';
import { Animated, Keyboard, StyleSheet, View } from 'react-native';
import Reanimated, { Easing as ReEasing, FadeIn, FadeOut } from 'react-native-reanimated';
import { animatedSpring, curve, easing, useReducedMotion } from '../components/Motion';
import { OrderSheet, SheetBackLayer } from '../components/OrderSheet';
import { AuthWelcome } from '../components/AuthWelcome';
import { Phone, Otp } from '../screens/AuthScreens';
import { Onboarding } from '../screens/RegistrationScreen';
import { Legal, Support } from '../screens/ProfileScreens';
import { AuthFlowContext } from '../auth-flow';
import { accountDestination } from '../account-access';
import { useAccount } from '../useAccount';
import { useMobile } from '../store';
import { designPreview } from '../store-build';
import type { ScreenId, ScreenProps } from '../model';

const AUX_ENTER = FadeIn.duration(200).easing(ReEasing.bezier(...curve.out));
const AUX_EXIT = FadeOut.duration(150).easing(ReEasing.bezier(...curve.out));

export default function Auth() {
  const router = useRouter();
  const params = useLocalSearchParams();
  const destination = accountDestination(params.returnTo);
  const preview = designPreview(params.preview);
  const account = useAccount();
  const onboardingEntered = useRef(false);
  const model = useMobile(preview);
  const [step, setStep] = useState<ScreenId>(
    ['M02', 'M03', 'M04'].includes(String(params.step)) ? (String(params.step) as ScreenId) : 'M01',
  );
  const [auxiliary, setAuxiliary] = useState<ScreenId | null>(null);
  const reducedMotion = useReducedMotion();
  const transition = useRef(new Animated.Value(1)).current;
  const transitioning = useRef(false);
  const [changingStep, setChangingStep] = useState(false);
  const stepLeaving = useRef<ScreenId | null>(null);
  const stepTarget = useRef<ScreenId | null>(null);
  useEffect(() => () => transition.stopAnimation(), [transition]);
  useEffect(() => {
    if (!transitioning.current) return;
    // The next step settles on Apple's smooth spring (no bounce), like a pushed page.
    const animation = reducedMotion
      ? Animated.timing(transition, { toValue: 1, duration: 120, useNativeDriver: true })
      : Animated.spring(transition, {
          toValue: 1,
          ...animatedSpring(0.42, 1),
          restDisplacementThreshold: 0.002,
          restSpeedThreshold: 0.002,
          useNativeDriver: true,
        });
    animation.start();
    // The field is ready once the page is opaque (70 % of the spring, ~0.16 s); the rest is the
    // slide. The timer only covers a listener that never reports.
    let done = false;
    const ready = () => {
      if (done) return;
      done = true;
      transitioning.current = false;
      setChangingStep(false);
    };
    const listener = transition.addListener(({ value }) => {
      if (value >= 0.7) ready();
    });
    const fallback = setTimeout(ready, 600);
    return () => {
      clearTimeout(fallback);
      transition.removeListener(listener);
      animation.stop();
    };
  }, [step, transition, reducedMotion]);
  const [accepted, setAccepted] = useState<{ phone: string; version: string } | null>(null);
  const dismiss = useCallback(() => {
    Keyboard.dismiss();
    if (router.canGoBack()) router.back();
    else router.replace('/(tabs)/menu');
  }, [router]);
  const finished = useRef(false);
  const finish = useCallback(() => {
    if (finished.current) return;
    finished.current = true;
    if (preview) {
      dismiss();
      return;
    }
    Keyboard.dismiss();
    // Kaspi build: sign-in from the cart's pay button returns to that cart (no automatic pay).
    if (destination === 'M09') return router.dismissTo('/cart');
    if (destination === 'M12') router.dismissTo('/checkout');
    else if (destination === 'M30') router.dismissTo('/profile');
    else if (destination === 'M26') router.dismissTo('/(tabs)/events');
    else if (destination === 'M19') router.dismissTo('/(tabs)/orders');
    else if (destination === 'pick-man') router.dismissTo('/games/pick-man');
    else if (destination === 'pick-blocks') router.dismissTo('/games/pick-blocks');
    else if (destination === 'magic-sort') router.dismissTo('/games/magic-sort');
    else if (destination === 'pick-farm') router.dismissTo('/games/pick-farm');
    else if (destination)
      router.dismissTo({ pathname: '/screen/[id]', params: { id: destination } });
    else dismiss();
  }, [destination, dismiss, preview, router]);
  useEffect(() => {
    if (
      preview ||
      step !== 'M04' ||
      !account.ready ||
      !account.account ||
      onboardingEntered.current
    )
      return;
    // Skip the form only for an already completed profile on entry. Once shown,
    // background account refresh must never close the user's unfinished form.
    onboardingEntered.current = true;
    if (account.account.profile.completedAt != null) finish();
  }, [step, account.ready, account.account, preview, finish]);
  const navigate = (id: ScreenId) => {
    if (id === 'M06' || id === 'M30') {
      finish();
      return;
    }
    if (id === 'M31' || id === 'M33') {
      Keyboard.dismiss();
      setAuxiliary(id);
      return;
    }
    if (id === 'M02' || id === 'M03' || id === 'M04') {
      // A repeated tap for the step already on its way is ignored (no skipped animation).
      if (transitioning.current && id === stepTarget.current) return;
      if (transitioning.current) {
        // A step that answers before the previous one settled (SMS code autofill, a fast tap)
        // must still move on: drop the running animation and show the new step at once.
        transition.stopAnimation();
        transition.setValue(1);
        transitioning.current = false;
        stepLeaving.current = null;
        stepTarget.current = id;
        setChangingStep(false);
        setStep(id);
        return;
      }
      // Every step (welcome, phone, code, profile) leaves and arrives as one movement; before,
      // only the welcome faded and the others swapped in a single frame.
      transitioning.current = true;
      stepTarget.current = id;
      stepLeaving.current = step;
      setChangingStep(true);
      Animated.timing(transition, {
        toValue: 0,
        // Leaving is quicker than arriving, and never ease-in: it starts slowly, at the very
        // moment the guest is looking (Emil Kowalski).
        duration: reducedMotion ? 80 : 120,
        easing: easing.out,
        useNativeDriver: true,
      }).start(({ finished }) => {
        if (finished) setStep(id);
      });
      return;
    }
  };
  return (
    <AuthFlowContext.Provider
      value={{
        destination,
        accepted,
        readyForInput: !changingStep,
        accept: (phone, version) => setAccepted({ phone, version }),
      }}
    >
      <OrderSheet auth name="Вход в PickChick" onClose={dismiss}>
        {(close) => {
          const props: ScreenProps = {
            screenId: step,
            model,
            navigate,
            goBack: close,
            preview,
            inSheet: true,
          };
          return (
            <View style={{ flex: 1 }}>
              <Animated.View
                testID="auth-step-transition"
                pointerEvents={changingStep ? 'none' : 'auto'}
                style={{
                  flex: 1,
                  opacity: transition.interpolate({
                    inputRange: [0, 0.7, 1],
                    outputRange: [0, 1, 1],
                    extrapolate: 'clamp',
                  }),
                  transform: [
                    {
                      translateX: reducedMotion
                        ? 0
                        : transition.interpolate({
                            inputRange: [0, 1],
                            outputRange: [
                              changingStep && step === stepLeaving.current ? -24 : 24,
                              0,
                            ],
                          }),
                    },
                  ],
                }}
                accessibilityElementsHidden={!!auxiliary}
                importantForAccessibility={auxiliary ? 'no-hide-descendants' : 'auto'}
                aria-hidden={!!auxiliary}
              >
                {step === 'M01' ? (
                  <AuthWelcome {...props} />
                ) : step === 'M02' ? (
                  <Phone {...props} />
                ) : step === 'M03' ? (
                  <Otp {...props} />
                ) : (
                  <Onboarding {...props} />
                )}
              </Animated.View>
              {auxiliary ? (
                <Reanimated.View
                  entering={reducedMotion ? undefined : AUX_ENTER}
                  exiting={reducedMotion ? undefined : AUX_EXIT}
                  style={[StyleSheet.absoluteFill, { backgroundColor: colors.background }]}
                >
                  {/* Android Back closes the documents or support page, not the whole sign-in. */}
                  <SheetBackLayer onBack={() => setAuxiliary(null)} />
                  {auxiliary === 'M33' ? (
                    <Legal {...props} screenId="M33" goBack={() => setAuxiliary(null)} />
                  ) : (
                    <Support {...props} screenId="M31" goBack={() => setAuxiliary(null)} />
                  )}
                </Reanimated.View>
              ) : null}
            </View>
          );
        }}
      </OrderSheet>
    </AuthFlowContext.Provider>
  );
}
