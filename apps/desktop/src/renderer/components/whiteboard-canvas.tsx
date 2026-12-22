import "@zeke/board-editor/styles.css";
import {
  BoardEditor,
  type BoardEditorHandle,
  type BoardPictureHost,
  type BoardStatus,
} from "@zeke/board-editor";
import type { DocBoardCursor } from "@zeke/shared/docSyncProtocol";
import { memo, type RefObject, useCallback, useEffect, useRef, useSyncExternalStore } from "react";
import type * as Y from "yjs";
import { boardPeopleOf } from "../lib/boardPresence.ts";
import { useBoardEditMenu } from "../lib/useBoardEditMenu.ts";
import { useDarkAppearance } from "../lib/useDarkAppearance.ts";
import type { DocSessionStore } from "../lib/useDocSession.ts";

/**
 * An open whiteboard's canvas and tools (`@zeke/board-editor`) over the
 * window's Yjs copy, with the others on it and the window's theme. Only
 * `lib/boardCanvas.ts` imports this file, and only when a board opens.
 *
 * The others' cursors come many times a second: they render this and
 * nothing around it.
 */
export const WhiteboardCanvas = memo(function WhiteboardCanvas({
  store,
  ydoc,
  docId,
  canEdit,
  pictures,
  board,
  onStatus,
}: {
  store: DocSessionStore;
  ydoc: Y.Doc;
  docId: string;
  canEdit: boolean;
  pictures: BoardPictureHost;
  board: RefObject<BoardEditorHandle | null>;
  onStatus: (status: BoardStatus) => void;
}) {
  const people = useSyncExternalStore(store.cursors.subscribe, () =>
    boardPeopleOf(store.cursors.get()),
  );
  const onCursor = useCallback(
    (cursor: DocBoardCursor | null) =>
      store.sendPlace(cursor === null ? null : { kind: "board", board: cursor }),
    [store],
  );
  const isDark = useDarkAppearance();
  const area = useRef<HTMLDivElement>(null);
  useBoardEditMenu(area, board);
  useEffect(() => {
    // The row or menu that opened the board is gone: its keys work at once.
    if (document.activeElement === null || document.activeElement === document.body) {
      board.current?.focus();
    }
  }, [board]);
  return (
    <div ref={area} className="min-h-0 flex-1">
      <BoardEditor
        ref={board}
        ydoc={ydoc}
        boardId={docId}
        canEdit={canEdit}
        theme={isDark ? "dark" : "light"}
        people={people}
        onCursor={onCursor}
        pictures={pictures}
        onStatus={onStatus}
      />
    </div>
  );
});
