import { Stack, useRootNavigationState, useRouter, useSegments } from "expo-router";
import { StatusBar } from "expo-status-bar";
import { useEffect, useState } from "react";
import { SafeAreaProvider } from "react-native-safe-area-context";
import { createAppServices } from "../src/platform/services.ts";
import { AppSessionProvider, useAppSession } from "../src/state/AppSessionProvider.tsx";
import { guardRedirect, screenOfSegments, screenPaths } from "../src/state/j1Router.ts";
import { j1StateOf } from "../src/state/sessionController.ts";
import { ThemeProvider, useTheme } from "../src/theme/ThemeProvider.tsx";

/**
 * Sends the person to the screen J1 says they belong on whenever the
 * session changes (`j1Router.ts`). Links reach the session controller
 * through `expo-linking` (`platform/services.ts`); `+native-intent.tsx`
 * turns them into routes so none lands on "not found".
 */
function RouteGuard() {
  const { session, actions } = useAppSession();
  const segments = useSegments();
  const router = useRouter();
  const navigationReady = useRootNavigationState()?.key !== undefined;
  const screen = screenOfSegments(segments);

  useEffect(() => {
    if (!navigationReady || screen === undefined) {
      return;
    }
    // A screen's own effect (an invite code from the path) may have changed
    // the session since this render; the render that follows decides then.
    if (actions.getSnapshot() !== session) {
      return;
    }
    const target = guardRedirect(j1StateOf(session), screen);
    if (target !== null) {
      router.replace(screenPaths[target.screen]);
    }
  }, [navigationReady, screen, session, actions, router]);
  return null;
}

function ThemedStack() {
  const { colors, scheme } = useTheme();
  return (
    <>
      <StatusBar style={scheme === "dark" ? "light" : "dark"} />
      <Stack
        screenOptions={{
          headerShown: false,
          contentStyle: { backgroundColor: colors.surfacePaper },
          animation: "fade",
        }}
      >
        <Stack.Screen name="create-workspace" options={{ animation: "slide_from_right" }} />
      </Stack>
      <RouteGuard />
    </>
  );
}

export default function RootLayout() {
  const [services] = useState(createAppServices);
  return (
    <SafeAreaProvider>
      <ThemeProvider>
        <AppSessionProvider services={services}>
          <ThemedStack />
        </AppSessionProvider>
      </ThemeProvider>
    </SafeAreaProvider>
  );
}
