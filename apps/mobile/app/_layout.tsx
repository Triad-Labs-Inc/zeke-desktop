import { Stack, useRootNavigationState, useRouter, useSegments } from "expo-router";
import { StatusBar } from "expo-status-bar";
import { useEffect, useState } from "react";
import { AppState, StyleSheet } from "react-native";
import { GestureHandlerRootView } from "react-native-gesture-handler";
import { SafeAreaProvider } from "react-native-safe-area-context";
import { createAppServices } from "../src/platform/services.ts";
import {
  AppSessionProvider,
  useAppSession,
  usePush,
  useWorkspace,
} from "../src/state/AppSessionProvider.tsx";
import {
  guardRedirect,
  pushNavigationAction,
  screenOfSegments,
  screenPaths,
} from "../src/state/j1Router.ts";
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

/**
 * Opens a tapped notification's channel or thread. The session checked
 * the workspace is the account's own and entered it; this waits until the
 * workspace shows (the guard has nothing to change, and screens of the
 * workspace before have closed), then opens the place from the workspace's
 * first screen.
 */
function PushNavigator() {
  const { session, actions } = useAppSession();
  const { workspace } = useWorkspace();
  const segments = useSegments();
  const router = useRouter();
  const navigationReady = useRootNavigationState()?.key !== undefined;
  const screen = screenOfSegments(segments);
  const request = session.pushNavigation;

  useEffect(() => {
    if (!navigationReady) {
      return;
    }
    const action = pushNavigationAction({
      request,
      screen,
      activeWorkspaceId: workspace.workspaceId,
      state: j1StateOf(session),
    });
    if (action === null) {
      return;
    }
    if (action.kind === "enter-workspace") {
      router.replace(screenPaths.workspace);
      return;
    }
    actions.pushNavigated(action.id);
    if (router.canDismiss()) {
      router.dismissAll();
    }
    router.push(action.path);
  }, [request, navigationReady, screen, workspace.workspaceId, session, actions, router]);
  return null;
}

/** iOS's permission may change in Settings while Zeke is away: check it as the app comes back. */
function PushPermissionWatcher() {
  const { actions } = usePush();
  useEffect(() => {
    const subscription = AppState.addEventListener("change", (state) => {
      if (state === "active") {
        actions.recheck();
      }
    });
    return () => subscription.remove();
  }, [actions]);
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
        <Stack.Screen name="channel/[channelId]" options={{ animation: "slide_from_right" }} />
        <Stack.Screen
          name="channel/[channelId]/thread/[parentMessageId]"
          options={{ animation: "slide_from_right" }}
        />
        <Stack.Screen name="notification-settings" options={{ animation: "slide_from_right" }} />
      </Stack>
      <RouteGuard />
      <PushNavigator />
      <PushPermissionWatcher />
    </>
  );
}

/** The theme follows the appearance chosen in the You tab, which the session keeps. */
function ThemedApp() {
  const { session } = useAppSession();
  return (
    <ThemeProvider preference={session.appearance}>
      <ThemedStack />
    </ThemeProvider>
  );
}

export default function RootLayout() {
  const [services] = useState(createAppServices);
  return (
    <GestureHandlerRootView style={styles.fill}>
      <SafeAreaProvider>
        <AppSessionProvider services={services}>
          <ThemedApp />
        </AppSessionProvider>
      </SafeAreaProvider>
    </GestureHandlerRootView>
  );
}

const styles = StyleSheet.create({ fill: { flex: 1 } });
