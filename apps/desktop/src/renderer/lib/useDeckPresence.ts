import type { DocLocalPlace, DocSlidesCursor } from "@zeke/shared/docSyncProtocol";
import { useCallback, useEffect, useRef, useSyncExternalStore } from "react";
import { deckCollaboratorsOf, makeSlidesCursorSender } from "./deckPresence.ts";
import { type DocSessionStore, useDocSessionValue } from "./useDocSession.ts";

/**
 * A Space deck's presence, from its doc session (`useDocSession`): the
 * others' slides, read from the session's one cursor store, and where
 * this window's place goes, at most ten times a second
 * (`makeSlidesCursorSender`). A viewer's place never leaves the window
 * (the session and the room keep it back too); it goes once the role
 * allows it.
 */
export function useSessionDeckPresence(store: DocSessionStore) {
  const collaborators = useSyncExternalStore(store.cursors.subscribe, () =>
    deckCollaboratorsOf(store.cursors.get()),
  );
  const viewer = useDocSessionValue(store, (snapshot) => snapshot.state?.role === "view");
  const viewerNow = useRef(viewer);
  // The window's latest place, sent once a viewer's role allows it.
  const latest = useRef<{ readonly slides: DocSlidesCursor | null } | null>(null);
  // Made at the first place for `store`, and disposed when the store
  // changes or the effect is cleaned up: under StrictMode, a place after
  // cleanup starts a fresh sender, whose first send goes at once.
  const sender = useRef<{
    readonly store: DocSessionStore;
    readonly sender: ReturnType<typeof makeSlidesCursorSender>;
  } | null>(null);
  const send = useCallback(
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
  const onPlace = useCallback(
    (slides: DocSlidesCursor | null) => {
      latest.current = { slides };
      if (!viewerNow.current) {
        send(slides);
      }
    },
    [send],
  );
  useEffect(() => {
    viewerNow.current = viewer;
    if (!viewer && latest.current !== null) {
      send(latest.current.slides);
    }
  }, [viewer, send]);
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
