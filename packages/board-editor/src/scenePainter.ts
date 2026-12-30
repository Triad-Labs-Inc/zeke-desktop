import type { WhiteboardPenPoint } from "@zeke/shared/whiteboard";
import type { BoardController } from "./boardController.ts";
import type { BoardEntry } from "./boardModel.ts";
import { type BoardTheme, boardThemes } from "./boardTheme.ts";
import { type Bounds, grown, holdsPoint, intersects } from "./geometry.ts";
import type { ItemPainter, ItemState, Paint } from "./itemPainter.ts";
import { strokeOutline } from "./penStroke.ts";
import {
  isPlacedElsewhere,
  noPlacement,
  placedBounds,
  placedCurve,
  type Placement,
} from "./placement.ts";
import type { ShownPerson } from "./remotePeople.ts";
import { cleanArrow, cleanOutline } from "./sketch.ts";
import { bodyFonts, cssFont, frameTitleGap, frameTitleHeight } from "./textLayout.ts";
import { arrowCurveOf } from "./arrowCurve.ts";
import { toScreen, visibleBounds } from "./view.ts";

const dotSpacing = 24;
/** Dots never stand closer than this on the screen: zoomed out, every other row goes. */
const minDotSpacing = 16;
/** The most items that get a soft shadow while carried; blurring many is slow. */
const maxLiftedShadows = 40;
/** The ring around what an agent changed, and how far its middle stands from the item; in screen pixels. */
const ringWidth = 2;
const ringRoom = 5;
/** How wide arrows are drawn, in the board's own units. */
const arrowWidth = 2;
/** A larger selection is outlined without room around each item, and paler. */
const manySelected = 400;

/**
 * With more items than this on the screen a new zoom each frame is drawn
 * roughly: everything on it is drawn anew at its new size, letters above
 * all, which takes longer than a frame on a dense screen.
 */
const manyInMotion = 30;

/** The dots, as one repeating tile. */
class DotGrid {
  #tile: { readonly key: string; readonly pattern: CanvasPattern } | null = null;

  draw(
    context: CanvasRenderingContext2D,
    theme: BoardTheme,
    view: { readonly x: number; readonly y: number; readonly zoom: number },
    pixelRatio: number,
    width: number,
    height: number,
  ): void {
    let spacing = dotSpacing * view.zoom;
    while (spacing < minDotSpacing) spacing *= 2;
    const wanted = spacing * pixelRatio;
    const size = Math.round(wanted);
    const pattern = this.#patternOf(context, theme, size, pixelRatio);
    if (pattern === null) return;
    const from = (at: number) => (((-at * view.zoom) % spacing) - spacing / 2) * pixelRatio;
    pattern.setTransform(
      new DOMMatrix([wanted / size, 0, 0, wanted / size, from(view.x), from(view.y)]),
    );
    context.fillStyle = pattern;
    context.fillRect(0, 0, width * pixelRatio, height * pixelRatio);
  }

  #patternOf(
    context: CanvasRenderingContext2D,
    theme: BoardTheme,
    size: number,
    pixelRatio: number,
  ): CanvasPattern | null {
    const key = `${theme.dot} ${size} ${pixelRatio}`;
    if (this.#tile?.key === key) return this.#tile.pattern;
    const tile = document.createElement("canvas");
    tile.width = size;
    tile.height = size;
    const inTile = tile.getContext("2d");
    if (inTile === null) return null;
    inTile.fillStyle = theme.dot;
    inTile.beginPath();
    inTile.arc(size / 2, size / 2, pixelRatio, 0, 2 * Math.PI);
    inTile.fill();
    const pattern = context.createPattern(tile, "repeat");
    if (pattern !== null) this.#tile = { key, pattern };
    return pattern;
  }
}

/** Draws the items, and what lies over them, on two canvases: a pointer moving redraws no item. */
export class ScenePainter {
  readonly #scene: CanvasRenderingContext2D;
  readonly #over: CanvasRenderingContext2D;
  readonly #items: ItemPainter;
  readonly #dots = new DotGrid();
  #lastZoom: number | null = null;

  constructor(scene: CanvasRenderingContext2D, over: CanvasRenderingContext2D, items: ItemPainter) {
    this.#scene = scene;
    this.#over = over;
    this.#items = items;
  }

  /** Whether it was drawn roughly, and is to be drawn again once the zoom rests. */
  drawScene(controller: BoardController, sharpRatio: number): boolean {
    const { view, size, model } = controller;
    const theme = boardThemes[controller.theme];
    const context = this.#scene;
    const placement = controller.placement();
    const shown = grown(visibleBounds(view, size), 40);
    // A frame's title stands over its bounds, so frames are looked for a little further down.
    const below = { ...shown, bottom: shown.bottom + frameTitleHeight(view.zoom) + frameTitleGap };
    const inPlace: Array<BoardEntry> = [];
    const raised: Array<BoardEntry> = [];
    for (const entry of model.within(below)) {
      if (!isPlacedElsewhere(placement, entry.id)) inPlace.push(entry);
    }
    const isZooming = this.#lastZoom !== null && this.#lastZoom !== view.zoom;
    this.#lastZoom = view.zoom;
    const isRough = isZooming && inPlace.length > manyInMotion;
    const pixelRatio = isRough ? Math.min(1, sharpRatio) : sharpRatio;
    const width = Math.round(size.width * pixelRatio);
    const height = Math.round(size.height * pixelRatio);
    if (context.canvas.width !== width || context.canvas.height !== height) {
      context.canvas.width = width;
      context.canvas.height = height;
    }

    this.#items.startDrawing();
    context.setTransform(1, 0, 0, 1, 0, 0);
    context.fillStyle = theme.board;
    context.fillRect(0, 0, size.width * pixelRatio, size.height * pixelRatio);
    this.#dots.draw(context, theme, view, pixelRatio, size.width, size.height);
    this.#toBoardUnits(context, controller, pixelRatio);
    const paint: Paint = { theme, look: model.look, zoom: view.zoom, pixelRatio, isRough };

    let isMixed = false;
    for (const id of [...placement.boxes.keys(), ...placement.arrows.keys()]) {
      const entry = model.get(id);
      if (entry === undefined || !intersects(placedBounds(model, placement, entry), shown)) {
        continue;
      }
      if (placement.raised.has(id)) raised.push(entry);
      else {
        inPlace.push(entry);
        isMixed = true;
      }
    }
    if (isMixed) inPlace.sort((a, b) => a.rank - b.rank);
    raised.sort((a, b) => a.rank - b.rank);
    for (const entry of inPlace) this.#drawEntry(controller, entry, placement, paint, false);
    const lifts = raised.length <= maxLiftedShadows;
    for (const entry of raised) this.#drawEntry(controller, entry, placement, paint, lifts);
    this.#drawCopies(controller, paint);
    this.#items.finishDrawing();
    return isRough;
  }

  #drawEntry(
    controller: BoardController,
    { id, item }: BoardEntry,
    placement: Placement,
    paint: Paint,
    lifted: boolean,
  ) {
    if (item.type === "arrow") {
      this.#items.draw(item, noState, paint, placedCurve(controller.model, placement, item));
      return;
    }
    const isEditing = controller.editing === id;
    this.#items.draw(
      item,
      {
        box: placement.boxes.get(id) ?? item.box,
        lifted,
        straight: lifted || isEditing || controller.selected.has(id),
        hidesText: isEditing,
      },
      paint,
      null,
    );
  }

  /** The copies someone is about to leave by dragging with alt. */
  #drawCopies(controller: BoardController, paint: Paint) {
    const { move } = controller.preview;
    if (move?.copies !== true) return;
    this.#scene.save();
    this.#scene.translate(move.dx, move.dy);
    const { model } = controller;
    const copies = [...move.ids].flatMap((id) => model.get(id) ?? []);
    copies.sort((a, b) => a.rank - b.rank);
    const lifts = copies.length <= maxLiftedShadows;
    for (const copy of copies) this.#drawEntry(controller, copy, noPlacement, paint, lifts);
    this.#scene.restore();
  }

  #toBoardUnits(context: CanvasRenderingContext2D, { view }: BoardController, pixelRatio: number) {
    const scale = view.zoom * pixelRatio;
    context.setTransform(scale, 0, 0, scale, -view.x * scale, -view.y * scale);
    context.lineCap = "round";
    context.lineJoin = "round";
  }

  drawOver(controller: BoardController, pixelRatio: number): void {
    const { size, view, model } = controller;
    const context = this.#over;
    context.setTransform(1, 0, 0, 1, 0, 0);
    context.clearRect(0, 0, size.width * pixelRatio, size.height * pixelRatio);
    this.#toBoardUnits(context, controller, pixelRatio);
    const theme = boardThemes[controller.theme];
    const pixel = 1 / view.zoom;
    const placement = controller.placement();
    const shown = visibleBounds(view, size);
    const { stroke, newBox, newArrow, marquee, target } = controller.preview;

    this.#drawChanged(controller, placement, theme, shown, pixel);
    if (stroke !== undefined) {
      this.#drawStroke(stroke.points, stroke.width, theme.strokes[stroke.color]);
    }
    if (newBox !== undefined) {
      const [x, y, width, height] = newBox.box;
      context.save();
      context.translate(x, y);
      context.strokeStyle = theme.outline;
      context.lineWidth = 2;
      context.stroke(new Path2D(cleanOutline(newBox.shape, width, height, 10)));
      context.restore();
    }
    if (newArrow !== undefined) {
      context.strokeStyle = theme.strokes.ink;
      context.lineWidth = 2;
      context.stroke(new Path2D(cleanArrow(arrowCurveOf(newArrow, model.targetOf))));
    }

    const people = controller.people.shown();
    for (const person of people) {
      if (person.stroke !== null) {
        const { points, width, color } = person.stroke;
        this.#drawStroke(points, width, theme.strokes[color]);
      }
      this.#drawHeld(controller, person, placement, shown, pixel);
    }
    this.#drawSelection(controller, placement, theme, shown, pixel);

    if (target !== undefined) {
      const entry = model.get(target);
      if (entry !== undefined) {
        context.strokeStyle = theme.selection;
        context.lineWidth = 3 * pixel;
        strokeAround(context, placedBounds(model, placement, entry), 5 * pixel, 6 * pixel);
      }
    }
    if (marquee !== undefined) {
      const { left, top, right, bottom } = marquee;
      context.fillStyle = theme.selectionFill;
      context.fillRect(left, top, right - left, bottom - top);
      context.strokeStyle = theme.selection;
      context.lineWidth = pixel;
      context.strokeRect(left, top, right - left, bottom - top);
    }

    context.setTransform(pixelRatio, 0, 0, pixelRatio, 0, 0);
    for (const person of people) this.#drawPointer(controller, person, placement, theme);
  }

  #drawStroke(points: ReadonlyArray<WhiteboardPenPoint>, width: number, color: string) {
    this.#over.fillStyle = color;
    this.#over.fill(pathOf(strokeOutline(points, width)));
  }

  /**
   * What an agent changed: a ring with a little room around each. An arrow's follows the arrow,
   * as a wide line with its inside rubbed out, so arrows come before anything else is drawn.
   */
  #drawChanged(
    controller: BoardController,
    placement: Placement,
    theme: BoardTheme,
    shown: Bounds,
    pixel: number,
  ) {
    const { outlined, model } = controller;
    if (outlined.length === 0) return;
    const context = this.#over;
    const boxes: Array<Bounds> = [];
    const arrows: Array<string> = [];
    for (const id of outlined) {
      const entry = model.get(id);
      if (entry === undefined) continue;
      const bounds = placedBounds(model, placement, entry);
      if (!intersects(bounds, grown(shown, ringRoom * pixel))) continue;
      const { item } = entry;
      if (item.type === "arrow") arrows.push(cleanArrow(placedCurve(model, placement, item)));
      else boxes.push(bounds);
    }
    context.save();
    context.strokeStyle = theme.changed;
    if (arrows.length > 0) {
      const path = pathOf(arrows.join(""));
      const inside = arrowWidth + 2 * (ringRoom - ringWidth / 2) * pixel;
      context.lineWidth = inside + 2 * ringWidth * pixel;
      context.stroke(path);
      context.globalCompositeOperation = "destination-out";
      context.lineWidth = inside;
      context.stroke(path);
      context.globalCompositeOperation = "source-over";
    }
    context.lineWidth = ringWidth * pixel;
    for (const bounds of boxes) strokeAround(context, bounds, ringRoom * pixel, 8 * pixel);
    context.restore();
  }

  /** The items someone else holds: an outline in their colour, and their name under the first. */
  #drawHeld(
    controller: BoardController,
    { itemIds, color, name }: ShownPerson,
    placement: Placement,
    shown: Bounds,
    pixel: number,
  ) {
    const context = this.#over;
    let isNamed = false;
    for (const id of itemIds) {
      const entry = controller.model.get(id);
      if (entry === undefined) continue;
      const bounds = placedBounds(controller.model, placement, entry);
      if (!intersects(bounds, shown)) continue;
      context.strokeStyle = color;
      context.lineWidth = 2 * pixel;
      if (entry.item.type !== "arrow") strokeAround(context, bounds, pixel, 5 * pixel);
      if (isNamed) continue;
      isNamed = true;
      context.save();
      context.translate(bounds.left - 2 * pixel, bounds.bottom + 3 * pixel);
      context.scale(pixel, pixel);
      drawName(context, name, color, 0, 0);
      context.restore();
    }
  }

  #drawSelection(
    controller: BoardController,
    placement: Placement,
    theme: BoardTheme,
    shown: Bounds,
    pixel: number,
  ) {
    const { selected, model } = controller;
    if (selected.size === 0) return;
    const context = this.#over;
    const isMany = selected.size > manySelected;
    const { move } = controller.preview;
    context.save();
    if (move?.copies === true) context.translate(move.dx, move.dy);
    context.strokeStyle = theme.selection;
    context.lineWidth = 1.8 * pixel;
    if (isMany) context.globalAlpha = 0.5;
    for (const id of selected) {
      const entry = model.get(id);
      if (entry === undefined || entry.item.type === "arrow") continue;
      const bounds = placedBounds(model, placement, entry);
      if (!intersects(bounds, shown)) continue;
      if (isMany) {
        const { left, top, right, bottom } = bounds;
        context.strokeRect(left, top, right - left, bottom - top);
      } else {
        strokeAround(context, bounds, 3 * pixel, 5 * pixel);
      }
    }
    context.globalAlpha = 1;
    context.fillStyle = theme.handleFill;
    for (const { at } of move === undefined ? controller.handles() : []) {
      context.beginPath();
      context.arc(at[0], at[1], 5.5 * pixel, 0, 2 * Math.PI);
      context.fill();
      context.stroke();
    }
    context.restore();
  }

  /** Someone's pointer, with their name unless the item they hold under it already says it. */
  #drawPointer(
    controller: BoardController,
    { pointer, itemIds, color, name }: ShownPerson,
    placement: Placement,
    theme: BoardTheme,
  ) {
    if (pointer === null) return;
    const [x, y] = toScreen(controller.view, pointer);
    const { width, height } = controller.size;
    if (x < -120 || y < -60 || x > width + 20 || y > height + 20) return;
    const context = this.#over;
    context.save();
    context.translate(x, y);
    context.fillStyle = color;
    context.strokeStyle = theme.pointerOutline;
    context.lineWidth = 1.5;
    const shape = pathOf("M0 0l5 17 3.500-7 7-3z");
    context.fill(shape);
    context.stroke(shape);
    const [first] = itemIds;
    const held = first === undefined ? undefined : controller.model.get(first);
    const isOverHeld =
      held !== undefined && holdsPoint(placedBounds(controller.model, placement, held), pointer);
    if (!isOverHeld) drawName(context, name, color, 16, 14);
    context.restore();
  }
}

const pathOf = (data: string) => new Path2D(data);

const noState: ItemState = {
  box: [0, 0, 0, 0],
  lifted: false,
  straight: false,
  hidesText: false,
};

const strokeAround = (
  context: CanvasRenderingContext2D,
  bounds: Bounds,
  room: number,
  radius: number,
) => {
  const { left, top, right, bottom } = grown(bounds, room);
  context.beginPath();
  context.roundRect(left, top, right - left, bottom - top, radius);
  context.stroke();
};

const longestName = 160;

const drawName = (
  context: CanvasRenderingContext2D,
  name: string,
  color: string,
  x: number,
  y: number,
) => {
  context.font = cssFont({ ...bodyFonts.clean, weight: 600 }, 13);
  const width = Math.min(longestName, context.measureText(name).width);
  context.fillStyle = color;
  context.beginPath();
  context.roundRect(x, y, width + 16, 24, 6);
  context.fill();
  context.fillStyle = "#FFFFFF";
  context.textAlign = "left";
  context.textBaseline = "alphabetic";
  context.fillText(name, x + 8, y + 16.5, longestName);
};
