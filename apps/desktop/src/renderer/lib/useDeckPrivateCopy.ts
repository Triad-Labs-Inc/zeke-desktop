import { useSyncExternalStore } from "react";
import * as Y from "yjs";
import type { SpaceDeck } from "./spaceDeck.ts";
import {
  canTakePrivateCopyOf,
  type PrivateCopyController,
  type PrivateCopySource,
  usePrivateCopy,
} from "./studioPrivateCopy.ts";
import { type DocSessionStore, useDocSessionValue } from "./useDocSession.ts";

const noSubscribe = () => () => undefined;

/**
 * "Take a private copy" of a deck (#452, E30), as a sheet's: for everyone
 * who can open it, from the ⋯ and a viewer's or commenter's header. The
 * window's Yjs copy as it is then goes to main, comment anchors and all
 * (main reads only the deck), which saves it into Studio's library.
 * Nothing is written to the deck or its room. `ask` is `null` while a copy
 * cannot be taken (`canTakePrivateCopyOf`): opening, gone, a newer
 * format, or no slide. `slideCount` is for the confirmation's words.
 */
export function useDeckPrivateCopy(
  store: DocSessionStore,
  source: Omit<PrivateCopySource, "docKind">,
  ydoc: Y.Doc | null,
  spaceDeck: SpaceDeck | null,
): {
  readonly copy: PrivateCopyController;
  readonly ask: (() => void) | null;
  readonly slideCount: number;
} {
  const state = useDocSessionValue(store, (snapshot) => snapshot.state);
  const slideCount = useSyncExternalStore(spaceDeck?.subscribe ?? noSubscribe, () =>
    spaceDeck === null ? 0 : spaceDeck.deck().slides.length,
  );
  const copy = usePrivateCopy({ ...source, docKind: "slides" }, () =>
    ydoc === null ? null : Y.encodeStateAsUpdate(ydoc),
  );
  const can = canTakePrivateCopyOf("slides", state, slideCount > 0);
  return { copy, ask: can && copy.status.step !== "saving" ? copy.ask : null, slideCount };
}
