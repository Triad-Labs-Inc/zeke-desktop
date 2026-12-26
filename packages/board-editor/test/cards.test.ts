import type { StudioChartSpec } from "@zeke/shared/studioCharts";
import { whiteboardLooks } from "@zeke/shared/whiteboard";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as Y from "yjs";
import { boardExportTheme, boardThemes } from "../src/boardTheme.ts";
import { cardLayout } from "../src/cardLayout.ts";
import type { BoardCard, BoardCardBody } from "../src/cards.ts";
import { encodeCopiedItems, plainTextOf } from "../src/clipboard.ts";
import { ItemPainter } from "../src/itemPainter.ts";
import { PictureStore } from "../src/pictures.ts";
import { ScenePainter } from "../src/scenePainter.ts";
import { drawnWidth } from "../src/sharpPictures.ts";
import {
  arrow,
  at,
  boardWith,
  cardContent,
  cardItem,
  fakeCards,
  measure,
  openBoard,
  ready,
  sticky,
} from "./helpers.ts";
import { recordingCanvas } from "./recordingCanvas.ts";

const chart: StudioChartSpec = {
  id: "c",
  kind: "line",
  title: "Week-one retention",
  subtitle: "31% are still here on day seven",
  categories: ["1", "2", "3"],
  series: [{ id: "s", name: "Still here", values: [1, 0.5, 0.31] }],
};

const cell = (text: string, isNumber = false, bold = false) =>
  ({ text, align: isNumber ? "right" : "left", bold, isNumber }) as const;

const drawingIn = (look: "clean" | "sketchy" = "clean", themeName: "light" | "dark" = "light") => ({
  look,
  theme: boardThemes[themeName],
  themeName,
  measure,
});

const laid = (
  more: Parameters<typeof cardContent>[0] = {},
  size: readonly [number, number] = [320, 220],
  drawing = drawingIn(),
) => cardLayout(cardContent(more), ...size, drawing);

const paintCard = (card: BoardCard, look: "clean" | "sketchy", themeName: "light" | "dark") => {
  const canvas = recordingCanvas();
  const painter = new ItemPainter(canvas.context, measure, new PictureStore(() => undefined), {
    cardOf: () => card,
    onSharper: () => undefined,
  });
  const { controller } = openBoard(boardWith([cardItem("a")]));
  painter.startDrawing();
  painter.draw(
    controller.model.item("a")!,
    { box: [0, 0, 320, 220], lifted: false, straight: false, hidesText: false },
    { theme: boardThemes[themeName], look, zoom: 1, pixelRatio: 1, isRough: false },
    null,
  );
  return canvas;
};

beforeEach(() => {
  vi.stubGlobal("Path2D", vi.fn());
  vi.stubGlobal("DOMMatrix", vi.fn());
});
afterEach(() => {
  vi.unstubAllGlobals();
});

describe("what a card draws", () => {
  const bodies: ReadonlyArray<readonly [string, BoardCardBody]> = [
    ["text", { kind: "text", text: "A note ".repeat(200) }],
    ["cells", { kind: "cells", rows: [[cell("Day", false, true)], [cell("1", true)]] }],
    ["a figure", { kind: "cells", rows: [[cell("38%", true), cell("still here")]] }],
    ["a chart", { kind: "chart", chart }],
    ["bars", { kind: "chart", chart: { ...chart, kind: "bar" } }],
    ["slices", { kind: "chart", chart: { ...chart, kind: "pie" } }],
    ["a note", { kind: "note", text: "Nothing here yet" }],
  ];

  it.each(bodies)("stays inside the card with %s, in both looks and themes", (_name, body) => {
    for (const look of whiteboardLooks) {
      for (const theme of ["light", "dark"] as const) {
        for (const size of [
          [320, 220],
          [200, 110],
          [60, 40],
          [900, 700],
        ] as const) {
          const { texts } = laid({ body }, size, drawingIn(look, theme));
          for (const { x, y } of texts) {
            expect(x).toBeGreaterThanOrEqual(0);
            expect(x).toBeLessThanOrEqual(size[0]);
            expect(y).toBeGreaterThan(0);
            expect(y).toBeLessThanOrEqual(size[1]);
          }
        }
      }
    }
  });

  it("is a title, what it is, the text cut to the card, and when it was edited", () => {
    const { texts } = laid({ body: { kind: "text", text: "word ".repeat(300) } });
    const all = texts.map(({ text }) => text);
    expect(all.slice(0, 3)).toEqual(["Exit interviews", "Doc", "Edited 2 hours ago"]);
    expect(all.at(-1)).toMatch(/…$/);
    expect(texts.at(-1)!.y).toBeLessThan(220 - 30);
  });

  it("makes one number large, green when it just changed and quiet when it is a copy", () => {
    const body: BoardCardBody = {
      kind: "cells",
      rows: [[cell("38%", true)], [cell("still here on day seven")]],
    };
    const quiet = laid({ body }).texts.find(({ text }) => text === "38%")!;
    expect(quiet.size).toBeGreaterThan(40);
    const footer = { text: "Updated just now", isNew: true };
    const fresh = laid({ body, footer }).texts.find(({ text }) => text === "38%")!;
    expect(fresh.color).toBe(boardThemes.light.newText);
    expect(fresh.color).not.toBe(quiet.color);
    const copied = { text: "Copied 22 Dec", isNew: false, isPast: true };
    const past = laid({ body, footer: copied }).texts.find(({ text }) => text === "38%")!;
    expect(past.color).toBe(boardThemes.light.mutedText);
  });

  it("leaves out the columns that do not fit, never half of one", () => {
    const wide = "a rather long heading";
    const row = Array.from({ length: 8 }, (_, index) => cell(`${index} ${wide}`));
    const { texts } = laid({ body: { kind: "cells", rows: [row, row, row] } });
    const columns = new Set(texts.filter(({ text }) => text.includes(wide)).map(({ x }) => x));
    expect(columns.size).toBeGreaterThan(0);
    expect(columns.size).toBeLessThan(4);
  });

  it("draws a chart's one series in its default colour, and in an export as exports always have", () => {
    const body = { kind: "chart", chart } as const;
    const drawn = (theme: typeof boardExportTheme) =>
      JSON.stringify(laid({ body }, [320, 220], { ...drawingIn(), theme }));
    expect(drawn(boardThemes.light)).not.toContain("#C2603F");
    expect(drawn(boardExportTheme)).toContain("#C2603F");
  });

  it("names what a chart's colours stand for once there are several", () => {
    const two = {
      ...chart,
      series: [...chart.series, { id: "t", name: "Paid", values: [1, 1, 1] }],
    };
    const texts = laid({ body: { kind: "chart", chart: two } }).texts.map(({ text }) => text);
    expect(texts).toContain("Still here");
    expect(texts).toContain("Paid");
    expect(texts).toContain("31% are still here on day seven");
  });

  it("shows a slide in its own shape", () => {
    const picture = { image: new Image(), width: 1280, height: 720 };
    const shown = laid({ body: { kind: "picture", picture } }).picture!;
    const ratio = (shown.right - shown.left) / (shown.bottom - shown.top);
    expect(ratio).toBeCloseTo(16 / 9);
    expect(shown.bottom).toBeLessThanOrEqual(220);
  });

  it("draws a slide in few sizes as the board zooms, never blurred", () => {
    const sizes = new Set<number>();
    for (let pixels = 100; pixels < 2_000; pixels += 10) {
      expect(drawnWidth(pixels)).toBeGreaterThanOrEqual(pixels);
      sizes.add(drawnWidth(pixels));
    }
    expect(sizes.size).toBeLessThan(10);
  });
});

describe("a card with nothing to show", () => {
  it("says only that it can't be opened when locked, and never while it loads", () => {
    for (const look of whiteboardLooks) {
      for (const theme of ["light", "dark"] as const) {
        const locked = paintCard({ status: "locked" }, look, theme);
        expect(locked.texts()).toEqual(["You can’t open this"]);
        expect(locked.calls.find(([name]) => name === "fill")!.at(-1)).toBe(
          boardThemes[theme].lockedFill,
        );
        expect(paintCard({ status: "loading" }, look, theme).texts()).toEqual([]);
        expect(paintCard({ status: "failed" }, look, theme).texts()).toEqual([
          "Couldn’t load this",
        ]);
      }
    }
  });
});

const secret = "Salaries go up in March";
const secretCard = ready({ title: secret, label: `Doc, ${secret}`, place: "Doc" });

describe("a card's content", () => {
  it("never enters the document, the clipboard or what the others are sent", () => {
    const ydoc = boardWith([cardItem("a"), sticky("b", 600, 0)]);
    const board = openBoard(ydoc);
    const { host } = fakeCards(secretCard);
    const { controller } = board;
    controller.setCards(host);
    controller.pointerDown(at(100, 100));
    controller.pointerMove(at(160, 100));
    controller.pointerUp(at(160, 100));
    controller.duplicate(["a"]);
    controller.addCard({ kind: "sheets", docId: "22222222-2222-4222-8222-222222222222" });
    controller.selectAll();
    const copied = controller.copied()!;
    expect(copied.items).toHaveLength(4);
    const packed = /"items":"([^"]*)"/.exec(encodeCopiedItems(copied))![1]!;
    const clipboard = atob(packed) + plainTextOf(copied.items);
    const stored = new TextDecoder("latin1").decode(Y.encodeStateAsUpdate(ydoc));
    for (const text of [clipboard, stored, JSON.stringify(board.sent)]) {
      expect(text).not.toContain(secret);
    }
    expect(board.sent.length).toBeGreaterThan(0);
  });

  it("leaves what is said and drawn once the person lost it, on the screen or off it", () => {
    const { controller } = openBoard(
      boardWith([cardItem("a"), sticky("b", 900, 0), arrow("to", "a", "b")]),
    );
    const cards = fakeCards(secretCard);
    controller.setCards(cards.host);
    cards.host.subscribe(() => controller.cardsChanged());
    controller.select(["a"]);
    expect(controller.snapshot().announcement).toBe(`Doc, ${secret}, selected`);
    cards.set({ status: "locked" });
    expect(controller.snapshot().announcement).toBe("You can't open this, selected");
    controller.select(["to"]);
    expect(controller.snapshot().announcement).toBe(
      "Arrow from You can't open this to Sticky, empty, selected",
    );
  });

  it("is let go of by the painter when it changed, drawn again or not", () => {
    const { controller } = openBoard(boardWith([cardItem("a")]));
    const canvas = recordingCanvas();
    const drawn = vi.fn<() => void>();
    const picture = { image: new Image(), width: 1280, height: 720 };
    const kept = recordingCanvas().context;
    kept.drawImage = drawn;
    vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue(kept);
    const cards = fakeCards(ready({ body: { kind: "picture", picture } }));
    controller.setCards(cards.host);
    const items = new ItemPainter(canvas.context, measure, new PictureStore(() => undefined), {
      cardOf: controller.cardOf,
      onSharper: () => undefined,
    });
    const painter = new ScenePainter(canvas.context, recordingCanvas().context, items);
    const contentNow = () => {
      const card = cards.host.get({ kind: "doc", docId: "" }, "a");
      return card.status === "ready" ? card.content : null;
    };
    painter.drawScene(controller, 1);
    painter.drawScene(controller, 1);
    expect(drawn).toHaveBeenCalledTimes(1);
    // The same slide with another line under it is not drawn again.
    const card = cards.host.get({ kind: "doc", docId: "" }, "a");
    const body = card.status === "ready" ? card.content.body : undefined;
    cards.set(ready({ footer: null, ...(body === undefined ? {} : { body }) }));
    items.keepCurrentCards(contentNow);
    painter.drawScene(controller, 1);
    expect(drawn).toHaveBeenCalledTimes(1);
    cards.set({ status: "locked" });
    items.keepCurrentCards(contentNow);
    cards.set(card);
    items.keepCurrentCards(contentNow);
    painter.drawScene(controller, 1);
    expect(drawn).toHaveBeenCalledTimes(2);
    // Nor is a slide kept that the card stopped showing between two drawings, or whose card is gone.
    const other = { ...picture, image: new Image() };
    cards.set(ready({ body: { kind: "picture", picture: other } }));
    painter.drawScene(controller, 1);
    cards.set(card);
    painter.drawScene(controller, 1);
    expect(drawn).toHaveBeenCalledTimes(4);
    items.forgetItem("a");
    painter.drawScene(controller, 1);
    expect(drawn).toHaveBeenCalledTimes(5);
    vi.restoreAllMocks();
  });
});

describe("a new card", () => {
  const target = { kind: "sheets", docId: "22222222-2222-4222-8222-222222222222" } as const;

  it("lands selected in the middle of the window, in one step, beside one already there", () => {
    const { controller, items } = openBoard(boardWith([]));
    controller.addCard(target);
    controller.addCard(target);
    const [first, second] = items();
    expect(first).toMatchObject({ type: "card", target, box: [340, 292, 320, 216] });
    expect(second).toMatchObject({ box: [364, 316, 320, 216] });
    expect([...controller.selected]).toEqual([second!.id]);
    controller.undo();
    expect(items()).toHaveLength(1);
    controller.undo();
    expect(items()).toHaveLength(0);
  });

  it("comes into view where it was dropped at the edge", () => {
    const { controller, box } = openBoard(boardWith([]));
    controller.setReducedMotion(true);
    controller.addCard(target, [990, 790]);
    const [id] = controller.selected;
    const [x, y, width, height] = box(id!)!;
    const { view } = controller;
    expect((x + width - view.x) * view.zoom).toBeLessThanOrEqual(1_000);
    expect((y + height - view.y) * view.zoom).toBeLessThanOrEqual(800);
  });

  it("is not added by someone who may only look", () => {
    const { controller, items } = openBoard(boardWith([]), { canEdit: false });
    controller.addCard(target);
    expect(items()).toEqual([]);
  });

  it("shows another part of its document in one step, kept as ids", () => {
    const { controller, item } = openBoard(boardWith([cardItem("a", target)]));
    controller.setCardTarget("a", { ...target, chartId: "c1" });
    expect(item("a")).toMatchObject({ target: { ...target, chartId: "c1" } });
    controller.undo();
    expect(item("a")).toMatchObject({ target });
  });
});

describe("opening a card", () => {
  it("goes to what it shows, for someone who may only look too", () => {
    const { controller } = openBoard(boardWith([cardItem("a")]), { canEdit: false });
    const cards = fakeCards(ready());
    controller.setCards(cards.host);
    controller.doubleClick(at(100, 100));
    expect(cards.opened).toHaveLength(1);
    controller.doubleClick(at(900, 700));
    expect(cards.opened).toHaveLength(1);
  });

  it("does nothing for one that is locked, still loading or could not load", () => {
    const { controller } = openBoard(boardWith([cardItem("a")]));
    const cards = fakeCards();
    controller.setCards(cards.host);
    for (const status of ["locked", "loading", "failed"] as const) {
      cards.set({ status });
      controller.activate("a");
    }
    expect(cards.opened).toEqual([]);
  });
});
