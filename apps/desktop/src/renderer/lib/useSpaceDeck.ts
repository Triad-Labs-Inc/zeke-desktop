import type { DocImagePlace } from "@zeke/shared/docImageRules";
import { useLayoutEffect, useState } from "react";
import type * as Y from "yjs";
import { makeSpaceDeck, type SpaceDeck } from "./spaceDeck.ts";
import {
  makeSpaceSlidesSession,
  type SpaceDeckImageUpload,
  type SpaceSlidesSession,
} from "./spaceSlidesSession.ts";

/**
 * The deck of the window's copy `ydoc` (`spaceDeck.ts`), made and
 * destroyed by a layout effect, as `useSpaceWorkbook` makes a workbook:
 * its listeners and undo live exactly as long as the page is mounted.
 * `null` until the effect has run, and while there is no copy.
 */
export function useSpaceDeck(ydoc: Y.Doc | null): SpaceDeck | null {
  const [made, setMade] = useState<{ readonly ydoc: Y.Doc; readonly deck: SpaceDeck } | null>(null);
  useLayoutEffect(() => {
    if (ydoc === null) {
      return undefined;
    }
    const deck = makeSpaceDeck(ydoc);
    // oxlint-disable-next-line react/set-state-in-effect -- the deck holds listeners on `ydoc`: made here, destroyed by this layout effect's cleanup
    setMade({ ydoc, deck });
    return () => {
      deck.destroy();
      setMade((current) => (current?.deck === deck ? null : current));
    };
  }, [ydoc]);
  return ydoc !== null && made?.ydoc === ydoc ? made.deck : null;
}

/** Uploads a picture's bytes as one of the doc's images, through main (`uploadDocImage`). */
export const uploadSpaceDeckImage =
  (doc: Omit<DocImagePlace, "imageId">) =>
  async (bytes: Uint8Array): Promise<SpaceDeckImageUpload> => {
    const answer = await window.zeke.uploadDocImage({ ...doc, bytes });
    if (answer.status === "error") return { ok: false, message: answer.message };
    const { image } = answer.value;
    return {
      ok: true,
      imageId: image.id,
      contentType: image.contentType,
      width: image.width,
      height: image.height,
    };
  };

/**
 * The Slides editor's session over `deck` (`spaceSlidesSession.ts`), made
 * and destroyed with it; `canEdit` (the doc session's) reaches it as it
 * changes, and `canEditNow` reads it at each edit. `null` while there is
 * no deck.
 */
export function useSpaceSlidesSession(
  deck: SpaceDeck | null,
  doc: Omit<DocImagePlace, "imageId">,
  canEdit: boolean,
  canEditNow: () => boolean,
): SpaceSlidesSession | null {
  const { accountId, workspaceId, docId } = doc;
  const [made, setMade] = useState<{
    readonly deck: SpaceDeck;
    readonly session: SpaceSlidesSession;
  } | null>(null);
  useLayoutEffect(() => {
    if (deck === null) {
      return undefined;
    }
    const session = makeSpaceSlidesSession({
      deck,
      canEdit: false,
      canEditNow,
      uploadImage: uploadSpaceDeckImage({ accountId, workspaceId, docId }),
    });
    // oxlint-disable-next-line react/set-state-in-effect -- the session listens to `deck`: made here, destroyed by this layout effect's cleanup
    setMade({ deck, session });
    return () => {
      session.destroy();
      setMade((current) => (current?.session === session ? null : current));
    };
  }, [deck, accountId, workspaceId, docId, canEditNow]);
  const session = deck !== null && made?.deck === deck ? made.session : null;
  // Before the first paint, so the editor never shows a moment read-only.
  useLayoutEffect(() => {
    session?.setCanEdit(canEdit);
  }, [session, canEdit]);
  return session;
}
