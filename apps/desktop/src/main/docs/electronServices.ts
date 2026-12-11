import { Layer } from "effect";
import { IpcChannel } from "../../ipc.ts";
import { sendToAppWindows } from "../appWindows.ts";
import { DocsListener } from "./Docs.ts";
import { encodeDocsView } from "./docsIpc.ts";
import { DocSyncListener } from "./DocSync.ts";

/** Sends every new docs view, and each change of a doc's comments, to the app's windows. */
export const electronDocsListener = (appPageUrl: string) =>
  Layer.succeed(
    DocsListener,
    DocsListener.of({
      changed: (view) => sendToAppWindows(appPageUrl, IpcChannel.docsChanged, encodeDocsView(view)),
      // Names the doc and nothing else: the window asks for the comments.
      commentsChanged: (change) =>
        sendToAppWindows(appPageUrl, IpcChannel.docCommentsChanged, change),
    }),
  );

/**
 * Sends every event of the open doc to the app's windows: Yjs updates go
 * as raw `Uint8Array`s (structured clone), never encoded as text.
 */
export const electronDocSyncListener = (appPageUrl: string) =>
  Layer.succeed(
    DocSyncListener,
    DocSyncListener.of({
      event: (event) => sendToAppWindows(appPageUrl, IpcChannel.docSessionEvent, event),
    }),
  );
