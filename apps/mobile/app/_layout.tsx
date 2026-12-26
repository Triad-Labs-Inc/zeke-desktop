import { Stack, usePathname, useRootNavigationState, useRouter, useSegments } from "expo-router";
import { StatusBar } from "expo-status-bar";
import { type ReactNode, useEffect, useState } from "react";
import { StyleSheet, View } from "react-native";
import { GestureHandlerRootView } from "react-native-gesture-handler";
import { SafeAreaProvider } from "react-native-safe-area-context";
import { analyticsScreenOf } from "../src/lib/analytics.ts";
import { sameDocCommentOf } from "../src/lib/pushNotifications.ts";
import { shareNavigationAction } from "../src/lib/shareModel.ts";
import { mobileAnalytics } from "../src/platform/analytics.ts";
import { createAppServices } from "../src/platform/services.ts";
import { followSessionForAnalytics } from "../src/state/analyticsSession.ts";
import { AppSessionProvider, useAppSession } from "../src/state/AppSessionProvider.tsx";
import { ShareIntentProvider, useShareState } from "../src/state/ShareIntentProvider.tsx";
import {
  guardRedirect,
  pushNavigationAction,
  screenOfSegments,
  screenPaths,
} from "../src/state/j1Router.ts";
import { j1StateOf } from "../src/state/sessionController.ts";
import { ThemeProvider, useTheme } from "../src/theme/ThemeProvider.tsx";
import { ActionMenuHost } from "../src/ui/ActionMenuHost.tsx";
import { AppText } from "../src/ui/AppText.tsx";
import { Button } from "../src/ui/Button.tsx";
import { ReportingErrorBoundary } from "../src/ui/ReportingErrorBoundary.ts";
import { ScreenContainer } from "../src/ui/ScreenContainer.tsx";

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
 * Opens a push's tap once the session checked it is the active account's
 * (`SessionSnapshot.pendingPush`): from the picker or "create a workspace"
 * into the workspace first, then the channel, thread or doc, once. A tap
 * on the doc already on screen moves it to the tap's comment instead of
 * opening the doc a second time; the tap's `focusKey` opens that comment
 * again even when it is the one the doc last showed.
 */
function PushRouter() {
  const { session, actions } = useAppSession();
  const segments = useSegments();
  const pathname = usePathname();
  const router = useRouter();
  const navigationReady = useRootNavigationState()?.key !== undefined;
  const screen = screenOfSegments(segments);

  useEffect(() => {
    if (!navigationReady || actions.getSnapshot() !== session) {
      return;
    }
    const action = pushNavigationAction(screen, session.pendingPush);
    if (action === null) {
      return;
    }
    if (action.kind === "enter-workspace") {
      router.replace(screenPaths.workspace);
      return;
    }
    actions.pushNavigated(action.id);
    const sameDocComment = sameDocCommentOf(pathname, action.path);
    if (sameDocComment === undefined) {
      router.push(action.path);
    } else if (sameDocComment !== null) {
      router.setParams({ commentId: sameDocComment, focusKey: String(action.id) });
    }
  }, [navigationReady, screen, session, actions, router, pathname]);
  return null;
}

/**
 * Opens `/share` once an incoming share arrives from iOS or Android and the
 * person is signed in inside a workspace (`shareNavigationAction`). Anywhere
 * else (splash, sign-in, invite, workspace picker) the share waits until they
 * reach a workspace.
 */
function ShareRouter() {
  const { session, actions } = useAppSession();
  const { share } = useShareState();
  const segments = useSegments();
  const pathname = usePathname();
  const router = useRouter();
  const navigationReady = useRootNavigationState()?.key !== undefined;
  const screen = screenOfSegments(segments);
  const hasPendingShare = share.incoming !== null;

  useEffect(() => {
    if (!navigationReady || actions.getSnapshot() !== session) {
      return;
    }
    const action = shareNavigationAction(screen, pathname, hasPendingShare);
    if (action?.kind === "open-share") {
      router.push("/share");
    }
  }, [navigationReady, screen, pathname, hasPendingShare, session, actions, router]);
  return null;
}

/**
 * Product analytics (`platform/analytics.ts`): follows the session and the
 * person's choice, says the app opened, and names each screen by its kind
 * alone (`/channel`, `/doc`), never an id. Sends nothing unless this build
 * has a PostHog token and the person left diagnostics on.
 */
function AnalyticsBridge() {
  const { actions } = useAppSession();
  const screen = analyticsScreenOf(useSegments());

  useEffect(() => followSessionForAnalytics(actions, mobileAnalytics), [actions]);
  useEffect(() => {
    mobileAnalytics.track("app_opened", { cold_start: true });
  }, []);
  useEffect(() => {
    mobileAnalytics.track("screen_viewed", { screen });
  }, [screen]);
  return null;
}

function ThemedStatusBar() {
  const { scheme } = useTheme();
  return <StatusBar style={scheme === "dark" ? "light" : "dark"} />;
}

function ThemedStack() {
  const { colors } = useTheme();
  return (
    <>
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
        <Stack.Screen
          name="channel/[channelId]/details"
          options={{ animation: "slide_from_right" }}
        />
        <Stack.Screen name="channels" options={{ animation: "slide_from_right" }} />
        <Stack.Screen name="doc/[docId]" options={{ animation: "slide_from_right" }} />
        <Stack.Screen name="space/[spaceId]" options={{ animation: "slide_from_right" }} />
        <Stack.Screen name="personal" options={{ animation: "slide_from_right" }} />
        <Stack.Screen name="shared-with-me" options={{ animation: "slide_from_right" }} />
        <Stack.Screen name="invites" options={{ animation: "slide_from_right" }} />
        <Stack.Screen name="members" options={{ animation: "slide_from_right" }} />
        <Stack.Screen name="workspace-settings" options={{ animation: "slide_from_right" }} />
        <Stack.Screen name="docs-settings" options={{ animation: "slide_from_right" }} />
        <Stack.Screen name="notification-settings" options={{ animation: "slide_from_right" }} />
        <Stack.Screen name="slack-settings" options={{ animation: "slide_from_right" }} />
        <Stack.Screen name="threads" options={{ animation: "slide_from_right" }} />
        <Stack.Screen name="drafts" options={{ animation: "slide_from_right" }} />
        <Stack.Screen name="later" options={{ animation: "slide_from_right" }} />
        <Stack.Screen name="search" options={{ animation: "fade" }} />
        <Stack.Screen name="share" options={{ animation: "slide_from_bottom" }} />
        <Stack.Screen name="you" options={{ animation: "slide_from_bottom" }} />
      </Stack>
      <RouteGuard />
      <PushRouter />
      <ShareRouter />
    </>
  );
}

/**
 * Catches unexpected React render errors so TestFlight / release builds show a
 * readable recovery screen instead of unmounting the root stack and aborting,
 * and reports each one, scrubbed, to crash diagnostics.
 */
function AppErrorBoundary({ children }: { readonly children: ReactNode }) {
  return (
    <ReportingErrorBoundary onError={reportRenderError} fallback={renderErrorFallback}>
      {children}
    </ReportingErrorBoundary>
  );
}

const reportRenderError = (error: Error) => {
  mobileAnalytics.captureException(error, { boundary: "app" });
};

const renderErrorFallback = (error: Error, retry: () => void) => (
  <ErrorFallback
    // Never render raw exception messages in release builds: URL, decode, or
    // SQLite errors can carry deep-link tokens, message text, or PII.
    message={
      __DEV__
        ? `${error.name}: ${error.message}`
        : "Zeke hit an unexpected problem. Try again, or reopen the app if it keeps happening."
    }
    onRetry={retry}
  />
);

function ErrorFallback({
  message,
  onRetry,
}: {
  readonly message: string;
  readonly onRetry: () => void;
}) {
  const { spacing } = useTheme();
  return (
    <ScreenContainer centered footer={<Button label="Try again" onPress={onRetry} />}>
      <View style={{ gap: spacing.sm }}>
        <AppText variant="title" align="center" accessibilityRole="header">
          Something went wrong
        </AppText>
        <AppText
          variant="footnote"
          color="secondary"
          align="center"
          numberOfLines={8}
          selectable={__DEV__}
        >
          {message}
        </AppText>
      </View>
    </ScreenContainer>
  );
}

/** The theme follows the appearance chosen in Account & Workspace, which the session keeps. */
function ThemedApp() {
  const { session } = useAppSession();
  return (
    <ThemeProvider preference={session.appearance}>
      <ThemedStatusBar />
      <AnalyticsBridge />
      <AppErrorBoundary>
        <ThemedStack />
      </AppErrorBoundary>
      <ActionMenuHost />
    </ThemeProvider>
  );
}

export default function RootLayout() {
  const [services] = useState(createAppServices);
  return (
    <GestureHandlerRootView style={styles.fill}>
      <SafeAreaProvider>
        <AppSessionProvider services={services}>
          <ShareIntentProvider>
            <ThemedApp />
          </ShareIntentProvider>
        </AppSessionProvider>
      </SafeAreaProvider>
    </GestureHandlerRootView>
  );
}

const styles = StyleSheet.create({ fill: { flex: 1 } });
