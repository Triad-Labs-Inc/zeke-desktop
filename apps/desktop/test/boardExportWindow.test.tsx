import type { BoardPart } from "@zeke/board-editor";
import { describe, expect, it } from "vitest";
import { exportBoard, pageOf } from "../src/renderer/lib/boardExport.ts";
import type { BoardPictureSave } from "../src/whiteboardIpc.ts";
import { cardUuid } from "./boardCardFixtures.ts";

/** A whiteboard's export in the window: the cards asked for anew, then drawn, then saved by main. */

const card = (n: number) => ({ kind: "doc", docId: cardUuid(n) }) as const;

const partWith = (more: Partial<BoardPart> = {}): BoardPart => ({
  entries: [],
  bounds: { left: 0, top: 0, right: 960, bottom: 480 },
  width: 1_920,
  height: 960,
  scale: 2,
  isReduced: false,
  cards: [],
  ...more,
});

const setUp = (failing: ReadonlySet<string> = new Set(), lossesWhileDrawing = 0) => {
  let losses = 0;
  const did: Array<string> = [];
  const saved: Array<BoardPictureSave> = [];
  const stop = new AbortController();
  const run = (part: BoardPart, more: { readonly allowsMissing?: boolean } = {}) =>
    exportBoard({
      zeke: {
        saveBoardPicture: (request) => {
          did.push("save");
          saved.push(request);
          return Promise.resolve({ status: "saved", fileName: "Plan.png" });
        },
        readDeckPictures: ({ imageIds }) => {
          did.push(`picture ${imageIds.join()}`);
          return Promise.resolve({
            known: { dataUrl: "data:image/png;base64,AA==", mimeType: "image/png" },
          });
        },
      },
      place: { accountId: "ada", workspaceId: "w", docId: "board" },
      board: {
        drawPicture: async (_part, { readPicture }) => {
          did.push("draw");
          expect(await readPicture("known")).toMatch(/^data:/);
          expect(await readPicture("gone")).toBeNull();
          if (losses < lossesWhileDrawing) losses += 1;
          return new Blob([`png ${losses}`]);
        },
      },
      cards: {
        get heldLosses() {
          return losses;
        },
        isWhole: (target) => !("docId" in target && failing.has(target.docId)),
        loadAll: (targets) => {
          did.push(`load ${targets.length}`);
          return Promise.resolve();
        },
        releaseAll: () => void did.push("release"),
      },
      part,
      title: "Plan",
      format: "png",
      allowsMissing: false,
      signal: stop.signal,
      onProgress: () => undefined,
      ...more,
    });
  return { run, did, saved, stop };
};

describe("exporting a whiteboard", () => {
  it("asks for its cards first, draws, lets go of them and saves", async () => {
    const { run, did, saved } = setUp();
    const outcome = await run(partWith({ cards: [card(1), card(2)] }));
    expect(outcome).toEqual({ status: "saved", fileName: "Plan.png" });
    expect(did).toEqual(["load 2", "draw", "picture known", "picture gone", "release", "save"]);
    expect(saved[0]).toMatchObject({
      title: "Plan",
      format: "png",
      page: { width: 10, height: 5 },
    });
    expect(new TextDecoder().decode(saved[0]!.png)).toBe("png 0");
  });

  it("stops to say how many cards did not load, unless that is all right", async () => {
    const { run, did } = setUp(new Set([cardUuid(1)]));
    const part = partWith({ cards: [card(1), card(2)] });
    expect(await run(part)).toEqual({ status: "missing", count: 1 });
    expect(did).toEqual(["load 2", "release"]);
    expect(await run(part, { allowsMissing: true })).toMatchObject({ status: "saved" });
  });

  it("asks and draws anew when a card was lost while the board was drawn", async () => {
    const { run, did, saved } = setUp(new Set(), 1);
    expect(await run(partWith({ cards: [card(1)] }))).toMatchObject({ status: "saved" });
    expect(did.filter((step) => /load|draw|save/.test(step))).toEqual([
      "load 1",
      "draw",
      "load 1",
      "draw",
      "save",
    ]);
    // The second drawing, not the one that held what was lost.
    expect(saved).toHaveLength(1);
  });

  it("saves nothing when cards go on being lost", async () => {
    const { run, did } = setUp(new Set(), 100);
    expect(await run(partWith({ cards: [card(1)] }))).toMatchObject({ status: "error" });
    expect(did).not.toContain("save");
    expect(did.at(-1)).toBe("release");
  });

  it("saves nothing once it was cancelled", async () => {
    const { run, stop, did } = setUp();
    stop.abort();
    await expect(run(partWith())).rejects.toThrow(/abort/i);
    expect(did).not.toContain("save");
  });

  it("gives a PDF a page of the board's shape that a reader can open", () => {
    expect(pageOf(partWith())).toEqual({ width: 10, height: 5 });
    const huge = pageOf(partWith({ width: 8_000, height: 80, scale: 0.01 }));
    expect(huge.width).toBe(100);
    expect(huge.height).toBeGreaterThanOrEqual(0.5);
  });
});
