import "@zeke/doc-editor/styles.css";
import "./phone.css";
import { startEditorHost } from "./editorHost.tsx";

/** What `react-native-webview` puts on the page before it loads. */
interface NativeWebViewBridge {
  readonly postMessage: (text: string) => void;
}

const bridgeOf = (value: unknown): NativeWebViewBridge | undefined => {
  if (typeof value !== "object" || value === null || !("postMessage" in value)) {
    return undefined;
  }
  const post = value.postMessage;
  return typeof post === "function"
    ? { postMessage: (text) => void Reflect.apply(post, value, [text]) }
    : undefined;
};

const container = document.getElementById("root");
const bridge = bridgeOf(Reflect.get(window, "ReactNativeWebView"));

if (container !== null && bridge !== undefined) {
  // `react-native-webview`'s bridge to the screen, not `window.postMessage`.
  // oxlint-disable-next-line unicorn/require-post-message-target-origin
  const host = startEditorHost({ container, post: (text) => bridge.postMessage(text) });
  // The screen's `postMessage` arrives as a `message` event on the window.
  window.addEventListener("message", (event: MessageEvent<unknown>) => {
    if (typeof event.data === "string") {
      host.receive(event.data);
    }
  });
}
