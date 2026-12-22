import type { DocBoardCursor } from "@zeke/shared/docSyncProtocol";
import type { WhiteboardLook } from "@zeke/shared/whiteboard";
import {
  type Ref,
  useCallback,
  useEffect,
  useId,
  useImperativeHandle,
  useLayoutEffect,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import type * as Y from "yjs";
import { type BoardController, boardNotices, type BoardSnapshot } from "./boardController.ts";
import { BoardStage } from "./boardStage.ts";
import type { BoardPart, BoardPictureOptions } from "./boardPicture.ts";
import type { BoardThemeName } from "./boardTheme.ts";
import { CardOpenBar } from "./CardControls.tsx";
import type { BoardCardHost } from "./cards.ts";
import type { BoardFullness } from "./fullness.ts";
import { CloseIcon } from "./icons.tsx";
import { ItemList } from "./ItemList.tsx";
import { isOwnKey } from "./keyboard.ts";
import type { BoardPictureHost } from "./pictures.ts";
import type { BoardPerson } from "./remotePeople.ts";
import { placeSelectionBar, SelectionBar } from "./SelectionBar.tsx";
import { Toolbar } from "./Toolbar.tsx";
import { toolKeys } from "./tools.ts";
import { ZoomControls } from "./ZoomControls.tsx";

/** What the host shows around the board. Reported when any of it changes. */
export interface BoardStatus {
  readonly look: WhiteboardLook;
  /** Whether this person may change the look, and anything else. */
  readonly canEdit: boolean;
  /** In whole percent. */
  readonly zoom: number;
  readonly itemCount: number;
  readonly fullness: BoardFullness;
  /** The board is from a newer app, and read-only here. */
  readonly isNewerFormat: boolean;
  readonly canUndo: boolean;
  readonly canRedo: boolean;
}

/** What the host can ask of the board. */
export interface BoardEditorHandle {
  /** Brings a person's place to the middle; `false` when they are nowhere on the board. */
  readonly showPerson: (personId: string) => boolean;
  readonly showEverything: () => void;
  readonly setLook: (look: WhiteboardLook) => void;
  readonly undo: () => void;
  readonly redo: () => void;
  readonly selectAll: () => void;
  readonly deleteSelected: () => void;
  readonly focus: () => void;
  /** What an export of the whole board or the selection would draw; `null` for nothing. */
  readonly partToExport: (which: "whole" | "selection") => BoardPart | null;
  /** Draws a part as a PNG, its cards as they are known now. */
  readonly drawPicture: (part: BoardPart, options: BoardPictureOptions) => Promise<Blob>;
}

export interface BoardEditorProps {
  /** The board's document. The host keeps it in step with everyone's. */
  readonly ydoc: Y.Doc;
  /** The document's id, so a picture is only pasted where it is stored. */
  readonly boardId?: string;
  readonly canEdit: boolean;
  readonly theme: BoardThemeName;
  /** The others on the board, this window not among them. */
  readonly people: ReadonlyArray<BoardPerson>;
  /** This window's place, at most about twelve times a second; `null` once it is gone. */
  readonly onCursor: (cursor: DocBoardCursor | null) => void;
  /** Without it no picture can be added, and those there show as placeholders. */
  readonly pictures?: BoardPictureHost;
  /** What cards show this person. Without it none can be added, and those there wait. */
  readonly cards?: BoardCardHost;
  readonly onStatus?: (status: BoardStatus) => void;
  readonly ref?: Ref<BoardEditorHandle>;
}

const keys = new WeakMap<Y.Doc, number>();
let lastKey = 0;
const keyOf = (ydoc: Y.Doc): number => {
  let key = keys.get(ydoc);
  if (key === undefined) {
    lastKey += 1;
    key = lastKey;
    keys.set(ydoc, key);
  }
  return key;
};

/**
 * A whiteboard: its canvas and tools. It reads and writes `ydoc` alone;
 * syncing, who is here, the header and where pictures are kept are the
 * host's. Fills its parent, which needs a size.
 */
export function BoardEditor(props: BoardEditorProps) {
  // Another document is another board: its undo, view and selection start anew.
  return <Board key={keyOf(props.ydoc)} {...props} />;
}

const noSubscription = () => () => undefined;

const statusOf = (snapshot: BoardSnapshot): BoardStatus => ({
  look: snapshot.look,
  canEdit: snapshot.canEdit,
  zoom: snapshot.zoom,
  itemCount: snapshot.itemCount,
  fullness: snapshot.fullness,
  isNewerFormat: snapshot.isNewerFormat,
  canUndo: snapshot.canUndo,
  canRedo: snapshot.canRedo,
});

const sameStatus = (a: BoardStatus, b: BoardStatus) =>
  a.look === b.look &&
  a.canEdit === b.canEdit &&
  a.zoom === b.zoom &&
  a.itemCount === b.itemCount &&
  a.fullness === b.fullness &&
  a.isNewerFormat === b.isNewerFormat &&
  a.canUndo === b.canUndo &&
  a.canRedo === b.canRedo;

/** The stage of one mounted board. It needs the page's elements, so it is made after the first render. */
class StageHolder {
  #stage: BoardStage | null = null;
  #listener: (() => void) | null = null;

  readonly get = (): BoardStage | null => this.#stage;

  readonly subscribe = (listener: () => void): (() => void) => {
    this.#listener = listener;
    return () => {
      this.#listener = null;
    };
  };

  set(stage: BoardStage | null): void {
    this.#stage = stage;
    this.#listener?.();
  }
}

function Board({
  ydoc,
  boardId,
  canEdit,
  theme,
  people,
  onCursor,
  pictures,
  cards,
  onStatus,
  ref,
}: BoardEditorProps) {
  const root = useRef<HTMLDivElement>(null);
  const surface = useRef<HTMLDivElement>(null);
  const scene = useRef<HTMLCanvasElement>(null);
  const over = useRef<HTMLCanvasElement>(null);
  const field = useRef<HTMLTextAreaElement>(null);
  const bar = useRef<HTMLDivElement>(null);
  const picker = useRef<HTMLInputElement>(null);
  const helpId = useId();
  const [holder] = useState(() => new StageHolder());
  const stage = useSyncExternalStore(holder.subscribe, holder.get);

  const sendCursor = useRef(onCursor);
  const allowed = useRef(canEdit);
  useLayoutEffect(() => {
    sendCursor.current = onCursor;
    allowed.current = canEdit;
  });

  useLayoutEffect(() => {
    const elements = {
      root: root.current!,
      surface: surface.current!,
      scene: scene.current!,
      over: over.current!,
      field: field.current!,
    };
    const made = new BoardStage({
      elements,
      ydoc,
      boardId,
      canEdit: allowed.current,
      onCursor: (cursor) => sendCursor.current(cursor),
      onDrawn: () => {
        if (bar.current !== null) placeSelectionBar(bar.current, made.controller);
      },
    });
    holder.set(made);
    return () => {
      holder.set(null);
      made.destroy();
    };
  }, [holder, ydoc, boardId]);

  useLayoutEffect(() => stage?.controller.setCanEdit(canEdit), [stage, canEdit]);
  useLayoutEffect(() => stage?.controller.setTheme(theme), [stage, theme]);
  useLayoutEffect(() => stage?.controller.setPeople(people), [stage, people]);
  useLayoutEffect(() => stage?.setPictures(pictures ?? null), [stage, pictures]);
  useLayoutEffect(() => stage?.setCards(cards ?? null), [stage, cards]);

  const controller = stage?.controller ?? null;
  const readSnapshot = useCallback(() => controller?.snapshot() ?? null, [controller]);
  const snapshot = useSyncExternalStore(controller?.subscribe ?? noSubscription, readSnapshot);

  const told = useRef<BoardStatus | null>(null);
  useEffect(() => {
    if (snapshot === null || onStatus === undefined) return;
    const status = statusOf(snapshot);
    if (told.current !== null && sameStatus(told.current, status)) return;
    told.current = status;
    onStatus(status);
  }, [snapshot, onStatus]);

  useImperativeHandle(ref, (): BoardEditorHandle => {
    // Looked up at each call, so a handle the host kept goes on working.
    const board = () => holder.get()?.controller;
    return {
      showPerson: (id) => board()?.showPerson(id) ?? false,
      showEverything: () => board()?.showEverything(),
      setLook: (look) => board()?.setLook(look),
      undo: () => board()?.undo(),
      redo: () => board()?.redo(),
      selectAll: () => board()?.selectAll(),
      deleteSelected: () => board()?.deleteSelected(),
      focus: () => holder.get()?.focus(),
      partToExport: (which) => holder.get()?.partToExport(which) ?? null,
      drawPicture: (part, options) =>
        holder.get()?.drawPicture(part, options) ?? Promise.reject(new Error("The board closed.")),
    };
  }, [holder]);

  const focusBoard = () => stage?.focus();
  const pickPicture = () => picker.current?.click();
  const takesPictures = pictures !== undefined;

  return (
    <div
      ref={root}
      className="zeke-board"
      data-theme={theme}
      onKeyDown={(event) => {
        const isPictureKey =
          event.key.toUpperCase() === toolKeys.picture &&
          !event.metaKey &&
          !event.ctrlKey &&
          !event.altKey;
        if (!isPictureKey || isOwnKey(event.target, event.key)) return;
        if (takesPictures && snapshot?.canEdit === true) pickPicture();
      }}
    >
      <div
        ref={surface}
        className="zeke-board-surface"
        role="application"
        aria-label="Whiteboard"
        aria-describedby={helpId}
        tabIndex={0}
      >
        <canvas ref={scene} aria-hidden="true" />
        <canvas ref={over} aria-hidden="true" />
        <textarea
          ref={field}
          className="zeke-board-field"
          aria-label="Text"
          spellCheck={false}
          autoComplete="off"
          hidden
        />
      </div>
      <p id={helpId} className="zeke-board-hidden">
        {snapshot?.canEdit === true
          ? "Press a tool's key, then Enter, to add an item. Press Tab for the list of items. Arrow keys move what is selected. Enter opens a card."
          : "Press Tab for the list of items. Arrow keys move around the board. Enter opens a card."}
      </p>
      {controller !== null && snapshot !== null && (
        <>
          <ItemList controller={controller} snapshot={snapshot} />
          {snapshot.canEdit && snapshot.selection !== null && !snapshot.isGesturing && (
            <SelectionBar
              ref={bar}
              controller={controller}
              snapshot={snapshot}
              theme={theme}
              onUsed={() => {
                if (controller.editing === null) focusBoard();
              }}
            />
          )}
          {!snapshot.canEdit && snapshot.card?.status === "ready" && (
            <CardOpenBar ref={bar} controller={controller} card={snapshot.card.item} />
          )}
          {snapshot.canEdit && (
            <Toolbar
              controller={controller}
              snapshot={snapshot}
              theme={theme}
              onUsed={focusBoard}
              onAddPicture={takesPictures ? pickPicture : undefined}
              cards={cards}
            />
          )}
          <ZoomControls controller={controller} zoom={snapshot.zoom} onUsed={focusBoard} />
          <Notice controller={controller} snapshot={snapshot} />
          <div className="zeke-board-hidden" aria-live="polite">
            {snapshot.announcement}
          </div>
        </>
      )}
      <input
        ref={picker}
        type="file"
        accept="image/png,image/jpeg,image/gif,image/webp"
        multiple
        hidden
        aria-label="Picture"
        onChange={(event) => {
          const files = [...(event.target.files ?? [])];
          event.target.value = "";
          void stage?.addPictures(files);
          focusBoard();
        }}
      />
    </div>
  );
}

function Notice({
  controller,
  snapshot,
}: {
  readonly controller: BoardController;
  readonly snapshot: BoardSnapshot;
}) {
  const message = snapshot.isNewerFormat ? boardNotices.readOnlyFormat : snapshot.notice;
  return (
    <div className="zeke-board-notice-place" role="status">
      {message !== null && (
        <p className="zeke-board-notice">
          {message}
          {!snapshot.isNewerFormat && (
            <button type="button" aria-label="Dismiss" onClick={() => controller.dismissNotice()}>
              <CloseIcon />
            </button>
          )}
        </p>
      )}
    </div>
  );
}
