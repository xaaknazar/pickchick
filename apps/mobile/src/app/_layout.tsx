import { Text } from '../components/LocalizedText';
import { NotificationsProvider } from '../notifications/provider';
import { t, useLocale } from '../i18n';
import { PaymentRecovery } from '../components/PaymentRecovery';
import { colors } from '../theme';
import { useState } from 'react';
import * as SplashScreen from 'expo-splash-screen';
import { LaunchReveal } from '../components/LaunchReveal';
import { Stack } from 'expo-router';
import { SheetStackProvider } from '../components/SheetStack';
import { motion, MotionProvider, useReducedMotion } from '../components/Motion';
import { StatusBar } from 'expo-status-bar';
import { useFonts } from 'expo-font';
import { Jost_600SemiBold } from '@expo-google-fonts/jost/600SemiBold';
import { Jost_700Bold } from '@expo-google-fonts/jost/700Bold';
import { Manrope_400Regular } from '@expo-google-fonts/manrope/400Regular';
import { Manrope_600SemiBold } from '@expo-google-fonts/manrope/600SemiBold';
import { Manrope_700Bold } from '@expo-google-fonts/manrope/700Bold';
import { ActivityIndicator, View } from 'react-native';
import { GestureHandlerRootView } from 'react-native-gesture-handler';
import { MobileProvider } from '../store';
import { ThemeController, useThemeRestored } from '../theme-preference';
import { AccountProvider } from '../useAccount';
import { ARCADE_SCREEN_OPTIONS } from '../games/route-options';

// Keep the OS launch image until the matching React layer has laid out.
void SplashScreen.preventAutoHideAsync().catch(() => {});

export default function Layout() {
  useLocale();
  return (
    <MotionProvider>
      <ThemeController />
      <AppLayout />
    </MotionProvider>
  );
}
function AppLayout() {
  useLocale();
  const reduced = useReducedMotion();
  const [introDone, setIntroDone] = useState(false);
  const themeRestored = useThemeRestored();
  const [fontsLoaded, error] = useFonts({
    Jost_600SemiBold,
    Jost_700Bold,
    Manrope_400Regular,
    Manrope_600SemiBold,
    Manrope_700Bold,
  });
  const loaded = fontsLoaded && themeRestored;
  return (
    <GestureHandlerRootView style={{ flex: 1, backgroundColor: colors.background }}>
      <View
        style={{ flex: 1 }}
        pointerEvents={introDone ? 'auto' : 'none'}
        aria-hidden={!introDone}
        accessibilityElementsHidden={!introDone}
        importantForAccessibility={introDone ? 'auto' : 'no-hide-descendants'}
      >
        {error ? (
          <View style={{ flex: 1, justifyContent: 'center', padding: 24 }}>
            <Text style={{ color: colors.text, fontSize: 18 }}>
              {t('Не удалось загрузить приложение. Закройте и откройте PickChick снова.')}
            </Text>
          </View>
        ) : loaded ? (
          <AccountProvider>
            <MobileProvider>
              <NotificationsProvider>
                <StatusBar style={colors.scheme === 'light' ? 'dark' : 'light'} />
                <PaymentRecovery />
                <SheetStackProvider>
                  <Stack
                    screenOptions={{
                      headerShown: false,
                      orientation: 'portrait',
                      animation: reduced ? 'none' : 'default',
                      contentStyle: { backgroundColor: colors.background },
                    }}
                  >
                    <Stack.Screen
                      name="auth"
                      options={{
                        presentation: 'transparentModal',
                        animation: 'none',
                        contentStyle: { backgroundColor: 'transparent' },
                      }}
                    />
                    <Stack.Screen
                      name="product-photo"
                      options={{
                        presentation: 'modal',
                        animation: reduced ? 'none' : 'slide_from_bottom',
                        animationDuration: reduced ? 0 : motion.sheetEnter,
                        contentStyle: { backgroundColor: '#D8C5A7' },
                      }}
                    />
                    <Stack.Screen
                      name="order-status"
                      options={{
                        presentation: 'transparentModal',
                        animation: 'none',
                        contentStyle: { backgroundColor: 'transparent' },
                      }}
                    />
                    {/* Profile is a pushed screen above the tabs: back chevron and swipe back. */}
                    <Stack.Screen name="profile" options={{ gestureEnabled: true }} />
                    <Stack.Screen name="games/pick-blocks" options={ARCADE_SCREEN_OPTIONS} />
                    <Stack.Screen name="games/pick-man" options={ARCADE_SCREEN_OPTIONS} />
                    <Stack.Screen name="games/magic-sort" options={ARCADE_SCREEN_OPTIONS} />
                    <Stack.Screen name="games/pick-box" options={ARCADE_SCREEN_OPTIONS} />
                    <Stack.Screen name="games/pick-farm" options={ARCADE_SCREEN_OPTIONS} />
                    <Stack.Screen
                      name="cart"
                      options={{
                        presentation: 'transparentModal',
                        animation: 'none',
                        contentStyle: { backgroundColor: 'transparent' },
                      }}
                    />
                    <Stack.Screen
                      name="checkout"
                      options={{
                        presentation: 'transparentModal',
                        animation: 'none',
                        contentStyle: { backgroundColor: 'transparent' },
                      }}
                    />
                  </Stack>
                </SheetStackProvider>
              </NotificationsProvider>
            </MobileProvider>
          </AccountProvider>
        ) : (
          <View style={{ flex: 1, alignItems: 'center', justifyContent: 'center' }}>
            <ActivityIndicator accessibilityLabel={t('Загрузка PickChick')} color={colors.accent} />
          </View>
        )}
      </View>
      {!introDone ? (
        <LaunchReveal
          ready={loaded || !!error}
          failed={!!error}
          onComplete={() => setIntroDone(true)}
        />
      ) : null}
    </GestureHandlerRootView>
  );
}
