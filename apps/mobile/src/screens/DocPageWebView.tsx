import { type ComponentProps, memo, useCallback, useMemo } from "react";
import { PostHogMaskView } from "posthog-react-native";
import { StyleSheet } from "react-native";
import { WebView, type WebViewMessageEvent, type WebViewNavigation } from "react-native-webview";
import docEditorHtml from "virtual:doc-editor-html";
import boardEditorHtml from "virtual:board-editor-html";

/**
 * A page of `editor-web/` in a WebView: the doc editor's, as the doc screen
 * and a version's preview (Paper M18) both show it, and the whiteboard's.
 * A page loads
 * nothing from the network and never navigates; a tapped link comes
 * through the bridge as `openLink`. It holds only the doc's bytes, never
 * a token. Session replay never records it (`PostHogMaskView`): the whole
 * page is a blank box in a replay, whatever the SDK's own masking covers.
 */

// `react-native-webview` declares `WebView<P = undefined>`, whose props
// `WebViewProps & undefined` are `never`: name its extra props as none.
const PageWebView = WebView<object>;

export type DocPageView = InstanceType<typeof PageWebView>;

/**
 * A page's address. An `https:` one makes it a secure context, which
 * the editor needs (`crypto.randomUUID` names each new block); the host is
 * a reserved `.invalid` name, nothing is fetched from it, and the page's
 * Content-Security-Policy refuses every request anyway.
 */
const docPageUrl = "https://doc-editor.zeke.invalid/";
const boardPageUrl = "https://board-editor.zeke.invalid/";

/**
 * Hoisted source objects so `react-native-webview` keeps the same `source`
 * identity across renders instead of re-serializing about a megabyte of
 * inline HTML across the native bridge.
 */
const docPageSource = { html: docEditorHtml, baseUrl: docPageUrl };
const boardPageSource = { html: boardEditorHtml, baseUrl: boardPageUrl };

/**
 * Every navigation reaches `isPageLoad`: `react-native-webview` hands one
 * outside `originWhitelist` to iOS to open, unasked. Only the page itself
 * loads; nothing else is loaded or opened.
 */
const everyOrigin = ["*"];

const isDocPageLoad = (request: WebViewNavigation) => request.url === docPageUrl;
const isBoardPageLoad = (request: WebViewNavigation) => request.url === boardPageUrl;

interface PageProps {
  readonly viewRef: (view: DocPageView | null) => void;
  /** A message from the page, as text. */
  readonly onMessage: (text: string) => void;
  /** The OS ended the page's process: the caller loads a new page with a new `key`. */
  readonly onEnded: () => void;
  readonly backgroundColor: string;
}

const pageSettings = {
  originWhitelist: everyOrigin,
  // The page keeps nothing on the phone: no cookies, storage or cache.
  incognito: true,
  cacheEnabled: false,
  javaScriptCanOpenWindowsAutomatically: false,
  setSupportMultipleWindows: false,
  allowsLinkPreview: false,
  allowsBackForwardNavigationGestures: false,
  // A list: Android's debug build ends the app over a lone name.
  dataDetectorTypes: ["none"],
  keyboardDisplayRequiresUserAction: false,
  hideKeyboardAccessoryView: true,
  automaticallyAdjustContentInsets: false,
  contentInsetAdjustmentBehavior: "never",
  // iOS's "normal" as a number: Android takes no name.
  decelerationRate: 0.998,
  webviewDebuggingEnabled: __DEV__,
} satisfies ComponentProps<typeof PageWebView>;

/** What both pages do alike with their WebView. */
const usePageProps = ({ viewRef, onMessage, onEnded, backgroundColor }: PageProps) => {
  const handleMessage = useCallback(
    (event: WebViewMessageEvent) => onMessage(event.nativeEvent.data),
    [onMessage],
  );
  const webViewStyle = useMemo(() => [styles.fill, { backgroundColor }], [backgroundColor]);
  const containerStyle = useMemo(() => ({ backgroundColor }), [backgroundColor]);
  return {
    ...pageSettings,
    ref: viewRef,
    onMessage: handleMessage,
    onContentProcessDidTerminate: onEnded,
    onRenderProcessGone: onEnded,
    style: webViewStyle,
    containerStyle,
  };
};

export const DocPageWebView = memo(function DocPageWebView(props: PageProps) {
  const pageProps = usePageProps(props);
  return (
    <PostHogMaskView style={styles.fill}>
      <PageWebView
        {...pageProps}
        source={docPageSource}
        onShouldStartLoadWithRequest={isDocPageLoad}
      />
    </PostHogMaskView>
  );
});

export const BoardPageWebView = memo(function BoardPageWebView(props: PageProps) {
  const pageProps = usePageProps(props);
  return (
    <PostHogMaskView style={styles.fill}>
      <PageWebView
        {...pageProps}
        source={boardPageSource}
        onShouldStartLoadWithRequest={isBoardPageLoad}
        // The board moves and zooms itself: the page under it never does.
        scrollEnabled={false}
        bounces={false}
        overScrollMode="never"
        setBuiltInZoomControls={false}
        // Android would enlarge the text being typed with the phone's text size, and not the canvas.
        textZoom={100}
      />
    </PostHogMaskView>
  );
});

const styles = StyleSheet.create({ fill: { flex: 1 } });
