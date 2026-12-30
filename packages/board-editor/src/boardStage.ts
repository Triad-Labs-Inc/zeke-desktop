import type { DocBoardCursor } from "@zeke/shared/docSyncProtocol";
import type { WhiteboardCard, WhiteboardPoint } from "@zeke/shared/whiteboard";
import type * as Y from "yjs";
import { whiteboardItemText } from "@zeke/doc-format/whiteboardEditing";
import { BoardController } from "./boardController.ts";
import {
  type BoardPart,
  type BoardPictureOptions,
  boardPartOf,
  drawBoardPicture,
} from "./boardPicture.ts";
import { boardThemes } from "./boardTheme.ts";
import type { BoardCardSource } from "./cards.ts";
import {
  boardClipboardType,
  decodeCopiedItems,
  encodeCopiedItems,
  plainTextOf,
} from "./clipboard.ts";
import type { BoardNewComment } from "./comments.ts";
import { grown, intersects } from "./geometry.ts";
import type { PointerInput } from "./gestures.ts";
import { ItemPainter } from "./itemPainter.ts";
import { isOwnKey, keyCommand } from "./keyboard.ts";
import { type BoardPictureHost, PictureStore } from "./pictures.ts";
import { ScenePainter } from "./scenePainter.ts";
import { TextBinding } from "./textBinding.ts";
import { TouchGestures } from "./touch.ts";
import {
  boardFonts,
  boxTextPadding,
  cssFont,
  frameTitleFonts,
  frameTitleFontSize,
  frameTitleGap,
  frameTitleHeight,
  headingMaxWidth,
  makeTextMeasurer,
  type MeasureText,
  textAreaOf,
} from "./textLayout.ts";
import { type BoardView, toBoard, toScreen, visibleBounds, wheelZoomFactor } from "./view.ts";

/** The elements a board lives in (`BoardEditor.tsx`). */
export interface BoardElements {
  /** Holds everything, the controls too: keys and pasting are heard here. */
  readonly root: HTMLElement;
  /** What is pressed, scrolled and focused. */
  readonly surface: HTMLElement;
  readonly scene: HTMLCanvasElement;
  readonly over: HTMLCanvasElement;
  readonly field: HTMLTextAreaElement;
}

export interface BoardStageOptions {
  readonly elements: BoardElements;
  readonly ydoc: Y.Doc;
  readonly boardId: string | undefined;
  readonly canEdit: boolean;
  readonly onCursor: (cursor: DocBoardCursor | null) => void;
  readonly onComment: (comment: BoardNewComment) => void;
  /** Called after each redraw, so controls placed over the board can follow it. */
  readonly onDrawn: (view: BoardView) => void;
}

/** On a screen denser than this, more pixels cost time and show nothing. */
const maxPixelRatio = 3;
const lineScroll = 16;
/** The zoom rests when it did not move for this long. */
const zoomRestMs = 120;
/** A hand rests on the screen a moment before and after its stylus does: such touches are not meant. */
const stylusRestMs = 500;

/** Stands in where the page cannot draw, and so not measure. */
const estimate: MeasureText = (text, font) => text.length * (0.55 + font.spacing);

/** Stands for a picture not stored yet, to ask whether the board has room for one. */
const unplacedPicture = { type: "picture", box: [0, 0, 1, 1], assetId: "" } as const;

const pictureTypes = /^image\/(png|jpeg|gif|webp)$/;

/** How far off the screen a card is asked for already, in screen pixels. */
const nearScreen = 300;
/** A card smaller than this on the screen shows nothing to read, and is not asked for. */
const smallestAskedFor = 60;

const longestLink = 512;

/** The one address `text` is; `null` for any other text. */
const linkIn = (text: string): string | null => {
  const link = text.trim();
  return link.length <= longestLink && /^https?:\/\/\S+$/i.test(link) ? link : null;
};

const notACard =
  "Only docs, decks, sheets and messages from this workspace can be put on a board as cards.";

/** Not every browser and web view can tell the places a pointer passed between two events. */
const coalescedOf = (event: {
  readonly getCoalescedEvents?: () => ReadonlyArray<PointerEvent>;
}): ReadonlyArray<PointerEvent> => event.getCoalescedEvents?.() ?? [];

/** Whether `button`, the left or the middle one, is down. */
const isButtonHeld = (event: PointerEvent, button: number): boolean =>
  (event.buttons & (button === 1 ? 4 : 1)) !== 0;

/**
 * A board in the page: hears the pointer, the wheel, keys and the
 * clipboard, holds the text field over the item being typed in, and
 * redraws the canvases when something changed.
 */
export class BoardStage {
  readonly controller: BoardController;
  readonly #elements: BoardElements;
  readonly #options: BoardStageOptions;
  readonly #pictures: PictureStore;
  readonly #items: ItemPainter | null;
  readonly #painter: ScenePainter | null;
  readonly #stop = new AbortController();
  readonly #resizing: ResizeObserver;
  readonly #motion: MediaQueryList;
  #pictureHost: BoardPictureHost | null = null;
  readonly #measure: MeasureText;
  #stopCards: (() => void) | null = null;
  #density: MediaQueryList | null = null;
  #frame: number | null = null;
  /** Draws every word again after the zoom moved. */
  #restTimer: ReturnType<typeof setTimeout> | undefined;
  #sceneChanged = true;
  #pixelRatio = 1;
  #spaceHeld = false;
  #lastPointer: PointerInput | null = null;
  /** The pointer whose press began the gesture in progress, and its button. */
  #press: { readonly pointerId: number; readonly button: number } | null = null;
  readonly #touch: TouchGestures;
  /** When a stylus was last heard of. */
  #stylusAt = Number.NEGATIVE_INFINITY;
  #binding: TextBinding | null = null;
  #returnFocusTo: HTMLElement | null = null;

  constructor(options: BoardStageOptions) {
    this.#options = options;
    const { elements } = options;
    this.#elements = elements;
    // Drawn whole each time, so it needs no transparency of its own.
    const scene = elements.scene.getContext("2d", { alpha: false });
    const over = elements.over.getContext("2d");
    this.#pictures = new PictureStore(() => this.#redraw(true));
    const measurer =
      scene === null
        ? null
        : makeTextMeasurer(document.createElement("canvas").getContext("2d") ?? scene);
    this.#items =
      scene === null || measurer === null
        ? null
        : new ItemPainter(scene, measurer.measure, this.#pictures, {
            cardOf: (card) => this.controller.cardOf(card),
            onSharper: () => this.#redraw(true),
          });
    this.#measure = measurer?.measure ?? estimate;
    this.#painter =
      scene === null || over === null || this.#items === null
        ? null
        : new ScenePainter(scene, over, this.#items);
    this.controller = new BoardController({
      ydoc: options.ydoc,
      boardId: options.boardId,
      canEdit: options.canEdit,
      measure: this.#measure,
      onCursor: options.onCursor,
      onComment: options.onComment,
      onRedraw: (sceneToo) => this.#redraw(sceneToo),
      onEditText: (id) => this.#editText(id),
    });
    this.#touch = new TouchGestures(this.controller);
    this.controller.model.subscribe(({ items }) => {
      for (const { id, after } of items) if (after === null) this.#items?.forgetItem(id);
    });

    this.#listen();
    this.#resizing = new ResizeObserver(() => this.#measureSurface());
    this.#resizing.observe(elements.surface);
    this.#motion = matchMedia("(prefers-reduced-motion: reduce)");
    this.#motion.addEventListener("change", this.#onMotion);
    this.#onMotion();
    this.#followDensity();
    this.#measureSurface();
    void Promise.all(
      boardFonts.map((font) => document.fonts.load(cssFont(font, 16), "Aé").catch(() => [])),
    ).then(() => {
      if (this.#stop.signal.aborted) return;
      measurer?.forget();
      this.#items?.forgetText();
      this.#redraw(true);
    });
  }

  destroy(): void {
    this.#stop.abort();
    this.controller.destroy();
    this.#resizing.disconnect();
    this.#motion.removeEventListener("change", this.#onMotion);
    this.#density?.removeEventListener("change", this.#followDensity);
    if (this.#frame !== null) cancelAnimationFrame(this.#frame);
    clearTimeout(this.#restTimer);
    this.#pictures.clear();
    this.#stopCards?.();
    this.#items?.forgetCards();
  }

  setPictures(host: BoardPictureHost | null): void {
    this.#pictureHost = host;
    this.#pictures.setHost(host);
    this.#redraw(true);
  }

  setCards(source: BoardCardSource | null): void {
    this.#stopCards?.();
    this.#stopCards =
      source?.subscribe(() => {
        this.#items?.keepCurrentCards((id) => this.#contentOf(id));
        this.controller.cardsChanged();
      }) ?? null;
    this.controller.setCards(source);
    this.#items?.keepCurrentCards((id) => this.#contentOf(id));
  }

  #contentOf(id: string) {
    const item = this.controller.model.item(id);
    const card = item?.type === "card" ? this.controller.cardOf(item) : null;
    return card?.status === "ready" ? card.content : null;
  }

  /** Tells the host which cards are worth asking for: those on the screen, and those about to be. */
  #showCards() {
    const { cardSource: cards, view, size, model } = this.controller;
    if (cards === null) return;
    const near = grown(visibleBounds(view, size), nearScreen / view.zoom);
    const [x, y] = [(near.left + near.right) / 2, (near.top + near.bottom) / 2];
    const shown: Array<{ readonly card: WhiteboardCard; readonly away: number }> = [];
    for (const { item, bounds } of model.cards) {
      const width = (bounds.right - bounds.left) * view.zoom;
      if (item.type !== "card" || width < smallestAskedFor || !intersects(bounds, near)) continue;
      const [dx, dy] = [(bounds.left + bounds.right) / 2 - x, (bounds.top + bounds.bottom) / 2 - y];
      shown.push({ card: item, away: Math.hypot(dx, dy) });
    }
    cards.show(shown.toSorted((a, b) => a.away - b.away).map(({ card }) => card.target));
  }

  /** The whole board, or what is selected, to export; `null` when there is nothing. */
  partToExport(which: "whole" | "selection"): BoardPart | null {
    const { model, selected } = this.controller;
    return boardPartOf(model, which === "whole" ? null : selected);
  }

  drawPicture(part: BoardPart, options: BoardPictureOptions): Promise<Blob> {
    const { model, cardOf } = this.controller;
    return drawBoardPicture(model, part, { ...options, cardOf, measure: this.#measure });
  }

  focus(): void {
    this.#elements.surface.focus({ preventScroll: true });
  }

  /** Stores picture files with the host and puts each on the board, from `at` on. */
  async addPictures(files: ReadonlyArray<File>, at?: WhiteboardPoint): Promise<void> {
    const host = this.#pictureHost;
    const { controller } = this;
    if (host?.upload === undefined || !controller.canEdit) return;
    const [x, y] = at ?? controller.placeForNew();
    let placed = 0;
    for (const file of files) {
      // An upload whose picture cannot be placed would stay in the host's storage unused.
      if (this.#stop.signal.aborted || !controller.canEdit) return;
      if (!pictureTypes.test(file.type)) {
        controller.notify("A board takes PNG, JPEG, GIF and WebP pictures.");
        continue;
      }
      if (!controller.edits.allowsAdding([unplacedPicture])) return;
      controller.announce("Adding a picture");
      let picture;
      try {
        picture = await host.upload(file);
      } catch {
        if (this.#stop.signal.aborted) return;
        controller.notify("The picture could not be added. Try again.");
        continue;
      }
      if (this.#stop.signal.aborted) return;
      if (picture === null) continue;
      controller.addPicture(picture, [x + placed * 32, y + placed * 32]);
      placed += 1;
    }
  }

  /** Whether the board takes one more picture: asked before one is picked, and said when it does not. */
  takesPicture(): boolean {
    return this.controller.edits.allowsAdding([unplacedPicture]);
  }

  showComment(id: string): boolean {
    // The list of comments may have opened beside the board just now, and taken some of its width.
    const { surface } = this.#elements;
    const { size } = this.controller;
    if (surface.clientWidth !== size.width || surface.clientHeight !== size.height) {
      this.#measureSurface();
    }
    return this.controller.showComment(id);
  }

  // Redrawing.

  #redraw(scene: boolean) {
    this.#sceneChanged ||= scene;
    this.#frame ??= requestAnimationFrame(this.#draw);
  }

  readonly #draw = (now: number) => {
    this.#frame = null;
    const { controller } = this;
    const next = controller.advance(now);
    const drawsScene = this.#sceneChanged || next.scene;
    this.#sceneChanged = false;
    if (controller.size.width > 0 && controller.size.height > 0) {
      if (drawsScene) {
        const isRough = this.#painter?.drawScene(controller, this.#pixelRatio) === true;
        clearTimeout(this.#restTimer);
        if (isRough) this.#restTimer = setTimeout(() => this.#redraw(true), zoomRestMs);
        this.#showCards();
      }
      this.#painter?.drawOver(controller, this.#pixelRatio);
      this.#placeField();
      this.#options.onDrawn(controller.view);
    }
    if (next.again) this.#redraw(false);
  };

  #measureSurface() {
    const { surface, scene, over } = this.#elements;
    const width = surface.clientWidth;
    const height = surface.clientHeight;
    this.#pixelRatio = Math.min(maxPixelRatio, window.devicePixelRatio || 1);
    for (const canvas of [scene, over]) {
      canvas.width = Math.round(width * this.#pixelRatio);
      canvas.height = Math.round(height * this.#pixelRatio);
    }
    this.controller.setSize({ width, height });
    // Resizing a canvas clears it: drawn at once, it never shows empty.
    this.#sceneChanged = true;
    if (this.#frame !== null) cancelAnimationFrame(this.#frame);
    this.#draw(performance.now());
  }

  readonly #followDensity = () => {
    this.#density?.removeEventListener("change", this.#followDensity);
    this.#density = matchMedia(`(resolution: ${window.devicePixelRatio || 1}dppx)`);
    this.#density.addEventListener("change", this.#followDensity);
    if (this.controller.size.width > 0) this.#measureSurface();
  };

  readonly #onMotion = () => {
    this.controller.setReducedMotion(this.#motion.matches);
  };

  // The text field.

  #editText(id: string | null) {
    const { field, surface, root } = this.#elements;
    this.#binding?.destroy();
    this.#binding = null;
    if (id === null) {
      const hadFocus = document.activeElement === field;
      field.hidden = true;
      field.value = "";
      if (hadFocus) (this.#returnFocusTo ?? surface).focus({ preventScroll: true });
      this.#returnFocusTo = null;
      return;
    }
    const text = whiteboardItemText(this.controller.model.ydoc, id);
    if (text === undefined) return;
    const focused = document.activeElement;
    this.#returnFocusTo =
      focused instanceof HTMLElement && root.contains(focused) && focused !== field
        ? focused.closest<HTMLElement>("[data-board-keys='own']")
        : null;
    field.hidden = false;
    const { edits } = this.controller;
    this.#binding = new TextBinding({
      field,
      text,
      edit: (write) => edits.type(id, write),
      allows: (next, current) => edits.allowsText(next, current),
      onChange: () => this.#placeField(),
      writesComposing: this.controller.isPhone,
    });
    this.#placeField();
    field.focus({ preventScroll: true });
    field.setSelectionRange(field.value.length, field.value.length);
  }

  /** Lays the field over the item's text: the same place, size, font and line breaks. */
  #placeField() {
    const { controller } = this;
    const { field } = this.#elements;
    const item = controller.editing === null ? null : controller.model.item(controller.editing);
    if (item === null || item.type === "arrow" || field.hidden) return;
    const { view } = controller;
    const { look } = controller.model;
    const theme = boardThemes[controller.theme];
    const box = controller.placement().boxes.get(item.id) ?? item.box;
    const [x, y, width, height] = box;
    const [left, top] = toScreen(view, [x, y]);
    const { style } = field;
    const place = (offsetX: number, offsetY: number) => {
      style.transform = `translate(${left + offsetX * view.zoom}px, ${top + offsetY * view.zoom}px) scale(${view.zoom})`;
    };
    if (item.type === "frame") {
      const size = frameTitleFontSize(view.zoom);
      const line = frameTitleHeight(view.zoom);
      place(0, -frameTitleGap - line);
      style.font = `${frameTitleFonts[look].weight} ${size}px/${line}px ${frameTitleFonts[look].family}`;
      Object.assign(style, {
        width: `${Math.max(width, 160)}px`,
        height: `${line}px`,
        padding: "0",
        textAlign: "left",
        whiteSpace: "pre",
        letterSpacing: "0",
        color: theme.texts.ink,
      });
      return;
    }
    const layout = this.#items?.textLayoutOf(item, box, look) ?? null;
    if (layout === null || !("text" in item)) return;
    const { size, lineHeight, font, lines } = layout;
    style.font = `${font.weight} ${size}px/${lineHeight}px ${font.family}`;
    style.letterSpacing = `${font.spacing * size}px`;
    if (item.type === "text") {
      place(0, 0);
      Object.assign(style, {
        width: `${headingMaxWidth(size)}px`,
        height: `${height + lineHeight}px`,
        padding: "0",
        textAlign: "left",
        whiteSpace: "pre-wrap",
        color: theme.texts[item.color],
      });
      return;
    }
    const isShape = item.type === "shape";
    const area = textAreaOf(item, box);
    const across = (width - area.width) / 2;
    const down = isShape ? Math.max(0, (height - lines.length * lineHeight) / 2) : boxTextPadding;
    place(across, 0);
    Object.assign(style, {
      width: `${area.width}px`,
      height: `${height}px`,
      padding: `${down}px 0 0`,
      textAlign: isShape ? "center" : "left",
      whiteSpace: "pre-wrap",
      color: theme.textOnFills[item.color],
    });
  }

  // Events.

  #listen() {
    const { root, surface, field } = this.#elements;
    const { signal } = this.#stop;
    const { controller } = this;
    // Pressing the canvas must not move the focus after the press opened the text field.
    surface.addEventListener(
      "mousedown",
      (event) => {
        if (event.target !== field) event.preventDefault();
      },
      { signal },
    );
    // The focus ring is for whoever came by Tab. The browser's own rule would also show it
    // to someone who typed in a sticky and goes on with the mouse.
    let byTab = false;
    document.addEventListener("keydown", (event) => (byTab = event.key === "Tab"), {
      signal,
      capture: true,
    });
    surface.addEventListener("focus", () => surface.toggleAttribute("data-by-tab", byTab), {
      signal,
    });
    surface.addEventListener("pointerdown", this.#onPointerDown, { signal });
    surface.addEventListener("pointermove", this.#onPointerMove, { signal });
    surface.addEventListener("pointerup", this.#onPointerUp, { signal });
    surface.addEventListener(
      "pointercancel",
      (event) => {
        this.#touch.cancel(event.pointerId);
        if (event.pointerId !== this.#press?.pointerId) return;
        this.#press = null;
        controller.cancelGesture();
      },
      { signal },
    );
    surface.addEventListener(
      "lostpointercapture",
      (event) => {
        // Follows every release too, which has let go of the press by then.
        this.#touch.cancel(event.pointerId);
        if (event.pointerId === this.#press?.pointerId) this.#interruptPress();
      },
      { signal },
    );
    surface.addEventListener(
      "touchstart",
      (event) => {
        // Keeps the browser's own answers to a finger away: selecting, its menus, the mouse events
        // it makes up after a tap, and moving the focus. In the text field they are wanted.
        if (event.target !== field) event.preventDefault();
      },
      { signal, passive: false },
    );
    surface.addEventListener(
      "pointerleave",
      (event) => {
        if (event.pointerType === "touch") return;
        if (controller.gestureKind === null || controller.gestureKind === "move") {
          this.#lastPointer = null;
        }
        if (controller.gestureKind === null) controller.pointerLeave();
      },
      { signal },
    );
    surface.addEventListener(
      "dblclick",
      (event) => {
        if (event.target !== field) controller.doubleClick(this.#inputOf(event));
      },
      { signal },
    );
    surface.addEventListener(
      "contextmenu",
      (event) => {
        if (event.target !== field) event.preventDefault();
      },
      { signal },
    );
    root.addEventListener("wheel", this.#onWheel, { signal, passive: false });
    root.addEventListener("keydown", this.#onKeyDown, { signal });
    root.addEventListener("keyup", this.#onKeyUp, { signal });
    window.addEventListener(
      "blur",
      () => {
        this.#releaseKeys();
        // The window also hears a blur when a frame within it takes the focus.
        if (!document.hasFocus()) this.interrupt();
      },
      { signal },
    );
    // A closing window does not unmount the board: what waits is written now.
    window.addEventListener(
      "pagehide",
      () => {
        this.#releaseKeys();
        this.interrupt();
      },
      { signal },
    );
    surface.addEventListener("blur", this.#releaseKeys, { signal });
    root.addEventListener("copy", (event) => this.#onCopy(event, false), { signal });
    root.addEventListener("cut", (event) => this.#onCopy(event, true), { signal });
    root.addEventListener("paste", this.#onPaste, { signal });
    surface.addEventListener(
      "dragover",
      (event) => {
        const { dataTransfer: data } = event;
        const hasFiles = data?.types.includes("Files") === true;
        const hasLink = data?.types.includes("text/uri-list") === true && controller.cards !== null;
        if (data === null || !(hasFiles || hasLink)) return;
        event.preventDefault();
        const takes = controller.canEdit && (hasLink || this.#pictureHost?.upload !== undefined);
        // A link may be offered as a link alone.
        data.dropEffect = !takes
          ? "none"
          : /^(link|linkMove)$/.test(data.effectAllowed)
            ? "link"
            : "copy";
      },
      { signal },
    );
    surface.addEventListener("drop", this.#onDrop, { signal });
    field.addEventListener("keydown", this.#onFieldKeyDown, { signal });
    field.addEventListener(
      "beforeinput",
      (event) => {
        // The field's own history knows nothing of the others' edits.
        if (event.inputType === "historyUndo" || event.inputType === "historyRedo") {
          event.preventDefault();
          if (event.inputType === "historyUndo") controller.undo();
          else controller.redo();
        }
      },
      { signal },
    );
    field.addEventListener("scroll", () => field.scrollTo(0, 0), { signal });
    field.addEventListener(
      "blur",
      () => {
        // Leaving the window keeps the field open; leaving for something else in it closes it.
        if (document.hasFocus() && this.#binding?.isComposing !== true) controller.stopEditing();
      },
      { signal },
    );
    field.addEventListener(
      "compositionend",
      () => {
        // A phone's keyboard may close before what it composed is settled: the field closes after.
        setTimeout(() => {
          const isLeft = document.hasFocus() && document.activeElement !== field;
          if (isLeft && !this.#stop.signal.aborted) controller.stopEditing();
        });
      },
      { signal },
    );
  }

  #inputOf(event: MouseEvent): PointerInput {
    const { left, top } = this.#elements.surface.getBoundingClientRect();
    const isPen = event instanceof PointerEvent && event.pointerType === "pen";
    const pressureOf = (at: PointerEvent) => (isPen ? at.pressure : null);
    const isPointer = event instanceof PointerEvent;
    const coalesced = isPointer && event.type === "pointermove" ? coalescedOf(event) : [];
    return {
      x: event.clientX - left,
      y: event.clientY - top,
      shift: event.shiftKey,
      alt: event.altKey,
      ...(isPointer && event.pointerType === "touch" ? { isFinger: true } : {}),
      pressure: isPointer ? pressureOf(event) : null,
      ...(coalesced.length === 0
        ? {}
        : {
            passed: coalesced.map((passed) => ({
              x: passed.clientX - left,
              y: passed.clientY - top,
              pressure: pressureOf(passed),
            })),
          }),
    };
  }

  readonly #onPointerDown = (event: PointerEvent) => {
    const { surface, field } = this.#elements;
    if (event.pointerType === "touch") {
      this.#onFingerDown(event);
      return;
    }
    if (event.pointerType === "pen") {
      this.#stylusAt = performance.now();
      // The hand that holds it may have touched the screen first.
      this.#touch.interrupt(false);
    }
    if (this.#touch.isActive || event.target === field) return;
    if (this.#isOtherPointer(event) && this.controller.gestureKind !== null) return;
    const pans = event.button === 1 || (event.button === 0 && this.#spaceHeld);
    if (event.button !== 0 && !pans) return;
    this.focus();
    surface.removeAttribute("data-by-tab");
    // A pointer that is gone by now cannot be captured, and needs no capture.
    if (event.isTrusted) surface.setPointerCapture(event.pointerId);
    const input = this.#inputOf(event);
    this.#lastPointer = input;
    this.controller.pointerDown(input, pans);
    this.#press =
      this.controller.gestureKind === null
        ? null
        : { pointerId: event.pointerId, button: event.button };
    this.#showPointer();
  };

  #onFingerDown(event: PointerEvent) {
    if (this.#press !== null || performance.now() - this.#stylusAt < stylusRestMs) return;
    const { surface, field } = this.#elements;
    const inField = event.target === field;
    // The focus stays in the text field until a tap elsewhere closes it: the view can move meanwhile.
    if (this.controller.editing === null) this.focus();
    surface.removeAttribute("data-by-tab");
    if (event.isTrusted && !inField) surface.setPointerCapture(event.pointerId);
    this.#touch.down(event.pointerId, this.#inputOf(event), inField);
  }

  #isOtherPointer(event: PointerEvent): boolean {
    return this.#press !== null && event.pointerId !== this.#press.pointerId;
  }

  readonly #onPointerMove = (event: PointerEvent) => {
    if (event.pointerType === "touch") {
      this.#touch.move(event.pointerId, this.#inputOf(event));
      return;
    }
    // One that only hovers has no hand resting beside it.
    if (event.pointerType === "pen" && event.buttons !== 0) this.#stylusAt = performance.now();
    if (this.#touch.isActive) return;
    if (this.#isOtherPointer(event)) return;
    // While another button is down too, letting go of the first one comes as a move.
    if (this.#press !== null && !isButtonHeld(event, this.#press.button)) {
      this.#release(event);
      return;
    }
    if (event.target === this.#elements.field && this.controller.gestureKind === null) {
      this.controller.pointerMove(this.#inputOf(event));
      return;
    }
    const input = this.#inputOf(event);
    this.#lastPointer = input;
    this.controller.pointerMove(input);
    this.#showPointer();
  };

  readonly #onPointerUp = (event: PointerEvent) => {
    if (event.pointerType === "touch") {
      this.#touch.up(event.pointerId, this.#inputOf(event));
      return;
    }
    if (event.pointerId !== this.#press?.pointerId) return;
    if (!isButtonHeld(event, this.#press.button)) this.#release(event);
  };

  #release(event: PointerEvent) {
    this.#press = null;
    const input = this.#inputOf(event);
    this.#lastPointer = input;
    this.controller.pointerUp(input);
    this.#showPointer();
  }

  /** Closes the text field, once its keyboard has put in what it still held. */
  finishTyping(): void {
    this.#elements.field.blur();
    if (this.#binding?.isComposing !== true) this.controller.stopEditing();
  }

  /** Ends what the pointer or the fingers are doing: their release will not be heard. */
  interrupt(): void {
    this.#touch.interrupt(true);
    this.#interruptPress();
  }

  /** Writes now what else would be written a little later, or once a keyboard is done composing. */
  settle(): void {
    this.#elements.field.blur();
    // Closing it writes what is still being composed.
    this.controller.stopEditing();
    this.interrupt();
    this.controller.settleNudge();
  }

  /** Ends the gesture of a press whose release will not be heard. */
  #interruptPress() {
    if (this.#press === null) return;
    this.#press = null;
    if (this.controller.gestureKind === "pen" && this.#lastPointer !== null) {
      // The last move's places are in the stroke already.
      this.controller.pointerUp({ ...this.#lastPointer, passed: [] });
    } else {
      this.controller.cancelGesture();
    }
    this.#showPointer();
  }

  #showPointer() {
    if (this.#lastPointer === null) return;
    this.#elements.surface.style.cursor = this.controller.pointerLook(
      this.#lastPointer,
      this.#spaceHeld,
    );
  }

  readonly #onWheel = (event: WheelEvent) => {
    // A popup over the board scrolls itself.
    if (event.target instanceof Element && event.target.closest("[data-board-popup]") !== null) {
      return;
    }
    event.preventDefault();
    const unit =
      event.deltaMode === WheelEvent.DOM_DELTA_LINE
        ? lineScroll
        : event.deltaMode === WheelEvent.DOM_DELTA_PAGE
          ? this.controller.size.height
          : 1;
    if (event.ctrlKey || event.metaKey) {
      const { x, y } = this.#inputOf(event);
      this.controller.zoomBy(wheelZoomFactor(event.deltaY * unit), [x, y]);
      return;
    }
    const sideways = event.shiftKey && event.deltaX === 0;
    this.controller.panBy(
      (sideways ? event.deltaY : event.deltaX) * unit,
      sideways ? 0 : event.deltaY * unit,
    );
  };

  readonly #onKeyDown = (event: KeyboardEvent) => {
    if (event.defaultPrevented || event.isComposing || isOwnKey(event.target, event.key)) return;
    if (event.key === " " && !event.metaKey && !event.ctrlKey) {
      event.preventDefault();
      this.#spaceHeld = true;
      this.#showPointer();
      return;
    }
    if (keyCommand(this.controller, event)) event.preventDefault();
    this.#showPointer();
  };

  readonly #onKeyUp = (event: KeyboardEvent) => {
    if (event.key === " ") this.#releaseKeys();
    if (event.key.startsWith("Arrow")) this.controller.settleNudge();
  };

  readonly #releaseKeys = () => {
    this.#spaceHeld = false;
    this.controller.settleNudge();
    this.#showPointer();
  };

  readonly #onFieldKeyDown = (event: KeyboardEvent) => {
    const { controller } = this;
    const { editing } = controller;
    if (event.isComposing || editing === null) return;
    const item = controller.model.item(editing);
    const isDone =
      event.key === "Escape" ||
      (event.key === "Enter" && (event.metaKey || event.ctrlKey || item?.type === "frame"));
    if (isDone) {
      event.preventDefault();
      // Focus goes back to the board, not out of what the board lies in.
      event.stopPropagation();
      controller.stopEditing();
      return;
    }
    if (event.key === "Tab" && !event.shiftKey && item?.type === "sticky") {
      event.preventDefault();
      controller.addStickyBeside(editing);
      return;
    }
    const isCommand = event.metaKey || event.ctrlKey;
    const key = event.key.toLowerCase();
    if (isCommand && (key === "z" || key === "y")) {
      event.preventDefault();
      if (key === "y" || event.shiftKey) controller.redo();
      else controller.undo();
    }
  };

  #isInField(event: Event): boolean {
    return event.target instanceof HTMLElement && event.target.matches("input, textarea");
  }

  #onCopy(event: ClipboardEvent, cuts: boolean) {
    const copied = this.#isInField(event) ? null : this.controller.copied();
    if (copied === null || event.clipboardData === null) return;
    event.preventDefault();
    event.clipboardData.setData(boardClipboardType, encodeCopiedItems(copied));
    event.clipboardData.setData("text/plain", plainTextOf(copied.items));
    if (cuts) this.controller.deleteSelected();
  }

  readonly #onPaste = (event: ClipboardEvent) => {
    const { clipboardData: data } = event;
    if (data === null || this.#isInField(event) || !this.controller.canEdit) return;
    event.preventDefault();
    const copied = decodeCopiedItems(data.getData(boardClipboardType));
    if (copied !== null) {
      this.controller.pasteItems(copied);
      return;
    }
    const files = [...data.files].filter((file) => file.type.startsWith("image/"));
    if (files.length > 0 && this.#pictureHost?.upload !== undefined) void this.addPictures(files);
    else void this.#pasteText(data.getData("text/plain"));
  };

  /** A link to a document or message becomes a card; any other text is text. */
  async #pasteText(text: string): Promise<void> {
    const { controller } = this;
    const link = controller.cards === null ? null : linkIn(text);
    if (link === null) {
      controller.pasteText(text);
      return;
    }
    const at = controller.placeForNew();
    const target = await this.#readLink(link);
    if (this.#stop.signal.aborted) return;
    if (target === null) controller.pasteText(text, at);
    else controller.addCard(target, at);
  }

  async #readLink(link: string) {
    try {
      return (await this.controller.cards?.readLink(link)) ?? null;
    } catch {
      return null;
    }
  }

  readonly #onDrop = (event: DragEvent) => {
    const { dataTransfer: data } = event;
    const { controller } = this;
    const { x, y } = this.#inputOf(event);
    const at: WhiteboardPoint = toBoard(controller.view, [x, y]);
    const files = [...(data?.files ?? [])];
    if (files.length > 0) {
      event.preventDefault();
      void this.addPictures(files, at);
      return;
    }
    const [first] = (data?.getData("text/uri-list") ?? "")
      .split(/\r?\n/)
      .filter((line) => line !== "" && !line.startsWith("#"));
    if (first === undefined || controller.cards === null) return;
    event.preventDefault();
    if (!controller.canEdit) return;
    const link = linkIn(first);
    void (link === null ? Promise.resolve(null) : this.#readLink(link)).then((target) => {
      if (this.#stop.signal.aborted) return;
      if (target === null) controller.notify(notACard);
      else controller.addCard(target, at);
    });
  };
}
