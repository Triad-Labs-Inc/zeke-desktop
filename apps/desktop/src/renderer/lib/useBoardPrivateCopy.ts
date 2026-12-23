import type { Whiteboard } from "@zeke/doc-format/whiteboardEditing";
import { useCallback, useEffect, useState } from "react";
import * as Y from "yjs";
import type { DocumentFrameState } from "../components/document-frame.tsx";
import {
  canTakePrivateCopyOf,
  type LoadCopyCards,
  type PrivateCopyController,
  type PrivateCopySource,
  usePrivateCopy,
} from "./studioPrivateCopy.ts";
import type { OpenBoardCards } from "./useBoardCards.ts";
import { isEnded } from "./docCapabilities.ts";
import { useDocSessionValue } from "./useDocSession.ts";

type ReadBoard = (ydoc: Y.Doc) => Whiteboard;

/** What the confirmation says of the board, and what reads it again when the person confirms. */
interface Asked {
  readonly read: ReadBoard;
  readonly cardCount: number;
  readonly unreadable: number;
}

const cardsOn = ({ items }: Whiteboard) =>
  items.flatMap((item) => (item.type === "card" ? [{ itemId: item.id, target: item.target }] : []));

/**
 * "Take a private copy" of a whiteboard, as a sheet's: for everyone who can
 * open it. What its cards show is no part of the board, so it is loaded for
 * this person when they confirm (`boardFreeze.ts`) and goes to main beside
 * the board. `ask` is `null` while a copy cannot be taken.
 */
export function useBoardPrivateCopy({
  source,
  frame,
  ydoc,
  cards,
}: {
  source: Pick<PrivateCopySource, "accountId" | "workspaceId" | "docId" | "title">;
  frame: DocumentFrameState;
  ydoc: Y.Doc | null;
  cards: OpenBoardCards | null;
}): {
  readonly copy: PrivateCopyController;
  readonly ask: (() => void) | null;
  readonly cardCount: number;
  readonly unreadable: number;
} {
  const state = useDocSessionValue(frame.store, (snapshot) => snapshot.state);
  const [asked, setAsked] = useState<Asked | null>(null);
  const { accountId, workspaceId } = source;
  const loadCards = (): LoadCopyCards | null => {
    if (ydoc === null || asked === null || cards === null) return null;
    const board = asked.read(ydoc);
    const toFreeze = cardsOn(board);
    if (toFreeze.length === 0) return null;
    const boardPictures = new Set(
      board.items.flatMap((item) => (item.type === "picture" ? [item.assetId] : [])),
    ).size;
    const { names, drawSlide } = cards;
    return async (signal, onProgress) => {
      const { freezeBoardCards } = await import("./boardFreeze.ts");
      return freezeBoardCards(toFreeze, {
        zeke: window.zeke,
        accountId,
        workspaceId,
        names,
        drawSlide,
        boardPictures,
        signal,
        onProgress,
      });
    };
  };
  const copy = usePrivateCopy(
    {
      ...source,
      docKind: "whiteboard",
      spaceId: frame.doc?.spaceId ?? null,
      spaceName: frame.space?.name ?? null,
    },
    // Never without its cards: they would all look locked in the copy.
    () => (ydoc === null || asked === null || cards === null ? null : Y.encodeStateAsUpdate(ydoc)),
    undefined,
    loadCards,
  );
  const { ask: confirm, dismiss, status } = copy;
  const ask = useCallback(() => {
    if (ydoc === null) return;
    void import("@zeke/doc-format/whiteboardEditing").then(({ readWhiteboardFromYDoc: read }) => {
      const board = read(ydoc);
      setAsked({ read, cardCount: cardsOn(board).length, unreadable: board.unreadable });
      confirm();
    });
  }, [ydoc, confirm]);
  const hasEnded = isEnded(state);
  // The person lost the board while its cards load: nothing of it is copied any more.
  const isUnsaved = status.step === "loading" || status.step === "incomplete";
  useEffect(() => {
    if (hasEnded && isUnsaved) dismiss();
  }, [hasEnded, isUnsaved, dismiss]);
  const isBusy = status.step === "saving" || status.step === "loading";
  const can = canTakePrivateCopyOf("whiteboard", state, ydoc !== null && cards !== null);
  return {
    copy,
    ask: can && !isBusy ? ask : null,
    cardCount: asked?.cardCount ?? 0,
    unreadable: asked?.unreadable ?? 0,
  };
}
