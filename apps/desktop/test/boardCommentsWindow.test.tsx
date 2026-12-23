// @vitest-environment jsdom
import {
  applyWhiteboardCommentAnchorToYDoc,
  deleteWhiteboardItems,
  type WhiteboardCommentPlace,
  whiteboardToYjsUpdate,
} from "@zeke/doc-format/whiteboardEditing";
import type { InboxViewEncoded, MembersViewEncoded } from "@zeke/shared";
import type { WhiteboardItem } from "@zeke/shared/whiteboard";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { type UserEvent, userEvent } from "@testing-library/user-event";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import * as Y from "yjs";
import type { DocCommentEncoded, DocSessionState } from "../src/docsIpc.ts";
import { App } from "../src/renderer/App.tsx";
import { keepCommentDraftsOf, keptCommentDraftCount } from "../src/renderer/lib/commentDrafts.ts";
import {
  channelsView,
  docsNav,
  engineDocs,
  engineId,
  oneAccount,
  openDocsPlace,
  workspacesAs,
} from "./docsFixtures.tsx";
import { type CardEncoded, docCard } from "./boardCardFixtures.ts";
import { commentUuid, fakeComment, fakeDoc, fakeVersion } from "./fakeDocs.ts";
import { adaSpaces, fakeSpaceDetails, fakeSpaceSummary } from "./fakeSpaces.ts";
import { adaAccount, emptyMembers, installDialogShims, stubZeke } from "./fakeZeke.tsx";
import { docCommentItem } from "./inboxFakes.ts";

/**
 * Comments on a whiteboard in the window: who gets them, the threads
 * beside the board and their pins on it, writing one, what is kept of
 * unsent ones, and opening one from the Inbox. Where pins stand and how a
 * comment is started on the canvas is tested in `packages/board-editor`.
 */

installDialogShims();

// Loaded before any test waits for it: on a busy computer that takes longer than a test waits.
beforeAll(async () => {
  await import("../src/renderer/components/whiteboard-canvas.tsx");
});

beforeEach(() => {
  Object.defineProperty(HTMLCanvasElement.prototype, "getContext", {
    configurable: true,
    value: () => null,
  });
  for (const [name, value] of [
    ["clientWidth", 1_000],
    ["clientHeight", 800],
  ] as const) {
    Object.defineProperty(HTMLElement.prototype, name, { configurable: true, value });
  }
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
  vi.stubGlobal("matchMedia", (query: string) => ({
    // The view goes where it is sent at once.
    matches: query.includes("prefers-reduced-motion"),
    addEventListener: () => undefined,
    removeEventListener: () => undefined,
  }));
  vi.spyOn(document, "hasFocus").mockReturnValue(true);
});

afterEach(() => {
  cleanup();
  keepCommentDraftsOf([]);
  window.localStorage.clear();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  Reflect.deleteProperty(HTMLElement.prototype, "clientWidth");
  Reflect.deleteProperty(HTMLElement.prototype, "clientHeight");
});

const q1 = "60000000-0000-4000-8000-000000000001";
const secretDoc = "60000000-0000-4000-8000-000000000002";
const boardId = "d-board";
const otherId = "d-other";
const boardName = "Why new users leave";

const sticky = (id: string, x: number, y: number, text: string): WhiteboardItem => ({
  id,
  type: "sticky",
  box: [x, y, 148, 148],
  color: "yellow",
  order: id,
  text,
});
const items: ReadonlyArray<WhiteboardItem> = [
  sticky("a", 0, 0, "Setup takes 40 minutes"),
  sticky("b", 300, 0, "Price isn’t clear until the end"),
  sticky("far", 9_000, 9_000, "Far away"),
  {
    id: "card",
    type: "card",
    box: [600, 0, 320, 216],
    order: "z",
    target: { kind: "sheets", docId: secretDoc },
  },
];

const onA = commentUuid(101);
const onB = commentUuid(102);
const onCard = commentUuid(103);
const onGone = commentUuid(104);
const done = commentUuid(105);
const grace = { authorId: "u-grace", authorName: "Grace Hopper", authorImage: null } as const;

const comments: ReadonlyArray<DocCommentEncoded> = [
  fakeComment(onCard, boardId, { body: "Only people who joined in November." }),
  fakeComment(onB, boardId, {
    body: "The plans page or the invoice?",
    replies: [
      {
        _tag: "DocCommentReply",
        id: commentUuid(201),
        commentId: onB,
        ...grace,
        body: "The plans page.",
        mentionedUserIds: [],
        createdAt: "2026-12-11T10:44:00.000Z",
      },
    ],
  }),
  fakeComment(onA, boardId, { body: "Still true?" }),
  fakeComment(onGone, boardId, { body: "About a sticky that went", quote: "Secret plan" }),
  fakeComment(done, boardId, {
    body: "Fixed long ago",
    resolvedAt: "2026-12-11T11:00:00.000Z",
    resolvedByUserId: "u-grace",
    resolvedByName: "Grace Hopper",
  }),
];
const placed: ReadonlyArray<readonly [string, WhiteboardCommentPlace]> = [
  [onA, { itemId: "a" }],
  [onB, { itemId: "b" }],
  [onCard, { itemId: "card" }],
  [onGone, { itemId: "gone" }],
  [done, { itemId: "far" }],
];

const boardWith = (without?: string): Uint8Array => {
  const ydoc = new Y.Doc();
  Y.applyUpdate(
    ydoc,
    whiteboardToYjsUpdate({ look: "clean", items: [...items, sticky("gone", 0, 400, "Secret")] }),
  );
  for (const [id, place] of placed) {
    if (id !== without) applyWhiteboardCommentAnchorToYDoc(ydoc, place, id);
  }
  deleteWhiteboardItems(ydoc, ["gone"]);
  return Y.encodeStateAsUpdate(ydoc);
};
const snapshot = boardWith();

const inboxWith = (commentId: string): InboxViewEncoded => ({
  _tag: "InboxView",
  workspace: {
    accountId: adaAccount.id,
    workspaceId: engineId,
    filter: "all",
    unreadsOnly: false,
    items: [docCommentItem(commentId, boardId, { docTitle: boardName })],
    unreadCount: 1,
    hasMore: false,
    loadingMore: false,
    status: "loaded",
    error: null,
    markingAllRead: false,
  },
});

const person = (userId: string, name: string) => ({
  userId,
  name,
  email: `${userId}@test.invalid`,
  image: null,
  role: "member" as const,
  accessEndsAt: null,
  joinedAt: "2026-11-01T12:00:00.000Z",
  accessEnded: false,
  isYou: userId === adaAccount.id,
});
const members: MembersViewEncoded = {
  ...emptyMembers,
  workspace: {
    accountId: adaAccount.id,
    workspaceId: engineId,
    status: "loaded",
    members: [person(adaAccount.id, "Ada Lovelace"), person("u-grace", "Grace Hopper")],
    invites: null,
    createdInvite: null,
  },
};

type Role = "edit" | "comment" | "view";

const launch = ({
  role = "edit",
  inSpace = true,
  cached = snapshot,
  isSynced = true,
  inbox,
  boardCards,
}: {
  readonly boardCards?: ReadonlyMap<string, CardEncoded>;
  readonly role?: Role;
  readonly inSpace?: boolean;
  readonly cached?: Uint8Array;
  readonly isSynced?: boolean;
  readonly inbox?: string;
} = {}) => {
  const states = new Map<string, DocSessionState>();
  const board = (id: string, title: string) =>
    fakeDoc(id, title, {
      kind: "whiteboard",
      role,
      ...(inSpace ? { spaceId: q1, isShared: true } : {}),
    });
  const zeke = stubZeke({
    view: oneAccount,
    workspaces: workspacesAs(),
    channels: channelsView(),
    members,
    docs: engineDocs([board(boardId, boardName), board(otherId, "Launch ideas")]),
    spaces: adaSpaces([fakeSpaceSummary(q1, "Q1 planning", { role, memberCount: 2 })]),
    spaceHomes: { [q1]: fakeSpaceDetails(q1, "Q1 planning", { role }) },
    openDocSnapshot: (id) =>
      id === boardId ? cached : whiteboardToYjsUpdate({ look: "clean", items: [] }),
    openState: (base) => {
      const state: DocSessionState = {
        ...base,
        role,
        canEdit: role === "edit",
        synced: isSynced,
        ...(isSynced ? {} : { status: "connecting" as const }),
      };
      states.set(state.docId, state);
      return state;
    },
    comments,
    versions: [
      fakeVersion(
        "50000000-0000-4000-8000-000000000001",
        boardId,
        1,
        btoa(String.fromCharCode(...snapshot)),
      ),
    ],
    ...(inbox === undefined ? {} : { inbox: inboxWith(inbox) }),
    ...(boardCards === undefined ? {} : { boardCards }),
  });
  render(<App />);
  const now = () => {
    const state = states.get(boardId);
    if (state === undefined) throw new Error("The board is not open");
    return state;
  };
  return {
    zeke,
    calls: (name: string) => zeke.docCalls.filter((call) => call.name === name),
    setState: (change: Partial<DocSessionState>) => {
      const state = { ...now(), ...change };
      states.set(boardId, state);
      act(() => zeke.pushDocSessionEvent({ kind: "state", state }));
    },
    /** Someone else, or the room itself, changes the board. */
    room: (edit: (ydoc: Y.Doc) => void) => {
      const ydoc = new Y.Doc();
      Y.applyUpdate(ydoc, cached);
      for (const { update } of zeke.docUpdates) Y.applyUpdate(ydoc, update);
      edit(ydoc);
      const update = Y.encodeStateAsUpdate(ydoc);
      act(() => zeke.pushDocSessionEvent({ kind: "update", sessionId: now().sessionId, update }));
    },
    /** The server has `next` now, and says so. */
    commentsNow: (next: ReadonlyArray<DocCommentEncoded>) =>
      act(async () => {
        zeke.setDocComments(next);
        zeke.pushDocCommentsChanged({
          accountId: adaAccount.id,
          workspaceId: engineId,
          docId: boardId,
        });
        await Promise.resolve();
      }),
  };
};

const goTo = async (user: UserEvent, name: string) => {
  const spaces = within(docsNav()).getByRole("list", { name: "Spaces" });
  await user.click(within(spaces).getByRole("button", { name: /^Q1 planning/ }));
  const home = await screen.findByRole("main", { name: "Q1 planning" });
  await user.click(within(home).getByRole("button", { name: new RegExp(name) }));
  const main = await screen.findByRole("main", { name });
  await within(main).findByRole("application", { name: "Whiteboard" });
  return main;
};
const openBoard = async () => {
  const user = userEvent.setup();
  await openDocsPlace(user);
  return { user, main: await goTo(user, boardName) };
};
const openFromInbox = async (commentId: string) => {
  const user = userEvent.setup();
  const places = await screen.findByRole("navigation", { name: "Places" });
  await user.click(within(places).getByRole("button", { name: /^Inbox/ }));
  const list = await screen.findByRole("navigation", { name: "Inbox" });
  await user.click(list.querySelector(`[data-inbox-item="doc_comment:${commentId}"]`)!);
  const main = await screen.findByRole("main", { name: boardName });
  await within(main).findByRole("application", { name: "Whiteboard" });
  return { user, main };
};

const canvas = () => screen.getByRole("application", { name: "Whiteboard" });
const commentsButton = () => screen.queryByRole("button", { name: /^Comments(,|$)/ });
const panel = () => screen.getByRole("complementary", { name: "Comments" });
const noPanel = () => screen.queryByRole("complementary", { name: "Comments" });
const pins = () =>
  within(screen.getByRole("group", { name: "Comments on this board" }))
    .queryAllByRole("button")
    .map((pin) => pin.getAttribute("aria-label"));
const pin = (name: RegExp) => screen.getByRole("button", { name });
const isInView = (name: RegExp) => {
  const [x, y] = (/\((-?\d+)px, (-?\d+)px\)/.exec(pin(name).style.transform) ?? [])
    .slice(1)
    .map(Number);
  return x! > 0 && y! > 0 && x! < 1_000 && y! < 800;
};
const cardOf = (commentId: string) => {
  const card = panel().querySelector<HTMLElement>(`[data-comment-card="${commentId}"]`);
  if (card === null) throw new Error(`No card for ${commentId}`);
  return card;
};
const heads = () =>
  [...panel().querySelectorAll("[data-comment-card] > span:first-child")].map(
    (head) => head.textContent,
  );
const newBox = () => screen.getByRole("region", { name: "New comment" });
const words = () =>
  within(newBox()).getByRole<HTMLTextAreaElement>("combobox", { name: "Comment" });
const reply = () => within(panel()).getByRole<HTMLTextAreaElement>("combobox", { name: "Reply" });
const commentHere = async (user: UserEvent, [x, y]: readonly [number, number] = [5, 5]) => {
  await user.click(
    within(screen.getByRole("toolbar", { name: "Tools" })).getByRole("button", { name: "Comment" }),
  );
  fireEvent.pointerDown(canvas(), { clientX: x, clientY: y, button: 0, buttons: 1 });
  return newBox();
};

describe("A board's comments", () => {
  it("are listed in the order of the board, each with its pin's number and what it is on", async () => {
    launch();
    const { user } = await openBoard();
    await waitFor(() =>
      expect(commentsButton()?.getAttribute("aria-label")).toBe("Comments, 4 open"),
    );
    expect(pins()).toEqual([
      "Comment 1, on “Setup takes 40 minutes”",
      "Comment 2, on “Price isn’t clear until the end”, 1 reply",
      "Comment 3, on a card",
    ]);
    await user.click(commentsButton()!);
    expect(panel().textContent).toContain("This board · 4 open");
    expect(heads()).toEqual([
      "1On “Setup takes 40 minutes”",
      "2On “Price isn’t clear until the end”",
      "3On a card",
      "On an item that was deleted",
    ]);
    await user.click(within(panel()).getByRole("button", { name: "Resolved 1" }));
    expect(heads().at(-1)).toBe("On “Far away”");
  });

  it("name the kind of a card only while this person's own shows what is on it", async () => {
    const boardCards = new Map([[`sheets ${secretDoc}`, docCard("sheets", secretDoc, "Salaries")]]);
    const { zeke } = launch({ boardCards });
    const { user } = await openBoard();
    // Too small to read as the board opens, the card is not asked for yet.
    await waitFor(() => expect(pins().at(-1)).toBe("Comment 3, on a card"));
    act(() => canvas().focus());
    await user.keyboard("{Meta>}0{/Meta}");
    await user.click(commentsButton()!);
    await user.click(cardOf(onCard));
    await waitFor(() => expect(pins().at(-1)).toBe("Comment 3, on a sheet card"));
    expect(heads()[2]).toBe("3On a sheet card");
    boardCards.clear();
    act(() =>
      zeke.pushBoardCardsChanged({
        accountId: adaAccount.id,
        workspaceId: engineId,
        channelIds: null,
      }),
    );
    await waitFor(() => expect(pins().at(-1)).toBe("Comment 3, on a card"));
    expect(heads()[2]).toBe("3On a card");
    expect(document.body.innerHTML).not.toMatch(/sheet card|Salaries/);
  });

  it("open from a pin, and go back to it with Escape", async () => {
    launch();
    const { user } = await openBoard();
    await waitFor(() => expect(pins()).toHaveLength(3));
    await user.click(pin(/^Comment 2/));
    expect(pin(/^Comment 2/).getAttribute("aria-pressed")).toBe("true");
    await waitFor(() => expect(document.activeElement).toBe(cardOf(onB)));
    expect(panel().textContent).toContain("The plans page.");
    await user.keyboard("{Escape}");
    expect(noPanel()).toBeNull();
    expect(document.activeElement).toBe(pin(/^Comment 2/));
  });

  it("bring their pin into view from the list, a resolved one's for as long as it is open", async () => {
    launch();
    const { user } = await openBoard();
    await waitFor(() => expect(pins()).toHaveLength(3));
    // At full size the middle of this wide board shows none of them.
    act(() => canvas().focus());
    await user.keyboard("{Meta>}0{/Meta}");
    await waitFor(() => expect(isInView(/^Comment 1/)).toBe(false));
    await user.click(commentsButton()!);
    await user.click(within(panel()).getByRole("button", { name: "Resolved 1" }));
    await user.click(cardOf(done));
    expect(pins().at(-1)).toBe("Resolved comment, on “Far away”");
    await waitFor(() => expect(isInView(/^Resolved comment/)).toBe(true));
    await user.click(cardOf(onA));
    expect(pins()).toHaveLength(3);
    await waitFor(() => expect(isInView(/^Comment 1/)).toBe(true));
  });

  it("take replies and resolves, mine and the others' at once", async () => {
    const { calls, commentsNow } = launch();
    const { user } = await openBoard();
    await waitFor(() => expect(pins()).toHaveLength(3));
    await user.click(pin(/^Comment 1/));
    await user.type(within(panel()).getByRole("combobox", { name: "Reply" }), "Yes, still{Enter}");
    await waitFor(() => expect(panel().textContent).toContain("Yes, still"));
    expect(calls("replyToDocComment")[0]?.args.slice(2)).toEqual([
      boardId,
      onA,
      { body: "Yes, still", mentionedUserIds: [] },
    ]);
    expect(pins()[0]).toBe("Comment 1, on “Setup takes 40 minutes”, 1 reply");
    await user.click(within(panel()).getByRole("button", { name: "Resolve" }));
    await waitFor(() =>
      expect(commentsButton()?.getAttribute("aria-label")).toBe("Comments, 3 open"),
    );
    // The numbers close up; the thread just resolved keeps a pin while it is open.
    expect(pins()).toEqual([
      "Comment 1, on “Price isn’t clear until the end”, 1 reply",
      "Comment 2, on a card",
      "Resolved comment, on “Setup takes 40 minutes”, 1 reply",
    ]);
    await commentsNow(comments.filter((comment) => comment.id === onCard));
    await waitFor(() => expect(pins()).toEqual(["Comment 1, on a card"]));
  });

  it("lose their pin with their item, and have it again once the delete is undone", async () => {
    launch();
    const { user } = await openBoard();
    await waitFor(() => expect(pins()).toHaveLength(3));
    await user.click(commentsButton()!);
    act(() => screen.getByRole("listbox", { name: /Items on this board/ }).focus());
    await user.keyboard("{Home}{Delete}");
    expect(pins()).toEqual([
      "Comment 1, on “Price isn’t clear until the end”, 1 reply",
      "Comment 2, on a card",
    ]);
    expect(heads().filter((head) => head === "On an item that was deleted")).toHaveLength(2);
    await user.keyboard("{Control>}z{/Control}");
    expect(pins()).toHaveLength(3);
    expect(heads()[0]).toBe("1On “Setup takes 40 minutes”");
  });

  it("and the History are never open at once", async () => {
    launch();
    const { user } = await openBoard();
    await waitFor(() => expect(pins()).toHaveLength(3));
    await user.click(commentsButton()!);
    await user.click(screen.getByRole("button", { name: "History" }));
    expect(noPanel()).toBeNull();
    await user.click(await screen.findByRole("button", { name: /Version 1/ }));
    // The version is drawn without them.
    await screen.findByRole("button", { name: "Back to current" });
    await waitFor(() => expect(screen.getAllByRole("application").length).toBeGreaterThan(0));
    expect(screen.queryByRole("group", { name: "Comments on this board" })).toBeNull();
    await user.click(commentsButton()!);
    expect(panel()).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Back to current" })).toBeNull();
    expect(pins()).toHaveLength(3);
  });
});

describe("Who may comment", () => {
  it("gets the threads, their pins and the comment tool, and nothing that edits", async () => {
    const { calls } = launch({ role: "comment" });
    const { user, main } = await openBoard();
    expect(within(main).getByText("Can comment")).toBeTruthy();
    // They are open from the start, as on a deck.
    await waitFor(() => expect(heads()).toHaveLength(4));
    const tools = within(main).getByRole("toolbar", { name: "Tools" });
    expect(
      within(tools)
        .getAllByRole("button")
        .map((button) => button.getAttribute("aria-label")),
    ).toEqual(["Select", "Comment"]);
    await commentHere(user);
    await user.type(words(), "Mine");
    await user.click(within(newBox()).getByRole("button", { name: "Comment" }));
    await waitFor(() => expect(calls("createDocComment")).toHaveLength(1));
  });

  for (const [who, options] of [
    ["a viewer", { role: "view" }],
    ["the owner of a private board", { inSpace: false }],
  ] as const) {
    it(`is not ${who}: nothing is asked for, shown or said of comments`, async () => {
      const { calls, commentsNow, zeke } = launch({ ...options, inbox: onA });
      await openFromInbox(onA);
      await commentsNow([]);
      expect(calls("listDocComments")).toEqual([]);
      expect(screen.queryByRole("group", { name: "Comments on this board" })).toBeNull();
      expect(noPanel()).toBeNull();
      expect(commentsButton()).toBeNull();
      expect(screen.queryByRole("button", { name: "Comment" })).toBeNull();
      act(() => canvas().focus());
      fireEvent.keyDown(canvas(), { key: "c", code: "KeyC" });
      fireEvent.keyDown(canvas(), { key: "µ", code: "KeyM", altKey: true, metaKey: true });
      expect(screen.queryByRole("region", { name: "New comment" })).toBeNull();
      expect(zeke.docUpdates).toEqual([]);
    });
  }

  it("loses all of it at once with the role, but nothing of what they wrote", async () => {
    const { setState } = launch({ role: "comment" });
    const { user } = await openBoard();
    await waitFor(() => expect(pins()).toHaveLength(3));
    await commentHere(user);
    await user.type(words(), "Half a thought");
    setState({ role: "view" });
    expect(screen.queryByRole("region", { name: "New comment" })).toBeNull();
    expect(noPanel()).toBeNull();
    expect(commentsButton()).toBeNull();
    expect(document.body.textContent).not.toContain("Still true?");
    setState({ role: "comment" });
    await waitFor(() => expect(words().value).toBe("Half a thought"));
  });
});

describe("A new comment", () => {
  it("is made on the selected item by key, with people, and opens beside the board", async () => {
    const { calls, room } = launch();
    const { user } = await openBoard();
    await waitFor(() => expect(pins()).toHaveLength(3));
    act(() => screen.getByRole("listbox", { name: /Items on this board/ }).focus());
    await user.keyboard("{Home}{ArrowRight}");
    fireEvent.keyDown(document.activeElement!, {
      key: "µ",
      code: "KeyM",
      altKey: true,
      metaKey: true,
    });
    expect(newBox().textContent).toContain("On “Price isn’t clear until the end”");
    expect(document.activeElement).toBe(words());
    await user.type(words(), "Ask @gra{Enter}about it");
    await user.keyboard("{Meta>}{Enter}{/Meta}");
    await waitFor(() => expect(calls("createDocComment")).toHaveLength(1));
    expect(calls("createDocComment")[0]?.args[3]).toEqual({
      body: "Ask @Grace Hopper about it",
      quote: "Price isn’t clear until the end",
      anchor: { kind: "board", itemId: "b" },
      mentionedUserIds: ["u-grace"],
    });
    const made = commentUuid(1);
    await waitFor(() => expect(document.activeElement).toBe(cardOf(made)));
    expect(screen.queryByRole("region", { name: "New comment" })).toBeNull();
    // The room places it a moment later: a second pin on that item.
    room((ydoc) => void applyWhiteboardCommentAnchorToYDoc(ydoc, { itemId: "b" }, made));
    await waitFor(() => expect(pins()).toHaveLength(4));
    expect(pin(/^Comment 3/).getAttribute("aria-pressed")).toBe("true");
    expect(pin(/^Comment 3/).style.transform).not.toBe(pin(/^Comment 2/).style.transform);
  });

  it("on a card sends and shows nothing of what the card says", async () => {
    const { calls } = launch();
    const { user } = await openBoard();
    act(() => screen.getByRole("listbox", { name: /Items on this board/ }).focus());
    await user.keyboard("{Home}{ArrowRight}{ArrowRight}");
    await user.click(
      within(screen.getByRole("toolbar", { name: "Selection" })).getByRole("button", {
        name: "Comment",
      }),
    );
    expect(newBox().textContent).toContain("On a card");
    await user.type(words(), "Is this current?");
    await user.click(within(newBox()).getByRole("button", { name: "Comment" }));
    await waitFor(() =>
      expect(calls("createDocComment")[0]?.args[3]).toMatchObject({
        quote: "",
        anchor: { kind: "board", itemId: "card" },
      }),
    );
  });

  it("keeps its words when it cannot be sent, when its box closes, and across boards", async () => {
    const { zeke, calls } = launch();
    const { user } = await openBoard();
    await waitFor(() => expect(pins()).toHaveLength(3));
    window.zeke.createDocComment = () =>
      Promise.resolve({ status: "error", message: "You're offline." });
    await commentHere(user);
    await user.type(words(), "Group these");
    await user.click(within(newBox()).getByRole("button", { name: "Comment" }));
    await waitFor(() => expect(newBox().textContent).toContain("You're offline."));
    expect(words().value).toBe("Group these");

    await goTo(user, "Launch ideas");
    expect(screen.queryByRole("region", { name: "New comment" })).toBeNull();
    await goTo(user, boardName);
    await waitFor(() => expect(words().value).toBe("Group these"));
    expect(document.activeElement).not.toBe(words());

    await user.click(words());
    await user.keyboard("{Escape}");
    expect(screen.queryByRole("region", { name: "New comment" })).toBeNull();
    await commentHere(user, [40, 40]);
    expect(words().value).toBe("Group these");
    await user.click(within(newBox()).getByRole("button", { name: "Cancel" }));
    expect(document.activeElement).toBe(canvas());
    await commentHere(user);
    expect(words().value).toBe("");
    expect(calls("createDocComment")).toEqual([]);
    expect(zeke.docUpdates).toEqual([]);
  });

  it("closes its box once sent, though the person left the board and came back meanwhile", async () => {
    launch();
    const { user } = await openBoard();
    await waitFor(() => expect(pins()).toHaveLength(3));
    const { zeke: api } = window;
    const create = api.createDocComment.bind(api);
    let answer = Promise.withResolvers<void>();
    let isRefused = true;
    window.zeke.createDocComment = async (...args) => {
      await answer.promise;
      return isRefused ? { status: "error", message: "You're offline." } : create(...args);
    };
    const sendAndLeave = async () => {
      await user.click(within(newBox()).getByRole("button", { name: "Comment" }));
      await goTo(user, "Launch ideas");
      await goTo(user, boardName);
      expect(words().value).toBe("Group these");
      await act(async () => {
        answer.resolve();
        await Promise.resolve();
      });
    };
    await commentHere(user);
    await user.type(words(), "Group these");
    await sendAndLeave();
    await waitFor(() => expect(newBox().textContent).toContain("You're offline."));
    expect(words().value).toBe("Group these");

    answer = Promise.withResolvers<void>();
    isRefused = false;
    await sendAndLeave();
    await waitFor(() => expect(screen.queryByRole("region", { name: "New comment" })).toBeNull());
    await goTo(user, "Launch ideas");
    await goTo(user, boardName);
    expect(screen.queryByRole("region", { name: "New comment" })).toBeNull();
    expect(keptCommentDraftCount()).toBe(0);
  });

  it("is forgotten with the replies once the account signs out", async () => {
    const { zeke } = launch();
    const { user } = await openBoard();
    await waitFor(() => expect(pins()).toHaveLength(3));
    await user.click(pin(/^Comment 1/));
    // Showing threads keeps nothing.
    expect(keptCommentDraftCount()).toBe(0);
    await user.type(reply(), "Half a reply");
    await commentHere(user);
    await user.type(words(), "Half a comment");
    expect(keptCommentDraftCount()).toBe(2);
    act(() => zeke.push({ ...oneAccount, accounts: [{ ...adaAccount, status: "checking" }] }));
    expect(keptCommentDraftCount()).toBe(2);
    act(() => zeke.push({ ...oneAccount, accounts: [{ ...adaAccount, status: "signed-out" }] }));
    expect(keptCommentDraftCount()).toBe(0);
  });

  it("leaves the words of a reply where they were, thread by thread", async () => {
    launch();
    const { user } = await openBoard();
    await waitFor(() => expect(pins()).toHaveLength(3));
    await user.click(pin(/^Comment 1/));
    await user.type(reply(), "Half a reply");
    await user.click(cardOf(onB));
    expect(reply().value).toBe("");
    await user.click(commentsButton()!);
    await user.click(pin(/^Comment 1/));
    expect(reply().value).toBe("Half a reply");
  });
});

describe("A comment opened from the Inbox", () => {
  for (const [what, commentId, pinName] of [
    ["an open one", onB, /^Comment 2/],
    ["a resolved one", done, /^Resolved comment/],
    ["one whose item is gone", onGone, null],
  ] as const) {
    it(`shows ${what}, selected, with its pin in view`, async () => {
      launch({ inbox: commentId });
      await openFromInbox(commentId);
      await waitFor(() => expect(cardOf(commentId).getAttribute("aria-expanded")).toBe("true"));
      await waitFor(() => expect(document.activeElement).toBe(cardOf(commentId)));
      if (pinName === null) return;
      await waitFor(() => expect(pin(pinName).getAttribute("aria-pressed")).toBe("true"));
      expect(isInView(pinName)).toBe(true);
    });
  }

  it("waits for the room when this computer's copy has not placed it yet", async () => {
    const { room, setState } = launch({ inbox: onB, cached: boardWith(onB), isSynced: false });
    await openFromInbox(onB);
    await waitFor(() => expect(pins()).toHaveLength(2));
    expect(noPanel()).toBeNull();
    room((ydoc) => void applyWhiteboardCommentAnchorToYDoc(ydoc, { itemId: "b" }, onB));
    setState({ status: "live", synced: true });
    await waitFor(() => expect(cardOf(onB).getAttribute("aria-expanded")).toBe("true"));
    expect(pin(/^Comment 2/).getAttribute("aria-pressed")).toBe("true");
  });
});
