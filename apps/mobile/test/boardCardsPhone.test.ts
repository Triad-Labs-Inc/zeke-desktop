// @vitest-environment jsdom
import type { AnsweredBoardCard, BoardCardSource } from "@zeke/board-editor/cardAnswers";
import { writeDeckToYDoc } from "@zeke/doc-format/deckEditing";
import type { NewWhiteboardItem } from "@zeke/doc-format/whiteboardEditing";
import { readWhiteboardFromYDoc } from "@zeke/doc-format/whiteboardEditing";
import { writeWorkbookToYDoc } from "@zeke/doc-format/workbookEditing";
import { docSyncCloseCodes } from "@zeke/shared/docSyncProtocol";
import type { StudioSheetsWorkbook } from "@zeke/shared/studioSheets";
import {
  defaultStudioSlideTheme,
  type StudioSlidesDeck,
  studioSlideHeight,
  studioSlidesSchemaVersion,
  studioSlideWidth,
} from "@zeke/shared/studioSlides";
import type { WhiteboardCardTarget } from "@zeke/shared/whiteboard";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as Y from "yjs";
import { createPageCards } from "../editor-web/src/boardPageCards.ts";
import { bytesToBase64 } from "../src/lib/base64.ts";
import {
  type BoardToNativeMessage,
  encodeBoardMessage,
  type NativeToBoardMessage,
  readNativeToBoard,
} from "../src/lib/boardBridge.ts";
import { longestCardState } from "../src/lib/boardCardParts.ts";
import { createBoardCardAsker } from "../src/state/boardCardAsker.ts";
import {
  button,
  hello,
  phoneOf,
  rendered,
  type Role,
  roomOf,
  sticky,
  setUpBoardPage,
} from "./boardPhoneHarness.ts";
import { commentIdOf, commentOf, fakeBoardServer, validPng } from "./boardServerFakes.ts";
import { docIdOf, docOf } from "./docsSamples.ts";

// What a card shows is each person's own to see: these follow it from the server's answer to the
// board's page, over the real services, link, bridge and page.

setUpBoardPage();

beforeEach(() => {
  vi.useFakeTimers({
    toFake: [
      "setTimeout",
      "clearTimeout",
      "setInterval",
      "clearInterval",
      "requestAnimationFrame",
      "cancelAnimationFrame",
    ],
  });
});
afterEach(() => {
  vi.useRealTimers();
});

const planId = docIdOf(2);
const deckId = docIdOf(3);
const sheetsId = docIdOf(4);
const channelId = docIdOf(5);
const messageId = docIdOf(6);
const plan: BoardCardSource = { kind: "doc", docId: planId };
const message: BoardCardSource = { kind: "message", channelId, messageId };
const secret = "Salaries go up in May";

const docCard = (
  kind: "doc" | "slides" | "sheets",
  id: string,
  title: string,
): AnsweredBoardCard => ({
  _tag: "WhiteboardDocCard",
  kind,
  docId: id,
  title,
  editedAt: new Date(Date.now() - 2 * 3_600_000).toISOString(),
  preview: kind === "doc" ? secret : null,
});
const messageCard: AnsweredBoardCard = {
  _tag: "WhiteboardMessageCard",
  channelId,
  channelKind: "channel",
  channelName: "founders",
  messageId,
  parentMessageId: null,
  author: { name: "Priya" },
  slackAuthor: null,
  excerpt: "We might sell",
  excerptCut: false,
  fileCount: 0,
  createdAt: "2026-12-01T10:00:00.000Z",
  editedAt: null,
};

const card = (id: string, target: WhiteboardCardTarget, x = 0, y = 0): NewWhiteboardItem => ({
  id,
  type: "card",
  box: [x, y, 300, 200],
  target,
});

const wait = async (ms: number) => {
  await vi.advanceTimersByTimeAsync(ms);
  await rendered();
};
/** Until the board has rested, asked, and drawn. */
const loaded = async () => {
  for (let round = 0; round < 3; round += 1) await wait(150);
};

const openBoard = async (
  items: ReadonlyArray<NewWhiteboardItem>,
  {
    role = "edit",
    server = fakeBoardServer(),
  }: { role?: Role; server?: ReturnType<typeof fakeBoardServer> } = {},
) => {
  const device = await phoneOf(role, server);
  device.docsList.list([docOf(2), docOf(3), docOf(4)]);
  const phone = await device.start();
  const room = roomOf(items);
  await room.connect(device.sockets.last(), role);
  await loaded();
  const messages = () =>
    phone.posted
      .map(readNativeToBoard)
      .filter((each): each is NativeToBoardMessage => each !== undefined);
  return { device, phone, room, server, ...pageOf(), messages };
};

/** What the page's list of items says: all that a card draws has its label there. */
const pageOf = () => ({
  labels: async () => {
    document.querySelector<HTMLElement>("[role=listbox]")?.focus();
    await rendered();
    return [...document.querySelectorAll("[role=option]")].map((each) => each.textContent);
  },
});

const locked = "You can't open this";

describe("a whiteboard's cards on the phone", () => {
  it("shows what this person may open, and one same lock for all else", async () => {
    const server = fakeBoardServer();
    server.set(plan, docCard("doc", planId, "Pay plan"));
    server.set(message, messageCard);
    const { labels, phone, messages } = await openBoard(
      [
        card("a", { kind: "doc", docId: planId }),
        card("b", { kind: "message", channelId, messageId }, 0, 250),
        card("gone", { kind: "doc", docId: docIdOf(77) }, 0, 500),
        card("wrong-kind", { kind: "sheets", docId: planId }, 400, 0),
        card("private", { kind: "message", channelId: docIdOf(78), messageId }, 400, 250),
      ],
      { server },
    );
    const said = await labels();
    expect(said.filter((each) => each?.includes(locked))).toHaveLength(3);
    expect(new Set(said.filter((each) => each?.includes(locked))).size).toBe(1);
    expect(said.join()).toContain("Doc, Pay plan");
    expect(said.join()).toContain("Message from Priya, # founders, We might sell");
    // The lock as it reaches the page names nothing but where the board itself says the card points.
    const locks = messages().flatMap((each) =>
      each.type === "cards" ? each.cards.filter((one) => one.card.status === "locked") : [],
    );
    expect(new Set(locks.map((each) => JSON.stringify(each.card)))).toEqual(
      new Set([`{"status":"locked"}`]),
    );
    expect(phone.posted.join()).not.toContain("session-secret");
  });

  it("asks only for the cards near the screen, 50 at a time", async () => {
    const items = Array.from({ length: 70 }, (_, index) =>
      card(
        `c${String(index)}`,
        { kind: "doc", docId: docIdOf(100 + index) },
        (index % 10) * 40,
        Math.floor(index / 10) * 30,
      ),
    );
    const { server } = await openBoard([
      ...items,
      card("far", { kind: "doc", docId: docIdOf(999) }, 0, 0),
    ]);
    const batches = server.asked.filter((each) => each.startsWith("cards"));
    expect(batches).toEqual(["cards 50", "cards 21"]);
  });

  it("takes a doc's content away the moment it leaves the docs list, offline too, and no late answer brings it back", async () => {
    const server = fakeBoardServer();
    server.set(plan, docCard("doc", planId, "Pay plan"));
    const { device, labels, phone } = await openBoard([card("a", { kind: "doc", docId: planId })], {
      server,
    });
    expect((await labels()).join()).toContain("Pay plan");

    // An answer from before the loss is on its way.
    const release = server.hold();
    device.services.heard({ _tag: "ChannelsChanged" });
    phone.link.cards.setVisible(false);
    phone.link.cards.setVisible(true);
    await loaded();
    server.set(plan, null);
    device.docsList.list([docOf(3)]);
    await rendered();
    expect((await labels()).join()).not.toContain("Pay plan");
    release();
    await loaded();
    expect((await labels()).join()).toContain(locked);

    // Listed anew, seen again; and gone at once though the server cannot be asked.
    server.set(plan, docCard("doc", planId, "Pay plan"));
    device.docsList.list([docOf(2)]);
    await loaded();
    expect((await labels()).join()).toContain("Pay plan");
    server.fail({ kind: "offline", reason: "network" });
    device.docsList.list([]);
    await loaded();
    const after = (await labels()).join();
    expect(after).not.toContain("Pay plan");
    expect(after).not.toContain(locked);
  });

  it("does not keep an answer that was on its way when the doc was lost, to show it offline", async () => {
    const server = fakeBoardServer();
    server.set(plan, docCard("doc", planId, "Pay plan"));
    const release = server.hold();
    const { device, labels } = await openBoard([card("a", { kind: "doc", docId: planId })], {
      server,
    });
    device.docsList.list([]);
    await rendered();
    server.fail({ kind: "offline", reason: "network" });
    release();
    await loaded();
    await loaded();
    expect(server.asked.filter((each) => each.startsWith("cards")).length).toBeGreaterThan(1);
    expect((await labels()).join()).not.toContain("Pay plan");
  });

  it("keeps the last answer offline, and says so, but not for messages once channels changed", async () => {
    const server = fakeBoardServer();
    server.set(plan, docCard("doc", planId, "Pay plan"));
    server.set(message, messageCard);
    const { device, labels, messages } = await openBoard(
      [
        card("a", { kind: "doc", docId: planId }),
        card("b", { kind: "message", channelId, messageId }, 0, 250),
      ],
      { server },
    );
    server.fail({ kind: "offline", reason: "network" });
    device.services.liveStatus("reconnecting");
    device.services.liveStatus("connected");
    await loaded();
    const footers = messages().flatMap((each) =>
      each.type === "cards"
        ? each.cards.flatMap(({ card: one }) =>
            one.status === "ready" ? [one.content.footer?.text] : [],
          )
        : [],
    );
    expect(footers.at(-1)).toMatch(/^Offline · Edited/);
    const said = (await labels()).join();
    expect(said).toContain("Pay plan");
    expect(said).not.toContain("We might sell");
  });

  it("ignores the phone's own copy of the docs list, and a list that could not be read", async () => {
    const server = fakeBoardServer();
    server.set(plan, docCard("doc", planId, "Pay plan"));
    const { device, labels } = await openBoard([card("a", { kind: "doc", docId: planId })], {
      server,
    });
    device.docsList.list([], { fromCache: true });
    device.docsList.list([], { problem: "Offline." });
    await rendered();
    expect((await labels()).join()).toContain("Pay plan");
  });

  it.each(["access", "account", "workspace"] as const)(
    "lets go of everything when the person loses the %s while it is open",
    async (lost) => {
      const server = fakeBoardServer();
      server.set(plan, docCard("doc", planId, "Pay plan"));
      const { device, phone, labels, messages } = await openBoard(
        [card("a", { kind: "doc", docId: planId })],
        { server },
      );
      expect((await labels()).join()).toContain("Pay plan");
      const release = server.hold();
      device.services.liveStatus("reconnecting");
      device.services.liveStatus("connected");
      await loaded();
      if (lost === "access") device.sockets.last().drop(docSyncCloseCodes.accessEnded);
      else if (lost === "account") device.services.bind(null);
      else device.services.bind({ ...device.here, workspaceId: docIdOf(500) });
      await loaded();
      expect(messages().findLast((each) => each.type === "cards")).toMatchObject({
        cards: [{ card: { status: "loading" } }],
      });
      const said = phone.posted.length;
      const asked = server.asked.length;
      release();
      await loaded();
      expect(phone.posted.slice(said).join()).not.toContain("Pay plan");
      expect(server.asked).toHaveLength(asked);
      expect(phone.link.cards.opening({ kind: "doc", docId: planId })).toBeNull();
    },
  );

  it("keeps nothing once the board closed, and drops what was on its way", async () => {
    const server = fakeBoardServer();
    server.set(plan, docCard("doc", planId, "Pay plan"));
    const release = server.hold();
    const { phone } = await openBoard([card("a", { kind: "doc", docId: planId })], { server });
    await phone.stop();
    release();
    await loaded();
    expect(phone.posted.join()).not.toContain("Pay plan");
    expect(phone.link.cards.opening({ kind: "doc", docId: planId })).toBeNull();
  });

  it("writes nothing of a card into the phone's cache, a log, the board or anyone's sight", async () => {
    const logs = (["log", "info", "warn", "error", "debug"] as const).map((name) =>
      vi.spyOn(console, name),
    );
    const server = fakeBoardServer();
    server.set(plan, docCard("doc", planId, "Pay plan"));
    const { device, phone, room } = await openBoard([card("a", { kind: "doc", docId: planId })], {
      server,
    });
    phone.finger("pointerdown", 150, 300);
    phone.finger("pointermove", 170, 330);
    phone.finger("pointermove", 190, 360);
    phone.finger("pointerup", 190, 360);
    await phone.sendSoon();
    await room.take();
    await phone.stop();
    const sent = device.sockets.last().sentFrames();
    for (const place of [
      await device.cached(),
      JSON.stringify(sent),
      new TextDecoder().decode(Y.encodeStateAsUpdate(room.ydoc)),
      JSON.stringify(phone.said.filter(({ type }) => type !== "commentPlaces")),
      JSON.stringify(logs.map((log) => log.mock.calls)),
    ]) {
      expect(place).not.toContain("Pay plan");
      expect(place).not.toContain(secret);
    }
    for (const log of logs) log.mockRestore();
  });

  it("sends the page nothing of a card that is not near the screen", async () => {
    const server = fakeBoardServer();
    server.set(plan, docCard("doc", planId, "Pay plan"));
    const { phone, labels } = await openBoard(
      [sticky("a", 0, 0), card("far", { kind: "doc", docId: planId }, 90_000, 0)],
      {
        server,
      },
    );
    phone.link.cards.shown([]);
    await loaded();
    expect((await labels()).join()).not.toContain("Pay plan");
    expect(phone.posted.join()).not.toContain("Pay plan");
  });

  it("has the page let go of what it drew of a card once it is far from the screen", () => {
    const cards = createPageCards(() => undefined);
    const target = { kind: "doc", docId: planId } as const;
    const seen: Array<string> = [];
    cards.host.subscribe(() => seen.push(cards.host.get(target, "a").status));
    cards.host.show([target]);
    vi.advanceTimersByTime(200);
    cards.receive([{ target, card: { status: "locked" } }]);
    cards.host.show([]);
    vi.advanceTimersByTime(200);
    expect(seen).toEqual(["locked", "loading"]);
  });

  it("gives a page that loaded anew the cards again", async () => {
    const server = fakeBoardServer();
    server.set(plan, docCard("doc", planId, "Pay plan"));
    const { phone, labels } = await openBoard([card("a", { kind: "doc", docId: planId })], {
      server,
    });
    await phone.endPage();
    await phone.load();
    await loaded();
    expect((await labels()).join()).toContain("Pay plan");
  });

  it("opens what a card shows, and nothing of a locked one", async () => {
    const server = fakeBoardServer();
    server.set(plan, docCard("doc", planId, "Pay plan"));
    const { phone } = await openBoard([card("a", { kind: "doc", docId: planId })], {
      server,
      role: "view",
    });
    document.querySelector<HTMLElement>("[role=listbox]")?.focus();
    await rendered();
    await phone.press("Open");
    expect(phone.requests).toEqual([
      { kind: "openCard", target: { kind: "doc", docId: planId }, parentMessageId: null },
    ]);
    // A page that asks for what it was never shown gets nowhere.
    phone.link.receive(
      encodeBoardMessage({ type: "openCard", target: { kind: "doc", docId: docIdOf(77) } }),
    );
    expect(phone.requests).toHaveLength(1);
  });
});

const deck: StudioSlidesDeck = {
  schemaVersion: studioSlidesSchemaVersion,
  width: studioSlideWidth,
  height: studioSlideHeight,
  theme: { ...defaultStudioSlideTheme },
  slides: [
    { id: "s1", title: "Hiring", elements: [], notes: "Do not say we are cutting Lisbon" },
    { id: "s2", title: "Budget", elements: [], notes: "Lisbon again" },
  ],
};
const snapshotOf = (write: (ydoc: Y.Doc) => void) => {
  const ydoc = new Y.Doc();
  write(ydoc);
  return bytesToBase64(Y.encodeStateAsUpdate(ydoc));
};
const workbook = (cells: Readonly<Record<string, string>>): StudioSheetsWorkbook => ({
  schemaVersion: 1,
  sheets: [
    {
      sheetId: "sheet",
      index: 0,
      name: "Pay",
      cells: Object.fromEntries(Object.entries(cells).map(([at, input]) => [at, { input }])),
    },
  ],
  charts: [
    {
      id: "chart",
      kind: "line",
      sheetId: "sheet",
      categoriesRange: "A1:A3",
      seriesRanges: [{ id: "pay", name: "Pay", range: "B1:B3" }],
    },
  ],
});

const bodyOf = (messages: ReadonlyArray<NativeToBoardMessage>) =>
  messages
    .flatMap((each) => (each.type === "cards" ? each.cards : []))
    .flatMap(({ card: one }) =>
      one.status === "ready" && one.content.body !== null ? [one.content.body] : [],
    )
    .at(-1);

/** What the card of a workbook of `cells` draws. */
const sheetBody = async (cells: Readonly<Record<string, string>>, chartId?: string) => {
  const server = fakeBoardServer();
  server.set({ kind: "sheets", docId: sheetsId }, docCard("sheets", sheetsId, "Pay"));
  server.states.set(sheetsId, {
    kind: "sheets",
    docId: sheetsId,
    formatVersion: 1,
    snapshot: snapshotOf((ydoc) => writeWorkbookToYDoc(ydoc, workbook(cells))),
  });
  const { messages, phone } = await openBoard(
    [
      card("a", {
        kind: "sheets",
        docId: sheetsId,
        ...(chartId === undefined ? {} : { chartId }),
      }),
    ],
    { server },
  );
  const body = bodyOf(messages());
  await phone.stop();
  return body;
};

describe("a deck's or sheet's card on the phone", () => {
  it("draws one slide, whose speaker notes never leave the phone's own side", async () => {
    const server = fakeBoardServer();
    server.set({ kind: "slides", docId: deckId }, docCard("slides", deckId, "All hands"));
    server.states.set(deckId, {
      kind: "slides",
      docId: deckId,
      formatVersion: 1,
      snapshot: snapshotOf((ydoc) => writeDeckToYDoc(ydoc, deck)),
    });
    const { phone, messages } = await openBoard(
      [card("a", { kind: "slides", docId: deckId, slideId: "s2" })],
      { server },
    );
    expect(bodyOf(messages())).toMatchObject({
      kind: "picture",
      picture: { number: 2, slide: { id: "s2" } },
    });
    expect(phone.posted.join()).not.toContain("Lisbon");
    // Nor would the page take one.
    const [change] = messages()
      .flatMap((each) => (each.type === "cards" ? each.cards : []))
      .filter(({ card: one }) => one.status === "ready" && one.content.body?.kind === "picture");
    const text = encodeBoardMessage({ type: "cards", cards: [change!] });
    expect(readNativeToBoard(text)).toBeDefined();
    expect(
      readNativeToBoard(text.replace(`"id":"s2"`, `"id":"s2","notes":"Lisbon"`)),
    ).toBeUndefined();
  });

  it("works out the cells and the chart with the phone's formulas, and says to open what they cannot", async () => {
    const cells = { A1: "Jan", A2: "Feb", A3: "Mar", B1: "10", B2: "=B1*2", B3: "=SUM(B1:B2)" };
    expect(await sheetBody(cells)).toMatchObject({
      kind: "cells",
      rows: [
        [{ text: "Jan" }, { text: "10" }],
        [{ text: "Feb" }, { text: "20" }],
        [{ text: "Mar" }, { text: "30" }],
      ],
    });
    expect(await sheetBody(cells, "chart")).toMatchObject({
      kind: "chart",
      chart: { categories: ["Jan", "Feb", "Mar"], series: [{ values: [10, 20, 30] }] },
    });
    const unshown = { kind: "note", text: "Open to see it" };
    expect(await sheetBody({ ...cells, B3: "=NOSUCHFUNCTION(B1)" })).toEqual(unshown);
    expect(await sheetBody({ ...cells, B3: "=NOSUCHFUNCTION(B1)" }, "chart")).toEqual(unshown);
  });

  it("says to open a deck too large to read here, and locks one that was lost meanwhile", async () => {
    const server = fakeBoardServer();
    const source = { kind: "slides", docId: deckId } as const;
    server.set(source, docCard("slides", deckId, "All hands"));
    server.states.set(deckId, {
      ...source,
      formatVersion: 1,
      snapshot: "A".repeat(longestCardState + 4),
    });
    const big = await openBoard([card("a", source)], { server });
    expect(bodyOf(big.messages())).toEqual({ kind: "note", text: "Open to see it" });
    await big.phone.stop();

    server.states.delete(deckId);
    const lost = await openBoard([card("a", source)], { server });
    expect((await lost.labels()).join()).toContain(locked);
  });
});

const anchor = (room: ReturnType<typeof roomOf>, index: number, place: object) =>
  room.edit((ydoc) => {
    ydoc.getMap("commentAnchors").set(commentIdOf(index), place);
  });

const askerOf = async () => {
  const server = fakeBoardServer();
  const { services, here } = await phoneOf("edit", server);
  return { server, here, asker: createBoardCardAsker(services.boardCards, here) };
};

describe("what is kept of the server's answers", () => {
  const offline = { kind: "offline", reason: "network" } as const;

  it("is forgotten when a deck's state is refused because the session ended", async () => {
    const { server, here, asker } = await askerOf();
    server.set(plan, docCard("doc", planId, "Pay plan"));
    await asker.loadBoardCards({ ...here, sources: [plan] });
    server.fail({ kind: "unauthorized" });
    await asker.loadBoardCardParts({
      ...here,
      viewId: "board",
      kind: "slides",
      docId: deckId,
      parts: [],
    });
    server.fail(offline);
    expect(await asker.loadBoardCards({ ...here, sources: [plan] })).toEqual([
      { status: "failed" },
    ]);
  });

  it("is no more than 500, the oldest going first", async () => {
    const { server, here, asker } = await askerOf();
    const sources = Array.from({ length: 501 }, (_, index): BoardCardSource => ({
      kind: "doc",
      docId: docIdOf(1_000 + index),
    }));
    await asker.loadBoardCards({ ...here, sources });
    server.fail(offline);
    const kept = await asker.loadBoardCards({ ...here, sources });
    expect(kept.map(({ status }) => status)).toEqual([
      "failed",
      ...Array.from({ length: 500 }, () => "last"),
    ]);
  });
});

describe("a whiteboard's comments on the phone", () => {
  it("numbers pins and list alike, and names a card only for who can open it", async () => {
    const server = fakeBoardServer();
    server.set(plan, docCard("doc", planId, "Pay plan"));
    server.setComments([commentOf(1), commentOf(2), commentOf(3), commentOf(4)]);
    const { phone, room, device } = await openBoard(
      [
        card("a", { kind: "doc", docId: planId }, 0, 500),
        card("b", { kind: "doc", docId: docIdOf(77) }, 0, 0),
        sticky("c", 0, 250, "Price isn't clear"),
      ],
      { server },
    );
    await anchor(room, 1, { itemId: "a" });
    await anchor(room, 2, { itemId: "b" });
    await anchor(room, 3, { itemId: "c" });
    await rendered();
    expect(Object.fromEntries(phone.link.view().commentLabels)).toEqual({
      [commentIdOf(2)]: { label: "On a card", number: 1, canShow: true },
      [commentIdOf(3)]: { label: "On “Price isn't clear”", number: 2, canShow: true },
      [commentIdOf(1)]: { label: "On a doc card", number: 3, canShow: true },
      [commentIdOf(4)]: { label: "On the board", number: null, canShow: false },
    });
    // Lost: its kind goes from the label with its content.
    server.set(plan, null);
    device.docsList.list([]);
    await loaded();
    expect(phone.link.view().commentLabels.get(commentIdOf(1))?.label).toBe("On a card");
    expect(document.querySelectorAll(".zeke-board-pin")).toHaveLength(3);
  });

  it("comments on what is tapped, and keeps unsent words when the sheet closes", async () => {
    const { phone, server } = await openBoard([sticky("c", 0, 0, "Price")], { role: "comment" });
    expect(button("Sticky")).toBeUndefined();
    await phone.press("Comment");
    phone.finger("pointerdown", 195, 368);
    phone.finger("pointerup", 195, 368);
    await rendered();
    const draft = phone.link.view().commentDraft;
    expect(draft).toMatchObject({ place: { itemId: "c" }, quote: "Price", label: "On “Price”" });
    phone.link.keepComment({ text: "Who set th", picks: [] });
    phone.link.endComment();
    expect(phone.link.view().commentDraft).toBeNull();
    expect(phone.link.unsentComment().text).toBe("Who set th");
    // One sent before arrives only now: it takes away its own words and no others.
    phone.link.commentSent({ text: "Sent before", picks: [] });
    expect(phone.link.unsentComment().text).toBe("Who set th");
    phone.link.commentSent(phone.link.unsentComment());
    expect(phone.link.unsentComment().text).toBe("");
    phone.link.comments.keepReply(commentIdOf(1), { text: "Me", picks: [] });
    phone.link.comments.closeSheet();
    expect(phone.link.comments.unsentReply(commentIdOf(1)).text).toBe("Me");
    await phone.link.comments.createComment({
      body: "Who set this?",
      quote: "Price",
      anchor: { kind: "board", itemId: "c" },
      targetBlockId: null,
      mentionedUserIds: [],
    });
    expect(server.created).toEqual([
      expect.objectContaining({ anchor: { kind: "board", itemId: "c" }, quote: "Price" }),
    ]);
  });

  it("asks for nothing and shows nothing for a viewer, also when the role drops", async () => {
    const server = fakeBoardServer();
    server.setComments([commentOf(1)]);
    const items = [sticky("c", 0, 0)];
    const viewer = await openBoard(items, { role: "view", server });
    viewer.phone.link.comments.focusComment(commentIdOf(1));
    await anchor(viewer.room, 1, { itemId: "c" });
    expect(server.asked.filter((each) => each === "comments")).toEqual([]);
    expect(document.querySelector(".zeke-board-pin")).toBeNull();
    expect(button("Comment")).toBeUndefined();
    expect(viewer.phone.said.some(({ type }) => type === "commentPlaces")).toBe(false);
    await viewer.phone.stop();

    const { device, phone, room } = await openBoard(items, { role: "comment", server });
    await anchor(room, 1, { itemId: "c" });
    await phone.press("Comment");
    phone.finger("pointerdown", 195, 368);
    phone.finger("pointerup", 195, 368);
    await rendered();
    expect(document.querySelector(".zeke-board-pin")).not.toBeNull();
    expect(phone.link.view().commentDraft).not.toBeNull();
    device.sockets.last().receive(hello("view"));
    await loaded();
    expect(document.querySelector(".zeke-board-pin")).toBeNull();
    expect(button("Comment")).toBeUndefined();
    expect(phone.link.view().commentDraft).toBeNull();
    expect(phone.link.comments.view()).toMatchObject({ enabled: false, comments: [] });
  });

  it("brings the open comment back into view on a page that loaded anew", async () => {
    const server = fakeBoardServer();
    server.setComments([commentOf(1)]);
    const { phone, room, messages } = await openBoard([sticky("c", 9_000, 9_000)], { server });
    await anchor(room, 1, { itemId: "c" });
    phone.link.comments.focusComment(commentIdOf(1));
    await rendered();
    const shows = () =>
      messages().filter((each) => each.type === "command" && each.command.kind === "showComment");
    const before = shows().length;
    expect(before).toBeGreaterThan(0);
    await phone.endPage();
    await phone.load();
    await loaded();
    expect(shows().length).toBeGreaterThan(before);
  });

  it("lands on the pin of the comment a push named, resolved ones and deleted items too", async () => {
    const server = fakeBoardServer();
    server.setComments([
      commentOf(1),
      commentOf(2, { resolvedAt: "2026-12-02T10:00:00.000Z", resolvedByName: "Ada" }),
      commentOf(3),
    ]);
    const { phone, room, messages } = await openBoard(
      [sticky("c", 9_000, 9_000), sticky("d", 0, 0)],
      { server },
    );
    // Asked for before the board has its place.
    phone.link.comments.focusComment(commentIdOf(1));
    await rendered();
    const shows = () =>
      messages().flatMap((each) =>
        each.type === "command" && each.command.kind === "showComment"
          ? [each.command.commentId]
          : [],
      );
    expect(shows()).toEqual([]);
    await anchor(room, 1, { itemId: "c" });
    await rendered();
    expect(shows()).toEqual([commentIdOf(1)]);
    expect(phone.link.comments.view()).toMatchObject({
      sheetOpen: true,
      activeCommentId: commentIdOf(1),
    });

    await anchor(room, 2, { itemId: "d" });
    phone.link.comments.focusComment(commentIdOf(2));
    await rendered();
    expect(phone.link.comments.view().filter).toBe("resolved");
    expect(shows().at(-1)).toBe(commentIdOf(2));
    expect(
      document.querySelector("[data-comment][aria-pressed=true]")?.getAttribute("aria-label"),
    ).toContain("Resolved comment");

    await anchor(room, 3, { itemId: "was-deleted" });
    phone.link.comments.focusComment(commentIdOf(3));
    await rendered();
    expect(phone.link.comments.view()).toMatchObject({
      sheetOpen: true,
      activeCommentId: commentIdOf(3),
    });
    expect(phone.link.view().commentLabels.get(commentIdOf(3))).toEqual({
      label: "On an item that was deleted",
      number: null,
      canShow: false,
    });
  });
});

const png = () => new Uint8Array([1, 2, 3]);

const lastPlace = (said: ReadonlyArray<BoardToNativeMessage>) => {
  const place = said.findLast((each) => each.type === "place");
  return place?.type === "place" ? place.place : { x: 0, y: 0, zoom: 1 };
};

describe("adding to a whiteboard on the phone", () => {
  it("puts a card on the board in one step to undo", async () => {
    const { phone, room } = await openBoard([]);
    await phone.press("Add");
    button("From Zeke: a doc, slides, sheet or message")?.click();
    expect(phone.requests).toEqual([{ kind: "card" }]);
    phone.link.command({ kind: "addCard", target: { kind: "doc", docId: planId } });
    await rendered();
    await phone.sendSoon();
    await room.take();
    expect(readWhiteboardFromYDoc(room.ydoc).items).toMatchObject([
      { type: "card", target: { kind: "doc", docId: planId } },
    ]);
    await phone.press("Undo");
    await phone.sendSoon();
    await room.take();
    expect(readWhiteboardFromYDoc(room.ydoc).items).toEqual([]);
  });

  it("uploads a picture, tries a failed one again, and places none once access ended", async () => {
    const server = fakeBoardServer();
    const { phone, room, device } = await openBoard([], { server });
    phone.finger("pointerdown", 20, 20);
    phone.finger("pointermove", 60, 60);
    phone.finger("pointermove", 90, 90);
    phone.finger("pointerup", 90, 90);
    await wait(1_200);
    await phone.link.addPicture(png());
    expect(phone.link.view().pictureNotice).toMatchObject({ busy: false });
    phone.link.dismissPictureNotice();
    expect(phone.link.view()).toMatchObject({ pictureNotice: null, canRetryPicture: false });

    const { answers } = server.media;
    const { upload } = answers;
    answers.upload = () =>
      Promise.resolve({ ok: false, error: { kind: "offline", reason: "network" } });
    await phone.link.addPicture(validPng());
    expect(phone.link.view()).toMatchObject({
      pictureNotice: { busy: false },
      canRetryPicture: true,
    });
    answers.upload = upload;
    phone.link.retryPicture();
    await rendered();
    await phone.sendSoon();
    await room.take();
    expect(phone.link.view()).toMatchObject({ pictureNotice: null, canRetryPicture: false });
    const [picture] = readWhiteboardFromYDoc(room.ydoc).items;
    expect(picture).toMatchObject({ type: "picture" });
    // In the middle of what shows, wherever the last finger was.
    const { x, y, zoom } = lastPlace(phone.said);
    const box = picture?.type === "picture" ? picture.box : [NaN, NaN, NaN, NaN];
    expect([box[0] + box[2] / 2, box[1] + box[3] / 2].map(Math.round)).toEqual(
      [x + 195 / zoom, y + 368 / zoom].map(Math.round),
    );

    const slow = Promise.withResolvers<void>();
    answers.upload = async (...given) => {
      await slow.promise;
      return upload(...given);
    };
    const going = phone.link.addPicture(validPng());
    device.sockets.last().drop(docSyncCloseCodes.accessEnded);
    await wait(50);
    slow.resolve();
    await going;
    await rendered();
    expect(readWhiteboardFromYDoc(room.ydoc).items).toHaveLength(1);
  });

  it("places a picture that went up while the page loaded again, though a refused edit came between", async () => {
    const { phone, room, messages } = await openBoard([]);
    const copy = messages().findLast((each) => each.type === "snapshot")?.copy ?? 0;
    await phone.endPage();
    await phone.link.addPicture(validPng());
    // Said before the page ended: the sync cannot read it, and gives its own copy back.
    phone.link.receive(encodeBoardMessage({ type: "update", copy, update: "/////w==" }));
    await rendered();
    await phone.load();
    await phone.sendSoon();
    await room.take();
    expect(readWhiteboardFromYDoc(room.ydoc).items).toMatchObject([{ type: "picture" }]);
  });

  it("offers a viewer nothing to add, whatever their page says", async () => {
    const { phone, room } = await openBoard([sticky("a")], { role: "view" });
    phone.link.receive(encodeBoardMessage({ type: "addRequest", kind: "picture" }));
    phone.link.command({ kind: "addCard", target: { kind: "doc", docId: planId } });
    await phone.link.addPicture(png());
    await phone.sendSoon();
    await room.take();
    expect(phone.requests).toEqual([]);
    expect(readWhiteboardFromYDoc(room.ydoc).items).toHaveLength(1);
  });
});
