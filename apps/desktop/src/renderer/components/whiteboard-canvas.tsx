import "@zeke/board-editor/styles.css";
import {
  type BoardAsk,
  type BoardChangedItem,
  BoardEditor,
  type BoardCardHost,
  type BoardCardSource,
  type BoardComments,
  type BoardEditorHandle,
  type BoardPerson,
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
  changedItems,
  coveredTop,
  pictures,
  cards,
  comments,
  board,
  onStatus,
}: {
  store: DocSessionStore;
  ydoc: Y.Doc;
  docId: string;
  canEdit: boolean;
  /** What an agent changed, while the person looks at it. */
  changedItems: ReadonlyArray<BoardChangedItem>;
  /** The height of what lies over the top of the board. */
  coveredTop: number;
  pictures: BoardPictureHost;
  cards: BoardCardHost;
  comments: BoardComments | undefined;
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
    <div ref={area} data-mention-bounds="" className="min-h-0 flex-1">
      <BoardEditor
        ref={board}
        ydoc={ydoc}
        boardId={docId}
        canEdit={canEdit}
        theme={isDark ? "dark" : "light"}
        people={people}
        changedItems={changedItems}
        coveredTop={coveredTop}
        onCursor={onCursor}
        pictures={pictures}
        cards={cards}
        {...(comments === undefined ? {} : { comments })}
        onStatus={onStatus}
      />
    </div>
  );
});

const nobody: ReadonlyArray<never> = [];
const noCursor = () => undefined;

/** A private whiteboard in Studio: only the person's agents are ever on it too, and its cards only show what was copied. */
export function PrivateWhiteboardCanvas({
  ydoc,
  fileId,
  canEdit,
  pictures,
  cards,
  people,
  ask,
  board,
  onStatus,
}: {
  ydoc: Y.Doc;
  fileId: string;
  canEdit: boolean;
  pictures: BoardPictureHost;
  cards: BoardCardSource;
  /** The agents at work on it. */
  people: ReadonlyArray<BoardPerson>;
  /** Asks one for work; absent where nothing can be asked. */
  ask: BoardAsk | undefined;
  board: RefObject<BoardEditorHandle | null>;
  onStatus: (status: BoardStatus) => void;
}) {
  const isDark = useDarkAppearance();
  const area = useRef<HTMLDivElement>(null);
  useBoardEditMenu(area, board);
  return (
    <div ref={area} className="min-h-0 flex-1">
      <BoardEditor
        ref={board}
        ydoc={ydoc}
        boardId={fileId}
        canEdit={canEdit}
        theme={isDark ? "dark" : "light"}
        people={people}
        onCursor={noCursor}
        pictures={pictures}
        cards={cards}
        {...(ask === undefined ? {} : { ask })}
        onStatus={onStatus}
      />
    </div>
  );
}

/**
 * An older version of a board, read-only and in its own look, over the
 * version's own `Y.Doc`. Its cards show what they show this person now: a
 * version holds only where they point.
 */
export function WhiteboardVersionCanvas({
  ydoc,
  docId,
  pictures,
  cards,
}: {
  ydoc: Y.Doc;
  /** The open board: the version's pictures are its. */
  docId: string;
  pictures: BoardPictureHost;
  cards: BoardCardHost;
}) {
  const isDark = useDarkAppearance();
  return (
    <div className="min-h-0 flex-1">
      <BoardEditor
        ydoc={ydoc}
        boardId={docId}
        canEdit={false}
        theme={isDark ? "dark" : "light"}
        people={nobody}
        onCursor={noCursor}
        pictures={pictures}
        cards={cards}
      />
    </div>
  );
}
