import type { DocBoardCursor } from "@zeke/shared/docSyncProtocol";
import {
  type WhiteboardCard,
  type WhiteboardCardTarget,
  type WhiteboardColor,
  type WhiteboardItem,
  type WhiteboardLook,
  whiteboardMaxTextLength,
  type WhiteboardPoint,
  type WhiteboardShape,
} from "@zeke/shared/whiteboard";
import type { WhiteboardCommentPlace } from "@zeke/doc-format/whiteboardEditing";
import type * as Y from "yjs";
import { type BoardChange, type BoardEntry, BoardModel } from "./boardModel.ts";
import { BoardEdits, boardRefusals } from "./boardEdits.ts";
import type { BoardThemeName } from "./boardTheme.ts";
import {
  type BoardCard,
  type BoardCardHost,
  cardHostOf,
  cardOf,
  type BoardCardSource,
  newCardSizes,
} from "./cards.ts";
import {
  boundsOfItems,
  type CopiedItems,
  copyItems,
  pastedTextKind,
  renewedItems,
  shiftToMiddle,
} from "./clipboard.ts";
import {
  type BoardCommentPlaces,
  type BoardNewComment,
  CommentPlaces,
  newCommentAt,
  pinPointOf,
} from "./comments.ts";
import { type BoardFullness, FullnessGauge } from "./fullness.ts";
import { type Bounds, boundsOfBox, clampCoordinate, holdsBounds, holdsPoint } from "./geometry.ts";
import {
  addBoxItem,
  ArrowGesture,
  BoxGesture,
  type Corner,
  type Gesture,
  type GestureBoard,
  type GesturePreview,
  MarqueeGesture,
  MoveGesture,
  NudgeGesture,
  PanGesture,
  PenGesture,
  type PointerInput,
  ResizeGesture,
} from "./gestures.ts";
import { fingerReach, itemAt } from "./hitTesting.ts";
import { LocalCursor, type LocalPlace } from "./localCursor.ts";
import { type BoardUploadedPicture, newPictureBox } from "./pictures.ts";
import { type Placement, placementOf, type Shift, withFrameContents } from "./placement.ts";
import { describeSelection, inReadingOrder } from "./readingOrder.ts";
import { type BoardPerson, RemotePeople } from "./remotePeople.ts";
import { type SelectionSummary, summaryOf } from "./selectionSummary.ts";
import { headingSize, type MeasureText } from "./textLayout.ts";
import { type BoardTool, fontSizes, newItemSizes } from "./tools.ts";
import {
  type BoardView,
  type FitMargin,
  pannedBy,
  type ScreenSize,
  toBoard,
  thrownView,
  toScreen,
  viewCentredOn,
  type ViewAnimation,
  viewDuring,
  viewRevealing,
  viewForWriting,
  viewShowing,
  visibleBounds,
  windowFitMargin,
  zoomedTo,
} from "./view.ts";

/** What the controls around the canvas show. A new object whenever any of it changes. */
export interface BoardSnapshot {
  readonly canEdit: boolean;
  readonly canComment: boolean;
  /** Where the comments stand; `null` for who may not comment. */
  readonly commentPlaces: BoardCommentPlaces | null;
  readonly tool: BoardTool;
  readonly shape: WhiteboardShape;
  readonly penColor: WhiteboardColor;
  readonly penWidth: number;
  readonly look: WhiteboardLook;
  /** In whole percent. */
  readonly zoom: number;
  readonly itemCount: number;
  readonly version: number;
  readonly selection: SelectionSummary | null;
  readonly selected: ReadonlySet<string>;
  readonly editing: string | null;
  /** The card that is all of the selection, and what is known of it, where cards can be opened. */
  readonly card: { readonly item: WhiteboardCard; readonly status: BoardCard["status"] } | null;
  readonly isGesturing: boolean;
  readonly canUndo: boolean;
  readonly canRedo: boolean;
  readonly fullness: BoardFullness;
  readonly isNewerFormat: boolean;
  /** A line in plain words when something was refused; `null` when there is nothing to say. */
  readonly notice: string | null;
  readonly announcement: string;
}

export interface BoardControllerOptions {
  readonly ydoc: Y.Doc;
  /** The document's id: a picture copied on one board only shows on that one. */
  readonly boardId?: string | undefined;
  readonly measure: MeasureText;
  readonly onCursor?: (cursor: DocBoardCursor | null) => void;
  /** Something on the canvas changed: `scene` when items did, otherwise only what is over them. */
  readonly onRedraw?: (scene: boolean) => void;
  /** The text field opens on an item, or closes (`null`). */
  readonly onEditText?: (id: string | null) => void;
  /** The person starts a comment. */
  readonly onComment?: (comment: BoardNewComment) => void;
  readonly now?: () => number;
}

/** What a phone's controls leave of the board, in screen pixels. */
export interface PhoneRoom {
  readonly around: FitMargin;
  /** The height of the bar over the keyboard while text is typed. */
  readonly writingBar: number;
}

/** An item to outline because someone's agent changed it, and how. */
export interface BoardChangedItem {
  readonly id: string;
  readonly kind: "added" | "changed" | "moved";
}

/** Those of `items` on the board, without what lies in a frame changed the same way: its outline is theirs. */
const outlinedOf = (
  model: BoardModel,
  items: ReadonlyArray<BoardChangedItem>,
): ReadonlyArray<string> => {
  const there = items.filter(({ id }) => model.get(id) !== undefined);
  const inFrames = new Set(
    there.flatMap(({ id, kind }) =>
      model.item(id)?.type === "frame"
        ? [...withFrameContents(model, [id])]
            .filter((inner) => inner !== id)
            .map((inner) => `${kind} ${inner}`)
        : [],
    ),
  );
  return there.filter(({ id, kind }) => !inFrames.has(`${kind} ${id}`)).map(({ id }) => id);
};

export const boardNotices = {
  pictureElsewhere: "Pictures stay with their board. Add the picture here to use it.",
  readOnlyFormat: "This board was made with a newer version of Zeke. Update Zeke to edit it.",
} as const;

const noticeMs = 6_000;
/** How near a corner or an arrow's end the pointer takes hold of it, in screen pixels. */
const handleReach = 10;
const fingerHandleReach = 22;
/** An item smaller than this on the screen has no handles: they would leave no place to drag it by. */
const smallestHandled = 28;
const nudgeStep = 4;
/** How long after the last arrow key a nudge is written, if no key comes up before. */
const nudgeRestMs = 600;
const nudgeStepLarge = 24;
const duplicateShift = 24;
const besideGap = 16;
/** What shows with a pin brought into view, in screen pixels: some of its item, clear of the tools. */
const aroundPin = { left: 160, above: 60, right: 60, below: 160 } as const;

/** Items brought into view stand this far from the edges, and clear of a window's tools; in screen pixels. */
const edgeOfSight = 12;
const toolsHeight = 84;
/** Zoomed out further than this, an item in sight is too small to make out. */
const readableZoom = 0.25;

/** Where an item of a selection of one can be taken hold of. */
export type Handle =
  | { readonly kind: "corner"; readonly corner: Corner; readonly at: WhiteboardPoint }
  | { readonly kind: "end"; readonly end: "from" | "to"; readonly at: WhiteboardPoint };

/** How the pointer looks over the board. */
export type PointerLook =
  "default" | "move" | "grab" | "grabbing" | "crosshair" | "text" | "nwse-resize" | "nesw-resize";

const hasText = (item: WhiteboardItem): boolean =>
  item.type === "sticky" || item.type === "text" || item.type === "shape" || item.type === "frame";

/**
 * One window's work on one board: its view, tool, selection and gesture
 * over the shared document. Free of the DOM: `boardStage.ts` feeds it
 * events and draws what it holds.
 */
export class BoardController {
  readonly model: BoardModel;
  readonly edits: BoardEdits;
  readonly people: RemotePeople;
  readonly boardId: string | null;
  readonly #fullness: FullnessGauge;
  readonly #cursor: LocalCursor;
  readonly #measure: MeasureText;
  readonly #onRedraw: (scene: boolean) => void;
  readonly #onEditText: (id: string | null) => void;
  readonly #onComment: (comment: BoardNewComment) => void;
  readonly #now: () => number;
  readonly #listeners = new Set<() => void>();
  readonly #gestureBoard: GestureBoard;

  #view: BoardView = { x: 0, y: 0, zoom: 1 };
  #size: ScreenSize = { width: 0, height: 0 };
  #animation: ViewAnimation | null = null;
  /** Whether the person moved the view; until then the board opens showing everything. */
  #hasMovedView = false;
  #hasShownItems = false;
  /** What the phone's controls cover; `null` in a window. */
  #phone: PhoneRoom | null = null;
  /** On a phone, the view before the text field opened, which returns when it closes; `null` once the person moved it. */
  #writing: { readonly before: BoardView } | null = null;
  #allowed: boolean;
  #theme: BoardThemeName = "light";
  #reducedMotion = false;

  #tool: BoardTool = "select";
  #shape: WhiteboardShape = "rect";
  #penColor: WhiteboardColor = "ink";
  #penWidth = 5;
  #stickyColor: WhiteboardColor = "yellow";
  #selected: ReadonlySet<string> = new Set();
  #gesture: Gesture | null = null;
  #pointer: WhiteboardPoint | null = null;
  #editing: { readonly id: string; readonly isNew: boolean } | null = null;
  #notice: string | null = null;
  #noticeTimer: ReturnType<typeof setTimeout> | undefined;
  #announcement = "";
  /** Whether what was last said is what is selected: a card's name may go while it stands there. */
  #saysSelection = false;
  #cards: BoardCardSource | null = null;
  #comments: CommentPlaces | null = null;
  #changedItems: ReadonlyArray<BoardChangedItem> = [];
  /** Those of them drawn with an outline; `null` until it is known again. */
  #outlined: ReadonlyArray<string> | null = null;
  #coveredTop = 0;
  #nudgeTimer: ReturnType<typeof setTimeout> | undefined;
  #snapshot: BoardSnapshot | null = null;
  #readingOrder: { readonly version: number; readonly ids: ReadonlyArray<string> } | null = null;

  constructor(options: BoardControllerOptions & { readonly canEdit: boolean }) {
    this.#measure = options.measure;
    this.#onRedraw = options.onRedraw ?? (() => undefined);
    this.#onEditText = options.onEditText ?? (() => undefined);
    this.#onComment = options.onComment ?? (() => undefined);
    this.#now = options.now ?? (() => performance.now());
    this.#allowed = options.canEdit;
    this.boardId = options.boardId ?? null;
    this.model = new BoardModel(options.ydoc);
    this.#fullness = new FullnessGauge(
      options.ydoc,
      () => this.model.storedCount,
      () => this.#changed(),
    );
    this.edits = new BoardEdits(this.model, {
      canEdit: () => this.canEdit,
      hasRoom: (bytes) => this.#fullness.hasRoom(bytes),
      hasRoomToChange: (bytes) => this.#fullness.hasRoomToChange(bytes),
      refuse: (message) => this.notify(message),
      measure: options.measure,
      ...(options.now === undefined ? {} : { now: options.now }),
    });
    this.people = new RemotePeople(this.model);
    this.#cursor = new LocalCursor(options.onCursor ?? (() => undefined));
    this.model.subscribe(this.#onBoardChange);
    this.#gestureBoard = {
      model: this.model,
      edits: this.edits,
      view: () => this.#view,
      setView: (view) => this.setView(view),
      selected: () => this.#selected,
      select: (ids) => this.select(ids),
      setTool: (tool) => this.setTool(tool),
      editText: (id) => this.editText(id),
      duplicate: (ids, dx, dy) => this.duplicate(ids, dx, dy),
    };
  }

  destroy(): void {
    clearTimeout(this.#noticeTimer);
    this.settleNudge();
    this.#gesture = null;
    this.stopEditing();
    this.#cursor.leave();
    this.#fullness.destroy();
    this.#comments?.destroy();
    this.edits.destroy();
    this.model.destroy();
    this.#listeners.clear();
  }

  // What the window shows.

  readonly subscribe = (listener: () => void): (() => void) => {
    this.#listeners.add(listener);
    return () => {
      this.#listeners.delete(listener);
    };
  };

  readonly snapshot = (): BoardSnapshot => {
    this.#snapshot ??= {
      canEdit: this.canEdit,
      canComment: this.canComment,
      commentPlaces: this.#comments?.current ?? null,
      tool: this.#tool,
      shape: this.#shape,
      penColor: this.#penColor,
      penWidth: this.#penWidth,
      look: this.model.look,
      zoom: Math.round(this.#view.zoom * 100),
      itemCount: this.model.size,
      version: this.model.version,
      selection: summaryOf(this.model, this.#selected),
      selected: this.#selected,
      editing: this.#editing?.id ?? null,
      card: this.#selectedCard(),
      isGesturing: this.#gesture !== null && this.#gesture.kind !== "pan",
      canUndo: this.canEdit && this.edits.canUndo,
      canRedo: this.canEdit && this.edits.canRedo,
      fullness: this.#fullness.current,
      isNewerFormat: this.model.isNewerFormat,
      notice: this.#notice,
      announcement: this.#announcement,
    };
    return this.#snapshot;
  };

  #changed() {
    this.#snapshot = null;
    for (const listener of this.#listeners) listener();
  }

  get canEdit(): boolean {
    return this.#allowed && !this.model.isNewerFormat;
  }

  get canComment(): boolean {
    return this.#comments !== null;
  }

  canUse(tool: BoardTool): boolean {
    return tool === "select" || (tool === "comment" ? this.canComment : this.canEdit);
  }

  get view(): BoardView {
    return this.#view;
  }

  get size(): ScreenSize {
    return this.#size;
  }

  get theme(): BoardThemeName {
    return this.#theme;
  }

  get isPhone(): boolean {
    return this.#phone !== null;
  }

  get tool(): BoardTool {
    return this.#tool;
  }

  get selected(): ReadonlySet<string> {
    return this.#selected;
  }

  get editing(): string | null {
    return this.#editing?.id ?? null;
  }

  get preview(): GesturePreview {
    return this.#gesture?.preview ?? noPreview;
  }

  get gestureKind(): Gesture["kind"] | null {
    return this.#gesture?.kind ?? null;
  }

  /** Where every item is shown now, with the drags of this person and the others. */
  placement(): Placement {
    const { move, box, arrow } = this.preview;
    const shifts: Array<Shift> = [...this.people.shifts()];
    if (move !== undefined && !move.copies) shifts.push(move);
    return placementOf(this.model, shifts, {
      ...(box === undefined ? {} : { boxes: new Map([[box.id, box.box]]) }),
      ...(arrow === undefined ? {} : { arrow }),
    });
  }

  readingOrder(): ReadonlyArray<string> {
    if (this.#readingOrder?.version !== this.model.version) {
      this.#readingOrder = {
        version: this.model.version,
        ids: inReadingOrder(this.model.ordered),
      };
    }
    return this.#readingOrder.ids;
  }

  notify(message: string): void {
    clearTimeout(this.#noticeTimer);
    this.#notice = message;
    this.#noticeTimer = setTimeout(() => this.dismissNotice(), noticeMs);
    this.#changed();
  }

  dismissNotice(): void {
    clearTimeout(this.#noticeTimer);
    if (this.#notice === null) return;
    this.#notice = null;
    this.#changed();
  }

  // What the host sets.

  setCanEdit(canEdit: boolean): void {
    if (this.#allowed === canEdit) return;
    this.#allowed = canEdit;
    this.#dropEdits();
    this.#changed();
    this.#onRedraw(true);
  }

  /** The person may no longer edit: what was not written yet is given up. */
  #dropEdits() {
    if (this.canEdit) return;
    if (this.#gesture?.writes === true) this.cancelGesture();
    this.stopEditing();
    if (!this.canUse(this.#tool)) this.setTool("select");
  }

  /** Reads nothing of the comments for who may not comment. */
  setCanComment(canComment: boolean): void {
    if (this.canComment === canComment) return;
    this.#comments?.destroy();
    this.#comments = canComment
      ? new CommentPlaces(this.model, this.cardOf, this.#onCommentPlaces)
      : null;
    if (!this.canUse(this.#tool)) this.setTool("select");
    this.#changed();
  }

  setTheme(theme: BoardThemeName): void {
    if (this.#theme === theme) return;
    this.#theme = theme;
    this.#onRedraw(true);
  }

  setCards(source: BoardCardSource | null): void {
    this.#cards = source;
    this.cardsChanged();
  }

  get cardSource(): BoardCardSource | null {
    return this.#cards;
  }

  /** Where cards are opened and found; `null` on a board that only shows them. */
  get cards(): BoardCardHost | null {
    return cardHostOf(this.#cards);
  }

  readonly cardOf = (card: WhiteboardCard): BoardCard => cardOf(this.#cards, card);

  /** Cards show something else now: whatever was said of them goes with it. */
  cardsChanged(): void {
    if (this.#saysSelection) this.#announceSelection();
    this.#comments?.cardsChanged();
    this.#changed();
    this.#onRedraw(true);
  }

  #selectedCard(): BoardSnapshot["card"] {
    const [only] = this.#selected;
    if (this.cards === null) return null;
    const item = this.#selected.size !== 1 || only === undefined ? null : this.model.item(only);
    return item?.type === "card" ? { item, status: this.cardOf(item).status } : null;
  }

  setReducedMotion(reduced: boolean): void {
    this.#reducedMotion = reduced;
    this.people.reducedMotion = reduced;
  }

  /** Outlines `items` until told otherwise. Nobody is drawn as holding them, and any can be moved. */
  setChangedItems(items: ReadonlyArray<BoardChangedItem>): void {
    if (items === this.#changedItems) return;
    this.#changedItems = items;
    this.#outlined = null;
    this.#onRedraw(false);
  }

  /** The changed items that have an outline of their own. */
  get outlined(): ReadonlyArray<string> {
    this.#outlined ??= outlinedOf(this.model, this.#changedItems);
    return this.#outlined;
  }

  /** How much of the top the host's own things cover, in screen pixels. */
  setCoveredTop(height: number): void {
    if (height === this.#coveredTop) return;
    this.#coveredTop = height;
    this.#onRedraw(false);
  }

  get coveredTop(): number {
    return this.#coveredTop;
  }

  setPeople(people: ReadonlyArray<BoardPerson>): void {
    const carried = this.people.shifts().length > 0;
    this.people.setPeople(people, this.#now());
    this.#onRedraw(carried || this.people.shifts().length > 0);
  }

  /** Lays the board out for a phone. What is typed in comes into view, above the keyboard. */
  setPhone(room: PhoneRoom | null): void {
    this.#phone = room;
    if (!this.#hasMovedView) this.#hasShownItems = false;
    this.#openView();
  }

  setLook(look: WhiteboardLook): void {
    this.edits.setLook(look);
  }

  // The view.

  setSize(size: ScreenSize): void {
    if (size.width === this.#size.width && size.height === this.#size.height) return;
    const before = this.#size;
    this.#size = size;
    // The list of comments may open beside the board a moment after it did.
    if (!this.#hasMovedView) this.#hasShownItems = false;
    this.#openView();
    if (this.#writing !== null) this.#showWriting();
    else if (this.#phone !== null && this.#hasMovedView && size.width !== before.width) {
      // Turned: what was in the middle stays there. A keyboard changes the height alone.
      const { x, y, zoom } = this.#view;
      const [dx, dy] = [before.width - size.width, before.height - size.height];
      this.#animation = null;
      this.#applyView({ x: x + dx / 2 / zoom, y: y + dy / 2 / zoom, zoom });
    }
    this.#onRedraw(true);
  }

  #showing(): BoardView {
    return this.#viewOf(this.model.boundsOf());
  }

  #viewOf(bounds: Bounds | null): BoardView {
    const { across, down, lift } = this.#phone?.around ?? windowFitMargin;
    const covered = this.#coveredTop;
    return viewShowing(bounds, this.#size, {
      across,
      down: down + covered,
      lift: lift - covered / 2,
    });
  }

  /** Where the person left the view: not where it is while they type, or on its way. */
  get restingView(): BoardView {
    return this.#writing?.before ?? this.#animation?.to ?? this.#view;
  }

  #showWriting() {
    const id = this.#editing?.id;
    const entry = id === undefined ? undefined : this.model.get(id);
    if (entry === undefined || this.#phone === null || this.#size.width === 0) return;
    const { writingBar } = this.#phone;
    const area = { width: this.#size.width, height: this.#size.height - writingBar };
    // A frame's text is its name, over its top left corner.
    const { left, top, right } = entry.bounds;
    const bounds =
      entry.item.type === "frame"
        ? { left, top: top - 40, right: Math.min(right, left + 200), bottom: top }
        : entry.bounds;
    const next = viewForWriting(bounds, area);
    const shown = this.#animation?.to ?? this.#view;
    if (next.x !== shown.x || next.y !== shown.y || next.zoom !== shown.zoom) this.#glideTo(next);
  }

  /** Shows everything once the board has a size and items, and again in a new size until the person moves the view. */
  #openView() {
    if (this.#hasMovedView || this.#hasShownItems) return;
    if (this.#size.width === 0 || this.#size.height === 0) return;
    this.#hasShownItems = this.model.size > 0;
    this.#applyView(this.#showing());
  }

  #applyView(view: BoardView) {
    const zoomChanged = Math.round(view.zoom * 100) !== Math.round(this.#view.zoom * 100);
    this.#view = view;
    if (zoomChanged) this.#changed();
    this.#onRedraw(true);
  }

  setView(view: BoardView): void {
    this.#hasMovedView = true;
    this.#animation = null;
    this.#writing = null;
    this.#applyView(view);
  }

  panBy(dx: number, dy: number): void {
    this.setView(pannedBy(this.#view, dx, dy));
  }

  /** A finger let go while it moved the view, which goes on a little: `vx` and `vy` in screen pixels a millisecond. */
  throwView(vx: number, vy: number): void {
    const thrown = this.#reducedMotion ? null : thrownView(this.#view, vx, vy);
    if (thrown === null) return;
    this.#animation = { ...thrown, from: this.#view, startedAt: this.#now() };
    this.#onRedraw(true);
  }

  /** A finger landed: the view stands still under it, unless it makes room for what is typed. */
  holdView(): void {
    if (this.#writing === null) this.#animation = null;
  }

  /** Zooms by `factor`, the board under the screen point `at` staying; the middle by default. */
  zoomBy(factor: number, at: WhiteboardPoint = this.#middle()): void {
    this.setView(zoomedTo(this.#view, at, this.#view.zoom * factor));
  }

  zoomTo(zoom: number): void {
    this.#glideTo(zoomedTo(this.#view, this.#middle(), zoom));
  }

  showEverything(): void {
    this.#writing = null;
    this.#glideTo(this.#showing());
  }

  /** Shows all of `ids`, moving the view only when one is out of sight; `false` when none is on the board. */
  showItems(ids: ReadonlyArray<string>): boolean {
    const bounds = this.model.boundsOf(ids);
    if (bounds === null || this.#size.width === 0) return false;
    const pixel = 1 / this.#view.zoom;
    const shown = visibleBounds(this.#view, this.#size);
    const phone = this.#phone?.around;
    const tools = phone === undefined ? toolsHeight : phone.down / 2 + phone.lift;
    const free = {
      left: shown.left + edgeOfSight * pixel,
      top: shown.top + (edgeOfSight + this.#coveredTop) * pixel,
      right: shown.right - edgeOfSight * pixel,
      bottom: shown.bottom - tools * pixel,
    };
    if (this.#view.zoom < readableZoom || !holdsBounds(free, bounds)) {
      this.#glideTo(this.#viewOf(bounds));
    }
    return true;
  }

  /** Brings someone else's place to the middle; `false` when they are nowhere on the board. */
  showPerson(id: string): boolean {
    const place = this.people.placeOf(id);
    if (place === null) return false;
    this.#glideTo(viewCentredOn(place, this.#size, this.#view.zoom));
    return true;
  }

  /** Moves the view just enough that an item shows. */
  reveal(id: string): void {
    const entry = this.model.get(id);
    if (entry === undefined || this.#size.width === 0) return;
    const next = viewRevealing(this.#view, entry.bounds, this.#size, 60);
    if (next.x !== this.#view.x || next.y !== this.#view.y) this.#glideTo(next);
  }

  commentPlaceOf(id: string): WhiteboardCommentPlace | null {
    return this.#comments?.placeOf(id) ?? null;
  }

  /** Moves the view just enough that a comment's pin shows; `false` when it stands nowhere. */
  showComment(id: string): boolean {
    const place = this.commentPlaceOf(id);
    const point = place === null ? null : pinPointOf(this.model, this.placement(), place);
    if (point === null || this.#size.width === 0) return false;
    const [x, y] = point;
    const { zoom } = this.#view;
    const { left, above, right, below } = aroundPin;
    const next = viewRevealing(
      this.#view,
      {
        left: x - left / zoom,
        top: y - above / zoom,
        right: x + right / zoom,
        bottom: y + below / zoom,
      },
      this.#size,
      0,
    );
    if (next.x !== this.#view.x || next.y !== this.#view.y) this.#glideTo(next);
    return true;
  }

  #glideTo(view: BoardView) {
    this.#hasMovedView = true;
    if (this.#reducedMotion) {
      this.#animation = null;
      this.#applyView(view);
      return;
    }
    this.#animation = { from: this.#view, to: view, startedAt: this.#now() };
    this.#onRedraw(true);
  }

  #middle(): WhiteboardPoint {
    return [this.#size.width / 2, this.#size.height / 2];
  }

  #middleOfBoard(): WhiteboardPoint {
    return toBoard(this.#view, this.#middle());
  }

  /** Moves what moves by itself on to `now`; whether another redraw should follow. */
  advance(now: number): { readonly again: boolean; readonly scene: boolean } {
    const isAnimating = this.#animation !== null;
    if (this.#animation !== null) {
      const { view, done } = viewDuring(this.#animation, now);
      if (done) this.#animation = null;
      const before = Math.round(this.#view.zoom * 100);
      this.#view = view;
      if (before !== Math.round(view.zoom * 100)) this.#changed();
    }
    const carried = this.people.shifts().length > 0;
    const isMoving = this.people.advance(now);
    return {
      again: this.#animation !== null || isMoving,
      scene: isAnimating || carried || this.people.shifts().length > 0,
    };
  }

  // The tools.

  setTool(tool: BoardTool): void {
    if (!this.canUse(tool)) return;
    if (tool !== "select") {
      this.stopEditing();
      this.select([]);
    }
    if (this.#tool === tool) return;
    this.#tool = tool;
    this.#changed();
  }

  setShape(shape: WhiteboardShape): void {
    this.#shape = shape;
    this.#changed();
  }

  setPen(pen: { readonly color?: WhiteboardColor; readonly width?: number }): void {
    this.#penColor = pen.color ?? this.#penColor;
    this.#penWidth = pen.width ?? this.#penWidth;
    this.#changed();
  }

  // The selection.

  select(ids: Iterable<string>): void {
    const next = new Set<string>();
    for (const id of ids) if (this.model.get(id) !== undefined) next.add(id);
    if (next.size === this.#selected.size && [...next].every((id) => this.#selected.has(id))) {
      return;
    }
    this.#selected = next;
    if (this.#gesture === null) this.#announceSelection();
    this.#placeCursor();
    this.#changed();
    // Selected stickies stand straight, so the items are drawn again too.
    this.#onRedraw(true);
  }

  #announceSelection() {
    this.#announcement = describeSelection(this.model, this.#selected, this.cardOf);
    this.#saysSelection = true;
  }

  announce(message: string): void {
    this.#announcement = message;
    this.#saysSelection = false;
    this.#changed();
  }

  selectAll(): void {
    this.select(this.model.ordered.map(({ id }) => id));
  }

  /** The places to take hold of the selection by: only a selection of one has them. */
  handles(): ReadonlyArray<Handle> {
    if (this.#selected.size !== 1 || !this.canEdit || this.#editing !== null) return [];
    const [id] = this.#selected;
    const item = id === undefined ? null : this.model.item(id);
    if (item === null || id === undefined) return [];
    const placed = this.model.boundsOf([id]);
    const side =
      placed === null
        ? 0
        : Math.max(placed.right - placed.left, placed.bottom - placed.top) * this.#view.zoom;
    if (side < smallestHandled && this.#gesture === null) return [];
    if (item.type === "arrow") {
      const { arrow } = this.preview;
      const { start, end } = this.model.curveOf(arrow ?? item);
      return [
        { kind: "end", end: "from", at: start },
        { kind: "end", end: "to", at: end },
      ];
    }
    const { box, move } = this.preview;
    const { left, top, right, bottom } = boundsOfBox(box?.box ?? item.box);
    const at = (x: number, y: number): WhiteboardPoint => [
      x + (move?.dx ?? 0),
      y + (move?.dy ?? 0),
    ];
    return [
      { kind: "corner", corner: "nw", at: at(left, top) },
      { kind: "corner", corner: "ne", at: at(right, top) },
      { kind: "corner", corner: "sw", at: at(left, bottom) },
      { kind: "corner", corner: "se", at: at(right, bottom) },
    ];
  }

  /** How near a handle takes hold: a finger's reach leaves a small item a middle to drag it by. */
  #handleReach({ isFinger }: PointerInput): number {
    if (isFinger !== true) return handleReach;
    const bounds = this.model.boundsOf(this.#selected);
    if (bounds === null) return handleReach;
    const [width, height] = [bounds.right - bounds.left, bounds.bottom - bounds.top];
    const side = Math.max(width, height) * this.#view.zoom;
    return Math.max(handleReach, Math.min(fingerHandleReach, side / 4));
  }

  #itemUnder({ x, y, isFinger }: PointerInput): BoardEntry | null {
    const at = toBoard(this.#view, [x, y]);
    const lineReach = isFinger === true ? fingerReach : undefined;
    return itemAt(this.model, at, this.#view.zoom, undefined, lineReach);
  }

  #handleAt(input: PointerInput): Handle | null {
    const { x, y } = input;
    const reach = this.#handleReach(input);
    let nearest: { readonly handle: Handle; readonly away: number } | null = null;
    for (const handle of this.handles()) {
      const [hx, hy] = toScreen(this.#view, handle.at);
      const away = Math.hypot(hx - x, hy - y);
      if (away <= reach && (nearest === null || away < nearest.away)) {
        nearest = { handle, away };
      }
    }
    return nearest?.handle ?? null;
  }

  // The pointer.

  /** `pans`: a middle press, or one with the space bar held. */
  pointerDown(input: PointerInput, pans = false): void {
    this.#animation = null;
    this.#hasMovedView = true;
    this.settleNudge();
    if (this.#gesture !== null) this.cancelGesture();
    // The view must stay under the pointer.
    this.#writing = null;
    this.stopEditing();
    this.#trackPointer(input);
    this.#gesture = pans ? new PanGesture(this.#gestureBoard, input) : this.#gestureFor(input);
    this.#placeCursor();
    this.#changed();
    this.#onRedraw(this.#gesture?.kind === "move");
  }

  #gestureFor(input: PointerInput): Gesture | null {
    const board = this.#gestureBoard;
    const at = toBoard(this.#view, [input.x, input.y]);
    switch (this.#tool) {
      case "pen":
        return new PenGesture(board, input, this.#penColor, this.#penWidth);
      case "sticky":
        this.addSticky(at);
        return null;
      case "text":
        this.addText(at);
        return null;
      case "shape":
        return new BoxGesture(board, input, this.#shape);
      case "frame":
        return new BoxGesture(board, input, null);
      case "arrow":
        return new ArrowGesture(board, input);
      case "comment":
        this.#commentAt(at);
        return null;
      default:
        return this.#selectGesture(input);
    }
  }

  #selectGesture(input: PointerInput): Gesture | null {
    const board = this.#gestureBoard;
    const handle = this.#handleAt(input);
    const [only] = this.#selected;
    const held = only === undefined ? null : this.model.item(only);
    if (handle !== null && held !== null) {
      if (handle.kind === "end" && held.type === "arrow") {
        return new ArrowGesture(board, input, { arrow: held, end: handle.end });
      }
      if (handle.kind === "corner" && held.type !== "arrow") {
        return new ResizeGesture(board, input, held, handle.corner);
      }
    }
    const hit = this.#itemUnder(input);
    if (hit === null) return new MarqueeGesture(board, input);
    if (input.shift) {
      const next = new Set(this.#selected);
      if (next.delete(hit.id)) {
        this.select(next);
        return null;
      }
      this.select(next.add(hit.id));
    } else if (!this.#selected.has(hit.id)) {
      this.select([hit.id]);
    }
    return this.canEdit ? new MoveGesture(board, input, hit.id) : null;
  }

  pointerMove(input: PointerInput): void {
    this.#trackPointer(input);
    this.#gesture?.move(input);
    this.#placeCursor();
    if (this.#gesture !== null) this.#onRedraw(changesScene(this.#gesture));
  }

  pointerUp(input: PointerInput): void {
    const gesture = this.#gesture;
    this.#trackPointer(input);
    if (gesture === null) return;
    // Cleared first: what the edit changes is then drawn from the document alone.
    this.#gesture = null;
    gesture.end(input);
    if (gesture.isLive) this.#cursor.end(this.#place());
    this.#announceSelection();
    this.#changed();
    this.#onRedraw(true);
  }

  /** Gives up the gesture in progress; nothing is written. */
  cancelGesture(): void {
    const gesture = this.#gesture;
    if (gesture === null) return;
    this.#gesture = null;
    if (gesture.isLive) this.#cursor.end(this.#place());
    this.#changed();
    this.#onRedraw(true);
  }

  // Fingers (`touch.ts`), which have no buttons and no Shift.

  /** Whether a finger that moves off `input` takes something along, and not the view. */
  canDragAt(input: PointerInput, isHeld = false): boolean {
    if (!this.canEdit) return false;
    const hit = this.#itemUnder(input);
    // Held, it may have been taken out of the selection: then nothing is picked up.
    if (isHeld) return hit !== null && this.#selected.has(hit.id);
    return hit !== null || this.#handleAt(input) !== null;
  }

  /**
   * A tap with the select tool: picks what is there, and goes into what was
   * picked already. One that closes the text field does no more on the
   * bare board.
   */
  tap(input: PointerInput): "item" | "board" | "field" {
    const hit = this.#itemUnder(input);
    this.settleNudge();
    const wasEditing = this.#editing !== null;
    this.stopEditing();
    this.#trackPointer(input);
    if (hit === null) {
      this.select([]);
      this.#placeCursor();
      return wasEditing ? "field" : "board";
    }
    const isOnlyOne = this.#selected.size === 1 && this.#selected.has(hit.id);
    if (isOnlyOne && !wasEditing) this.activate(hit.id);
    else this.select([hit.id]);
    this.#placeCursor();
    return "item";
  }

  /** Takes the item at `input` into the selection, or out of it; `false` over the bare board. */
  toggleAt(input: PointerInput): boolean {
    const hit = this.#itemUnder(input);
    if (hit === null) return false;
    const next = new Set(this.#selected);
    if (!next.delete(hit.id)) next.add(hit.id);
    this.select(next);
    return true;
  }

  pointerLeave(): void {
    this.#pointer = null;
    this.#placeCursor();
  }

  doubleClick(input: PointerInput): void {
    if (this.#tool !== "select") return;
    const at = toBoard(this.#view, [input.x, input.y]);
    const hit = itemAt(this.model, at, this.#view.zoom);
    if (hit !== null) this.activate(hit.id);
    else if (this.canEdit) this.addSticky(at);
  }

  /** What a double click or Enter does: goes to what a card shows, or opens an item's text. */
  activate(id: string): void {
    const item = this.model.item(id);
    if (item?.type === "card") this.openCard(item);
    else this.editText(id);
  }

  openCard(card: WhiteboardCard): void {
    if (this.cardOf(card).status === "ready") this.cards?.open(card.target);
  }

  #trackPointer({ x, y }: PointerInput) {
    const [boardX, boardY] = toBoard(this.#view, [x, y]);
    this.#pointer = [clampCoordinate(boardX), clampCoordinate(boardY)];
  }

  pointerLook(input: PointerInput, wouldPan: boolean): PointerLook {
    if (this.#gesture?.kind === "pan") return "grabbing";
    if (wouldPan) return "grab";
    if (this.#tool === "text") return "text";
    if (this.#tool !== "select") return "crosshair";
    if (this.#gesture !== null && this.#gesture.kind !== "resize") {
      return this.#gesture.kind === "move" ? "move" : "default";
    }
    const handle = this.#handleAt(input);
    if (handle?.kind === "end") return "grab";
    if (handle?.kind === "corner") {
      return handle.corner === "nw" || handle.corner === "se" ? "nwse-resize" : "nesw-resize";
    }
    if (!this.canEdit) return "default";
    const hit = itemAt(this.model, toBoard(this.#view, [input.x, input.y]), this.#view.zoom);
    return hit === null ? "default" : "move";
  }

  // What the others see.

  #place(): LocalPlace {
    const { move, stroke } = this.preview;
    return {
      pointer: this.#pointer,
      selected: this.#selected,
      drag: move === undefined || move.copies ? null : { dx: move.dx, dy: move.dy },
      stroke: stroke ?? null,
    };
  }

  #placeCursor() {
    this.#cursor.place(() => this.#place());
  }

  // Comments.

  /** Starts one on the item under `at`, or at that spot. */
  #commentAt(at: WhiteboardPoint) {
    const hit = itemAt(this.model, at, this.#view.zoom);
    this.setTool("select");
    this.#startComment(
      hit === null ? { x: clampCoordinate(at[0]), y: clampCoordinate(at[1]) } : { itemId: hit.id },
    );
  }

  #startComment(place: WhiteboardCommentPlace) {
    this.#onComment(newCommentAt(this.model, place));
  }

  /** Starts a comment on what is selected, its first item as it is read; else in the middle. */
  startComment(): void {
    if (!this.canComment) return;
    this.settleNudge();
    this.cancelGesture();
    this.stopEditing();
    const selected = this.#selected;
    const [first] = selected;
    const itemId = selected.size > 1 ? this.readingOrder().find((id) => selected.has(id)) : first;
    if (itemId === undefined) this.#commentAt(this.#middleOfBoard());
    else this.#startComment({ itemId });
  }

  // Edits from the keyboard and the controls.

  addSticky(middle: WhiteboardPoint): void {
    const side = newItemSizes.sticky;
    const box = [middle[0] - side / 2, middle[1] - side / 2, side, side] as const;
    this.#addAndType({ type: "sticky", box, color: this.#stickyColor, text: "" });
  }

  addText([x, y]: WhiteboardPoint): void {
    const fontSize = 24;
    const { width, height } = headingSize("", fontSize, this.#measure);
    const box = [x, y - height / 2, width, height] as const;
    this.#addAndType({ type: "text", box, color: "ink", fontSize, text: "" });
  }

  #addAndType(item: Parameters<BoardEdits["add"]>[0][number]) {
    const id = this.edits.add([item])?.[0];
    this.setTool("select");
    if (id === undefined) return;
    this.select([id]);
    this.editText(id, { isNew: true });
  }

  /** Puts the chosen tool's item in the middle of the window: what a click does, by keyboard. */
  placeWithKeyboard(): void {
    const middle = this.#middleOfBoard();
    switch (this.#tool) {
      case "sticky":
        this.addSticky(middle);
        break;
      case "text":
        this.addText(middle);
        break;
      case "shape":
      case "frame":
        addBoxItem(this.#gestureBoard, this.#tool === "shape" ? this.#shape : null, null, middle);
        break;
      case "comment":
        this.#commentAt(middle);
        break;
      default:
        break;
    }
  }

  /** Adds a sticky beside the one being typed in, and goes on typing there. */
  addStickyBeside(id: string): void {
    const item = this.model.item(id);
    if (item?.type !== "sticky") return;
    this.stopEditing();
    const [, y, width, height] = item.box;
    let x = item.box[0] + width + besideGap;
    const isTaken = () =>
      this.model.within({ left: x, top: y, right: x + width, bottom: y + height }).some((entry) => {
        const [otherX, otherY] = entry.item.type === "sticky" ? entry.item.box : [NaN, NaN];
        return Math.abs(otherX - x) < width / 2 && Math.abs(otherY - y) < height / 2;
      });
    for (let tries = 0; tries < 50 && isTaken(); tries += 1) x += width + besideGap;
    const side = Math.min(width, height);
    const added = this.edits.add([
      { type: "sticky", box: [x, y, width, side], color: item.color, text: "" },
    ])?.[0];
    if (added === undefined) return;
    this.select([added]);
    this.editText(added, { isNew: true });
    if (this.#writing === null) this.reveal(added);
  }

  addPicture(picture: BoardUploadedPicture, middle = this.#middleOfBoard()): void {
    const ids = this.edits.add([
      { type: "picture", box: newPictureBox(picture, middle), assetId: picture.assetId },
    ]);
    if (ids !== null) this.select(ids);
  }

  /** Puts a card on the board, in the middle of the window unless it was dropped or pasted at a place. */
  addCard(target: WhiteboardCardTarget, at?: WhiteboardPoint): void {
    const [width, height] = newCardSizes[target.kind];
    let [x, y] = at ?? this.#middleOfBoard();
    const isTaken = () =>
      [...this.model.cards].some(
        ({ bounds }) =>
          Math.abs(bounds.left - (x - width / 2)) < 8 &&
          Math.abs(bounds.top - (y - height / 2)) < 8,
      );
    for (let tries = 0; tries < 50 && isTaken(); tries += 1) {
      x += duplicateShift;
      y += duplicateShift;
    }
    const box = [x - width / 2, y - height / 2, width, height] as const;
    const id = this.edits.add([{ type: "card", box, target }])?.[0];
    if (id === undefined) return;
    this.setTool("select");
    this.select([id]);
    this.reveal(id);
  }

  setCardTarget(id: string, target: WhiteboardCardTarget): void {
    this.edits.setCardTarget(id, target);
  }

  /** Where something new goes: at the pointer when it is over the board, else in the middle. */
  placeForNew(): WhiteboardPoint {
    const pointer = this.#pointer;
    const isShown = pointer !== null && holdsPoint(visibleBounds(this.#view, this.#size), pointer);
    return isShown ? pointer : this.#middleOfBoard();
  }

  editText(id: string, options: { readonly isNew?: boolean } = {}): void {
    const item = this.model.item(id);
    if (item === null || !hasText(item) || !this.canEdit) return;
    if (this.#editing?.id === id) return;
    this.stopEditing();
    this.select([id]);
    this.#editing = { id, isNew: options.isNew === true };
    if (this.#phone !== null) {
      this.#writing = { before: this.restingView };
      this.#showWriting();
    }
    this.#onEditText(id);
    this.#changed();
    this.#onRedraw(true);
  }

  /** Closes the text field. A text left empty is taken off the board. */
  stopEditing(): void {
    const editing = this.#editing;
    if (editing === null) return;
    this.#editing = null;
    const writing = this.#writing;
    this.#writing = null;
    if (writing !== null) this.#glideTo(writing.before);
    this.#onEditText(null);
    const item = this.model.item(editing.id);
    if (item?.type === "text" && item.text.trim() === "") {
      if (editing.isNew) this.edits.discard(editing.id);
      else this.edits.delete([editing.id]);
    }
    this.edits.endTyping();
    this.#changed();
    this.#onRedraw(true);
  }

  deleteSelected(): void {
    if (this.#selected.size > 0) this.edits.delete(this.#selected);
  }

  /** Moves the selection one step. Steps close together are written, and undone, as one. */
  nudge(x: -1 | 0 | 1, y: -1 | 0 | 1, large: boolean): void {
    if (this.#selected.size === 0 || !this.canEdit) return;
    if (this.#gesture !== null && !(this.#gesture instanceof NudgeGesture)) return;
    const gesture = this.#gesture ?? new NudgeGesture(this.#gestureBoard);
    this.#gesture = gesture;
    const step = large ? nudgeStepLarge : nudgeStep;
    gesture.nudge(x * step, y * step);
    clearTimeout(this.#nudgeTimer);
    this.#nudgeTimer = setTimeout(() => this.settleNudge(), nudgeRestMs);
    this.#placeCursor();
    this.#changed();
    this.#onRedraw(true);
  }

  /** Writes a nudge still in progress; anything else that is done comes after it. */
  settleNudge(): void {
    clearTimeout(this.#nudgeTimer);
    const gesture = this.#gesture;
    if (!(gesture instanceof NudgeGesture)) return;
    this.#gesture = null;
    gesture.end();
    this.#cursor.end(this.#place());
    this.#changed();
    this.#onRedraw(true);
  }

  duplicate(ids: Iterable<string>, dx = duplicateShift, dy = duplicateShift): void {
    const items = copyItems(this.model, ids);
    if (items.length === 0) return;
    const added = this.edits.add(
      renewedItems(items, dx, dy, (id) => this.model.targetOf(id) !== null),
    );
    if (added !== null) this.select(added);
  }

  copied(): CopiedItems | null {
    const items = copyItems(this.model, this.#selected);
    return items.length === 0 ? null : { boardId: this.boardId, items };
  }

  pasteItems(copied: CopiedItems): void {
    if (!this.canEdit) return;
    const isHere = this.boardId !== null && copied.boardId === this.boardId;
    // A picture's id only means something on the board that stored it.
    const items = isHere ? copied.items : copied.items.filter((item) => item.type !== "picture");
    if (items.length < copied.items.length) this.notify(boardNotices.pictureElsewhere);
    const bounds = boundsOfItems(items);
    if (bounds === null) return;
    const [dx, dy] = shiftToMiddle(bounds, this.placeForNew());
    const added = this.edits.add(
      renewedItems(items, dx, dy, (id) => isHere && this.model.targetOf(id) !== null),
    );
    if (added !== null) this.select(added);
  }

  pasteText(pasted: string, at: WhiteboardPoint = this.placeForNew()): void {
    const text = pasted.replaceAll(/\r\n?/g, "\n").trim();
    if (text === "" || !this.canEdit) return;
    const [x, y] = at;
    const side = newItemSizes.sticky;
    const id = this.edits.add(
      [
        pastedTextKind(text) === "sticky"
          ? {
              type: "sticky",
              box: [x - side / 2, y - side / 2, side, side],
              color: this.#stickyColor,
              text,
            }
          : { type: "text", box: [x, y, 1, 1], color: "ink", fontSize: 18, text },
      ],
      { fitText: true },
    )?.[0];
    if (id === undefined) return;
    if (text.length > whiteboardMaxTextLength) this.notify(boardRefusals.textTooLong);
    this.select([id]);
  }

  colorSelected(color: WhiteboardColor): void {
    if (!this.edits.style(this.#selected, { color })) return;
    const isSticky = [...this.#selected].some((id) => this.model.item(id)?.type === "sticky");
    // The next sticky takes the colour last chosen.
    if (isSticky) this.#stickyColor = color;
  }

  /** Makes the selected text one step larger or smaller. */
  stepFontSize(by: -1 | 1): void {
    const size = summaryOf(this.model, this.#selected)?.fontSize;
    if (size === undefined || size === null) return;
    const next =
      by > 0 ? fontSizes.find((each) => each > size) : fontSizes.findLast((each) => each < size);
    if (next !== undefined) this.edits.style(this.#selected, { fontSize: next });
  }

  reorderSelected(to: "front" | "back"): void {
    this.edits.reorder(this.#selected, to);
  }

  undo(): void {
    this.settleNudge();
    this.cancelGesture();
    this.edits.undo();
    // Steps that change nothing by now are used up without the board changing.
    this.#changed();
  }

  redo(): void {
    this.settleNudge();
    this.cancelGesture();
    this.edits.redo();
    this.#changed();
  }

  // What the document does.

  readonly #onCommentPlaces = () => {
    this.#changed();
    this.#onRedraw(false);
  };

  readonly #onBoardChange = (change: BoardChange) => {
    if (change.local) this.#hasMovedView = true;
    else this.people.onItemsChanged(change.items, this.#now());
    this.#outlined = null;
    this.#dropEdits();
    const isGone = change.items.some(({ after }) => after === null);
    if (isGone) {
      if (this.#editing !== null && this.model.get(this.#editing.id) === undefined) {
        this.stopEditing();
      }
      if ([...this.#selected].some((id) => this.model.get(id) === undefined)) {
        this.select(this.#selected);
      }
    }
    this.#openView();
    if (this.#writing !== null && change.items.some(({ id }) => id === this.#editing?.id)) {
      this.#showWriting();
    }
    this.#changed();
    this.#onRedraw(true);
  };
}

const noPreview: GesturePreview = {};

/** Whether a gesture changes what the items look like, and not only what is over them. */
const changesScene = (gesture: Gesture): boolean =>
  gesture.kind === "move" || gesture.kind === "resize" || gesture.preview.arrow !== undefined;
