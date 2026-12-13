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
  // `react-native-webview` dispatches `postMessage` on `window` on iOS and on
  // `document` (non-bubbling) on Android. Checking `target === currentTarget`
  // prevents double-delivery if a runtime ever dispatches a bubbling event.
  const onMessage = (event: Event) => {
    if (event.target !== event.currentTarget) {
      return;
    }
    const data: unknown = "data" in event ? Reflect.get(event, "data") : undefined;
    if (typeof data === "string") {
      host.receive(data);
    }
  };
  window.addEventListener("message", onMessage);
  document.addEventListener("message", onMessage);
}
