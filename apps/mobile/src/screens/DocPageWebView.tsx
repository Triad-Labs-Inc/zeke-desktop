import { memo, useCallback, useMemo } from "react";
import { PostHogMaskView } from "posthog-react-native";
import { StyleSheet } from "react-native";
import { WebView, type WebViewMessageEvent, type WebViewNavigation } from "react-native-webview";
import editorHtml from "virtual:doc-editor-html";

/**
 * The doc editor's page (`editor-web/`) in a WebView, as the doc screen
 * and a version's preview (Paper M18) both show it. The page loads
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
 * The page's address. An `https:` one makes it a secure context, which
 * the editor needs (`crypto.randomUUID` names each new block); the host is
 * a reserved `.invalid` name, nothing is fetched from it, and the page's
 * Content-Security-Policy refuses every request anyway.
 */
const pageUrl = "https://doc-editor.zeke.invalid/";

/**
 * Hoisted source object so `react-native-webview` keeps the same `source`
 * identity across renders instead of re-serializing ~885 KB of inline HTML
 * across the native bridge.
 */
const pageSource = { html: editorHtml, baseUrl: pageUrl };

/**
 * Every navigation reaches `isPageLoad`: `react-native-webview` hands one
 * outside `originWhitelist` to iOS to open, unasked. Only the page itself
 * loads; nothing else is loaded or opened.
 */
const everyOrigin = ["*"];

const isPageLoad = (request: WebViewNavigation) => request.url === pageUrl;

export const DocPageWebView = memo(function DocPageWebView({
  viewRef,
  onMessage,
  onEnded,
  backgroundColor,
}: {
  readonly viewRef: (view: DocPageView | null) => void;
  /** A message from the page, as text. */
  readonly onMessage: (text: string) => void;
  /** The OS ended the page's process: the caller loads a new page with a new `key`. */
  readonly onEnded: () => void;
  readonly backgroundColor: string;
}) {
  const handleMessage = useCallback(
    (event: WebViewMessageEvent) => onMessage(event.nativeEvent.data),
    [onMessage],
  );
  const webViewStyle = useMemo(() => [styles.fill, { backgroundColor }], [backgroundColor]);
  const containerStyle = useMemo(() => ({ backgroundColor }), [backgroundColor]);
  return (
    <PostHogMaskView style={styles.fill}>
      <PageWebView
        ref={viewRef}
        source={pageSource}
        originWhitelist={everyOrigin}
        onShouldStartLoadWithRequest={isPageLoad}
        onMessage={handleMessage}
        onContentProcessDidTerminate={onEnded}
        onRenderProcessGone={onEnded}
        style={webViewStyle}
        containerStyle={containerStyle}
        // The page keeps nothing on the phone: no cookies, storage or cache.
        incognito
        cacheEnabled={false}
        javaScriptCanOpenWindowsAutomatically={false}
        setSupportMultipleWindows={false}
        allowsLinkPreview={false}
        allowsBackForwardNavigationGestures={false}
        dataDetectorTypes="none"
        keyboardDisplayRequiresUserAction={false}
        hideKeyboardAccessoryView
        automaticallyAdjustContentInsets={false}
        contentInsetAdjustmentBehavior="never"
        decelerationRate="normal"
        webviewDebuggingEnabled={__DEV__}
      />
    </PostHogMaskView>
  );
});

const styles = StyleSheet.create({ fill: { flex: 1 } });
