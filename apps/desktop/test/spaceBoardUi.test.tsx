// @vitest-environment jsdom
import {
  deleteWhiteboardItems,
  readWhiteboardFromYDoc,
  setWhiteboardLook,
  whiteboardFormatVersionKey,
  whiteboardRootNames,
  whiteboardToYjsUpdate,
} from "@zeke/doc-format/whiteboardEditing";
import { docImageMaxBytes } from "@zeke/shared/docImageRules";
import type { DocBoardCursor, DocRemoteCursor } from "@zeke/shared/docSyncProtocol";
import type { WhiteboardItem } from "@zeke/shared/whiteboard";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { type UserEvent, userEvent } from "@testing-library/user-event";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import * as Y from "yjs";
import type { DocEncoded, DocSessionState } from "../src/docsIpc.ts";
import { App } from "../src/renderer/App.tsx";
import { sizeWarningDismissals } from "../src/renderer/components/doc-banners.tsx";
import {
  channelsView,
  docsNav,
  engineDocs,
  oneAccount,
  openDocsPlace,
  workspacesAs,
} from "./docsFixtures.tsx";
import { fakeDoc, uploadImageId } from "./fakeDocs.ts";
import { adaSpaces, fakeSpaceDetails, fakeSpaceSummary } from "./fakeSpaces.ts";
import { adaAccount, installDialogShims, stubZeke } from "./fakeZeke.tsx";

/**
 * A whiteboard in the window: made and opened from every place a document
 * is, its header (name, faces, Share, look, ⋯), what each role and state
 * shows, its edits and places going to main, its pictures, the theme and
 * the Edit menu, and nothing left behind once it closes. The canvas itself
 * is tested in `packages/board-editor`.
 */

installDialogShims();

/** What the page asks of the browser that jsdom lacks; `dark` is the window's appearance. */
let dark = false;
const darkListeners = new Set<() => void>();

// Loaded before any test waits for it: on a busy computer that takes longer than a test waits.
beforeAll(async () => {
  await import("../src/renderer/components/whiteboard-canvas.tsx");
});

beforeEach(() => {
  dark = false;
  darkListeners.clear();
  Object.defineProperty(HTMLCanvasElement.prototype, "getContext", {
    configurable: true,
    value: () => null,
  });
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
  vi.stubGlobal("matchMedia", (query: string) => {
    const listeners = query === "(prefers-color-scheme: dark)" ? darkListeners : new Set();
    return {
      get matches() {
        return listeners === darkListeners && dark;
      },
      addEventListener: (_: string, listener: () => void) => listeners.add(listener),
      removeEventListener: (_: string, listener: () => void) => listeners.delete(listener),
    };
  });
  vi.spyOn(document, "hasFocus").mockReturnValue(true);
});

afterEach(() => {
  cleanup();
  sizeWarningDismissals.reset();
  window.localStorage.clear();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const q1 = "60000000-0000-4000-8000-000000000001";
const boardId = "d-board";

const sticky = (id: string, text: string, order = "V"): WhiteboardItem => ({
  id,
  type: "sticky",
  box: [0, 0, 200, 200],
  color: "yellow",
  order,
  text,
});

const boardOf = (...items: ReadonlyArray<WhiteboardItem>) =>
  whiteboardToYjsUpdate({ look: "clean", items });
const oneSticky = boardOf(sticky("a", "Setup takes 40 minutes"));

const launch = ({
  doc = {},
  snapshot = oneSticky,
  opened = {},
}: {
  readonly doc?: Partial<DocEncoded>;
  /** This computer's copy; `null` for none. */
  readonly snapshot?: Uint8Array | null;
  readonly opened?: Partial<DocSessionState>;
} = {}) => {
  const board = fakeDoc(boardId, "Why new users leave", {
    kind: "whiteboard",
    spaceId: q1,
    isShared: true,
    ...doc,
  });
  const other = fakeDoc("d-other", "Launch ideas", {
    kind: "whiteboard",
    spaceId: q1,
    isShared: true,
  });
  let state: DocSessionState | null = null;
  const zeke = stubZeke({
    view: oneAccount,
    workspaces: workspacesAs(),
    channels: channelsView(),
    docs: engineDocs([board, other]),
    spaces: adaSpaces([fakeSpaceSummary(q1, "Q1 planning", { memberCount: 3 })]),
    spaceHomes: { [q1]: fakeSpaceDetails(q1, "Q1 planning", { createdBy: adaAccount.id }) },
    openDocSnapshot: () => snapshot ?? undefined,
    openState: (base) => {
      state = { ...base, ...opened };
      return state;
    },
  });
  render(<App />);
  const now = () => {
    if (state === null) throw new Error("No board is open");
    return state;
  };
  const fromRoom = (update: Uint8Array) =>
    act(() => zeke.pushDocSessionEvent({ kind: "update", sessionId: now().sessionId, update }));
  /** The board as main holds it: what it opened with and every edit the window sent. */
  const held = () => {
    const ydoc = new Y.Doc();
    if (snapshot !== null) Y.applyUpdate(ydoc, snapshot);
    for (const { update } of zeke.docUpdates) Y.applyUpdate(ydoc, update);
    return ydoc;
  };
  return {
    zeke,
    setState: (change: Partial<DocSessionState>) => {
      state = { ...now(), ...change };
      const next = state;
      act(() => zeke.pushDocSessionEvent({ kind: "state", state: next }));
    },
    /** Main starts the window's copy over from `update`. */
    startOver: (update: Uint8Array, change: Partial<DocSessionState>) => {
      state = { ...now(), ...change };
      const next = state;
      act(() =>
        zeke.pushDocSessionEvent({
          kind: "snapshot",
          sessionId: next.sessionId,
          update,
          state: next,
        }),
      );
    },
    fromRoom,
    here: (...people: ReadonlyArray<Pick<DocRemoteCursor, "connectionId" | "userId" | "name">>) =>
      act(() =>
        zeke.pushDocSessionEvent({
          kind: "presence",
          sessionId: now().sessionId,
          people,
          cursorConnections: people.map((person) => person.connectionId),
        }),
      ),
    at: (person: typeof priya, place?: DocBoardCursor) =>
      act(() =>
        zeke.pushDocSessionEvent({
          kind: "cursor",
          sessionId: now().sessionId,
          cursor: {
            ...person,
            anchor: null,
            head: null,
            ...(place === undefined ? {} : { board: place }),
          },
        }),
      ),
    /** Someone else's `edit`, on top of everything this window made. */
    room: (edit: (ydoc: Y.Doc) => void) => {
      const ydoc = held();
      edit(ydoc);
      fromRoom(Y.encodeStateAsUpdate(ydoc));
    },
    saved: () => readWhiteboardFromYDoc(held()),
  };
};

const priya = { connectionId: "c-priya", userId: "u-priya", name: "Priya Raman" };

const spaceHome = async (user: UserEvent) => {
  await openDocsPlace(user);
  const spaces = within(docsNav()).getByRole("list", { name: "Spaces" });
  await user.click(within(spaces).getByRole("button", { name: /^Q1 planning/ }));
  return screen.findByRole("main", { name: "Q1 planning" });
};

const openBoard = async (name = "Why new users leave") => {
  const user = userEvent.setup();
  const home = await spaceHome(user);
  await user.click(within(home).getByRole("button", { name: new RegExp(`^${name}`) }));
  const main = await screen.findByRole("main", { name });
  return { user, main };
};
const canvasOf = (main: HTMLElement) =>
  within(main).findByRole("application", { name: "Whiteboard" });
/** The switch comes once the canvas has said how the board looks. */
const foundLookSwitch = (main: HTMLElement) =>
  within(main).findByRole("radiogroup", { name: "Look" });
const lookSwitch = (main: HTMLElement) => within(main).queryByRole("radiogroup", { name: "Look" });

const inSidebar = (name: RegExp) => within(docsNav()).getAllByRole("button", { name })[0]!;

const png = (size = 10) => {
  const file = new File([new Uint8Array(8)], "a.png", { type: "image/png" });
  Object.defineProperty(file, "size", { value: size });
  return file;
};
const dropOn = (canvas: HTMLElement, ...files: ReadonlyArray<File>) =>
  fireEvent.drop(canvas, { dataTransfer: { files, types: ["Files"] } });

describe("Making and finding whiteboards", () => {
  it("makes one from a Space's New and opens it, ready to draw", async () => {
    const { zeke } = launch({ snapshot: boardOf() });
    const user = userEvent.setup();
    const home = await spaceHome(user);
    await user.click(within(home).getByRole("button", { name: "New" }));
    await user.click(await screen.findByRole("menuitem", { name: /^Whiteboard/ }));
    const main = await screen.findByRole("main", { name: "Untitled whiteboard" });
    expect(zeke.docCalls.find((call) => call.name === "createSpaceDoc")?.args.slice(2)).toEqual([
      q1,
      "whiteboard",
    ]);
    const canvas = await canvasOf(main);
    expect(within(main).getByRole("toolbar", { name: "Tools" })).toBeTruthy();
    // Agents work on private whiteboards only.
    canvas.focus();
    await user.keyboard("q");
    expect(within(main).queryByRole("button", { name: /Ask an agent/ })).toBeNull();
    expect(screen.queryByRole("dialog", { name: "Ask an agent" })).toBeNull();
  });

  it("lists it with its mark in the Space's Whiteboards tab, the sidebar, Recents and ⌘T", async () => {
    launch();
    const user = userEvent.setup();
    const home = await spaceHome(user);
    await user.click(within(home).getByRole("tab", { name: "Whiteboards 2" }));
    const row = within(home).getByRole("button", { name: /^Why new users leave/ });
    expect(row.textContent).toContain("Whiteboard");
    expect(row.querySelector('svg[data-kind="whiteboard"]')).not.toBeNull();
    await user.click(row);
    await canvasOf(await screen.findByRole("main", { name: "Why new users leave" }));
    expect(inSidebar(/Launch ideas/).querySelector('svg[data-kind="whiteboard"]')).not.toBeNull();
    // The app's own key, with the canvas focused.
    screen.getByRole("application", { name: "Whiteboard" }).focus();
    await user.keyboard("{Control>}t{/Control}");
    const dialog = await screen.findByRole("dialog");
    await user.keyboard("launch");
    const option = await within(dialog).findByRole("option", { name: /Launch ideas/ });
    expect(option.textContent).toContain("Whiteboard");
    await user.click(option);
    await canvasOf(await screen.findByRole("main", { name: "Launch ideas" }));
  });
});

describe("A whiteboard's header", () => {
  it("renames it, shares through its Space, and offers only what works in the ⋯", async () => {
    const { zeke } = launch();
    const { user, main } = await openBoard();
    await canvasOf(main);
    const header = main.querySelector("header")!;
    expect(header.textContent).toContain("Q1 planning · Edited");
    await user.click(within(header).getByRole("button", { name: "Why new users leave" }));
    const box = within(header).getByRole("textbox", { name: "Whiteboard name" });
    await user.clear(box);
    await user.type(box, "Why they leave{Enter}");
    await waitFor(() =>
      expect(zeke.docCalls.find((call) => call.name === "renameDoc")?.args.slice(2)).toEqual([
        boardId,
        "Why they leave",
      ]),
    );
    expect(within(header).getByRole("button", { name: "Comments" })).toBeTruthy();
    expect(within(header).queryByRole("button", { name: /private copy/i })).toBeNull();
    await user.click(within(header).getByRole("button", { name: "Whiteboard options" }));
    const items = await screen.findAllByRole("menuitem");
    expect(items.map((item) => item.textContent)).toEqual([
      "Picture.png",
      "PDF.pdf",
      "Duplicate",
      "Take a private copy to Studio",
      "Move to Personal",
      "Delete whiteboard",
    ]);
    await user.keyboard("{Escape}");
    await waitFor(() => expect(screen.queryByRole("menu")).toBeNull());
    await user.click(within(header).getByRole("button", { name: "Share" }));
    expect(await screen.findByRole("dialog", { name: /Q1 planning/ })).toBeTruthy();
  });

  it("switches the look for everyone, and follows theirs", async () => {
    const { saved, room } = launch();
    const { user, main } = await openBoard();
    await canvasOf(main);
    const look = await foundLookSwitch(main);
    const isChosen = (name: string) =>
      within(look).getByRole("radio", { name }).getAttribute("aria-checked");
    expect(isChosen("Clean")).toBe("true");
    await user.click(within(look).getByRole("radio", { name: "Sketchy" }));
    expect(saved().look).toBe("sketchy");
    expect(isChosen("Sketchy")).toBe("true");
    room((ydoc) => setWhiteboardLook(ydoc, "clean"));
    expect(isChosen("Clean")).toBe("true");
    expect(isChosen("Sketchy")).toBe("false");
  });

  it("is a private board's own: Move to a Space, no Share and no faces", async () => {
    launch({ doc: { spaceId: null, isShared: false } });
    const user = userEvent.setup();
    await openDocsPlace(user);
    await user.click(inSidebar(/Why new users leave/));
    const main = await screen.findByRole("main", { name: "Why new users leave" });
    await canvasOf(main);
    expect(main.querySelector("header")!.textContent).toContain("Personal");
    expect(within(main).queryByRole("button", { name: "Share" })).toBeNull();
    await user.click(within(main).getByRole("button", { name: "Move to a Space" }));
    expect(await screen.findByRole("dialog")).toBeTruthy();
  });
});

describe("People on a whiteboard", () => {
  const holding: DocBoardCursor = {
    pointer: { x: 40, y: 50 },
    itemIds: [],
    drag: null,
    stroke: null,
  };

  it("shows who is here, each face a button only while they are somewhere on it", async () => {
    const { here, at, setState } = launch();
    const { user, main } = await openBoard();
    await canvasOf(main);
    here(priya);
    expect(within(main).getByRole("img", { name: "Priya Raman" })).toBeTruthy();
    at(priya, holding);
    await user.click(within(main).getByRole("button", { name: "Go to Priya Raman" }));
    at(priya);
    expect(within(main).queryByRole("button", { name: "Go to Priya Raman" })).toBeNull();
    at(priya, holding);
    setState({ status: "offline" });
    expect(within(main).queryByRole("button", { name: "Go to Priya Raman" })).toBeNull();
  });

  it("sends this window's place as a board's, and clears it on leaving", async () => {
    const { zeke } = launch();
    const { user, main } = await openBoard();
    const canvas = await canvasOf(main);
    fireEvent.pointerMove(canvas, { clientX: 30, clientY: 40, pointerId: 1 });
    await waitFor(() => expect(zeke.docCursors.length).toBeGreaterThan(0));
    expect(zeke.docCursors[0]?.place).toMatchObject({ kind: "board", board: { drag: null } });
    await user.click(inSidebar(/Launch ideas/));
    await screen.findByRole("main", { name: "Launch ideas" });
    const first = zeke.docCursors[0]!.sessionId;
    expect(zeke.docCursors.filter(({ sessionId }) => sessionId === first).at(-1)?.place).toBeNull();
    expect(zeke.closedDocSessions).toContain(first);
  });
});

describe("What a role and a state allow", () => {
  for (const role of ["view", "comment"] as const) {
    it(`only reads for someone who may ${role}`, async () => {
      const { zeke } = launch({ doc: { role, isOwner: false } });
      const { user, main } = await openBoard();
      const canvas = await canvasOf(main);
      expect(within(main).getByText(role === "view" ? "You can view" : "Can comment")).toBeTruthy();
      expect(lookSwitch(main)).toBeNull();
      expect(within(main).queryByRole("button", { name: "Share" })).toBeNull();
      expect(within(main).queryByRole("button", { name: "Sticky" })).toBeNull();
      canvas.focus();
      await user.keyboard("{Control>}a{/Control}{Delete}s{Enter}Mine");
      fireEvent.paste(canvas, { clipboardData: { files: [], getData: () => "Mine" } });
      expect(zeke.docUpdates).toEqual([]);
    });
  }

  it("stops editing at once when the role goes down, and shows the room's copy", async () => {
    const { zeke, setState, startOver } = launch();
    const { user, main } = await openBoard();
    const canvas = await canvasOf(main);
    canvas.focus();
    await user.keyboard("s{Enter}Half a thought");
    const before = zeke.docUpdates.length;
    expect(before).toBeGreaterThan(0);
    setState({ role: "view", canEdit: false });
    expect(within(main).queryByRole("toolbar", { name: "Tools" })).toBeNull();
    // Main drops the refused edits: an empty copy, then the room's.
    startOver(Y.encodeStateAsUpdate(new Y.Doc()), { synced: false });
    expect(within(main).getByRole("status", { name: /^Opening/ })).toBeTruthy();
    startOver(oneSticky, { synced: true });
    await canvasOf(main);
    expect(within(main).queryByText(/Half a thought/)).toBeNull();
    expect(zeke.docUpdates.length).toBe(before);
  });

  it("keeps offline edits going to main, and says how many wait", async () => {
    const { setState, saved } = launch();
    const { user, main } = await openBoard();
    const canvas = await canvasOf(main);
    setState({ status: "offline", unsentCount: 0 });
    canvas.focus();
    await user.keyboard("s{Enter}Offline idea{Escape}");
    expect(saved().items.map((item) => "text" in item && item.text)).toContain("Offline idea");
    setState({ unsentCount: 2 });
    expect(within(main).getByText("Offline · 2 edits will save when you reconnect")).toBeTruthy();
    setState({ status: "connecting" });
    expect(within(main).getByText("Reconnecting… · 2 edits waiting to save")).toBeTruthy();
    setState({ status: "live", unsentCount: 0 });
    expect(within(main).queryByText(/waiting to save/)).toBeNull();
  });

  it("offers to save edits kept after access ended, over a board that only reads", async () => {
    const { zeke, setState } = launch();
    const { user, main } = await openBoard();
    await canvasOf(main);
    setState({ status: "access-ended", canEdit: false, hasUnsentRescue: true, unsentCount: 1 });
    expect(within(main).getByText("You no longer have access to this whiteboard.")).toBeTruthy();
    expect(within(main).queryByRole("button", { name: "Share" })).toBeNull();
    expect(within(main).queryByRole("toolbar", { name: "Tools" })).toBeNull();
    await user.click(
      within(main).getByRole("button", { name: "Save as a new private whiteboard" }),
    );
    await waitFor(() =>
      expect(zeke.docCalls.some((call) => call.name === "saveUnsentDocCopy")).toBe(true),
    );
  });

  it("says plainly that a deleted board is gone, with nothing left to press", async () => {
    const { setState } = launch();
    const { main } = await openBoard();
    await canvasOf(main);
    setState({ status: "deleted", canEdit: false });
    expect(within(main).getByText("This whiteboard was deleted")).toBeTruthy();
    expect(within(main).queryByRole("application")).toBeNull();
    for (const name of ["Share", "Whiteboard options"]) {
      expect(within(main).queryByRole("button", { name })).toBeNull();
    }
    expect(lookSwitch(main)).toBeNull();
  });

  it("opens a board of a newer format to read, saying so once", async () => {
    const ydoc = new Y.Doc();
    Y.applyUpdate(ydoc, oneSticky);
    ydoc.getMap(whiteboardRootNames.meta).set(whiteboardFormatVersionKey(9), true);
    const { zeke } = launch({
      snapshot: Y.encodeStateAsUpdate(ydoc),
      opened: { unsupportedFormat: true, canEdit: false },
    });
    const { user, main } = await openBoard();
    const canvas = await canvasOf(main);
    expect(within(main).getAllByText(/newer version of Zeke/)).toHaveLength(1);
    canvas.focus();
    await user.keyboard("{Control>}a{/Control}{Delete}");
    expect(zeke.docUpdates).toEqual([]);
  });

  it("warns once near the size limit, and says when no more edits are taken", async () => {
    const { setState } = launch();
    const { user, main } = await openBoard();
    await canvasOf(main);
    setState({ sizeLimit: "near" });
    expect(within(main).getByText("This whiteboard is nearly full.")).toBeTruthy();
    await user.click(within(main).getByRole("button", { name: "Dismiss" }));
    expect(within(main).queryByText("This whiteboard is nearly full.")).toBeNull();
    setState({ sizeLimit: "reached", canEdit: false });
    expect(within(main).getByRole("alert").textContent).toBe(
      "This whiteboard has reached its size limit. New edits can't be saved.You can still read it.",
    );
  });
});

describe("A copy main replaced", () => {
  it("takes the last one's look switch and words with it, until its own board shows", async () => {
    const { startOver, setState } = launch();
    const { main } = await openBoard();
    await canvasOf(main);
    await foundLookSwitch(main);
    startOver(Y.encodeStateAsUpdate(new Y.Doc()), {
      synced: false,
      sizeLimit: "reached",
      canEdit: false,
    });
    expect(lookSwitch(main)).toBeNull();
    expect(within(main).getByRole("alert").textContent).toContain("You can still read it.");
    startOver(oneSticky, { synced: true });
    const look = await foundLookSwitch(main);
    expect(look.getAttribute("aria-disabled")).toBe("true");
    expect(within(main).getByRole("alert").textContent).toContain("You can still read it.");
    setState({ sizeLimit: "near", canEdit: true });
    expect(within(main).getByText(/or starting another one/)).toBeTruthy();
  });
});

describe("Opening", () => {
  it("waits for the room rather than show an empty board, then opens it", async () => {
    const { setState, fromRoom } = launch({
      snapshot: null,
      opened: { status: "connecting", synced: false },
    });
    const { main } = await openBoard();
    expect(await within(main).findByRole("status", { name: /^Opening/ })).toBeTruthy();
    setState({ status: "live" });
    expect(within(main).queryByRole("application")).toBeNull();
    fromRoom(oneSticky);
    setState({ synced: true });
    await canvasOf(main);
  });

  it("opens an untouched board offline, and says when there is no copy here", async () => {
    launch({ snapshot: boardOf(), opened: { status: "offline", synced: false } });
    await canvasOf((await openBoard()).main);
    cleanup();
    launch({ snapshot: null, opened: { status: "offline", synced: false } });
    const { user, main } = await openBoard();
    expect((await within(main).findByRole("alert")).textContent).toContain(
      "This whiteboard couldn't be opened",
    );
    expect(within(main).getByRole("button", { name: "Back to Q1 planning" })).toBeTruthy();
    await user.click(within(main).getByRole("button", { name: "Try again" }));
    expect(await within(main).findByRole("alert")).toBeTruthy();
  });

  it("switches boards quickly, sending each edit to its own and closing the one left", async () => {
    const { zeke } = launch();
    const { user, main } = await openBoard();
    const canvas = await canvasOf(main);
    canvas.focus();
    // Moved with the arrow keys: written only after a rest, or on leaving.
    await user.keyboard("{Control>}a{/Control}");
    fireEvent.keyDown(canvas, { key: "ArrowRight" });
    expect(zeke.docUpdates).toEqual([]);
    await user.click(inSidebar(/Launch ideas/));
    await user.click(inSidebar(/Why new users leave/));
    await user.click(inSidebar(/Launch ideas/));
    await canvasOf(await screen.findByRole("main", { name: "Launch ideas" }));
    expect(new Set(zeke.docUpdates.map(({ sessionId }) => sessionId))).toEqual(new Set(["s-1"]));
    expect(zeke.docUpdates).toHaveLength(1);
    await waitFor(() => expect(zeke.closedDocSessions).toEqual(["s-1", "s-2", "s-3"]));
    expect(screen.getAllByRole("application")).toHaveLength(1);
  });
});

describe("Pictures", () => {
  it("go to the doc's images, picked, pasted or dropped, and onto the board", async () => {
    const { zeke, saved } = launch();
    const { user, main } = await openBoard();
    const canvas = await canvasOf(main);
    await user.upload(within(main).getByLabelText("Picture", { selector: "input" }), png());
    dropOn(canvas, png());
    fireEvent.paste(canvas, { clipboardData: { files: [png()], getData: () => "" } });
    const pictures = () =>
      saved().items.flatMap((item) => (item.type === "picture" ? [item.assetId] : []));
    await waitFor(() => expect(pictures()).toHaveLength(3));
    expect(new Set(pictures())).toEqual(new Set([1, 2, 3].map(uploadImageId)));
    const uploads = zeke.docCalls.filter((call) => call.name === "uploadDocImage");
    expect(uploads.map((call) => call.args[0])).toMatchObject(
      Array.from({ length: 3 }, () => ({ docId: boardId })),
    );
  });

  it("say why one was refused, and take the next", async () => {
    const { zeke, saved } = launch();
    const { user, main } = await openBoard();
    const canvas = await canvasOf(main);
    dropOn(canvas, png(docImageMaxBytes + 1));
    expect(await within(main).findByText("This picture is over 25 MB.")).toBeTruthy();
    expect(zeke.docCalls.some((call) => call.name === "uploadDocImage")).toBe(false);
    const upload = vi
      .spyOn(window.zeke, "uploadDocImage")
      .mockResolvedValueOnce({ status: "error", message: "The workspace's storage is full." })
      .mockRejectedValueOnce(new Error("gone"));
    dropOn(canvas, png());
    expect(await within(main).findByText("The workspace's storage is full.")).toBeTruthy();
    dropOn(canvas, png());
    expect(await within(main).findByText(/could not add that picture/)).toBeTruthy();
    await user.click(within(main).getByRole("button", { name: "Dismiss" }));
    expect(within(main).queryByText(/could not add that picture/)).toBeNull();
    expect(saved().items).toHaveLength(1);
    dropOn(canvas, png());
    await waitFor(() => expect(saved().items).toHaveLength(2));
    expect(upload.mock.calls).toHaveLength(3);
  });
});

describe("The window around the canvas", () => {
  it("follows the theme as it changes", async () => {
    launch();
    const { main } = await openBoard();
    await canvasOf(main);
    const board = main.querySelector(".zeke-board")!;
    expect(board.getAttribute("data-theme")).toBe("light");
    dark = true;
    act(() => darkListeners.forEach((listener) => listener()));
    expect(board.getAttribute("data-theme")).toBe("dark");
  });

  it("takes the Edit menu's commands only while the board has the focus", async () => {
    const { zeke, saved, room } = launch();
    const { user, main } = await openBoard();
    const canvas = await canvasOf(main);
    const taken = () => zeke.takenEditCommands.at(-1) ?? [];
    act(() => canvas.focus());
    expect(taken()).toEqual(["undo", "redo", "delete", "selectAll"]);
    act(() => {
      zeke.pushEditCommand("selectAll");
      zeke.pushEditCommand("delete");
    });
    expect(saved().items).toEqual([]);
    act(() => zeke.pushEditCommand("undo"));
    expect(saved().items).toHaveLength(1);
    act(() => zeke.pushEditCommand("redo"));
    expect(saved().items).toEqual([]);
    act(() => zeke.pushEditCommand("undo"));

    // Typing on the board: the field's own Delete and Select All stay the system's.
    await user.keyboard("s{Enter}");
    expect(taken()).toEqual(["undo", "redo"]);
    // The name's box: everything is the system's, and board keys do nothing.
    await user.click(within(main).getByRole("button", { name: "Why new users leave" }));
    expect(taken()).toEqual([]);
    const before = zeke.docUpdates.length;
    act(() => zeke.pushEditCommand("undo"));
    await user.keyboard("vsp{Delete}{Control>}z{/Control}");
    expect(zeke.docUpdates.length).toBe(before);

    // A control taken away while it has the focus, which here says nothing of it.
    act(() => canvas.focus());
    await user.keyboard("{Control>}a{/Control}");
    const bar = await within(main).findByRole("toolbar", { name: "Selection" });
    act(() => within(bar).getByRole("button", { name: "Delete" }).focus());
    // Someone else deletes everything.
    room((ydoc) =>
      deleteWhiteboardItems(
        ydoc,
        saved().items.map((item) => item.id),
      ),
    );
    expect(document.activeElement).toBe(document.body);
    const sent = zeke.docUpdates.length;
    act(() => zeke.pushEditCommand("undo"));
    expect(zeke.docUpdates.length).toBe(sent);
    expect(taken()).toEqual([]);

    act(() => canvas.focus());
    // Another window, or a system panel, has the keys.
    fireEvent(window, new Event("blur"));
    expect(taken()).toEqual([]);
    fireEvent(window, new Event("focus"));
    expect(taken()).toHaveLength(4);
    await user.click(inSidebar(/Launch ideas/));
    await screen.findByRole("main", { name: "Launch ideas" });
    expect(zeke.takenEditCommands).toContainEqual([]);
  });
});
