// @vitest-environment jsdom
import {
  addWhiteboardItems,
  applyWhiteboardCommentAnchorToYDoc,
  deleteWhiteboardItems,
  readWhiteboardCommentAnchors,
  readWhiteboardFromYDoc,
  whiteboardToYjsUpdate,
} from "@zeke/doc-format/whiteboardEditing";
import type { WhiteboardCardTarget, WhiteboardItem } from "@zeke/shared/whiteboard";
import { deckToYjsUpdate } from "@zeke/doc-format/deckEditing";
import { workbookToYjsUpdate } from "@zeke/doc-format/workbookEditing";
import { studioSheetsSchemaVersion, type StudioSheetsWorkbook } from "@zeke/shared/studioSheets";
import {
  defaultStudioSlideTheme,
  studioSlideHeight,
  type StudioSlidesDeck,
  studioSlidesSchemaVersion,
  studioSlideWidth,
} from "@zeke/shared/studioSlides";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { type UserEvent, userEvent } from "@testing-library/user-event";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { StrictMode } from "react";
import * as Y from "yjs";
import type { DocEncoded, DocSessionState } from "../src/docsIpc.ts";
import { App } from "../src/renderer/App.tsx";
import type { StudioPrivateCopyRequest } from "../src/studioPrivateCopyIpc.ts";
import { type CardEncoded, cardKey, cardUuid, docCard, messageCard } from "./boardCardFixtures.ts";
import {
  channelsView,
  docsNav,
  engineDocs,
  engineId,
  oneAccount,
  openDocsPlace,
  workspacesAs,
} from "./docsFixtures.tsx";
import { fakeDoc, fakeVersion } from "./fakeDocs.ts";
import { adaSpaces, fakeSpaceDetails, fakeSpaceSummary } from "./fakeSpaces.ts";
import { adaAccount, installDialogShims, stubZeke } from "./fakeZeke.tsx";

/**
 * A whiteboard's cards in the whole window: added from "+" and links,
 * opened and come back from, locked; and the board's History, Duplicate and
 * Export.
 */

installDialogShims();

beforeAll(async () => {
  await import("../src/renderer/components/whiteboard-canvas.tsx");
});

beforeEach(() => {
  Object.defineProperty(HTMLCanvasElement.prototype, "getContext", {
    configurable: true,
    value: () => null,
  });
  // The canvas asks for the cards that show, so it needs a size.
  vi.spyOn(HTMLElement.prototype, "clientWidth", "get").mockReturnValue(1_200);
  vi.spyOn(HTMLElement.prototype, "clientHeight", "get").mockReturnValue(800);
  Object.defineProperty(document, "fonts", {
    configurable: true,
    value: Object.assign(new EventTarget(), {
      ready: Promise.resolve(),
      check: () => true,
      load: () => Promise.resolve([]),
    }),
  });
  vi.stubGlobal(
    "ResizeObserver",
    class {
      observe() {}
      unobserve() {}
      disconnect() {}
    },
  );
  vi.stubGlobal("matchMedia", () => ({
    matches: false,
    addEventListener: () => undefined,
    removeEventListener: () => undefined,
  }));
});

afterEach(() => {
  cleanup();
  window.localStorage.clear();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const q1 = "60000000-0000-4000-8000-000000000001";
const boardId = "d-board";
const [notesId, sheetId, lockedId] = [cardUuid(1), cardUuid(2), cardUuid(3)];
const [channelId, messageId] = [cardUuid(10), cardUuid(11)];
const secret = "Salary plan";

const card = (id: string, target: WhiteboardCardTarget, x = 0): WhiteboardItem => ({
  id,
  type: "card",
  box: [x, 0, 320, 216],
  order: id,
  target,
});
const sticky = (id: string, text: string): WhiteboardItem => ({
  id,
  type: "sticky",
  box: [0, 400, 200, 200],
  color: "yellow",
  order: id,
  text,
});

const boardOf = (...items: ReadonlyArray<WhiteboardItem>) =>
  whiteboardToYjsUpdate({ look: "clean", items });
const base64Of = (bytes: Uint8Array) => btoa(String.fromCharCode(...bytes));

const cards = new Map<string, CardEncoded>([
  [`doc ${notesId}`, docCard("doc", notesId, "Exit interviews")],
  [`sheets ${sheetId}`, docCard("sheets", sheetId, "Week-one retention")],
  [
    cardKey({ kind: "message", channelId, messageId }),
    messageCard(channelId, messageId, "It hadn't.", { parentMessageId: cardUuid(12) }),
  ],
]);

const twoSlides: StudioSlidesDeck = {
  schemaVersion: studioSlidesSchemaVersion,
  width: studioSlideWidth,
  height: studioSlideHeight,
  theme: { ...defaultStudioSlideTheme },
  slides: [
    { id: "one", title: "First", elements: [] },
    { id: "two", title: "Second", elements: [] },
  ],
};
const twoSheets: StudioSheetsWorkbook = {
  schemaVersion: studioSheetsSchemaVersion,
  sheets: [
    { sheetId: "s1", name: "First", index: 0, cells: { A1: { input: "1" } } },
    { sheetId: "s2", name: "Second", index: 1, cells: { B2: { input: "2" } } },
  ],
  charts: [],
};

const launch = ({
  items = [],
  role = "edit",
  isStrict = false,
  ...options
}: {
  readonly isStrict?: boolean;
  readonly items?: ReadonlyArray<WhiteboardItem>;
  readonly role?: DocEncoded["role"];
} & Partial<Parameters<typeof stubZeke>[0]> = {}) => {
  let state: DocSessionState | null = null;
  const snapshot = boardOf(...items);
  const zeke = stubZeke({
    view: oneAccount,
    workspaces: workspacesAs(),
    channels: channelsView(),
    docs: engineDocs([
      fakeDoc(boardId, "Why new users leave", {
        kind: "whiteboard",
        spaceId: q1,
        isShared: true,
        role,
      }),
      fakeDoc(notesId, "Exit interviews"),
      fakeDoc(sheetId, "Week-one retention", { kind: "sheets" }),
    ]),
    spaces: adaSpaces([fakeSpaceSummary(q1, "Q1 planning", { role, memberCount: 3 })]),
    spaceHomes: { [q1]: fakeSpaceDetails(q1, "Q1 planning", { role }) },
    openDocSnapshot: (docId) => (docId === boardId ? snapshot : undefined),
    openState: (base) => {
      state = { ...base, synced: true };
      return state;
    },
    boardCards: cards,
    ...options,
  });
  render(
    isStrict ? (
      <StrictMode>
        <App />
      </StrictMode>
    ) : (
      <App />
    ),
  );
  const held = () => {
    const ydoc = new Y.Doc();
    Y.applyUpdate(ydoc, snapshot);
    for (const { update } of zeke.docUpdates) Y.applyUpdate(ydoc, update);
    return ydoc;
  };
  return {
    zeke,
    held,
    items: () => readWhiteboardFromYDoc(held()).items,
    fromRoom: (update: Uint8Array) =>
      act(() => zeke.pushDocSessionEvent({ kind: "update", sessionId: state!.sessionId, update })),
    loseAccess: () =>
      act(() =>
        zeke.pushDocSessionEvent({
          kind: "state",
          state: { ...state!, status: "access-ended", canEdit: false },
        }),
      ),
    calls: (name: string) =>
      zeke.boardCardCalls.filter((call) => call.name === name).map(({ argument }) => argument),
  };
};

const openBoard = async () => {
  const user = userEvent.setup();
  await openDocsPlace(user);
  const spaces = within(docsNav()).getByRole("list", { name: "Spaces" });
  await user.click(within(spaces).getByRole("button", { name: /^Q1 planning/ }));
  const home = await screen.findByRole("main", { name: "Q1 planning" });
  await user.click(within(home).getByRole("button", { name: /Why new users leave/ }));
  const main = await screen.findByRole("main", { name: "Why new users leave" });
  const canvas = await within(main).findByRole("application", { name: "Whiteboard" });
  return { user, main, canvas };
};

const itemList = () => screen.getByRole("listbox", { name: /Items on this board/ });
const chosenItem = async (label: string) =>
  waitFor(() => expect(screen.getByRole("option", { selected: true }).textContent).toBe(label));

const fromMenu = async (user: UserEvent, main: HTMLElement, name: string) => {
  await user.click(within(main).getByRole("button", { name: "Whiteboard options" }));
  await user.click(await screen.findByRole("menuitem", { name }));
};

describe("putting a card on a whiteboard", () => {
  it('offers recent things from "+", and stores only where the picked one is', async () => {
    const { items, held } = launch();
    const { user, main } = await openBoard();
    await user.click(await within(main).findByRole("button", { name: "Add" }));
    const options = await screen.findAllByRole("option");
    expect(options.map(({ textContent }) => textContent)).toEqual(
      expect.arrayContaining(["Exit interviewsDoc", "Week-one retentionSheet"]),
    );
    expect(options.some(({ textContent }) => textContent?.includes("Whiteboard"))).toBe(false);
    await user.keyboard("week{Enter}");
    await waitFor(() => expect(items()).toHaveLength(1));
    expect(items()[0]).toMatchObject({ target: { kind: "sheets", docId: sheetId } });
    const stored = new TextDecoder("latin1").decode(Y.encodeStateAsUpdate(held()));
    expect(stored).not.toContain("retention");
  });

  it("makes one of a pasted link to a doc in the list or a message, else keeps the text", async () => {
    const link = "https://zeke.example/";
    const { items, calls } = launch({
      boardLinks: {
        [`${link}doc`]: { kind: "doc", docId: notesId },
        [`${link}board`]: { kind: "doc", docId: boardId },
        [`${link}unknown`]: { kind: "doc", docId: lockedId },
        [`${link}message`]: { kind: "message", channelId, messageId },
      },
    });
    const { canvas } = await openBoard();
    for (const [index, name] of ["doc", "board", "unknown", "message"].entries()) {
      fireEvent.paste(canvas, {
        clipboardData: {
          files: [],
          getData: (type: string) => (type === "text/plain" ? `${link}${name}` : ""),
        },
      });
      await waitFor(() => expect(items()).toHaveLength(index + 1));
    }
    expect(items()).toMatchObject([
      { type: "card", target: { kind: "doc", docId: notesId } },
      { type: "sticky" },
      { type: "sticky" },
      { type: "card", target: { kind: "message", channelId, messageId } },
    ]);
    expect(calls("readBoardLink")[0]).toEqual({ workspaceId: engineId, link: `${link}doc` });
  });
});

describe("a whiteboard's cards", () => {
  it("open the doc itself, and Back returns to the board", async () => {
    launch({ items: [card("a", { kind: "doc", docId: notesId })] });
    const { user } = await openBoard();
    act(() => itemList().focus());
    await chosenItem("Doc, Exit interviews");
    await user.keyboard("{Enter}");
    await screen.findByRole("main", { name: "Exit interviews" });
    await user.click(screen.getByRole("button", { name: "Go back" }));
    const main = await screen.findByRole("main", { name: "Why new users leave" });
    expect(await within(main).findByRole("application", { name: "Whiteboard" })).toBeTruthy();
  });

  // The window runs under StrictMode in development, which renders a page twice before it shows.
  it("open a deck at the card's slide and a sheet at its cells, once", async () => {
    const deckId = cardUuid(4);
    launch({
      isStrict: true,
      items: [
        card("a", { kind: "slides", docId: deckId, slideId: "two" }),
        card("b", { kind: "sheets", docId: sheetId, sheetId: "s2", range: "B2:C3" }, 400),
      ],
      docs: engineDocs([
        fakeDoc(boardId, "Why new users leave", {
          kind: "whiteboard",
          spaceId: q1,
          isShared: true,
        }),
        fakeDoc(deckId, "Q4 review", { kind: "slides", spaceId: q1, isShared: true }),
        fakeDoc(sheetId, "Retention", { kind: "sheets", spaceId: q1, isShared: true }),
      ]),
      boardCards: new Map([
        [`slides ${deckId}`, docCard("slides", deckId, "Q4 review")],
        [`sheets ${sheetId}`, docCard("sheets", sheetId, "Retention")],
      ]),
      openDocSnapshot: (docId) =>
        docId === deckId
          ? deckToYjsUpdate(twoSlides)
          : docId === sheetId
            ? workbookToYjsUpdate(twoSheets)
            : boardOf(
                card("a", { kind: "slides", docId: deckId, slideId: "two" }),
                card("b", { kind: "sheets", docId: sheetId, sheetId: "s2", range: "B2:C3" }, 400),
              ),
    });
    const { user } = await openBoard();
    act(() => itemList().focus());
    await chosenItem("Slides, Q4 review");
    await user.keyboard("{Enter}");
    const deck = await screen.findByRole("main", { name: "Q4 review" });
    const second = await within(deck).findByRole("button", { name: "Slide 2: Second" });
    expect(second.getAttribute("aria-current")).toBe("true");

    await user.click(screen.getByRole("button", { name: "Go back" }));
    await screen.findByRole("application", { name: "Whiteboard" });
    act(() => itemList().focus());
    await chosenItem("Slides, Q4 review");
    await user.keyboard("{ArrowRight}");
    await chosenItem("Sheet, Retention");
    await user.keyboard("{Enter}");
    const sheet = await screen.findByRole("main", { name: "Retention" });
    await within(sheet).findByRole("grid", { name: "Spreadsheet Second" });
    await waitFor(() =>
      expect(
        [...sheet.querySelectorAll<HTMLElement>('td[aria-selected="true"]')].map(
          (cell) => cell.dataset["cellRef"],
        ),
      ).toEqual(["B2", "C2", "B3", "C3"]),
    );

    // Opened from the sidebar later, each starts at its beginning again.
    const spaces = within(docsNav()).getByRole("list", { name: "Spaces" });
    await user.click(within(spaces).getByRole("button", { name: /^Q1 planning/ }));
    const home = await screen.findByRole("main", { name: "Q1 planning" });
    await user.click(within(home).getByRole("button", { name: /Q4 review/ }));
    const again = await screen.findByRole("main", { name: "Q4 review" });
    const first = await within(again).findByRole("button", { name: "Slide 1: First" });
    expect(first.getAttribute("aria-current")).toBe("true");
  });

  it("open a message where it was written, in its thread", async () => {
    const { zeke } = launch({ items: [card("a", { kind: "message", channelId, messageId })] });
    const { user } = await openBoard();
    act(() => itemList().focus());
    await chosenItem("Message from Dev Malhotra, # support, It hadn't.");
    await user.click(screen.getByRole("button", { name: "Open" }));
    await waitFor(() =>
      expect(zeke.openSearchResultCalls.map(({ target }) => target)).toEqual([
        { channelId, messageId, parentMessageId: cardUuid(12) },
      ]),
    );
  });

  it("are one locked card for whatever the person may not open, wherever it is told", async () => {
    const targets: ReadonlyArray<WhiteboardCardTarget> = [
      { kind: "doc", docId: lockedId },
      { kind: "sheets", docId: notesId, chartId: "c" },
      { kind: "message", channelId, messageId: lockedId },
    ];
    launch({ items: targets.map((target, index) => card(`c${index}`, target, index * 400)) });
    const { user, main } = await openBoard();
    act(() => itemList().focus());
    for (const _ of targets) {
      await chosenItem("You can't open this");
      const bar = within(main).getByRole("toolbar", { name: "Selection" });
      expect(within(bar).queryByRole("button", { name: /Open|Show|Slide/ })).toBeNull();
      await user.keyboard("{Enter}{ArrowRight}");
    }
    expect(
      within(main)
        .getAllByRole("option")
        .map(({ textContent }) => textContent),
    ).toEqual(targets.map(() => "You can't open this"));
    expect(main.innerHTML).not.toMatch(/Locked|deleted|private|Sheet,|Doc,|Message from/);
  });

  it("lock while someone watches once access is lost, leaving nothing in the page", async () => {
    const shown = new Map([[`doc ${lockedId}`, docCard("doc", lockedId, secret)]]);
    const { zeke } = launch({
      items: [card("a", { kind: "doc", docId: lockedId })],
      boardCards: shown,
    });
    await openBoard();
    act(() => itemList().focus());
    await chosenItem(`Doc, ${secret}`);
    expect(document.body.innerHTML).toContain(secret);
    shown.clear();
    act(() =>
      zeke.pushBoardCardsChanged({
        accountId: adaAccount.id,
        workspaceId: engineId,
        channelIds: null,
      }),
    );
    await chosenItem("You can't open this");
    expect(document.body.innerHTML).not.toContain(secret);
  });

  it("let go of a doc the moment the docs list lacks it, before main answers", async () => {
    const asked: Array<number> = [];
    const { zeke } = launch({
      items: [card("a", { kind: "doc", docId: notesId })],
      loadBoardCards: (sources) => {
        asked.push(sources.length);
        return asked.length === 1
          ? Promise.resolve([{ status: "current", card: docCard("doc", notesId, secret) }])
          : new Promise(() => undefined);
      },
    });
    await openBoard();
    act(() => itemList().focus());
    await chosenItem(`Doc, ${secret}`);
    act(() =>
      zeke.pushDocs(
        engineDocs([
          fakeDoc(boardId, "Why new users leave", {
            spaceId: q1,
            isShared: true,
            kind: "whiteboard",
          }),
        ]),
      ),
    );
    await chosenItem("Card, loading");
    expect(document.body.innerHTML).not.toContain(secret);
  });

  it("let main go once the board closes, and another workspace starts with nothing", async () => {
    const { zeke, calls } = launch({ items: [card("a", { kind: "doc", docId: notesId })] });
    await openBoard();
    await waitFor(() => expect(calls("loadBoardCards")).toHaveLength(1));
    expect(calls("loadBoardCards")[0]).toMatchObject({
      accountId: adaAccount.id,
      workspaceId: engineId,
    });
    act(() => zeke.pushWorkspaces({ ...workspacesAs(), selected: null }));
    await waitFor(() => expect(calls("leaveBoardCards").length).toBeGreaterThan(0));
    expect(document.body.innerHTML).not.toContain("Exit interviews");
  });
});

const older = fakeVersion(
  "50000000-0000-4000-8000-000000000001",
  boardId,
  1,
  base64Of(boardOf(card("old", { kind: "doc", docId: notesId }), sticky("note", "Kept idea"))),
  { title: "Why new users leave", createdAt: "2026-12-10T08:15:00.000Z" },
);

describe("a whiteboard's History", () => {
  it("previews a version read-only, its cards as the person may see them now, and goes back", async () => {
    const { zeke } = launch({ items: [sticky("now", "Live idea")], versions: [older] });
    const { user, main } = await openBoard();
    await user.click(within(main).getByRole("button", { name: "History" }));
    const panel = await screen.findByRole("complementary", { name: "History" });
    expect(within(panel).getByText(/never written over the whiteboard/)).toBeTruthy();
    await user.click(await within(panel).findByRole("button", { name: /Version 1/ }));
    const strip = await within(main).findByRole("region", { name: "Older version" });
    const visible = () =>
      within(main)
        .getAllByRole("application", { name: "Whiteboard", hidden: true })
        .filter((canvas) => canvas.closest("[hidden]") === null);
    await waitFor(() => expect(visible()).toHaveLength(1));
    const board = visible()[0]!.parentElement!;
    act(() => within(board).getByRole("listbox", { name: /Items/ }).focus());
    await chosenItem("Doc, Exit interviews");
    expect(within(board).queryByRole("toolbar", { name: "Tools" })).toBeNull();
    fireEvent.keyDown(visible()[0]!, { key: "Delete" });
    expect(zeke.docUpdates).toHaveLength(0);
    await user.click(within(strip).getByRole("button", { name: "Back to current" }));
    expect(visible()).toHaveLength(1);
    expect(within(main).queryByRole("region", { name: "Older version" })).toBeNull();
  });

  it("opens a version as a new whiteboard, the live one untouched", async () => {
    const { zeke } = launch({ versions: [older] });
    const { user, main } = await openBoard();
    await user.click(within(main).getByRole("button", { name: "History" }));
    await user.click(await screen.findByRole("button", { name: /Version 1/ }));
    await user.click(await screen.findByRole("button", { name: "Open as a new whiteboard" }));
    await waitFor(() =>
      expect(zeke.docCalls.find(({ name }) => name === "copyDocVersion")?.args.at(-1)).toBe(
        older.id,
      ),
    );
    await waitFor(() => expect(screen.queryByRole("region", { name: "Older version" })).toBeNull());
    expect(zeke.docUpdates).toHaveLength(0);
  });

  it("is not offered to someone who may only look", async () => {
    const { zeke } = launch({ role: "view", versions: [older] });
    const { main } = await openBoard();
    expect(within(main).queryByRole("button", { name: "History" })).toBeNull();
    expect(zeke.docCalls.some(({ name }) => name === "listDocVersions")).toBe(false);
  });
});

describe("duplicating a whiteboard", () => {
  it("sends what is on it and nothing else, and opens the copy", async () => {
    const copy = fakeDoc("d-copy", "Why new users leave (copy)", { kind: "whiteboard" });
    const { fromRoom, held, calls } = launch({
      items: [sticky("a", "Keep"), sticky("b", secret)],
      duplicateWhiteboard: () =>
        Promise.resolve({ status: "done", value: { doc: copy, notice: null } }),
    });
    const { user, main } = await openBoard();
    const ydoc = held();
    applyWhiteboardCommentAnchorToYDoc(ydoc, { itemId: "a" }, "a-comment");
    deleteWhiteboardItems(ydoc, ["b"]);
    addWhiteboardItems(ydoc, [card("c", { kind: "doc", docId: notesId })]);
    fromRoom(Y.encodeStateAsUpdate(ydoc));
    await fromMenu(user, main, "Duplicate");
    await waitFor(() => expect(calls("duplicateWhiteboard")).toHaveLength(1));
    const [request] = calls("duplicateWhiteboard");
    expect(request).toMatchObject({ docId: boardId, title: "Why new users leave" });
    const update: unknown = Reflect.get(Object(request), "update");
    if (!(update instanceof Uint8Array)) throw new Error("No copy was sent");
    const sent = new Y.Doc();
    Y.applyUpdate(sent, update);
    expect(readWhiteboardFromYDoc(sent).items.map(({ type }) => type)).toEqual(["sticky", "card"]);
    expect(readWhiteboardCommentAnchors(sent).size).toBe(0);
    expect(new TextDecoder("latin1").decode(update)).not.toContain(secret);
    await waitFor(() =>
      expect(screen.queryByRole("main", { name: "Why new users leave" })).toBeNull(),
    );
  });

  it("says why it could not, and stays on the board", async () => {
    launch({
      role: "view",
      duplicateWhiteboard: () =>
        Promise.resolve({ status: "error", message: "Zeke couldn't duplicate this whiteboard." }),
    });
    const { user, main } = await openBoard();
    await fromMenu(user, main, "Duplicate");
    expect(await within(main).findByText(/couldn't duplicate/)).toBeTruthy();
  });
});

const drawingCanvas = () => {
  const texts: Array<string> = [];
  const context = new Proxy<Record<string, unknown>>(
    {},
    {
      get: (kept, name) => {
        if (typeof name !== "string") return undefined;
        if (name === "measureText") {
          return () => ({ width: 10, fontBoundingBoxAscent: 90, fontBoundingBoxDescent: 30 });
        }
        if (name in kept) return kept[name];
        return (text: unknown) => {
          if (name === "fillText") texts.push(String(text));
          return name === "createPattern" ? { setTransform: () => undefined } : undefined;
        };
      },
      set: (kept, name, value) => Reflect.set(kept, name, value),
    },
  );
  Object.defineProperty(HTMLCanvasElement.prototype, "getContext", {
    configurable: true,
    value: () => context,
  });
  vi.spyOn(HTMLCanvasElement.prototype, "toBlob").mockImplementation((done) =>
    done(new Blob(["png"])),
  );
  vi.stubGlobal("Path2D", vi.fn<() => void>());
  vi.stubGlobal("DOMMatrix", vi.fn<() => void>());
  return texts;
};

describe("exporting a whiteboard", () => {
  it("says how large, and that cards travel with it, then saves what the person sees", async () => {
    const texts = drawingCanvas();
    const { calls } = launch({
      items: [
        card("a", { kind: "doc", docId: notesId }),
        card("b", { kind: "doc", docId: lockedId }, 400),
      ],
    });
    const { user, main } = await openBoard();
    await fromMenu(user, main, "Export…");
    const dialog = await screen.findByRole("dialog", { name: "Export whiteboard" });
    expect(within(dialog).getByText(/^1,600 × 592 pixels\.$/)).toBeTruthy();
    expect(within(dialog).getByText(/^2 cards are drawn as you see them\. Whoever/)).toBeTruthy();
    expect(within(dialog).queryByRole("radio", { name: "Only what is selected" })).toBeNull();
    await user.click(within(dialog).getByRole("radio", { name: /PDF/ }));
    texts.length = 0;
    await user.click(within(dialog).getByRole("button", { name: "Export" }));
    await waitFor(() => expect(calls("saveBoardPicture")).toHaveLength(1));
    expect(calls("saveBoardPicture")[0]).toMatchObject({
      title: "Why new users leave",
      format: "pdf",
    });
    expect(texts).toContain("Exit interviews");
    expect(texts).toContain("You can’t open this");
    expect(await within(main).findByText("Saved as Why new users leave.pdf.")).toBeTruthy();
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("offers the selection alone, and asks before leaving out cards that do not load", async () => {
    drawingCanvas();
    let isDown = false;
    const { calls } = launch({
      items: [card("a", { kind: "doc", docId: notesId }), sticky("b", "Idea")],
      loadBoardCards: (sources) =>
        Promise.resolve(
          sources.map(() =>
            isDown
              ? { status: "failed" }
              : { status: "current", card: docCard("doc", notesId, "Exit interviews") },
          ),
        ),
    });
    const { user, main } = await openBoard();
    act(() => itemList().focus());
    await chosenItem("Doc, Exit interviews");
    isDown = true;
    await fromMenu(user, main, "Export…");
    const dialog = await screen.findByRole("dialog", { name: "Export whiteboard" });
    await user.click(within(dialog).getByRole("radio", { name: "Only what is selected" }));
    expect(within(dialog).getByText(/^800 × 592 pixels\.$/)).toBeTruthy();
    await user.click(within(dialog).getByRole("button", { name: "Export" }));
    expect((await within(dialog).findByRole("alert")).textContent).toMatch(/1 card couldn’t/);
    expect(calls("saveBoardPicture")).toHaveLength(0);
    await user.click(within(dialog).getByRole("button", { name: "Export anyway" }));
    await waitFor(() => expect(calls("saveBoardPicture")).toHaveLength(1));
  });

  it("has nothing to export on an empty board", async () => {
    launch();
    const { user, main } = await openBoard();
    await fromMenu(user, main, "Export…");
    const dialog = await screen.findByRole("dialog", { name: "Export whiteboard" });
    expect(within(dialog).getByText(/nothing on this board yet/)).toBeTruthy();
    const button = within(dialog).getByRole<HTMLButtonElement>("button", { name: "Export" });
    expect(button.disabled).toBe(true);
  });
});

const confirm = async (user: UserEvent, main: HTMLElement) => {
  await fromMenu(user, main, "Take a private copy to Studio");
  const dialog = await screen.findByRole("dialog", { name: "Take a private copy" });
  expect(within(dialog).getByLabelText("Name in Studio")).toHaveProperty(
    "value",
    "Why new users leave (my copy)",
  );
  return dialog;
};

describe("Take a private copy to Studio", () => {
  const items = [
    sticky("note", "Setup takes 40 minutes"),
    card("mine", { kind: "doc", docId: notesId }),
    card("theirs", { kind: "doc", docId: lockedId }, 400),
  ];
  const copying = (options: Parameters<typeof launch>[0] = {}) => {
    const taken: Array<StudioPrivateCopyRequest> = [];
    const launched = launch({
      items,
      studioPrivateCopyHandlers: {
        takeStudioPrivateCopy: async (request) => {
          taken.push(request);
          return { status: "saved", fileId: "file-1", displayName: "Mine.board.json" };
        },
      },
      ...options,
    });
    return { ...launched, taken };
  };

  it("says what comes along, then keeps only what the person can open now", async () => {
    const { taken, calls, held } = copying();
    const { user, main } = await openBoard();
    const dialog = await confirm(user, main);
    expect(within(dialog).getByText("Both cards, as they look to you today")).toBeTruthy();
    expect(
      within(dialog).getByText("Comments and version history stay in Q1 planning"),
    ).toBeTruthy();
    expect(within(dialog).getByText(/That text stays in your copy, even if/)).toBeTruthy();
    expect(dialog.textContent).toContain(
      "your agents can work on it there. An agent you ask reads what the copy keeps, its cards too, and that goes to the agent's provider.",
    );
    const before = calls("loadBoardCards").length;
    await user.click(within(dialog).getByRole("button", { name: "Take a copy" }));
    await screen.findByText("Copy saved to Studio");
    // Asked again, whatever the page already showed. The page may ask for itself meanwhile.
    expect(calls("loadBoardCards").length).toBeGreaterThan(before);
    expect(taken).toHaveLength(1);
    expect(taken[0]).toMatchObject({
      docKind: "whiteboard",
      spaceName: "Q1 planning",
      copyTitle: "Why new users leave (my copy)",
      cards: { cards: [{ itemId: "mine", title: "Exit interviews" }], pictures: [] },
    });
    // The Space's board has none of it.
    const stored = new TextDecoder("latin1").decode(Y.encodeStateAsUpdate(held()));
    expect(stored).not.toContain("Exit interviews");
  });

  it("offers it in the header to someone who can only view, as the other kinds do", async () => {
    copying({ role: "view", openState: (base) => ({ ...base, synced: true, canEdit: false }) });
    const { user, main } = await openBoard();
    await user.click(await within(main).findByRole("button", { name: "Take a private copy" }));
    expect(await screen.findByRole("dialog", { name: "Take a private copy" })).toBeTruthy();
  });

  it("says how many could not be loaded, and tries again or goes on without them", async () => {
    let isDown = true;
    const { taken } = copying({
      loadBoardCards: async (sources) =>
        sources.map((source) =>
          isDown && "docId" in source && source.docId === notesId
            ? { status: "failed" }
            : {
                status: "current",
                card: cards.get(cardKey(source)) ?? { _tag: "WhiteboardCardLocked" },
              },
        ),
    });
    const { user, main } = await openBoard();
    const dialog = await confirm(user, main);
    await user.click(within(dialog).getByRole("button", { name: "Take a copy" }));
    await screen.findByRole("dialog", { name: "Couldn't load 1 card" });
    expect(taken).toEqual([]);
    await user.click(screen.getByRole("button", { name: "Copy without it" }));
    await screen.findByText("Copy saved to Studio");
    expect(taken[0]?.cards?.cards).toMatchObject([{ itemId: "mine", title: "Couldn’t load this" }]);

    isDown = false;
    await user.click(screen.getByRole("button", { name: "Dismiss" }));
    isDown = true;
    await user.click(
      within(await confirm(user, main)).getByRole("button", { name: "Take a copy" }),
    );
    await screen.findByRole("dialog", { name: "Couldn't load 1 card" });
    isDown = false;
    await user.click(screen.getByRole("button", { name: "Try again" }));
    await waitFor(() => expect(taken).toHaveLength(2));
    expect(taken[1]?.cards?.cards).toMatchObject([{ itemId: "mine", title: "Exit interviews" }]);
  });

  it.each(["cancelled", "no longer allowed to open the board"])(
    "saves nothing once %s while the cards load",
    async (why) => {
      const { promise, resolve } = Promise.withResolvers<void>();
      let isHeld = false;
      const { taken, loseAccess } = copying({
        loadBoardCards: async (sources) => {
          if (isHeld) await promise;
          return sources.map(() => ({ status: "current", card: { _tag: "WhiteboardCardLocked" } }));
        },
      });
      const { user, main } = await openBoard();
      const dialog = await confirm(user, main);
      isHeld = true;
      await user.click(within(dialog).getByRole("button", { name: "Take a copy" }));
      await screen.findByRole("dialog", { name: "Copying what the cards show…" });
      if (why === "cancelled") await user.click(screen.getByRole("button", { name: "Cancel" }));
      else loseAccess();
      await act(async () => resolve());
      expect(screen.queryByRole("dialog")).toBeNull();
      expect(screen.queryByTestId("private-copy-toast")).toBeNull();
      expect(taken).toEqual([]);
    },
  );
});
