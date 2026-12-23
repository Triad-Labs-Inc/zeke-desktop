import "@zeke/board-editor/styles.css";
import "./board.css";
import { startBoardHost } from "./boardHost.tsx";
import { startInWebView } from "./nativeBridge.ts";

startInWebView(startBoardHost);
