import {
  addWhiteboardItems,
  deleteWhiteboardItems,
  moveWhiteboardItems,
  type NewWhiteboardItem,
  readWhiteboardItem,
  reorderWhiteboardItems,
  setWhiteboardArrowEnd,
  setWhiteboardCardTarget,
  setWhiteboardItemBoxes,
  setWhiteboardLook,
  styleWhiteboardItems,
  whiteboardItemText,
  whiteboardOrderKeysBetween,
  whiteboardRootNames,
  type WhiteboardStylePatch,
  whiteboardUndoScope,
} from "@zeke/doc-format/whiteboardEditing";
import {
  type WhiteboardArrowEnd,
  type WhiteboardBox,
  type WhiteboardCardTarget,
  type WhiteboardItem,
  type WhiteboardLook,
  whiteboardMaxItems,
  whiteboardMaxTextLength,
} from "@zeke/shared/whiteboard";
import * as Y from "yjs";
import type { BoardModel } from "./boardModel.ts";
import { bytesToRestore } from "./undoBytes.ts";
import { textChange } from "./textChange.ts";
import { boxHoldingText, clampFontSize, headingSize, type MeasureText } from "./textLayout.ts";

/** The origin of this window's edits that undo tracks. */
const undoable = Symbol("whiteboard edit");
/** The origin of this window's edits that undo leaves alone. */
const lasting = Symbol("whiteboard lasting edit");

/** Typing with no longer pause than this is one undo step. */
export const typingPauseMs = 1_500;

export const boardRefusals = {
  tooManyItems: `This board is full: it holds at most ${whiteboardMaxItems.toLocaleString("en")} items. Delete something to add more.`,
  tooLarge: "This board is full. Delete something to add more.",
  textTooLong: `That is as long as one text can be: ${whiteboardMaxTextLength.toLocaleString("en")} characters.`,
} as const;

/** What {@link BoardEdits} asks before each write, and tells when it does not. */
export interface BoardEditRules {
  readonly canEdit: () => boolean;
  /** Whether the document has room for about `bytes` more. */
  readonly hasRoom: (bytes: number) => boolean;
  /** Whether the document may grow by about `bytes` with a change to what is there. */
  readonly hasRoomToChange: (bytes: number) => boolean;
  readonly refuse: (message: string) => void;
  readonly measure: MeasureText;
  readonly now?: () => number;
}

/**
 * Every write this window makes to the board. Each method is one
 * transaction and one undo step (typing groups several), writes nothing
 * while the person may not edit, and says so in plain words when a limit
 * stops it.
 *
 * Undo follows this window's own edits only: others' arrive with another
 * origin. The board's look is written outside undo. It belongs to everyone
 * and has a switch of its own in plain sight, so pressing undo to take back
 * a move must not redraw the whole board for the whole team.
 */
export class BoardEdits {
  readonly #ydoc: Y.Doc;
  readonly #model: BoardModel;
  readonly #rules: BoardEditRules;
  readonly #undo: Y.UndoManager;
  /** What was added last, with its undo step. */
  #added: { readonly ids: ReadonlyArray<string>; readonly step: unknown } | null = null;
  #typing: { readonly id: string; readonly at: number } | null = null;
  /** Items this window deleted, as they were, for undo to put back whole. */
  readonly #deleted = new Map<string, WhiteboardItem>();
  readonly #stopWatching: () => void;
  /** The deleted items that came back since the last undo or redo began. */
  #returned: Array<WhiteboardItem> = [];

  constructor(model: BoardModel, rules: BoardEditRules) {
    this.#ydoc = model.ydoc;
    this.#model = model;
    this.#rules = rules;
    this.#undo = new Y.UndoManager(whiteboardUndoScope(this.#ydoc), {
      trackedOrigins: new Set([undoable]),
      // Steps are split here, by gesture, not by Yjs's own timer.
      captureTimeout: Number.POSITIVE_INFINITY,
    });
    this.#stopWatching = model.subscribe(({ items, local }) => {
      if (!local) return;
      for (const { id, before, after } of items) {
        const deleted = this.#deleted.get(id);
        if (before === null && deleted !== undefined) this.#returned.push(deleted);
        if (before !== null && after === null) this.#deleted.set(id, before);
      }
    });
  }

  destroy(): void {
    this.#stopWatching();
    this.#undo.destroy();
  }

  get canUndo(): boolean {
    return this.#undo.canUndo();
  }

  get canRedo(): boolean {
    return this.#undo.canRedo();
  }

  /** Takes back the last step; `false` when there is none, or the board has no room for what it brings back. */
  undo(): boolean {
    if (!this.#allowsRestoring(this.#undo.undoStack)) return false;
    this.#typing = null;
    return this.#restoreWhole(() => this.#undo.undo() !== null);
  }

  /** {@link undo}, for the step last taken back. */
  redo(): boolean {
    if (!this.#allowsRestoring(this.#undo.redoStack)) return false;
    this.#typing = null;
    return this.#restoreWhole(() => this.#undo.redo() !== null);
  }

  /** Whether the board has room for the last step of `stack` run backwards; what only removes always fits. */
  #allowsRestoring(stack: ReadonlyArray<Y.UndoManager["undoStack"][number]>): boolean {
    if (!this.#rules.canEdit()) return false;
    const bytes = bytesToRestore(this.#ydoc, stack);
    return bytes <= 0 || this.#allowsChanging(bytes);
  }

  /**
   * Runs an undo or a redo, and completes the items it brings back. Yjs
   * leaves out an entry someone else changed at the moment of the delete, a
   * box for one, and without it the item would be there and never show.
   */
  #restoreWhole(run: () => boolean): boolean {
    this.#returned = [];
    const done = run();
    const returned = this.#returned;
    this.#returned = [];
    if (returned.length === 0) return done;
    const whole = new Y.Doc();
    addWhiteboardItems(whole, returned);
    const items = this.#ydoc.getMap<unknown>(whiteboardRootNames.items);
    this.#ydoc.transact(() => {
      for (const [id, from] of whole.getMap<unknown>(whiteboardRootNames.items).entries()) {
        const to = items.get(id);
        if (!(from instanceof Y.Map) || !(to instanceof Y.Map)) continue;
        for (const [key, value] of (from as Y.Map<unknown>).entries()) {
          if (!to.has(key)) to.set(key, value instanceof Y.Text ? value.clone() : value);
        }
      }
    }, lasting);
    whole.destroy();
    return done;
  }

  /** Runs `write` as one undo step; `false` when the person may not edit. */
  #step(write: () => void): boolean {
    if (!this.#rules.canEdit()) return false;
    this.#typing = null;
    this.#undo.stopCapturing();
    this.#ydoc.transact(write, undoable);
    return true;
  }

  /** Whether the person may add `items` and the board has room for them; says why when it is full. */
  allowsAdding(items: ReadonlyArray<NewWhiteboardItem>): boolean {
    if (!this.#rules.canEdit()) return false;
    if (this.#model.storedCount + items.length > whiteboardMaxItems) {
      this.#rules.refuse(boardRefusals.tooManyItems);
      return false;
    }
    if (!this.#rules.hasRoom(bytesOf(items))) {
      this.#rules.refuse(boardRefusals.tooLarge);
      return false;
    }
    return true;
  }

  /**
   * Adds items in front of everything, and answers their ids; `null` when
   * the board has no room or the person may not edit.
   */
  add(
    items: ReadonlyArray<NewWhiteboardItem>,
    options: {
      /** Gives each the size its text needs; for text not laid out before. */
      readonly fitText?: boolean;
    } = {},
  ): ReadonlyArray<string> | null {
    if (!this.allowsAdding(items)) return null;
    let ids: ReadonlyArray<string> | null = null;
    this.#step(() => {
      ids = addWhiteboardItems(this.#ydoc, items, undoable);
      if (options.fitText === true) for (const id of ids ?? []) this.#fitText(id);
    });
    this.#added = { ids: ids ?? [], step: this.#undo.undoStack.at(-1) };
    return ids;
  }

  /** Adds a frame behind everything, so it never covers what it is drawn around. */
  addFrame(box: WhiteboardBox): string | null {
    const lowest = this.#model.ordered[0]?.item.order ?? null;
    const [order] = whiteboardOrderKeysBetween(null, lowest, 1);
    const ids = this.add([
      { type: "frame", box, color: "white", text: "", ...(order === undefined ? {} : { order }) },
    ]);
    return ids?.[0] ?? null;
  }

  /** Whether the person may change items and a change of about `bytes` fits; says why when it does not. */
  #allowsChanging(bytes: number): boolean {
    if (!this.#rules.canEdit()) return false;
    if (this.#rules.hasRoomToChange(bytes)) return true;
    this.#rules.refuse(boardRefusals.tooLarge);
    return false;
  }

  #bytesToMove(ids: ReadonlyArray<string>): number {
    return ids.reduce((sum, id) => {
      const item = this.#model.item(id);
      if (item?.type !== "arrow") return sum + boxBytes;
      const free = [item.from, item.to].filter(
        ({ itemId }) => itemId === null || this.#model.targetOf(itemId) === null,
      );
      return sum + free.length * arrowEndBytes;
    }, 0);
  }

  #bytesToReorder(ids: ReadonlyArray<string>): number {
    // All of them at once keep the order they have.
    return ids.length < this.#model.storedCount ? ids.length * entryBytes : 0;
  }

  #bytesToStyle(ids: ReadonlyArray<string>, { fontSize, ...others }: WhiteboardStylePatch): number {
    const each = Object.keys(others).length * entryBytes;
    const isText = (id: string) => this.#model.item(id)?.type === "text";
    const texts = fontSize === undefined ? 0 : ids.filter(isText).length;
    return ids.length * each + texts * (entryBytes + boxBytes);
  }

  /** Ends a drag: moves `ids`, and brings `raised` in front. */
  move(ids: Iterable<string>, dx: number, dy: number, raised: Iterable<string>): void {
    const [moved, inFront] = [[...ids], [...raised]];
    if (!this.#allowsChanging(this.#bytesToMove(moved) + this.#bytesToReorder(inFront))) return;
    this.#step(() => {
      moveWhiteboardItems(this.#ydoc, moved, dx, dy, undoable);
      reorderWhiteboardItems(this.#ydoc, inFront, "front", undoable);
    });
  }

  setBox(id: string, box: WhiteboardBox, fontSize?: number): void {
    if (!this.#allowsChanging(entryBytes + boxBytes)) return;
    this.#step(() => {
      if (fontSize !== undefined) {
        styleWhiteboardItems(this.#ydoc, [id], { fontSize: clampFontSize(fontSize) }, undoable);
      }
      setWhiteboardItemBoxes(this.#ydoc, new Map([[id, box]]), undoable);
      this.#fitText(id);
    });
  }

  setArrowEnd(id: string, end: "from" | "to", value: WhiteboardArrowEnd): void {
    if (!this.#allowsChanging(arrowEndBytes + arrowTargetBytes)) return;
    this.#step(() => setWhiteboardArrowEnd(this.#ydoc, id, end, value, undoable));
  }

  /** Answers whether it did: `false` when the person may not edit or the board is full. */
  style(ids: Iterable<string>, patch: WhiteboardStylePatch): boolean {
    const all = [...ids];
    if (!this.#allowsChanging(this.#bytesToStyle(all, patch))) return false;
    return this.#step(() => {
      styleWhiteboardItems(this.#ydoc, all, patch, undoable);
      if (patch.fontSize !== undefined) for (const id of all) this.#fitText(id);
    });
  }

  /** Points a card at another part of its document. */
  setCardTarget(id: string, target: WhiteboardCardTarget): void {
    if (!this.#allowsChanging(entryBytes + JSON.stringify(target).length)) return;
    this.#step(() => setWhiteboardCardTarget(this.#ydoc, id, target, undoable));
  }

  reorder(ids: Iterable<string>, to: "front" | "back"): void {
    const all = [...ids];
    if (!this.#allowsChanging(this.#bytesToReorder(all))) return;
    this.#step(() => reorderWhiteboardItems(this.#ydoc, all, to, undoable));
  }

  delete(ids: Iterable<string>): void {
    this.#step(() => deleteWhiteboardItems(this.#ydoc, ids, undoable));
  }

  /**
   * Takes back an item its maker left empty. Not a step of its own: undo
   * then goes on to what came before the item. When adding it was the last
   * step, that goes too, or undo would be offered with nothing to take back.
   */
  discard(id: string): void {
    if (!this.#rules.canEdit()) return;
    this.#typing = null;
    deleteWhiteboardItems(this.#ydoc, [id], lasting);
    const { undoStack } = this.#undo;
    const added = this.#added;
    if (added?.ids.length === 1 && added.ids[0] === id && undoStack.at(-1) === added.step) {
      undoStack.pop();
    }
  }

  setLook(look: WhiteboardLook): void {
    if (this.#allowsChanging(entryBytes)) setWhiteboardLook(this.#ydoc, look, lasting);
  }

  /**
   * Runs `write`, which changes the text of `id`, and gives the item the
   * size its text then needs. Typing on without a long pause stays one
   * undo step.
   */
  type(id: string, write: (text: Y.Text, origin: unknown) => void): void {
    if (!this.#rules.canEdit()) return;
    const text = whiteboardItemText(this.#ydoc, id);
    if (text === undefined) return;
    const now = (this.#rules.now ?? Date.now)();
    const goesOn =
      this.#typing?.id === id && now - this.#typing.at < typingPauseMs && this.#undo.canUndo();
    if (!goesOn) this.#undo.stopCapturing();
    this.#ydoc.transact(() => {
      write(text, undoable);
      this.#fitText(id);
    }, undoable);
    this.#typing = { id, at: now };
  }

  /**
   * Whether a text may change from `current` to `next`; says why when not.
   * One longer than a text can be is allowed, and told of: writing it cuts it.
   */
  allowsText(next: string, current: string): boolean {
    const { inserted, grownBy } = textChange(current, next.slice(0, whiteboardMaxTextLength));
    if (inserted !== "") {
      const fits =
        grownBy > 0 ? this.#rules.hasRoom(grownBy) : this.#rules.hasRoomToChange(entryBytes);
      if (!fits) {
        this.#rules.refuse(boardRefusals.tooLarge);
        return false;
      }
    }
    if (next.length > whiteboardMaxTextLength) this.#rules.refuse(boardRefusals.textTooLong);
    return true;
  }

  /** Ends the current run of typing, so the next edit is a step of its own. */
  endTyping(): void {
    this.#typing = null;
  }

  #fitText(id: string) {
    const items = this.#ydoc.getMap<unknown>(whiteboardRootNames.items);
    const item = readWhiteboardItem(id, items.get(id));
    const box = item === null ? null : boxFittingText(item, this.#rules.measure);
    if (box !== null) setWhiteboardItemBoxes(this.#ydoc, new Map([[id, box]]), undoable);
  }
}

/**
 * What a change adds to the document as the server keeps it, the old value's
 * trace included. Little for one item, but thousands at once outgrow the part
 * kept free. Each is what was measured and about half again: 14 bytes for a
 * colour, a font size, an order key or a box (19 when whole numbers become
 * quarters), and 11 for an arrow's free end.
 */
const entryBytes = 20;
const boxBytes = 27;
const arrowEndBytes = 18;
/** An arrow's end that takes hold of an item stores that item's id too. */
const arrowTargetBytes = 80;

/** An item's order key among many others can be this much longer than alone. */
const orderKeyBytes = 16;

/** How many bytes `items` take in the document: they are written into an empty one to see. */
const bytesOf = (items: ReadonlyArray<NewWhiteboardItem>): number => {
  const alone = new Y.Doc();
  addWhiteboardItems(alone, items);
  const bytes = Y.encodeStateAsUpdate(alone).byteLength + items.length * orderKeyBytes;
  alone.destroy();
  return bytes;
};

/** The box `item` needs for its text; `null` for one whose box is not up to its text. */
export const boxFittingText = (
  item: WhiteboardItem,
  measure: MeasureText,
): WhiteboardBox | null => {
  if (item.type === "sticky" || item.type === "shape") {
    return boxHoldingText(item, item.box, measure);
  }
  if (item.type !== "text") return null;
  const { width, height } = headingSize(item.text, item.fontSize, measure);
  return [item.box[0], item.box[1], width, height];
};
