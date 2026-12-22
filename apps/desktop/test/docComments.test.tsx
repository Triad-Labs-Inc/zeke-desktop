// @vitest-environment jsdom
import type { MembersViewEncoded, WorkspaceRole } from "@zeke/shared";
import { act, cleanup, render, screen, waitFor, within } from "@testing-library/react";
import { userEvent } from "@testing-library/user-event";
import { commentMarkAttrKey, docYjsFragmentName } from "@zeke/doc-format";
import { afterEach, describe, expect, it, vi } from "vitest";
import * as Y from "yjs";
import type { DocEncoded, DocSessionState } from "../src/docsIpc.ts";
import { keepCommentDraftsOf } from "../src/renderer/lib/commentDrafts.ts";
import { App } from "../src/renderer/App.tsx";
import {
  channelsView,
  docsNav,
  engineDocs,
  engineId,
  installEditorShims,
  oneAccount,
  openDocsPlace,
  workspacesAs,
} from "./docsFixtures.tsx";
import { commentUuid, fakeComment, fakeDoc } from "./fakeDocs.ts";
import { adaAccount, emptyMembers, installDialogShims, stubZeke } from "./fakeZeke.tsx";

installDialogShims();
installEditorShims();

afterEach(() => {
  cleanup();
  keepCommentDraftsOf([]);
  window.localStorage.clear();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

/**
 * Comments beside an open doc (`doc-comments-panel.tsx`, `useDocComments`):
 * a commenter and an editor comment, reply, resolve and reopen; a viewer
 * never sees or asks for a comment, even after a role drops while open.
 */

type MemberEncoded = NonNullable<MembersViewEncoded["workspace"]>["members"][number];

const member = (userId: string, name: string, role: WorkspaceRole = "member"): MemberEncoded => ({
  userId,
  name,
  email: `${userId}@test.invalid`,
  image: null,
  role,
  accessEndsAt: null,
  joinedAt: "2026-11-01T12:00:00.000Z",
  accessEnded: false,
  isYou: userId === adaAccount.id,
});

const membersView: MembersViewEncoded = {
  ...emptyMembers,
  workspace: {
    accountId: adaAccount.id,
    workspaceId: engineId,
    status: "loaded",
    members: [member(adaAccount.id, "Ada Lovelace", "owner"), member("u-grace", "Grace Hopper")],
    invites: null,
    createdInvite: null,
  },
};

const docId = "d-board";
const openId = commentUuid(101);
const resolvedId = commentUuid(102);

const board = (role: DocEncoded["role"]) =>
  fakeDoc(docId, "Board update", {
    isOwner: false,
    isShared: true,
    ownerId: "u-grace",
    role,
  });

const graceComment = fakeComment(openId, docId, {
  quote: "Beta activation",
  body: "Is this the 7-day number?",
});
const resolvedComment = fakeComment(resolvedId, docId, {
  quote: "62%",
  body: "Checked.",
  resolvedAt: "2026-12-11T11:00:00.000Z",
  resolvedByUserId: "u-grace",
  resolvedByName: "Grace Hopper",
});
const otherDocComment = fakeComment(commentUuid(103), "d-other", { body: "Elsewhere" });

/**
 * The doc's text as the room has it: "Beta activation is 62%.", with the
 * open comment's mark on "Beta activation" and the resolved one's on "62%".
 */
function boardText() {
  const ydoc = new Y.Doc();
  const paragraph = new Y.XmlElement("paragraph");
  const text = new Y.XmlText();
  const openKey = commentMarkAttrKey(openId);
  const resolvedKey = commentMarkAttrKey(resolvedId);
  // An insert without attributes takes the ones before it: plain text says so.
  const plain = { [openKey]: null, [resolvedKey]: null };
  text.insert(0, "Beta activation", { [openKey]: { commentId: openId } });
  text.insert(15, " is ", plain);
  text.insert(19, "62%", { [resolvedKey]: { commentId: resolvedId } });
  text.insert(22, ".", plain);
  paragraph.insert(0, [text]);
  ydoc.getXmlFragment(docYjsFragmentName).insert(0, [paragraph]);
  return Y.encodeStateAsUpdate(ydoc);
}

function setUp(role: DocEncoded["role"]) {
  const zeke = stubZeke({
    view: oneAccount,
    workspaces: workspacesAs(),
    channels: channelsView(),
    members: membersView,
    docs: engineDocs([board(role), fakeDoc("d-other", "Elsewhere")]),
    comments: [graceComment, resolvedComment, otherDocComment],
  });
  return { zeke, user: userEvent.setup() };
}

/** Opens the board doc and waits for its text from the room. */
async function openBoard(
  zeke: ReturnType<typeof stubZeke>,
  user: ReturnType<typeof userEvent.setup>,
  sessionId = "s-1",
) {
  const nav = await openDocsPlace(user);
  await user.click(within(nav).getByRole("button", { name: "Board update" }));
  const page = await screen.findByRole("main", { name: "Board update" });
  const body = await waitFor(() => {
    const element = page.querySelector<HTMLElement>(".ProseMirror");
    if (element === null) throw new Error("The doc's body did not render.");
    return element;
  });
  act(() => zeke.pushDocSessionEvent({ kind: "update", sessionId, update: boardText() }));
  await waitFor(() => expect(body.textContent).toBe("Beta activation is 62%."));
  return { page, body };
}

/** Selects `from`–`to` in the body, as a drag would. */
async function selectText(body: HTMLElement, from: number, to: number) {
  const editor: unknown = Reflect.get(body, "editor");
  if (typeof editor !== "object" || editor === null) throw new Error("No editor on the body.");
  const commands: unknown = Reflect.get(editor, "commands");
  const run = (name: string, ...args: ReadonlyArray<unknown>) => {
    const command: unknown =
      typeof commands === "object" && commands !== null ? Reflect.get(commands, name) : undefined;
    if (typeof command !== "function") throw new Error(`No ${name} command.`);
    Reflect.apply(command, commands, args);
  };
  act(() => {
    run("focus");
    run("setTextSelection", { from, to });
  });
  // Tiptap focuses on the next frame; a body that may not be edited never takes it.
  await act(() => new Promise<void>((resolve) => requestAnimationFrame(() => resolve())));
}

const openMarks = (body: HTMLElement) =>
  [...body.querySelectorAll(".zeke-doc-comment--open")].map((element) => element.textContent);

/** The highlighted text of the comment being written, across the runs it spans. */
const draftText = (body: HTMLElement) =>
  [...body.querySelectorAll(".zeke-doc-comment--draft")]
    .map((element) => element.textContent)
    .join("");

const callsOf = (zeke: ReturnType<typeof stubZeke>, name: string) =>
  zeke.docCalls.filter((call) => call.name === name);

const base64 = /^[A-Za-z0-9+/]+={0,2}$/;

const noop = () => {};

const stateOf = (role: DocEncoded["role"]): DocSessionState => ({
  sessionId: "s-1",
  accountId: adaAccount.id,
  workspaceId: engineId,
  docId,
  status: "live",
  role,
  canEdit: role === "edit",
  unsupportedFormat: false,
  synced: true,
  unsentCount: 0,
  unsentConflict: null,
  hasUnsentRescue: false,
  problem: null,
  sizeLimit: "under",
});

describe("Comments for a commenter", () => {
  it("comments on a selection with a mention, then replies, resolves and reopens", async () => {
    const { zeke, user } = setUp("comment");
    render(<App />);
    const { page, body } = await openBoard(zeke, user);

    // Only the open comment is marked; the resolved one reads as plain text.
    await waitFor(() => expect(openMarks(body)).toEqual(["Beta activation"]));
    expect(callsOf(zeke, "listDocComments")).toEqual([
      { name: "listDocComments", args: [adaAccount.id, engineId, docId] },
    ]);
    expect(within(page).getByRole("button", { name: "Comments, 1 open" })).toBeTruthy();
    expect(screen.queryByRole("complementary", { name: "Comments" })).toBeNull();

    await selectText(body, 17, 23);
    await user.click(within(page).getByRole("button", { name: "Comment" }));
    const panel = await screen.findByRole("complementary", { name: "Comments" });
    const composer = within(panel).getByRole("region", { name: "New comment" });
    expect(within(composer).getByText("is 62%")).toBeTruthy();
    const field = within(composer).getByRole("combobox", { name: "Comment" });
    await waitFor(() => expect(document.activeElement).toBe(field));
    // The text stays highlighted while the person writes.
    expect(draftText(body)).toBe("is 62%");

    await user.type(field, "@Gr");
    const option = within(panel).getByRole("option", { name: "Grace Hopper" });
    expect(option).toBeTruthy();
    await user.keyboard("{Enter}");
    await user.type(field, "is this final?");
    expect(field).toHaveProperty("value", "@Grace Hopper is this final?");
    await user.keyboard("{Meta>}{Enter}{/Meta}");

    await waitFor(() => expect(callsOf(zeke, "createDocComment")).toHaveLength(1));
    const [created] = callsOf(zeke, "createDocComment");
    expect(created?.args.slice(0, 3)).toEqual([adaAccount.id, engineId, docId]);
    expect(created?.args[3]).toMatchObject({
      body: "@Grace Hopper is this final?",
      quote: "is 62%",
      mentionedUserIds: ["u-grace"],
    });
    const anchor: unknown = Reflect.get(Object(created?.args[3]), "anchor");
    expect(Reflect.get(Object(anchor), "start")).toMatch(base64);
    expect(Reflect.get(Object(anchor), "end")).toMatch(base64);
    // The room marks the text: the window never writes a mark itself.
    expect(zeke.docUpdates).toEqual([]);

    await waitFor(() =>
      expect(within(panel).queryByRole("region", { name: "New comment" })).toBeNull(),
    );
    expect(body.querySelector(".zeke-doc-comment--draft")).toBeNull();
    const mine = within(panel).getByRole("article", { name: "Comment by Ada Lovelace" });
    expect(within(mine).getByText("@Grace Hopper").className).toContain("text-mention");

    // Selecting the card opens it: a reply, then Resolve.
    await user.click(within(mine).getByRole("button", { expanded: false }));
    await user.type(within(mine).getByRole("combobox", { name: "Reply" }), "Thanks{Enter}");
    await waitFor(() => expect(within(mine).getByText("Thanks")).toBeTruthy());
    expect(callsOf(zeke, "replyToDocComment")[0]?.args).toEqual([
      adaAccount.id,
      engineId,
      docId,
      commentUuid(1),
      { body: "Thanks", mentionedUserIds: [] },
    ]);

    await user.click(within(mine).getByRole("button", { name: "Resolve" }));
    await waitFor(() =>
      expect(within(panel).queryByRole("article", { name: "Comment by Ada Lovelace" })).toBeNull(),
    );
    expect(callsOf(zeke, "setDocCommentResolved")[0]?.args).toEqual([
      adaAccount.id,
      engineId,
      docId,
      commentUuid(1),
      true,
    ]);

    await user.click(within(panel).getByRole("button", { name: "Resolved, 2" }));
    const resolved = within(panel).getByRole("article", { name: "Comment by Ada Lovelace" });
    // Still the selected one: open, with Reopen in place of Resolve.
    expect(within(resolved).getByRole("button", { expanded: true })).toBeTruthy();
    expect(within(resolved).getByText("Resolved by Ada Lovelace")).toBeTruthy();
    await user.click(within(resolved).getByRole("button", { name: "Reopen" }));
    await waitFor(() => expect(callsOf(zeke, "setDocCommentResolved")).toHaveLength(2));
    expect(callsOf(zeke, "setDocCommentResolved")[1]?.args.at(-1)).toBe(false);
  });

  it("opens a comment from its text, and scrolls to the text from its card", async () => {
    const { zeke, user } = setUp("comment");
    const scrolled = vi.fn<(this: Element) => void>();
    Object.defineProperty(Element.prototype, "scrollIntoView", {
      configurable: true,
      value: scrolled,
    });
    try {
      render(<App />);
      const { body } = await openBoard(zeke, user);
      const marked = await waitFor(() => {
        const element = body.querySelector<HTMLElement>(`[data-comment-id="${openId}"]`);
        if (element === null || openMarks(body).length === 0) throw new Error("Not marked yet.");
        return element;
      });

      await user.click(marked);
      const panel = await screen.findByRole("complementary", { name: "Comments" });
      const card = within(panel).getByRole("article", { name: "Comment by Grace Hopper" });
      const cardButton = within(card).getByRole("button", { expanded: true });
      await waitFor(() => expect(document.activeElement).toBe(cardButton));
      expect(body.querySelector(".zeke-doc-comment--active")?.textContent).toBe("Beta activation");

      await user.click(cardButton);
      expect(scrolled).toHaveBeenCalled();
      expect(scrolled.mock.contexts.at(-1)?.textContent).toBe("Beta activation");

      await user.click(within(panel).getByRole("button", { name: "Close comments" }));
      expect(screen.queryByRole("complementary", { name: "Comments" })).toBeNull();
      expect(body.querySelector(".zeke-doc-comment--active")).toBeNull();
    } finally {
      Reflect.deleteProperty(Element.prototype, "scrollIntoView");
    }
  });

  it("reads the comments again when main says this doc's changed, not another's", async () => {
    const { zeke, user } = setUp("comment");
    render(<App />);
    const { page, body } = await openBoard(zeke, user);
    await waitFor(() => expect(callsOf(zeke, "listDocComments")).toHaveLength(1));
    await user.click(within(page).getByRole("button", { name: "Comments, 1 open" }));
    const panel = await screen.findByRole("complementary", { name: "Comments" });

    zeke.setDocComments([{ ...graceComment, resolvedAt: "2026-12-11T12:00:00.000Z" }]);
    act(() =>
      zeke.pushDocCommentsChanged({
        accountId: adaAccount.id,
        workspaceId: engineId,
        docId: "d-other",
      }),
    );
    expect(callsOf(zeke, "listDocComments")).toHaveLength(1);

    act(() =>
      zeke.pushDocCommentsChanged({ accountId: adaAccount.id, workspaceId: engineId, docId }),
    );
    await waitFor(() => expect(openMarks(body)).toEqual([]));
    expect(callsOf(zeke, "listDocComments")).toHaveLength(2);
    expect(within(panel).getByText("No open comments.")).toBeTruthy();
    expect(within(page).getByRole("button", { name: "Comments" })).toBeTruthy();
  });
});

const openThread = () => document.querySelector<HTMLElement>(`[data-comment-card="${openId}"]`)!;

describe("Comments for an editor", () => {
  it("comments from the formatting bar, replies and resolves", async () => {
    const { zeke, user } = setUp("edit");
    render(<App />);
    const { body } = await openBoard(zeke, user);
    await waitFor(() => expect(openMarks(body)).toEqual(["Beta activation"]));

    await selectText(body, 17, 23);
    const toolbar = await screen.findByRole("toolbar", { name: "Formatting" });
    await user.click(within(toolbar).getByRole("button", { name: "Comment" }));
    const panel = await screen.findByRole("complementary", { name: "Comments" });
    const field = within(panel).getByRole("combobox", { name: "Comment" });
    await waitFor(() => expect(document.activeElement).toBe(field));
    await user.type(field, "Round it?");
    await user.click(within(panel).getByRole("button", { name: "Comment" }));
    await waitFor(() => expect(callsOf(zeke, "createDocComment")).toHaveLength(1));
    expect(callsOf(zeke, "createDocComment")[0]?.args[3]).toMatchObject({
      body: "Round it?",
      quote: "is 62%",
      mentionedUserIds: [],
    });

    const grace = within(panel).getByRole("article", { name: "Comment by Grace Hopper" });
    await user.click(within(grace).getByRole("button", { expanded: false }));
    await user.type(within(grace).getByRole("combobox", { name: "Reply" }), "Yes{Enter}");
    await waitFor(() => expect(callsOf(zeke, "replyToDocComment")).toHaveLength(1));
    await user.click(within(grace).getByRole("button", { name: "Resolve" }));
    await waitFor(() => expect(openMarks(body)).toEqual([]));
    expect(callsOf(zeke, "setDocCommentResolved")[0]?.args).toEqual([
      adaAccount.id,
      engineId,
      docId,
      openId,
      true,
    ]);
  });

  it("drops a new comment on Escape", async () => {
    const { zeke, user } = setUp("edit");
    render(<App />);
    const { body } = await openBoard(zeke, user);
    await selectText(body, 1, 5);
    const toolbar = await screen.findByRole("toolbar", { name: "Formatting" });
    await user.click(within(toolbar).getByRole("button", { name: "Comment" }));
    const panel = await screen.findByRole("complementary", { name: "Comments" });
    const field = within(panel).getByRole("combobox", { name: "Comment" });
    await waitFor(() => expect(document.activeElement).toBe(field));
    await user.keyboard("{Escape}");
    expect(within(panel).queryByRole("region", { name: "New comment" })).toBeNull();
    expect(body.querySelector(".zeke-doc-comment--draft")).toBeNull();
    expect(callsOf(zeke, "createDocComment")).toEqual([]);
  });

  it("keeps a reply and a new comment not sent yet while another doc is open", async () => {
    const { zeke, user } = setUp("edit");
    render(<App />);
    const { page, body } = await openBoard(zeke, user);
    await user.click(await within(page).findByRole("button", { name: /^Comments/ }));
    await waitFor(() => expect(openThread()).toBeTruthy());
    await user.click(openThread());
    await user.type(screen.getByRole("combobox", { name: "Reply" }), "Half a reply");
    const comment = async (from: HTMLElement) => {
      await selectText(from, 1, 5);
      const toolbar = await screen.findByRole("toolbar", { name: "Formatting" });
      await user.click(within(toolbar).getByRole("button", { name: "Comment" }));
      return screen.findByRole<HTMLTextAreaElement>("combobox", { name: "Comment" });
    };
    await user.type(await comment(body), "Half a comment");
    await user.click(within(docsNav()).getByRole("button", { name: "Elsewhere" }));
    await screen.findByRole("main", { name: "Elsewhere" });

    const again = await openBoard(zeke, user, "s-3");
    await user.click(await within(again.page).findByRole("button", { name: /^Comments/ }));
    await waitFor(() => expect(openThread()).toBeTruthy());
    await user.click(openThread());
    expect(screen.getByRole("combobox", { name: "Reply" })).toHaveProperty("value", "Half a reply");
    expect((await comment(again.body)).value).toBe("Half a comment");
  });

  it("keeps a newer draft when an earlier, dropped one's send comes back", async () => {
    const { zeke, user } = setUp("edit");
    const api: unknown = Reflect.get(window, "zeke");
    const real: unknown = Reflect.get(Object(api), "createDocComment");
    if (typeof real !== "function") throw new Error("No createDocComment on window.zeke.");
    let answer: () => void = noop;
    Reflect.set(Object(api), "createDocComment", (...args: ReadonlyArray<unknown>) => {
      const reply: unknown = Reflect.apply(real, api, args);
      return new Promise((resolve) => {
        answer = () => resolve(reply);
      });
    });
    render(<App />);
    const { body } = await openBoard(zeke, user);

    const startDraft = async (from: number, to: number) => {
      await selectText(body, from, to);
      const toolbar = await screen.findByRole("toolbar", { name: "Formatting" });
      await user.click(within(toolbar).getByRole("button", { name: "Comment" }));
      const panel = await screen.findByRole("complementary", { name: "Comments" });
      const field = within(panel).getByRole("combobox", { name: "Comment" });
      await waitFor(() => expect(document.activeElement).toBe(field));
      return { panel, field };
    };

    const first = await startDraft(1, 5);
    await user.type(first.field, "First");
    await user.click(within(first.panel).getByRole("button", { name: "Comment" }));
    await waitFor(() => expect(callsOf(zeke, "createDocComment")).toHaveLength(1));
    await user.click(within(first.panel).getByRole("button", { name: "Cancel" }));
    expect(within(first.panel).queryByRole("region", { name: "New comment" })).toBeNull();

    const second = await startDraft(17, 23);
    await user.type(second.field, "Second, not sent");
    await act(async () => answer());

    const composer = within(second.panel).getByRole("region", { name: "New comment" });
    expect(within(composer).getByText("is 62%")).toBeTruthy();
    expect(within(composer).getByRole("combobox", { name: "Comment" })).toHaveProperty(
      "value",
      "Second, not sent",
    );
    expect(within(composer).queryByRole("alert")).toBeNull();
    expect(draftText(body)).toBe("is 62%");
    expect(callsOf(zeke, "createDocComment")).toHaveLength(1);
  });
});

describe("Comments for an editor whose doc takes no edits now", () => {
  it("still shows the Comments button, the panel and the comments, and comments", async () => {
    const { zeke, user } = setUp("edit");
    render(<App />);
    const { page, body } = await openBoard(zeke, user);
    // Too large, say: the body only reads, but the role still allows comments.
    act(() =>
      zeke.pushDocSessionEvent({ kind: "state", state: { ...stateOf("edit"), canEdit: false } }),
    );
    await waitFor(() => expect(body.getAttribute("contenteditable")).toBe("false"));

    await waitFor(() => expect(openMarks(body)).toEqual(["Beta activation"]));
    expect(within(page).queryByText("You can view")).toBeNull();
    await user.click(within(page).getByRole("button", { name: "Comments, 1 open" }));
    const panel = await screen.findByRole("complementary", { name: "Comments" });
    expect(within(panel).getByRole("article", { name: "Comment by Grace Hopper" })).toBeTruthy();

    await selectText(body, 17, 23);
    expect(screen.queryByRole("toolbar", { name: "Formatting" })).toBeNull();
    await user.click(within(page).getByRole("button", { name: "Comment" }));
    const field = within(panel).getByRole("combobox", { name: "Comment" });
    await user.type(field, "Still fine?");
    await user.keyboard("{Meta>}{Enter}{/Meta}");
    await waitFor(() => expect(callsOf(zeke, "createDocComment")).toHaveLength(1));
    expect(callsOf(zeke, "createDocComment")[0]?.args[3]).toMatchObject({
      body: "Still fine?",
      quote: "is 62%",
    });
  });
});

describe("Comments for a viewer", () => {
  it("never reads comments, and shows no button, panel or marks", async () => {
    const { zeke, user } = setUp("view");
    render(<App />);
    const { page, body } = await openBoard(zeke, user);
    act(() =>
      zeke.pushDocCommentsChanged({ accountId: adaAccount.id, workspaceId: engineId, docId }),
    );

    expect(within(page).getByText("You can view")).toBeTruthy();
    expect(within(page).queryByRole("button", { name: /^Comments/ })).toBeNull();
    expect(screen.queryByRole("complementary", { name: "Comments" })).toBeNull();
    expect(openMarks(body)).toEqual([]);
    expect(body.querySelector(".zeke-doc-comment--active, .zeke-doc-comment--draft")).toBeNull();
    await selectText(body, 1, 5);
    expect(within(page).queryByRole("button", { name: "Comment" })).toBeNull();
    expect(callsOf(zeke, "listDocComments")).toEqual([]);
  });

  it("loses the comments at once when a commenter's role drops to view", async () => {
    const { zeke, user } = setUp("comment");
    render(<App />);
    const { page, body } = await openBoard(zeke, user);
    await waitFor(() => expect(openMarks(body)).toEqual(["Beta activation"]));
    await selectText(body, 17, 23);
    await user.click(within(page).getByRole("button", { name: "Comment" }));
    await screen.findByRole("complementary", { name: "Comments" });
    const asked = callsOf(zeke, "listDocComments").length;

    act(() => zeke.pushDocSessionEvent({ kind: "state", state: stateOf("view") }));

    expect(screen.queryByRole("complementary", { name: "Comments" })).toBeNull();
    expect(within(page).queryByRole("button", { name: /^Comments/ })).toBeNull();
    expect(openMarks(body)).toEqual([]);
    expect(body.querySelector(".zeke-doc-comment--draft")).toBeNull();
    // Nor does a later notice read them.
    act(() =>
      zeke.pushDocCommentsChanged({ accountId: adaAccount.id, workspaceId: engineId, docId }),
    );
    expect(callsOf(zeke, "listDocComments")).toHaveLength(asked);
  });
});

describe("Comments on an image", () => {
  const imageId = "5f0c6a7e-8a3b-4c51-9b7e-2d4f1e6a9c10";
  const imageCommentId = commentUuid(104);

  /** The board's text, then an image captioned "Bay 4" with block id `img-1`. */
  function imageText() {
    const ydoc = new Y.Doc();
    const paragraph = new Y.XmlElement("paragraph");
    paragraph.insert(0, [new Y.XmlText("Beta activation is 62%.")]);
    const image = new Y.XmlElement("docImage");
    ydoc.getXmlFragment(docYjsFragmentName).insert(0, [paragraph, image]);
    image.setAttribute("blockId", "img-1");
    image.setAttribute("imageId", imageId);
    image.setAttribute("caption", "Bay 4");
    return Y.encodeStateAsUpdate(ydoc);
  }

  const imageComment = fakeComment(imageCommentId, docId, {
    quote: "Bay 4",
    body: "Is this the north side?",
    targetBlockId: "img-1",
  });

  async function openImageBoard(role: DocEncoded["role"], comments = [imageComment]) {
    const zeke = stubZeke({
      view: oneAccount,
      workspaces: workspacesAs(),
      channels: channelsView(),
      members: membersView,
      docs: engineDocs([board(role)]),
      comments,
    });
    const user = userEvent.setup();
    render(<App />);
    const nav = await openDocsPlace(user);
    await user.click(within(nav).getByRole("button", { name: "Board update" }));
    const page = await screen.findByRole("main", { name: "Board update" });
    const body = await waitFor(() => {
      const element = page.querySelector<HTMLElement>(".ProseMirror");
      if (element === null) throw new Error("The doc's body did not render.");
      return element;
    });
    act(() => zeke.pushDocSessionEvent({ kind: "update", sessionId: "s-1", update: imageText() }));
    const block = await waitFor(() => {
      const element = body.querySelector<HTMLElement>("[data-block-id='img-1']");
      if (element === null) throw new Error("No image yet.");
      return element;
    });
    return { zeke, user, page, body, block };
  }

  it("comments on the image as a whole, with an Image chip, its block id and no text anchor", async () => {
    const { zeke, user, block } = await openImageBoard("comment", []);
    await user.click(within(block).getByRole("button", { name: "Comment" }));

    const panel = await screen.findByRole("complementary", { name: "Comments" });
    const draft = within(panel).getByRole("region", { name: "New comment" });
    expect(within(draft).getByText("Image")).toBeTruthy();
    expect(within(draft).getByText("Bay 4")).toBeTruthy();
    const field = within(draft).getByRole("combobox", { name: "Comment" });
    await waitFor(() => expect(document.activeElement).toBe(field));
    expect(block.getAttribute("data-comment")).toBe("active");

    await user.type(field, "Is this the north side?");
    await user.click(within(draft).getByRole("button", { name: "Comment" }));
    await waitFor(() => expect(callsOf(zeke, "createDocComment")).toHaveLength(1));
    expect(callsOf(zeke, "createDocComment")[0]?.args).toEqual([
      adaAccount.id,
      engineId,
      docId,
      {
        body: "Is this the north side?",
        quote: "Bay 4",
        anchor: null,
        targetBlockId: "img-1",
        mentionedUserIds: [],
      },
    ]);
    // The draft is done: no ring, and the image counts its open comment.
    await waitFor(() =>
      expect(within(panel).queryByRole("region", { name: "New comment" })).toBeNull(),
    );
    expect(await within(block).findByRole("button", { name: "1 open comment" })).toBeTruthy();
    const card = within(panel).getByRole("article", { name: "Comment by Ada Lovelace" });
    expect(within(card).getByText("Image")).toBeTruthy();
    expect(within(card).getByText("Bay 4")).toBeTruthy();
  });

  it("drops the image's draft on Cancel", async () => {
    const { zeke, user, block } = await openImageBoard("edit", []);
    await user.click(within(block).getByRole("button", { name: "Comment" }));
    const panel = await screen.findByRole("complementary", { name: "Comments" });
    const draft = within(panel).getByRole("region", { name: "New comment" });
    await user.click(within(draft).getByRole("button", { name: "Cancel" }));
    expect(within(panel).queryByRole("region", { name: "New comment" })).toBeNull();
    expect(block.getAttribute("data-comment")).toBeNull();
    expect(callsOf(zeke, "createDocComment")).toEqual([]);
  });

  it("opens an image's comment from its badge, and scrolls to the image from its card", async () => {
    const scrolled = vi.fn<(this: Element) => void>();
    Object.defineProperty(Element.prototype, "scrollIntoView", {
      configurable: true,
      value: scrolled,
    });
    try {
      const { user, block } = await openImageBoard("comment");
      const badge = await within(block).findByRole("button", { name: "1 open comment" });
      await user.click(badge);
      const panel = await screen.findByRole("complementary", { name: "Comments" });
      const card = within(panel).getByRole("article", { name: "Comment by Grace Hopper" });
      expect(within(card).getByText("Image")).toBeTruthy();
      const cardButton = within(card).getByRole("button", { expanded: true });

      await user.click(cardButton);
      expect(scrolled).toHaveBeenCalled();
      expect(scrolled.mock.contexts.at(-1)?.getAttribute("data-block-id")).toBe("img-1");
    } finally {
      Reflect.deleteProperty(Element.prototype, "scrollIntoView");
    }
  });

  it("shows a viewer no badge, no Comment button and reads no comments", async () => {
    const { zeke, block } = await openImageBoard("view");
    expect(within(block).queryByRole("button", { name: /open comment/ })).toBeNull();
    expect(within(block).queryByRole("button", { name: "Comment" })).toBeNull();
    expect(block.getAttribute("data-comment")).toBeNull();
    expect(callsOf(zeke, "listDocComments")).toEqual([]);
    expect(screen.queryByRole("complementary", { name: "Comments" })).toBeNull();
  });
});
