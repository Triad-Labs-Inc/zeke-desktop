// @vitest-environment jsdom
import type { StudioFrozenCardBody } from "@zeke/shared/studioBoards";
import { defaultStudioSlideTheme } from "@zeke/shared/studioSlides";
import type { WhiteboardCardTarget } from "@zeke/shared/whiteboard";
import { describe, expect, it } from "vitest";
import {
  type FreezeOptions,
  type FrozenBoard,
  freezeBoardCards,
  maxFrozenLength,
} from "../src/renderer/lib/boardFreeze.ts";
import type {
  BoardCardAnswer,
  BoardCardPart,
  BoardCardPartsAnswer,
  BoardCardPartsRequest,
  BoardCardSource,
} from "../src/whiteboardIpc.ts";
import { type CardEncoded, cardKey, cardUuid, docCard, messageCard } from "./boardCardFixtures.ts";

/**
 * What a private copy of a whiteboard keeps of its cards: only what the
 * server says this person may open at the moment they copy, with what could
 * not be asked about counted, never passed off as locked.
 */

const note = { kind: "doc", docId: cardUuid(1) } as const;
const deck = { kind: "slides", docId: cardUuid(2), slideId: "s2" } as const;
const sheet = { kind: "sheets", docId: cardUuid(3), sheetId: "a", range: "A1:B2" } as const;
const chart = { kind: "sheets", docId: cardUuid(3), chartId: "c1" } as const;
const message = { kind: "message", channelId: cardUuid(4), messageId: cardUuid(5) } as const;

const answers: Readonly<Record<string, CardEncoded>> = {
  [cardKey(note)]: docCard("doc", note.docId, "Exit interviews", { preview: "I set it up alone" }),
  [cardKey(deck)]: docCard("slides", deck.docId, "Board deck"),
  [cardKey(sheet)]: docCard("sheets", sheet.docId, "Retention"),
  [cardKey(message)]: messageCard(message.channelId, message.messageId, "It hadn't worked"),
};

const slide: BoardCardPart = {
  kind: "slide",
  number: 2,
  slide: { id: "s2", elements: [] },
  theme: defaultStudioSlideTheme,
};
const rows = [[{ text: "31%", align: "right" as const, bold: true, isNumber: true }]];
const chartSpec = {
  id: "c1",
  kind: "line" as const,
  title: "Week one",
  categories: ["Mon"],
  series: [{ id: "s", name: "Kept", values: [31] }],
};
const partOf = (part: BoardCardPartsRequest["parts"][number]): BoardCardPart =>
  "slideId" in part
    ? slide
    : "chartId" in part
      ? { kind: "chart", chart: chartSpec }
      : { kind: "cells", sheetName: "Sheet 1", rows };

const current = (card: CardEncoded | undefined): BoardCardAnswer => ({
  status: "current",
  card: card ?? { _tag: "WhiteboardCardLocked" },
});

const setUp = (
  answerOf: (source: BoardCardSource) => BoardCardAnswer = (source) =>
    current(answers[cardKey(source)]),
  partsOf: (request: BoardCardPartsRequest) => BoardCardPartsAnswer = ({ parts }) => ({
    status: "done",
    parts: parts.map(partOf),
    contents: { kind: "slides", slides: [] },
  }),
) => {
  const calls: Array<string> = [];
  const controller = new AbortController();
  const progress: Array<number> = [];
  const freeze = (
    targets: ReadonlyArray<WhiteboardCardTarget>,
    more: Partial<FreezeOptions> = {},
  ): Promise<FrozenBoard> =>
    freezeBoardCards(
      targets.map((target, index) => ({ itemId: `item-${index}`, target })),
      {
        zeke: {
          loadBoardCards: async ({ sources }) => {
            calls.push(`cards ${sources.length}`);
            return sources.map(answerOf);
          },
          loadBoardCardParts: async (request) => {
            calls.push(`parts ${request.kind} ${request.parts.length}`);
            return partsOf(request);
          },
          leaveBoardCards: async () => {
            calls.push("leave");
          },
        },
        accountId: "ada",
        workspaceId: "acme",
        names: { personOf: () => undefined, conversationOf: () => undefined },
        drawSlide: async () => ({
          image: document.createElement("canvas"),
          width: 1280,
          height: 720,
        }),
        encodePicture: async () => new Uint8Array([1, 2, 3]),
        boardPictures: 0,
        signal: controller.signal,
        onProgress: (share) => progress.push(share),
        ...more,
      },
    );
  return { calls, controller, progress, freeze };
};

const bodiesOf = ({ content }: FrozenBoard) =>
  new Map<string, StudioFrozenCardBody>(content.cards.map(({ itemId, body }) => [itemId, body]));

const unanswered: ReadonlyArray<readonly [string, BoardCardAnswer]> = [
  [
    "the server cannot be reached",
    {
      status: "last",
      card: docCard("doc", note.docId, "Exit interviews", { preview: "I set it up alone" }),
    },
  ],
  ["it answers with trouble", { status: "failed" }],
];

describe("freezing a whiteboard's cards", () => {
  it("keeps what each kind shows, and asks for the cards themselves last", async () => {
    const { freeze, calls, progress } = setUp();
    const { content, failed } = await freeze([note, deck, sheet, chart, message]);
    expect(failed).toBe(0);
    expect(content.cards).toEqual([
      {
        itemId: "item-0",
        title: "Exit interviews",
        place: "Doc",
        body: { kind: "text", text: "I set it up alone" },
      },
      {
        itemId: "item-1",
        title: "Board deck",
        place: "Slides",
        body: { kind: "picture", assetId: "slide-1", width: 1280, height: 720 },
      },
      { itemId: "item-2", title: "Retention", place: "Sheet", body: { kind: "cells", rows } },
      {
        itemId: "item-3",
        title: "Retention",
        place: "Sheet",
        body: { kind: "chart", chart: chartSpec },
      },
      {
        itemId: "item-4",
        title: "Dev Malhotra",
        place: "# support",
        body: { kind: "text", text: "It hadn't worked" },
      },
    ]);
    expect(content.pictures).toEqual([{ id: "slide-1", bytes: new Uint8Array([1, 2, 3]) }]);
    expect(calls).toEqual(["parts slides 1", "parts sheets 2", "cards 4", "leave"]);
    expect(progress.at(-1)).toBe(1);
  });

  it("leaves out what may not be opened, without counting it", async () => {
    const { freeze } = setUp((source) =>
      current(source.kind === "sheets" ? answers[cardKey(sheet)] : undefined),
    );
    const { content, failed } = await freeze([note, deck, sheet, message]);
    expect(failed).toBe(0);
    expect(content.cards.map(({ itemId }) => itemId)).toEqual(["item-2"]);
    expect(content.pictures).toEqual([]);
  });

  it("drops a deck that was read just before access to it ended", async () => {
    let mayOpen = true;
    const { freeze } = setUp(
      (source) => current(mayOpen ? answers[cardKey(source)] : undefined),
      ({ parts }) => {
        mayOpen = false;
        return {
          status: "done",
          parts: parts.map(partOf),
          contents: { kind: "slides", slides: [] },
        };
      },
    );
    expect(await freeze([deck])).toEqual({ content: { cards: [], pictures: [] }, failed: 0 });
  });

  it.each(unanswered)(
    "counts a card when %s, keeping nothing of an earlier answer",
    async (_when, answer) => {
      const { freeze } = setUp(() => answer);
      const { content, failed } = await freeze([note, message]);
      expect(failed).toBe(2);
      expect(JSON.stringify(content)).not.toContain("I set it up alone");
      expect(JSON.stringify(content)).not.toContain("Exit interviews");
      expect(content.cards.map(({ title, place, body }) => [title, place, body.kind])).toEqual([
        ["Couldn’t load this", "Doc", "note"],
        ["Couldn’t load this", "Message", "note"],
      ]);
    },
  );

  it("counts a deck or sheet it may open but could not read or draw", async () => {
    const unread = setUp(undefined, () => ({ status: "failed" }));
    expect((await unread.freeze([deck, sheet, note])).failed).toBe(2);
    const undrawn = setUp();
    const result = await undrawn.freeze([deck, sheet], {
      drawSlide: () => Promise.reject(new Error("no font")),
    });
    expect(result.failed).toBe(1);
    expect(result.content.pictures).toEqual([]);
  });

  it("asks once more for one main kept back before counting it", async () => {
    let asked = 0;
    const { freeze, calls } = setUp((source) =>
      (asked += 1) === 1 ? { status: "failed" } : current(answers[cardKey(source)]),
    );
    expect((await freeze([note])).failed).toBe(0);
    expect(calls).toEqual(["cards 1", "cards 1", "leave"]);
  });

  it("stops at once when cancelled", async () => {
    const { freeze, controller, calls } = setUp(undefined, ({ parts }) => {
      controller.abort();
      return { status: "done", parts: parts.map(partOf), contents: { kind: "slides", slides: [] } };
    });
    await expect(freeze([deck, sheet, note])).rejects.toThrow("aborted");
    expect(calls.filter((call) => call !== "leave")).toEqual(["parts slides 1"]);
  });

  it("reads each document once, and keeps within what a file holds", async () => {
    const many = setUp();
    const decks = Array.from({ length: 30 }, (_, n) => ({ ...deck, slideId: `s${n}` }));
    const result = await many.freeze([...decks, ...decks], { boardPictures: 250 });
    expect(many.calls.filter((call) => call.startsWith("parts"))).toEqual([
      "parts slides 20",
      "parts slides 10",
    ]);
    expect(result.content.pictures).toHaveLength(6);
    expect(result.failed).toBe(0);
    expect(result.content.cards.filter(({ body }) => body.kind === "note")).toHaveLength(48);

    const long = setUp((source) =>
      current(
        docCard("doc", "docId" in source ? source.docId : "", "Long", {
          preview: "x".repeat(9_000),
        }),
      ),
    );
    const { content } = await long.freeze(Array.from({ length: 600 }, () => note));
    expect(content.cards).toHaveLength(600);
    expect(JSON.stringify([...bodiesOf({ content, failed: 0 }).values()]).length).toBeLessThan(
      maxFrozenLength + 100_000,
    );
  });
});
