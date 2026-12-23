import type { WhiteboardCardTarget } from "@zeke/shared/whiteboard";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  BoardCards,
  cardsPerRequest,
  maxNear,
  refreshMs,
  restMs,
} from "@zeke/board-editor/cardContents";
import { relativeTime } from "../src/renderer/lib/relativeTime.ts";
import type {
  BoardCardAnswer,
  BoardCardPart,
  BoardCardPartsAnswer,
  BoardCardPartsRequest,
  BoardCardSource,
} from "../src/whiteboardIpc.ts";
import { type CardEncoded, cardKey, cardUuid, docCard, messageCard } from "./boardCardFixtures.ts";

/** What an open whiteboard asks of main for its cards, when, and what it keeps. */

const doc = (n: number): WhiteboardCardTarget => ({ kind: "doc", docId: cardUuid(n) });
const sheet = (n: number, part = {}): WhiteboardCardTarget => ({
  kind: "sheets",
  docId: cardUuid(n),
  ...part,
});
const channelId = cardUuid(900);
const message = (n: number): WhiteboardCardTarget => ({
  kind: "message",
  channelId,
  messageId: cardUuid(n),
});

const figure = (text: string): BoardCardPart => ({
  kind: "cells",
  sheetName: "Sheet1",
  rows: [[{ text, align: "right", bold: false, isNumber: true }]],
});

const listedDoc = (editedAt = "2026-12-01T10:00:00.000Z", title = "Plan") => ({ title, editedAt });

const open: Array<BoardCards> = [];

const setUp = () => {
  const cards = new Map<string, CardEncoded>();
  const asked: Array<ReadonlyArray<string>> = [];
  const partsAsked: Array<BoardCardPartsRequest> = [];
  const left: Array<string> = [];
  const state = {
    answer: undefined as BoardCardAnswer["status"] | "throw" | undefined,
    hold: undefined as Promise<void> | undefined,
    holdParts: undefined as Promise<void> | undefined,
    parts: (request: BoardCardPartsRequest): BoardCardPartsAnswer => ({
      status: "done",
      parts: request.parts.map((part) => figure(JSON.stringify(part))),
      contents: { kind: "sheets", sheets: [{ id: "s1", name: "Retention" }], charts: [] },
    }),
    loading: 0,
    mostAtOnce: 0,
  };
  const during = async (hold: Promise<void> | undefined) => {
    state.loading += 1;
    state.mostAtOnce = Math.max(state.mostAtOnce, state.loading);
    await hold;
    state.loading -= 1;
  };
  const board = new BoardCards({
    viewId: "view",
    ago: relativeTime,
    accountId: "ada",
    workspaceId: cardUuid(1_000),
    zeke: {
      loadBoardCards: async ({ sources }) => {
        asked.push(sources.map((source: BoardCardSource) => cardKey(source)));
        // As the server read them, whatever changes while the answer is on its way.
        const [read, answer] = [new Map(cards), state.answer];
        await during(state.hold);
        if (answer === "throw") throw new Error("gone");
        return sources.map((source): BoardCardAnswer => {
          const card = read.get(cardKey(source)) ?? { _tag: "WhiteboardCardLocked" };
          if (answer === "failed") return { status: "failed" };
          return { status: answer === "last" ? "last" : "current", card };
        });
      },
      loadBoardCardParts: async (request) => {
        partsAsked.push(request);
        await during(state.holdParts);
        return state.parts(request);
      },
      leaveBoardCards: (viewId) => {
        left.push(viewId);
        return Promise.resolve();
      },
    },
    drawSlide: () => Promise.reject(new Error("no canvas here")),
  });
  open.push(board);
  const titleOf = (target: WhiteboardCardTarget) => {
    const card = board.get(target);
    return card.status === "ready" ? card.content.title : card.status;
  };
  const footerOf = (target: WhiteboardCardTarget) => {
    const card = board.get(target);
    return card.status === "ready" ? card.content.footer?.text : undefined;
  };
  const figureOf = (target: WhiteboardCardTarget) => {
    const card = board.get(target);
    const body = card.status === "ready" ? card.content.body : undefined;
    return body?.kind === "cells" ? body.rows[0]?.[0]?.text : body?.kind;
  };
  return { board, cards, asked, partsAsked, left, state, titleOf, footerOf, figureOf };
};

const pass = (ms: number) => vi.advanceTimersByTimeAsync(ms);

beforeEach(() => {
  vi.useFakeTimers({ now: Date.parse("2026-12-01T12:00:00.000Z") });
});
afterEach(() => {
  for (const board of open.splice(0)) board.close();
  vi.useRealTimers();
});

describe("asking for cards", () => {
  it("asks once for what several cards point at, and says loading until then, never locked", async () => {
    const { board, cards, asked, titleOf } = setUp();
    cards.set(cardKey({ kind: "doc", docId: cardUuid(1) }), docCard("doc", cardUuid(1), "Plan"));
    const twice = [doc(1), doc(1), doc(2)];
    board.show(twice);
    expect(twice.map(titleOf)).toEqual(["loading", "loading", "loading"]);
    await pass(restMs);
    expect(asked).toEqual([[`doc ${cardUuid(1)}`, `doc ${cardUuid(2)}`]]);
    expect(twice.map(titleOf)).toEqual(["Plan", "Plan", "locked"]);
  });

  it("asks for a document as the kind the card names, each on its own", async () => {
    const { board, cards, asked, titleOf } = setUp();
    cards.set(`sheets ${cardUuid(1)}`, docCard("sheets", cardUuid(1), "Salary plan"));
    board.show([doc(1), sheet(1)]);
    await pass(restMs);
    expect(asked[0]).toHaveLength(2);
    expect([titleOf(doc(1)), titleOf(sheet(1))]).toEqual(["locked", "Salary plan"]);
  });

  it("asks at most 50 at a time, one request after another, the nearest first", async () => {
    const { board, asked, state } = setUp();
    board.show(Array.from({ length: 230 }, (_, n) => doc(n)));
    await pass(restMs);
    expect(asked.map((request) => request.length)).toEqual([50, 50, 50, 50]);
    expect(cardsPerRequest).toBe(50);
    expect(maxNear).toBe(200);
    expect(asked[0]![0]).toBe(`doc ${cardUuid(0)}`);
    expect(state.mostAtOnce).toBe(1);
  });

  it("does not ask for what a pan passes over, but does now and then in a long one", async () => {
    const { board, asked } = setUp();
    for (let n = 0; n < 10; n += 1) {
      board.show([doc(n)]);
      await pass(16);
    }
    expect(asked).toEqual([]);
    await pass(restMs);
    expect(asked).toEqual([[`doc ${cardUuid(9)}`]]);
    for (let n = 0; n < 120; n += 1) {
      board.show([doc(100 + n)]);
      await pass(16);
    }
    expect(asked.length).toBeLessThan(6);
    // Drawing the same cards again asks for nothing.
    const count = asked.length;
    const same = [doc(219)];
    for (let frame = 0; frame < 100; frame += 1) {
      board.show(same);
      await pass(16);
    }
    expect(asked.length).toBeLessThanOrEqual(count + 1);
  });

  it("asks again each minute while the window shows, and at once on coming back", async () => {
    const { board, asked } = setUp();
    board.show([doc(1)]);
    await pass(restMs);
    await pass(refreshMs - 1_000);
    expect(asked).toHaveLength(1);
    await pass(1_100);
    expect(asked).toHaveLength(2);
    board.setVisible(false);
    await pass(10 * refreshMs);
    expect(asked).toHaveLength(2);
    board.setVisible(true);
    await pass(1);
    expect(asked).toHaveLength(3);
    board.refresh();
    await pass(1);
    expect(asked).toHaveLength(3);
    await pass(10_000);
    board.refresh();
    await pass(1);
    expect(asked).toHaveLength(4);
  });

  it("asks again when the app hears a card's document or message changed, and for no other", async () => {
    const { board, cards, asked } = setUp();
    const edited = "2026-12-01T10:00:00.000Z";
    for (const n of [1, 2]) cards.set(`doc ${cardUuid(n)}`, docCard("doc", cardUuid(n), "Plan"));
    cards.set(cardKey(message(5)), messageCard(channelId, cardUuid(5), "Hi"));
    board.show([doc(1), doc(2), message(5)]);
    await pass(restMs);
    const listed = new Map([1, 2].map((n) => [cardUuid(n), listedDoc(edited)]));
    board.docsChanged(listed);
    board.messagesChanged({ channelIds: [cardUuid(901)] });
    await pass(10);
    expect(asked).toHaveLength(1);
    board.docsChanged(new Map([...listed, [cardUuid(2), listedDoc("2026-12-01T11:00:00.000Z")]]));
    await pass(10);
    expect(asked.at(-1)).toEqual([`doc ${cardUuid(2)}`]);
    // Renamed, which no edit is.
    board.docsChanged(new Map([...listed, [cardUuid(1), listedDoc(edited, "New plan")]]));
    await pass(10);
    expect(asked.at(-1)).toEqual([`doc ${cardUuid(1)}`]);
    // No longer listed: the person may have lost it.
    board.docsChanged(new Map([[cardUuid(1), listedDoc(edited)]]));
    await pass(10);
    expect(asked.at(-1)).toEqual([`doc ${cardUuid(2)}`]);
    board.messagesChanged({ channelIds: [channelId] });
    await pass(10);
    expect(asked.at(-1)).toEqual([cardKey(message(5))]);
    board.messagesChanged({ channelIds: null });
    await pass(10);
    expect(asked.at(-1)).toHaveLength(3);
  });

  it("waits longer after each failure, and says offline over what it knew", async () => {
    const { board, cards, asked, state, titleOf, footerOf } = setUp();
    cards.set(`doc ${cardUuid(1)}`, docCard("doc", cardUuid(1), "Plan"));
    state.answer = "throw";
    board.show([doc(1)]);
    await pass(restMs);
    expect(titleOf(doc(1))).toBe("failed");
    await pass(60_000);
    expect(asked.length).toBeLessThanOrEqual(4);
    state.answer = undefined;
    await pass(60_000);
    expect(titleOf(doc(1))).toBe("Plan");
    state.answer = "last";
    await pass(60_000);
    expect(titleOf(doc(1))).toBe("Plan");
    expect(footerOf(doc(1))).toBe("Offline · Edited 2 hours ago");
  });
});

describe("a card's document changing while someone watches", () => {
  it("says it was updated just now, for a minute", async () => {
    const { board, cards, footerOf } = setUp();
    cards.set(`doc ${cardUuid(1)}`, docCard("doc", cardUuid(1), "Plan"));
    board.show([doc(1)]);
    await pass(restMs);
    expect(footerOf(doc(1))).toBe("Edited 2 hours ago");
    cards.set(
      `doc ${cardUuid(1)}`,
      docCard("doc", cardUuid(1), "Plan", { editedAt: "2026-12-01T12:00:30.000Z" }),
    );
    await pass(refreshMs + 100);
    expect(footerOf(doc(1))).toBe("Updated just now");
    await pass(90_000);
    expect(footerOf(doc(1))).toBe("Edited 2 minutes ago");
  });

  it("locks it at the next answer once access is lost, and keeps nothing of it", async () => {
    const { board, cards, titleOf, figureOf, partsAsked } = setUp();
    const target = sheet(1);
    cards.set(`sheets ${cardUuid(1)}`, docCard("sheets", cardUuid(1), "Salary plan"));
    board.show([target]);
    await pass(restMs);
    expect(figureOf(target)).toBe("{}");
    expect(board.choices(target)).not.toBeNull();
    cards.clear();
    await pass(refreshMs);
    expect(board.get(target)).toEqual({ status: "locked" });
    expect(board.choices(target)).toBeNull();
    // Given back, its numbers are read anew.
    cards.set(`sheets ${cardUuid(1)}`, docCard("sheets", cardUuid(1), "Salary plan"));
    await pass(refreshMs);
    expect(titleOf(target)).toBe("Salary plan");
    expect(partsAsked).toHaveLength(2);
  });

  it("locks it when the document itself says so, and drops numbers that come too late", async () => {
    const { board, cards, state, figureOf } = setUp();
    const target = sheet(1);
    cards.set(`sheets ${cardUuid(1)}`, docCard("sheets", cardUuid(1), "Salary plan"));
    const hold = Promise.withResolvers<void>();
    state.holdParts = hold.promise;
    board.show([target]);
    await pass(restMs);
    expect(figureOf(target)).toBe("loading");
    cards.clear();
    await pass(refreshMs);
    expect(board.get(target)).toEqual({ status: "locked" });
    hold.resolve();
    await pass(1);
    expect(board.get(target)).toEqual({ status: "locked" });
    const other = sheet(2);
    cards.set(`sheets ${cardUuid(2)}`, docCard("sheets", cardUuid(2), "Plan"));
    state.parts = () => ({ status: "locked" });
    board.show([other]);
    await pass(restMs);
    expect(board.get(other)).toEqual({ status: "locked" });
  });
});

const listOf = (...ns: ReadonlyArray<number>) => new Map(ns.map((n) => [cardUuid(n), listedDoc()]));

describe("what someone may have lost", () => {
  it("goes at once when a doc leaves the list, on the screen and off it, and offline too", async () => {
    const { board, cards, state, titleOf, figureOf } = setUp();
    const [shown, off, stays] = [sheet(1), sheet(2), sheet(3)];
    for (const n of [1, 2, 3]) {
      cards.set(`sheets ${cardUuid(n)}`, docCard("sheets", cardUuid(n), "Plan"));
    }
    board.docsChanged(listOf(1, 2, 3));
    board.show([shown, off, stays]);
    await pass(restMs);
    board.show([shown]);
    expect([shown, off, stays].map(figureOf)).toEqual(["{}", "{}", "{}"]);
    const heard = vi.fn<() => void>();
    board.subscribe(heard);
    state.answer = "failed";
    board.docsChanged(listOf(3));
    expect(heard).toHaveBeenCalled();
    expect([shown, off, stays].map(titleOf)).toEqual(["loading", "loading", "Plan"]);
    expect([shown, off].map((target) => board.choices(target))).toEqual([null, null]);
    board.show([shown, off]);
    await pass(restMs);
    expect([shown, off].map(titleOf)).toEqual(["failed", "failed"]);
  });

  it("shows no answer or part that was on its way when the doc left the list", async () => {
    const { board, cards, asked, partsAsked, state, titleOf } = setUp();
    const [first, second] = [doc(1), sheet(2)];
    cards.set(cardKey(first), docCard("doc", cardUuid(1), "Secret"));
    cards.set(cardKey(second), docCard("sheets", cardUuid(2), "Secret"));
    board.docsChanged(listOf(1, 2));
    const [hold, holdParts] = [Promise.withResolvers<void>(), Promise.withResolvers<void>()];
    state.holdParts = holdParts.promise;
    board.show([second]);
    await pass(restMs);
    expect(partsAsked).toHaveLength(1);
    state.hold = hold.promise;
    board.show([first, second]);
    await pass(restMs);
    board.docsChanged(new Map());
    const seen = new Set<string>();
    board.subscribe(() => {
      for (const target of [first, second]) seen.add(titleOf(target));
    });
    hold.resolve();
    // The one on its way was read by the server already; what is asked for from now on is locked.
    cards.clear();
    holdParts.resolve();
    await pass(1_000);
    expect(asked.at(-1)).toContain(cardKey(first));
    expect([first, second].map(titleOf)).toEqual(["locked", "locked"]);
    expect([...seen]).not.toContain("Secret");
    expect(board.choices(second)).toBeNull();
  });

  it("goes on showing a doc that was never listed while it is on the screen, and checks it", async () => {
    const { board, cards, asked, titleOf } = setUp();
    const linked = doc(1);
    cards.set(cardKey(linked), docCard("doc", cardUuid(1), "Shared just now"));
    board.docsChanged(listOf(2));
    board.show([linked]);
    await pass(restMs);
    for (const listed of [listOf(2), listOf(2, 3)]) {
      const count = asked.length;
      board.docsChanged(listed);
      expect(titleOf(linked)).toBe("Shared just now");
      await pass(10);
      expect(titleOf(linked)).toBe("Shared just now");
      expect(asked).toHaveLength(count + 1);
    }
    board.show([]);
    board.docsChanged(listOf(2));
    expect(titleOf(linked)).toBe("loading");
    board.show([linked]);
    await pass(restMs);
    expect(titleOf(linked)).toBe("Shared just now");
  });

  it("asks once more for a doc read before a list without it, and then believes the answer", async () => {
    const { board, cards, asked, state, titleOf } = setUp();
    cards.set(cardKey(doc(1)), docCard("doc", cardUuid(1), "Plan"));
    const hold = Promise.withResolvers<void>();
    state.hold = hold.promise;
    board.show([doc(1)]);
    await pass(restMs);
    cards.clear();
    board.docsChanged(listOf(2));
    hold.resolve();
    await pass(10);
    expect(titleOf(doc(1))).toBe("locked");
    expect(asked).toHaveLength(2);
    await pass(5_000);
    expect(asked).toHaveLength(2);
  });

  it("lets go of the messages off the screen once channels changed, and asks for those on it", async () => {
    const { board, cards, asked, titleOf } = setUp();
    for (const n of [5, 6]) {
      cards.set(cardKey(message(n)), messageCard(channelId, cardUuid(n), "Hi"));
    }
    cards.set(cardKey(doc(1)), docCard("doc", cardUuid(1), "Plan"));
    const [shown, off, plan] = [message(5), message(6), doc(1)];
    board.show([shown, off, plan]);
    await pass(restMs);
    board.show([shown]);
    board.messagesChanged({ channelIds: [channelId] });
    expect(titleOf(off)).toBe("Dev Malhotra");
    board.messagesChanged({ channelIds: null });
    expect([shown, off, plan].map(titleOf)).toEqual(["Dev Malhotra", "loading", "Plan"]);
    await pass(10);
    expect(asked.at(-1)).toEqual([cardKey(shown)]);
  });

  it("does not say a card failed when main kept back an answer that changed on its way", async () => {
    const { board, cards, state, titleOf } = setUp();
    cards.set(cardKey(message(5)), messageCard(channelId, cardUuid(5), "Hi"));
    const target = message(5);
    board.show([target]);
    await pass(restMs);
    const hold = Promise.withResolvers<void>();
    state.hold = hold.promise;
    state.answer = "failed";
    await pass(refreshMs);
    state.answer = undefined;
    await pass(10);
    board.messagesChanged({ channelIds: null });
    const seen = new Set<string>();
    board.subscribe(() => seen.add(titleOf(target)));
    hold.resolve();
    await pass(1_000);
    expect([...seen]).toEqual(["Dev Malhotra"]);
  });
});

describe("a deck's or sheet's own contents", () => {
  it("are read one document at a time, every part of it together, after its card opened", async () => {
    const { board, cards, state, partsAsked, figureOf } = setUp();
    for (const n of [1, 2, 3]) {
      cards.set(`sheets ${cardUuid(n)}`, docCard("sheets", cardUuid(n), `Sheet ${n}`));
    }
    const all = [sheet(1), sheet(1, { chartId: "c" }), sheet(2), sheet(3), sheet(4)];
    board.show(all);
    await pass(restMs);
    expect(partsAsked.map(({ docId, parts }) => [docId, parts.length])).toEqual([
      [cardUuid(1), 2],
      [cardUuid(2), 1],
      [cardUuid(3), 1],
    ]);
    expect(state.mostAtOnce).toBe(1);
    expect(figureOf(all[1]!)).toBe('{"chartId":"c"}');
    // Nothing was edited, so a refresh asks for the cards alone.
    await pass(3 * refreshMs);
    expect(partsAsked).toHaveLength(3);
    const range = sheet(1, { sheetId: "s1", range: "A1:B2" });
    board.show([range]);
    await pass(restMs);
    expect(partsAsked.at(-1)?.parts).toEqual([{ sheetId: "s1", range: "A1:B2" }]);
  });

  it("are read again once edited, seldom for one someone is typing in, the old shown meanwhile", async () => {
    const { board, cards, partsAsked, figureOf } = setUp();
    const target = sheet(1);
    const editAt = (second: number) => {
      const editedAt = new Date(
        Date.parse("2026-12-01T12:00:00.000Z") + second * 1_000,
      ).toISOString();
      cards.set(`sheets ${cardUuid(1)}`, docCard("sheets", cardUuid(1), "Plan", { editedAt }));
      board.docsChanged(new Map([[cardUuid(1), listedDoc(editedAt)]]));
    };
    editAt(0);
    board.show([target]);
    await pass(restMs);
    for (let second = 1; second <= 20; second += 1) {
      editAt(second);
      await pass(1_000);
      expect(figureOf(target)).toBe("{}");
    }
    expect(partsAsked.length).toBeGreaterThanOrEqual(2);
    expect(partsAsked.length).toBeLessThanOrEqual(4);
  });

  it("say so quietly when they cannot be drawn, and are tried again later", async () => {
    const { board, cards, state, partsAsked, figureOf } = setUp();
    const target = sheet(1);
    const { parts } = state;
    cards.set(`sheets ${cardUuid(1)}`, docCard("sheets", cardUuid(1), "Plan"));
    state.parts = () => ({ status: "failed" });
    board.show([target]);
    await pass(restMs);
    expect(figureOf(target)).toBe("note");
    await pass(30_000);
    expect(partsAsked).toHaveLength(1);
    state.parts = parts;
    await pass(60_000);
    expect(figureOf(target)).toBe("{}");
  });
});

const failing = () => {
  const board = setUp();
  const target = sheet(1);
  const { parts } = board.state;
  board.cards.set(cardKey(target), docCard("sheets", cardUuid(1), "Plan"));
  board.state.parts = () => ({ status: "failed" });
  board.board.show([target]);
  return { ...board, target, parts };
};

describe("a preview that failed", () => {
  it("is tried again at once when the app is back online", async () => {
    const { board, state, parts, partsAsked, figureOf, target } = failing();
    await pass(restMs);
    expect(figureOf(target)).toBe("note");
    state.parts = parts;
    board.messagesChanged({ channelIds: [channelId] });
    await pass(1_000);
    expect(partsAsked).toHaveLength(1);
    board.messagesChanged({ channelIds: null });
    await pass(10);
    expect(figureOf(target)).toBe("{}");
    expect(partsAsked).toHaveLength(2);
  });

  it("is tried again when it failed only after the app was back", async () => {
    const { board, state, parts, partsAsked, figureOf, target } = failing();
    const hold = Promise.withResolvers<void>();
    state.holdParts = hold.promise;
    await pass(restMs);
    board.messagesChanged({ channelIds: null });
    await pass(10);
    hold.resolve();
    await vi.waitFor(() => expect(partsAsked).toHaveLength(2));
    expect(figureOf(target)).toBe("note");
    state.parts = parts;
    await pass(30_000);
    // It failed once more, now with the app online: that waits as any other.
    expect(partsAsked).toHaveLength(2);
    await pass(60_000);
    expect(figureOf(target)).toBe("{}");
  });
});

describe("a board that closes", () => {
  it("asks for nothing more, keeps nothing, and lets main know", async () => {
    const { board, cards, asked, left, state, titleOf } = setUp();
    cards.set(`doc ${cardUuid(1)}`, docCard("doc", cardUuid(1), "Plan"));
    const hold = Promise.withResolvers<void>();
    state.hold = hold.promise;
    board.show([doc(1)]);
    await pass(restMs);
    board.close();
    hold.resolve();
    await pass(10 * refreshMs);
    expect(asked).toHaveLength(1);
    expect(titleOf(doc(1))).toBe("loading");
    expect(left).toHaveLength(1);
  });
});

describe("an export", () => {
  it("asks for every card anew, off the screen too, and hears how far it is", async () => {
    const { board, cards, asked, partsAsked, titleOf, state } = setUp();
    cards.set(`doc ${cardUuid(0)}`, docCard("doc", cardUuid(0), "Plan"));
    board.show([doc(0)]);
    await pass(restMs);
    cards.clear();
    cards.set(`sheets ${cardUuid(7)}`, docCard("sheets", cardUuid(7), "Numbers"));
    const targets = [...Array.from({ length: 700 }, (_, n) => doc(n)), sheet(7)];
    const shares: Array<number> = [];
    const loaded = board.loadAll(targets, {
      signal: new AbortController().signal,
      onProgress: (share) => shares.push(share),
    });
    await pass(1);
    await loaded;
    expect(asked.slice(1).map((request) => request.length)).toEqual([
      ...Array.from({ length: 14 }, () => 50),
      1,
    ]);
    expect(partsAsked).toHaveLength(1);
    expect(state.mostAtOnce).toBe(1);
    expect(shares.at(-1)).toBe(1);
    // As the server says now, not as the screen last showed it.
    expect(titleOf(doc(0))).toBe("locked");
    expect(titleOf(sheet(7))).toBe("Numbers");
    board.releaseAll();
    expect(titleOf(doc(1))).toBe("loading");
  });

  it("asks once more for a card let go of while it was asked for", async () => {
    const { board, cards, state, titleOf } = setUp();
    cards.set(cardKey(doc(1)), docCard("doc", cardUuid(1), "Plan"));
    board.docsChanged(new Map([[cardUuid(1), listedDoc()]]));
    const hold = Promise.withResolvers<void>();
    state.hold = hold.promise;
    const target = doc(1);
    const loaded = board.loadAll([target], {
      signal: new AbortController().signal,
      onProgress: () => undefined,
    });
    await pass(1);
    board.docsChanged(new Map());
    cards.clear();
    hold.resolve();
    await loaded;
    expect(titleOf(target)).toBe("locked");
  });

  it.each(["on the screen", "off it"])(
    "does not draw a message %s whose channels changed before the export is drawn",
    async (where) => {
      const { board, cards, titleOf } = setUp();
      const [lost, unlisted] = [message(5), doc(1)];
      cards.set(cardKey(lost), messageCard(channelId, cardUuid(5), "Hi"));
      cards.set(cardKey(unlisted), docCard("doc", cardUuid(1), "Plan"));
      board.docsChanged(listOf(2));
      if (where === "on the screen") board.show([lost, unlisted]);
      await pass(restMs);
      const loaded = board.loadAll([lost, unlisted], {
        signal: new AbortController().signal,
        onProgress: () => undefined,
      });
      await pass(1);
      await loaded;
      expect([lost, unlisted].map(titleOf)).toEqual(["Dev Malhotra", "Plan"]);
      const lossesBefore = board.heldLosses;
      board.messagesChanged({ channelIds: null });
      expect(board.heldLosses).toBe(lossesBefore + 1);
      board.docsChanged(listOf(3));
      expect(board.heldLosses).toBe(lossesBefore + 2);
      expect([lost, unlisted].map(titleOf)).toEqual(["loading", "loading"]);
    },
  );

  it("knows a sheet whose cells did not load from a whole one, though its title shows", async () => {
    const { board, cards, state, titleOf } = setUp();
    cards.set(cardKey(sheet(1)), docCard("sheets", cardUuid(1), "Numbers"));
    const options = { signal: new AbortController().signal, onProgress: () => undefined };
    const loadParts = state.parts;
    state.parts = () => ({ status: "failed" });
    const failed = board.loadAll([sheet(1), doc(2)], options);
    await pass(1);
    await failed;
    expect(titleOf(sheet(1))).toBe("Numbers");
    expect([sheet(1), doc(2)].map((target) => board.isWhole(target))).toEqual([false, true]);
    board.releaseAll();
    state.parts = loadParts;
    const loaded = board.loadAll([sheet(1)], options);
    await pass(1);
    await loaded;
    expect(board.isWhole(sheet(1))).toBe(true);
  });

  it("counts a card lost when its document, read for another card, says it is locked", async () => {
    const { board, cards, state, titleOf } = setUp();
    const [exported, onScreen] = [sheet(1), sheet(1, { sheetId: "s2" })];
    cards.set(cardKey(sheet(1)), docCard("sheets", cardUuid(1), "Numbers"));
    const loaded = board.loadAll([exported], {
      signal: new AbortController().signal,
      onProgress: () => undefined,
    });
    await pass(1);
    await loaded;
    const lossesBefore = board.heldLosses;
    state.parts = () => ({ status: "locked" });
    board.show([onScreen]);
    await pass(restMs);
    expect(titleOf(exported)).toBe("locked");
    expect(board.heldLosses).toBe(lossesBefore + 1);
  });

  it("stops when it is given up", async () => {
    const { board, asked } = setUp();
    const stop = new AbortController();
    const loading = board.loadAll(
      Array.from({ length: 500 }, (_, n) => doc(n)),
      { signal: stop.signal, onProgress: () => stop.abort() },
    );
    await expect(loading).rejects.toThrow(/abort/i);
    expect(asked).toHaveLength(1);
  });
});
