import type { BoardController } from "./boardController.ts";
import type { PointerInput } from "./gestures.ts";
import type { BoardTool } from "./tools.ts";
import { pannedBy, zoomedTo } from "./view.ts";

/** A finger that moves less than this is still a tap, in screen pixels. */
const tapReach = 8;
const holdMs = 500;
const doubleTapMs = 300;
const doubleTapReach = 24;
/**
 * Two fingers never land at the same moment. What the first one began this
 * short a time ago was the start of a pinch, and is given up; what took
 * longer was meant, and is kept.
 */
const meantAfterMs = 250;
/** Fingers closer than this zoom no further: a tiny distance would make huge steps. */
const smallestSpread = 24;

/** Tools that draw between two places. A tap with the others puts an item down, and a drag moves the view. */
const drawingTools: ReadonlySet<BoardTool> = new Set(["shape", "arrow", "frame"]);

/** A finger that rested this long before it left throws nothing. */
const throwWithinMs = 80;

type State =
  | { readonly kind: "idle" }
  /** One finger rests; what it does is not decided yet. */
  | { readonly kind: "pressed"; readonly id: number; readonly start: PointerInput; held: boolean }
  | { readonly kind: "pan"; readonly id: number }
  /** One finger draws or drags: the board's own gesture runs. */
  | { readonly kind: "gesture"; readonly id: number; readonly since: number }
  | { readonly kind: "pinch"; readonly ids: readonly [number, number] };

const idle: State = { kind: "idle" };

const between = (a: PointerInput, b: PointerInput) => ({
  middle: [(a.x + b.x) / 2, (a.y + b.y) / 2] as const,
  spread: Math.max(smallestSpread, Math.hypot(a.x - b.x, a.y - b.y)),
});

/**
 * What fingers on the board mean, without the DOM. One finger drags the
 * item it starts on, draws with a drawing tool, and otherwise moves the
 * view; two move and zoom it whatever the tool.
 */
export class TouchGestures {
  readonly #board: BoardController;
  readonly #now: () => number;
  readonly #fingers = new Map<number, PointerInput>();
  #state: State = idle;
  #holdTimer: ReturnType<typeof setTimeout> | undefined;
  /** Where the finger that moves the view was, a moment ago. */
  #trail: Array<{ readonly at: PointerInput; readonly when: number }> = [];
  #lastTap: { readonly at: PointerInput; readonly when: number } | null = null;

  constructor(board: BoardController, now: () => number = () => performance.now()) {
    this.#board = board;
    this.#now = now;
  }

  get isActive(): boolean {
    return this.#fingers.size > 0;
  }

  /** `inField`: on the text being typed, where one finger is the text field's own. */
  down(id: number, input: PointerInput, inField = false): void {
    this.#fingers.set(id, input);
    this.#trail = [];
    this.#board.holdView();
    const [first, second] = this.#fingers.keys();
    if (this.#fingers.size === 2 && first !== undefined && second !== undefined) {
      this.#leaveOneFinger(this.#fingers.get(first), false);
      this.#lastTap = null;
      this.#state = { kind: "pinch", ids: [first, second] };
      return;
    }
    if (this.#fingers.size > 1 || inField) return;
    if (this.#board.tool === "pen") {
      this.#begin(id, input);
      return;
    }
    this.#state = { kind: "pressed", id, start: input, held: false };
    if (this.#board.tool === "select" && this.#board.editing === null) {
      this.#holdTimer = setTimeout(() => this.#hold(), holdMs);
    }
  }

  move(id: number, input: PointerInput): void {
    const before = this.#fingers.get(id);
    if (before === undefined) return;
    this.#fingers.set(id, input);
    const state = this.#state;
    switch (state.kind) {
      case "pressed":
        if (state.id === id) this.#decide(state, input);
        break;
      case "pan":
        if (state.id === id) this.#pan(before, input);
        break;
      case "gesture":
        if (state.id === id) this.#board.pointerMove(input);
        break;
      case "pinch":
        if (state.ids.includes(id)) this.#pinch(state.ids, id, before);
        break;
      default:
        break;
    }
  }

  up(id: number, input: PointerInput): void {
    if (!this.#fingers.delete(id)) return;
    const state = this.#state;
    if (state.kind === "pinch") {
      this.#lift();
      return;
    }
    if (state.kind === "idle" || state.id !== id) return;
    this.#state = idle;
    clearTimeout(this.#holdTimer);
    if (state.kind === "pan") this.#throw(input);
    else if (state.kind === "gesture") this.#board.pointerUp(input);
    else if (state.kind === "pressed" && !state.held) this.#tap(state.start);
  }

  /** The system took the finger away: a palm, or a gesture of its own. */
  cancel(id: number): void {
    const last = this.#fingers.get(id);
    this.#fingers.delete(id);
    const state = this.#state;
    if (last === undefined || state.kind === "idle") return;
    if (state.kind === "pinch") this.#lift();
    else if (state.id === id) this.#leaveOneFinger(last, true);
  }

  /** No finger will be heard of again: the app went away, or a stylus took over. */
  interrupt(keepsStroke: boolean): void {
    if (this.#state.kind === "gesture") {
      const last = this.#fingers.get(this.#state.id);
      this.#end(last, keepsStroke && this.#board.gestureKind === "pen");
    }
    clearTimeout(this.#holdTimer);
    this.#fingers.clear();
    this.#state = idle;
    this.#lastTap = null;
  }

  #pan(before: PointerInput, input: PointerInput) {
    const now = this.#now();
    this.#trail = this.#trail.filter(({ when }) => now - when <= throwWithinMs);
    this.#trail.push({ at: input, when: now });
    this.#board.panBy(before.x - input.x, before.y - input.y);
  }

  #throw(input: PointerInput) {
    const now = this.#now();
    const from = this.#trail.find(({ when }) => now - when <= throwWithinMs);
    this.#trail = [];
    if (from === undefined || now === from.when) return;
    const passed = now - from.when;
    this.#board.throwView((input.x - from.at.x) / passed, (input.y - from.at.y) / passed);
  }

  #begin(id: number, start: PointerInput) {
    this.#board.pointerDown(start);
    this.#state = { kind: "gesture", id, since: this.#now() };
  }

  /** The finger moved too far for a tap. */
  #decide({ id, start, held }: Extract<State, { kind: "pressed" }>, input: PointerInput) {
    if (Math.hypot(input.x - start.x, input.y - start.y) < tapReach) return;
    clearTimeout(this.#holdTimer);
    this.#lastTap = null;
    const board = this.#board;
    const drags =
      board.tool === "select" ? board.canDragAt(start, held) : drawingTools.has(board.tool);
    if (!drags) {
      this.#state = { kind: "pan", id };
      return;
    }
    this.#begin(id, start);
    board.pointerMove(input);
  }

  #hold() {
    const state = this.#state;
    if (state.kind !== "pressed") return;
    this.#lastTap = null;
    if (this.#board.toggleAt(state.start)) state.held = true;
    else this.#begin(state.id, state.start);
  }

  #tap(input: PointerInput) {
    const last = this.#lastTap;
    this.#lastTap = null;
    if (this.#board.tool !== "select") {
      this.#board.pointerDown(input);
      this.#board.pointerUp(input);
      return;
    }
    const isSecond =
      last !== null &&
      this.#now() - last.when <= doubleTapMs &&
      Math.hypot(input.x - last.at.x, input.y - last.at.y) <= doubleTapReach;
    const fellOn = this.#board.tap(input);
    if (fellOn !== "board") return;
    if (isSecond) this.#board.doubleClick(input);
    else this.#lastTap = { at: input, when: this.#now() };
  }

  #pinch(ids: readonly [number, number], moved: number, before: PointerInput) {
    const [first, second] = ids.map((id) => this.#fingers.get(id));
    if (first === undefined || second === undefined) return;
    const was = moved === ids[0] ? between(before, second) : between(first, before);
    const is = between(first, second);
    const { view } = this.#board;
    const panned = pannedBy(view, was.middle[0] - is.middle[0], was.middle[1] - is.middle[1]);
    this.#board.setView(zoomedTo(panned, is.middle, (view.zoom * is.spread) / was.spread));
  }

  /** One finger of a pinch left: those that stay go on moving the view, and never draw. */
  #lift() {
    const [first, second] = this.#fingers.keys();
    if (first === undefined) this.#state = idle;
    else if (second === undefined) this.#state = { kind: "pan", id: first };
    else this.#state = { kind: "pinch", ids: [first, second] };
  }

  /** Ends what one finger was doing, before its time. */
  #leaveOneFinger(last: PointerInput | undefined, isCancelled: boolean) {
    const state = this.#state;
    clearTimeout(this.#holdTimer);
    this.#state = idle;
    if (state.kind !== "gesture") return;
    const kind = this.#board.gestureKind;
    const canKeep = kind === "pen" || (!isCancelled && (kind === "move" || kind === "resize"));
    this.#end(last, canKeep && this.#now() - state.since >= meantAfterMs);
  }

  #end(last: PointerInput | undefined, isKept: boolean) {
    // The last move's places are in a stroke already.
    if (isKept && last !== undefined) this.#board.pointerUp({ ...last, passed: [] });
    else this.#board.cancelGesture();
  }
}
