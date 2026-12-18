import type { DocLocalPlace, DocSlidesCursor } from "@zeke/shared/docSyncProtocol";
import { useCallback, useEffect, useRef, useSyncExternalStore } from "react";
import { deckCollaboratorsOf, makeSlidesCursorSender } from "./deckPresence.ts";
import type { DocSessionStore } from "./useDocSession.ts";

/**
 * A Space deck's presence, from its doc session (`useDocSession`): the
 * others' slides, read from the session's one cursor store, and where
 * this window's place goes, at most ten times a second
 * (`makeSlidesCursorSender`). The session, not the window, keeps a
 * viewer's place (or a caret where they may not type) from the others,
 * and sends its latest place again when a new connection lets it show.
 */
export function useSessionDeckPresence(store: DocSessionStore) {
  const collaborators = useSyncExternalStore(store.cursors.subscribe, () =>
    deckCollaboratorsOf(store.cursors.get()),
  );
  // Made at the first place for `store`, and disposed when the store
  // changes or the effect is cleaned up: under StrictMode, a place after
  // cleanup starts a fresh sender, whose first send goes at once.
  const sender = useRef<{
    readonly store: DocSessionStore;
    readonly sender: ReturnType<typeof makeSlidesCursorSender>;
  } | null>(null);
  const onPlace = useCallback(
    (slides: DocSlidesCursor | null) => {
      if (sender.current?.store !== store) {
        sender.current?.sender.dispose();
        sender.current = {
          store,
          sender: makeSlidesCursorSender((each) =>
            store.sendPlace(
              each === null ? null : ({ kind: "slides", slides: each } satisfies DocLocalPlace),
            ),
          ),
        };
      }
      sender.current.sender.place(slides);
    },
    [store],
  );
  useEffect(
    () => () => {
      const current = sender.current?.sender;
      sender.current = null;
      current?.place(null);
      current?.dispose();
    },
    [],
  );
  return { collaborators, onPlace };
}
