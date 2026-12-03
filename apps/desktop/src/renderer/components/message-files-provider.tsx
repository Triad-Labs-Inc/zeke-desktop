import type { MessageFilesViewEncoded, MessagesViewEncoded } from "@zeke/shared";
import { type ReactNode, useCallback, useLayoutEffect, useMemo, useState } from "react";
import { isLargeViewGone } from "../lib/messageFiles.ts";
import { useMainProcessView } from "../lib/useMainProcessView.ts";
import {
  createMessageFilesStore,
  type LargeViewRequest,
  type MessageFileActions,
  MessageFileActionsContext,
  MessageFilesStoreContext,
} from "../lib/useMessageFiles.ts";
import { ImageViewer } from "./image-viewer.tsx";

/**
 * `useMainProcessView` follows views with a `_tag`; the files' view has
 * none, so it is tagged here on its way in.
 */
type TaggedFilesView = MessageFilesViewEncoded & { readonly _tag: "MessageFilesView" };

const tagged = (view: MessageFilesViewEncoded): TaggedFilesView => ({
  ...view,
  _tag: "MessageFilesView",
});

const getMessageFiles = () => window.zeke.getMessageFiles().then(tagged);

const onMessageFilesChanged = (listener: (view: TaggedFilesView) => void) =>
  window.zeke.onMessageFilesChanged((view) => listener(tagged(view)));

/**
 * Follows the main process's view of the files of saved messages for the
 * whole window and hands it out (see `lib/useMessageFiles.ts`), and holds
 * the window's one large view of a picture ({@link ImageViewer}): opening
 * it renders this provider and the viewer, never a message row.
 *
 * Its children are created by the app shell, so a new view (a download's
 * progress) renders only the parts whose file it changed (the store's).
 *
 * It takes the messages view the app shell already holds, only to close
 * the large view once its message is no longer on screen
 * (`isLargeViewGone`): deleted, another channel shown, its thread closed,
 * its account signed out. That renders this provider and the viewer, and
 * no row: the rows are the app shell's children, memoised on their own.
 */
export function MessageFilesProvider({
  messagesView,
  children,
}: {
  messagesView: MessagesViewEncoded | undefined;
  children: ReactNode;
}) {
  const { view, act } = useMainProcessView("message files", getMessageFiles, onMessageFilesChanged);
  const [store] = useState(createMessageFilesStore);
  // Before paint, so a file's new state never shows a frame late.
  useLayoutEffect(() => store.setView(view), [store, view]);
  const [large, setLarge] = useState<LargeViewRequest | null>(null);

  const actions = useMemo(
    (): MessageFileActions => ({
      download: (place) => act(() => window.zeke.downloadMessageFile(place).then(tagged)),
      showInFinder: (accountId, fileId) =>
        act(() => window.zeke.showDownloadedFile(accountId, fileId).then(tagged)),
      retry: (accountId, fileId) =>
        act(() => window.zeke.retryMessageFile(accountId, fileId).then(tagged)),
      playFailed: (accountId, fileId) =>
        act(() => window.zeke.mediaPlayFailed(accountId, fileId).then(tagged)),
      downloadSlackFile: (place) => act(() => window.zeke.downloadSlackFile(place).then(tagged)),
      showSlackFileInFinder: (accountId, messageId, position) =>
        act(() => window.zeke.showDownloadedSlackFile(accountId, messageId, position).then(tagged)),
      openLarge: setLarge,
    }),
    [act],
  );
  const close = useCallback(() => setLarge(null), []);

  return (
    <MessageFileActionsContext value={actions}>
      <MessageFilesStoreContext value={store}>
        {children}
        {large === null ? null : (
          // Keyed by the message, so another message's pictures start afresh.
          <ImageViewer
            key={large.messageId}
            request={large}
            gone={isLargeViewGone(messagesView, large.place, large.messageId)}
            onClose={close}
          />
        )}
      </MessageFilesStoreContext>
    </MessageFileActionsContext>
  );
}
