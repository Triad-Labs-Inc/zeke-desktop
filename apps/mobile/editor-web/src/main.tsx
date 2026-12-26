import "@zeke/doc-editor/styles.css";
import "./phone.css";
import { startEditorHost } from "./editorHost.tsx";
import { startInWebView } from "./nativeBridge.ts";

startInWebView(startEditorHost);
