import type { DocBoardCursor } from "@zeke/shared/docSyncProtocol";
import type { WhiteboardCardTarget, WhiteboardLook } from "@zeke/shared/whiteboard";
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
import { askKey, type BoardAsk, selectedOf } from "./ask.ts";
import {
  type BoardChangedItem,
  type BoardController,
  boardNotices,
  type BoardSnapshot,
} from "./boardController.ts";
import { BoardStage } from "./boardStage.ts";
import type { BoardPart, BoardPictureOptions } from "./boardPicture.ts";
import type { BoardThemeName } from "./boardTheme.ts";
import { type BoardCardHost, cardHostOf, type BoardCardSource } from "./cards.ts";
import { CommentPins, NewCommentPin, placeComments } from "./CommentPins.tsx";
import { type BoardComments, type BoardNewComment, commentLabel } from "./comments.ts";
import type { BoardFullness } from "./fullness.ts";
import type { Bounds } from "./geometry.ts";
import { type BoardPhone, PhoneTools, phoneRoomOf } from "./PhoneTools.tsx";
import type { BoardView } from "./view.ts";
import { CloseIcon } from "./icons.tsx";
import { ItemList } from "./ItemList.tsx";
import { isOwnKey } from "./keyboard.ts";
import type { BoardPictureHost, BoardUploadedPicture } from "./pictures.ts";
import type { BoardPerson } from "./remotePeople.ts";
import { placeSelectionBar, ReadOnlySelectionBar, SelectionBar } from "./SelectionBar.tsx";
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
  /** Brings all of these items into view; `false` when none is on the board. */
  readonly showItems: (ids: ReadonlyArray<string>) => boolean;
  readonly setLook: (look: WhiteboardLook) => void;
  readonly undo: () => void;
  readonly redo: () => void;
  readonly selectAll: () => void;
  readonly deleteSelected: () => void;
  readonly focus: () => void;
  /** Closes the text field, keeping what is typed. */
  readonly finishTyping: () => void;
  /** Ends a press or a touch whose release will not be heard: a stroke is kept, a drag given up. */
  readonly interrupt: () => void;
  /**
   * Ends all the person is in the middle of, as `finishTyping` and `interrupt` do, so that every
   * edit is in the document when this returns: something is about to go by what they wrote.
   */
  readonly settle: () => void;
  /** Starts a comment on what is selected, or in the middle of what shows. */
  readonly startComment: () => void;
  /** Brings a comment's pin into view; `false` when it stands nowhere. */
  readonly showComment: (id: string) => boolean;
  /** What a comment at `place` is on, in words for this person. */
  readonly commentLabel: (place: BoardNewComment["place"]) => string;
  /** Puts a picture the host stored, or a card, in the middle of what shows: one step to undo. */
  readonly addPicture: (picture: BoardUploadedPicture) => void;
  readonly addCard: (target: WhiteboardCardTarget) => void;
  /** What an export of the whole board or the selection would draw; `null` for nothing. */
  readonly partToExport: (which: "whole" | "selection") => BoardPart | null;
  /** Where what is selected shows, from the board's top left corner; `null` for nothing selected. */
  readonly selectedPlace: () => Bounds | null;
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
  /** Outlined for as long as they are given: what an agent changed. */
  readonly changedItems?: ReadonlyArray<BoardChangedItem> | undefined;
  /** How much of the top the host lays something over, in pixels: nothing brought into view goes there. */
  readonly coveredTop?: number;
  /** This window's place, at most about twelve times a second; `null` once it is gone. */
  readonly onCursor: (cursor: DocBoardCursor | null) => void;
  /** Without it those there show as placeholders, and none can be added. */
  readonly pictures?: BoardPictureHost;
  /** What cards show this person: only a host's can be added and opened. Without it those there wait. */
  readonly cards?: BoardCardSource | BoardCardHost;
  /** Only for who may comment: without it nothing of the comments is read or shown. */
  readonly comments?: BoardComments;
  /** Only where agents may work on the board: without it nothing here asks one. */
  readonly ask?: BoardAsk;
  readonly onStatus?: (status: BoardStatus) => void;
  /** On a phone: its tools lie at the bottom, sized for fingers, and typing brings the item into view. */
  readonly phone?: BoardPhone;
  /** Where the board opens, read once; it shows everything otherwise. */
  readonly openAt?: BoardView | undefined;
  /** Where the person left the view, a moment after it came to rest. */
  readonly onView?: (view: BoardView) => void;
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

/** How long the view stands still before the host hears of it. */
const viewRestMs = 250;

const noChanges: ReadonlyArray<BoardChangedItem> = [];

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
  changedItems = noChanges,
  coveredTop = 0,
  onCursor,
  pictures,
  cards,
  comments,
  ask,
  onStatus,
  phone,
  openAt,
  onView,
  ref,
}: BoardEditorProps) {
  const root = useRef<HTMLDivElement>(null);
  const surface = useRef<HTMLDivElement>(null);
  const scene = useRef<HTMLCanvasElement>(null);
  const over = useRef<HTMLCanvasElement>(null);
  const field = useRef<HTMLTextAreaElement>(null);
  const bar = useRef<HTMLDivElement>(null);
  const picker = useRef<HTMLInputElement>(null);
  const pinLayer = useRef<HTMLDivElement>(null);
  const newPin = useRef<HTMLDivElement>(null);
  const newBox = useRef<HTMLDivElement>(null);
  const helpId = useId();
  const [holder] = useState(() => new StageHolder());
  const stage = useSyncExternalStore(holder.subscribe, holder.get);

  const sendCursor = useRef(onCursor);
  const allowed = useRef(canEdit);
  const heldComments = useRef(comments);
  /** What had the focus when the person started a comment. */
  const focusBefore = useRef<HTMLElement | null>(null);
  const firstView = useRef(openAt);
  const tellView = useRef(onView);
  useLayoutEffect(() => {
    tellView.current = onView;
    heldComments.current = comments;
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
    let told: BoardView | undefined = firstView.current;
    let resting: ReturnType<typeof setTimeout> | undefined;
    const tellRest = () => {
      if (tellView.current === undefined) return;
      const { x, y, zoom } = made.controller.restingView;
      if (told?.x === x && told.y === y && told.zoom === zoom) return;
      told = { x, y, zoom };
      clearTimeout(resting);
      resting = setTimeout(() => tellView.current?.({ x, y, zoom }), viewRestMs);
    };
    const made = new BoardStage({
      elements,
      ydoc,
      boardId,
      canEdit: allowed.current,
      onCursor: (cursor) => sendCursor.current(cursor),
      onComment: (comment) => {
        const focused = document.activeElement;
        focusBefore.current =
          focused instanceof HTMLElement && focused.closest(".zeke-board-comment") === null
            ? focused
            : focusBefore.current;
        heldComments.current?.onStart(comment);
      },
      onDrawn: () => {
        // The first drawing is made while the stage is, before anything lies over the board.
        const drawn = holder.get()?.controller;
        if (drawn === undefined) return;
        tellRest();
        if (bar.current !== null) placeSelectionBar(bar.current, drawn);
        const held = heldComments.current;
        if (held === undefined) return;
        const lying = { pins: pinLayer.current, newPin: newPin.current, box: newBox.current };
        placeComments(drawn, lying, held.draft?.place ?? null);
      },
    });
    if (firstView.current !== undefined) made.controller.setView(firstView.current);
    holder.set(made);
    return () => {
      clearTimeout(resting);
      holder.set(null);
      made.destroy();
    };
  }, [holder, ydoc, boardId]);

  useLayoutEffect(() => stage?.controller.setCanEdit(canEdit), [stage, canEdit]);
  useLayoutEffect(() => stage?.controller.setTheme(theme), [stage, theme]);
  useLayoutEffect(() => stage?.controller.setPeople(people), [stage, people]);
  useLayoutEffect(() => stage?.controller.setChangedItems(changedItems), [stage, changedItems]);
  useLayoutEffect(() => stage?.controller.setCoveredTop(coveredTop), [stage, coveredTop]);
  const isPhone = phone !== undefined;
  const bottomInset = phone?.insets.bottom ?? 0;
  useLayoutEffect(() => {
    stage?.controller.setPhone(isPhone ? phoneRoomOf(bottomInset) : null);
  }, [stage, isPhone, bottomInset]);
  const canComment = comments !== undefined;
  useLayoutEffect(() => stage?.controller.setCanComment(canComment), [stage, canComment]);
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

  const onSelect = ask?.onSelect;
  const toldSelected = useRef<string | null>(null);
  const selectedIds = snapshot?.selected;
  const boardVersion = snapshot?.version;
  useEffect(() => {
    if (controller === null || onSelect === undefined || boardVersion === undefined) return;
    const now = selectedOf(controller.model, selectedIds ?? new Set());
    // The board changes far more often than what is selected.
    const key = JSON.stringify(now);
    if (toldSelected.current === key) return;
    toldSelected.current = key;
    onSelect(now);
  }, [controller, onSelect, selectedIds, boardVersion]);

  const places = snapshot?.commentPlaces ?? null;
  const onPlaces = comments?.onPlaces;
  useEffect(() => {
    if (places !== null) onPlaces?.(places);
  }, [places, onPlaces]);
  const draft = comments?.draft ?? null;
  useLayoutEffect(() => {
    if (controller === null || comments === undefined) return;
    const lying = { pins: pinLayer.current, newPin: newPin.current, box: newBox.current };
    placeComments(controller, lying, comments.draft?.place ?? null);
  }, [controller, comments]);
  const isWriting = draft !== null;
  useLayoutEffect(() => {
    if (!isWriting) return undefined;
    const canvas = surface.current;
    return () => {
      const box = document.activeElement?.closest(".zeke-board-comment");
      const isLost = document.activeElement === document.body || box != null;
      if (!isLost) return;
      const before = focusBefore.current;
      if (before?.isConnected === true) before.focus({ preventScroll: true });
      else canvas?.focus({ preventScroll: true });
    };
  }, [isWriting]);

  useImperativeHandle(ref, (): BoardEditorHandle => {
    // Looked up at each call, so a handle the host kept goes on working.
    const board = () => holder.get()?.controller;
    return {
      showPerson: (id) => board()?.showPerson(id) ?? false,
      showEverything: () => board()?.showEverything(),
      showItems: (ids) => board()?.showItems(ids) ?? false,
      setLook: (look) => board()?.setLook(look),
      undo: () => board()?.undo(),
      redo: () => board()?.redo(),
      selectAll: () => board()?.selectAll(),
      deleteSelected: () => board()?.deleteSelected(),
      focus: () => holder.get()?.focus(),
      finishTyping: () => holder.get()?.finishTyping(),
      interrupt: () => holder.get()?.interrupt(),
      settle: () => holder.get()?.settle(),
      startComment: () => board()?.startComment(),
      commentLabel: (place) => {
        const held = board();
        return held === undefined ? "" : commentLabel(held.model, place, held.cardOf);
      },
      addPicture: (picture) => board()?.addPicture(picture),
      addCard: (target) => board()?.addCard(target),
      showComment: (id) => holder.get()?.showComment(id) ?? false,
      selectedPlace: () => {
        const held = board();
        const bounds = held?.model.boundsOf(held.selected) ?? null;
        if (held === undefined || bounds === null) return null;
        const { x, y, zoom } = held.view;
        return {
          left: (bounds.left - x) * zoom,
          top: (bounds.top - y) * zoom,
          right: (bounds.right - x) * zoom,
          bottom: (bounds.bottom - y) * zoom,
        };
      },
      partToExport: (which) => holder.get()?.partToExport(which) ?? null,
      drawPicture: (part, options) =>
        holder.get()?.drawPicture(part, options) ?? Promise.reject(new Error("The board closed.")),
    };
  }, [holder]);

  const focusBoard = () => stage?.focus();
  const leavePins = useCallback(() => holder.get()?.focus(), [holder]);
  const pickPicture = () => picker.current?.click();
  const takesPictures = pictures?.upload !== undefined;
  const cardHelp = cardHostOf(cards) === null ? "" : " Enter opens a card.";

  return (
    <div
      ref={root}
      className="zeke-board"
      data-theme={theme}
      data-phone={isPhone ? "" : undefined}
      onKeyDown={(event) => {
        if (event.metaKey || event.ctrlKey || event.altKey) return;
        const key = event.key.toUpperCase();
        if (snapshot?.canEdit !== true || isOwnKey(event.target, event.key)) return;
        if (key === toolKeys.picture && takesPictures) pickPicture();
        if (key === askKey && ask !== undefined && !event.repeat) {
          event.preventDefault();
          ask.onToggle();
        }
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
          // A phone's keyboard corrects what is typed only where the page checks its spelling.
          spellCheck={isPhone}
          autoComplete="off"
          hidden
        />
      </div>
      <p id={helpId} className="zeke-board-hidden">
        {isPhone
          ? "Go to the list of items to hear what is on the board."
          : snapshot?.canEdit === true
            ? `Press a tool's key, then Enter, to add an item. Press Tab for the list of items. Arrow keys move what is selected.${cardHelp}`
            : `Press Tab for the list of items. Arrow keys move around the board.${cardHelp}`}
      </p>
      {controller !== null && snapshot !== null && (
        <>
          <ItemList controller={controller} snapshot={snapshot} takesTaps={isPhone} />
          {comments !== undefined && places !== null && (
            <CommentPins
              ref={pinLayer}
              controller={controller}
              pins={comments.pins}
              places={places}
              openId={comments.openId}
              onOpen={comments.onOpen}
              onLeave={leavePins}
            />
          )}
          {phone !== undefined && (
            <PhoneTools
              controller={controller}
              snapshot={snapshot}
              theme={theme}
              phone={phone}
              onDone={() => stage?.finishTyping()}
              takesPicture={() => stage?.takesPicture() === true}
            />
          )}
          {!isPhone &&
            snapshot.canEdit &&
            snapshot.selection !== null &&
            !snapshot.isGesturing &&
            ask?.isOpen !== true && (
              <SelectionBar
                ref={bar}
                controller={controller}
                snapshot={snapshot}
                theme={theme}
                commentKeys={comments?.keys}
                ask={ask}
                onUsed={() => {
                  if (controller.editing === null) focusBoard();
                }}
              />
            )}
          {!isPhone && !snapshot.canEdit && !snapshot.isGesturing && (
            <ReadOnlySelectionBar
              ref={bar}
              controller={controller}
              snapshot={snapshot}
              commentKeys={comments?.keys}
            />
          )}
          {!isPhone && (snapshot.canEdit || snapshot.canComment) && (
            <Toolbar
              controller={controller}
              snapshot={snapshot}
              theme={theme}
              onUsed={focusBoard}
              onAddPicture={takesPictures ? pickPicture : undefined}
              cards={cardHostOf(cards) ?? undefined}
              ask={ask}
              isCommenting={isWriting && snapshot.tool === "select"}
            />
          )}
          {!isPhone && (
            <ZoomControls controller={controller} zoom={snapshot.zoom} onUsed={focusBoard} />
          )}
          <Notice controller={controller} snapshot={snapshot} coveredTop={coveredTop} />
          {draft !== null && snapshot.canComment && isPhone && <NewCommentPin ref={newPin} />}
          {draft !== null && snapshot.canComment && !isPhone && (
            <>
              <NewCommentPin ref={newPin} />
              <div
                ref={newBox}
                className="zeke-board-comment"
                data-board-keys="all"
                data-board-popup=""
              >
                {draft.box?.(commentLabel(controller.model, draft.place, controller.cardOf))}
              </div>
            </>
          )}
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
  coveredTop,
}: {
  readonly controller: BoardController;
  readonly snapshot: BoardSnapshot;
  readonly coveredTop: number;
}) {
  const message = snapshot.isNewerFormat ? boardNotices.readOnlyFormat : snapshot.notice;
  return (
    <div className="zeke-board-notice-place" role="status" style={{ top: 16 + coveredTop }}>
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
