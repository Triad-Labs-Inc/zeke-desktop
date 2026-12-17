// @vitest-environment jsdom
import { cleanup, render, screen, waitFor, within } from "@testing-library/react";
import { userEvent } from "@testing-library/user-event";
import type { InboxViewEncoded, MembersViewEncoded } from "@zeke/shared";
import { afterEach, describe, expect, it, vi } from "vitest";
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
import {
  docCommentItem,
  docPublicLinkItem,
  type InboxItemEncoded,
  mentionItem,
} from "./inboxFakes.ts";

/*
 * Doc comments in the Inbox: a card for a mention, a comment on the
 * person's doc and a reply, each saying which doc and why; picking one
 * marks it read and opens its doc in Docs, the comments beside it with
 * that comment selected (under Resolved when it is resolved).
 */

installDialogShims();
installEditorShims();

afterEach(() => {
  cleanup();
  window.localStorage.clear();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const at = [adaAccount.id, engineId];
const docId = "d-board";
const mentionId = commentUuid(201);
const resolvedId = commentUuid(202);
const otherId = commentUuid(203);

const board = fakeDoc(docId, "Board update", {
  isOwner: false,
  isShared: true,
  ownerId: "u-grace",
  ownerName: "Grace Hopper",
  role: "comment",
});

const comments = [
  fakeComment(otherId, docId, { quote: "Q4", body: "Earlier note" }),
  fakeComment(mentionId, docId, {
    quote: "Beta activation",
    body: "@Ada Lovelace is this the 7-day number?",
    mentionedUserIds: [adaAccount.id],
  }),
  fakeComment(resolvedId, docId, {
    quote: "62%",
    body: "Checked.",
    resolvedAt: "2026-12-07T08:00:00.000Z",
    resolvedByUserId: "u-grace",
    resolvedByName: "Grace Hopper",
  }),
];

const mentionCard = docCommentItem(mentionId, docId);
const replyCard = docCommentItem(resolvedId, docId, {
  reason: "reply",
  quote: "62%",
  excerpt: "Checked.",
  replyCount: 2,
  isUnread: false,
  activityAt: "2026-12-07T08:30:00.000Z",
});
const commentCard = docCommentItem(otherId, "d-plan", {
  reason: "comment",
  docTitle: "",
  quote: "",
  excerpt: "A long note that the server cut",
  excerptCut: true,
  activityAt: "2026-12-07T08:00:00.000Z",
});

const membersView: MembersViewEncoded = {
  ...emptyMembers,
  workspace: {
    accountId: adaAccount.id,
    workspaceId: engineId,
    status: "loaded",
    members: [],
    invites: null,
    createdInvite: null,
  },
};

const inboxView = (
  items: ReadonlyArray<InboxItemEncoded>,
  filter: "all" | "mentions" = "all",
): InboxViewEncoded => ({
  _tag: "InboxView",
  workspace: {
    accountId: adaAccount.id,
    workspaceId: engineId,
    filter,
    unreadsOnly: false,
    items: [...items],
    unreadCount: items.filter((each) => each.isUnread).length,
    hasMore: false,
    loadingMore: false,
    status: "loaded",
    error: null,
    markingAllRead: false,
  },
});

const launchPlan = fakeDoc("d-launch", "Launch plan", { isShared: true, hasPublicLink: true });
const publicLinkCard = docPublicLinkItem(launchPlan.id, { docTitle: launchPlan.title });

function setUp(items: ReadonlyArray<InboxItemEncoded> = [mentionCard, replyCard, commentCard]) {
  const zeke = stubZeke({
    view: oneAccount,
    workspaces: workspacesAs(),
    channels: channelsView(),
    members: membersView,
    docs: engineDocs([board, launchPlan]),
    comments,
    inbox: inboxView(items),
    answerInbox: { setInboxFilter: inboxView([mentionCard], "mentions") },
  });
  render(<App />);
  return { zeke, user: userEvent.setup() };
}

async function openInbox(user: ReturnType<typeof userEvent.setup>) {
  const places = await screen.findByRole("navigation", { name: "Places" });
  await user.click(within(places).getByRole("button", { name: /^Inbox/ }));
  return screen.findByRole("navigation", { name: "Inbox" });
}

const cardOf = (list: HTMLElement, commentId: string) => {
  const card = list.querySelector<HTMLElement>(`[data-inbox-item="doc_comment:${commentId}"]`);
  if (card === null) throw new Error("No card for that comment.");
  return card;
};

const markReadCalls = (zeke: ReturnType<typeof stubZeke>) =>
  zeke.inboxCalls.filter((call) => call.name === "markInboxItemRead").map((call) => call.args);

describe("Doc comment cards", () => {
  it("say which doc, why, the text it is on, who wrote it, and its replies", async () => {
    const { user } = setUp();
    const list = await openInbox(user);

    const mention = cardOf(list, mentionId);
    expect(mention.textContent).toContain("Board update");
    expect(mention.textContent).toContain("Mention");
    expect(mention.querySelector("[data-unread-dot]")).not.toBeNull();
    expect(mention.querySelector("[data-doc-comment-quote]")?.textContent).toContain(
      "Beta activation",
    );
    expect(mention.textContent).toContain("Grace Hopper");
    expect(mention.textContent).toContain("is this the 7-day number?");
    expect(mention.textContent).not.toMatch(/repl/);

    const reply = cardOf(list, resolvedId);
    expect(reply.textContent).toContain("Reply");
    expect(reply.textContent).toContain("2 replies");
    expect(reply.querySelector("[data-unread-dot]")).toBeNull();

    const comment = cardOf(list, otherId);
    expect(comment.textContent).toContain("Untitled");
    expect(comment.textContent).toContain("Comment");
    expect(comment.textContent).toContain("A long note that the server cut…");
    expect(comment.querySelector("[data-doc-comment-quote]")).toBeNull();
  });

  it("list a doc mention under Mentions, beside message mentions", async () => {
    const { zeke, user } = setUp([mentionCard, mentionItem("m-4", "c-general")]);
    await openInbox(user);
    const filters = screen.getByRole("radiogroup", { name: "Show in Inbox" });
    await user.click(within(filters).getByRole("radio", { name: "Mentions" }));
    expect(
      zeke.inboxCalls.filter((call) => call.name === "setInboxFilter").map((call) => call.args),
    ).toEqual([[...at, "mentions"]]);
    const list = screen.getByRole("navigation", { name: "Inbox" });
    await waitFor(() => expect(within(list).getAllByRole("listitem")).toHaveLength(1));
    expect(cardOf(list, mentionId).textContent).toContain("Mention");
  });
});

describe("Opening a doc comment", () => {
  it("marks it read and opens its doc with that comment selected and focused", async () => {
    const { zeke, user } = setUp();
    const list = await openInbox(user);
    await user.click(cardOf(list, mentionId));

    expect(markReadCalls(zeke)).toEqual([
      [...at, { kind: "doc_comment", docId, commentId: mentionId }],
    ]);
    const page = await screen.findByRole("main", { name: "Board update" });
    expect(page).toBeTruthy();
    const panel = await screen.findByRole("complementary", { name: "Comments" });
    const selected = await waitFor(() => {
      const card = panel.querySelector<HTMLElement>(`[data-comment-card="${mentionId}"]`);
      if (card === null) throw new Error("The comment is not listed.");
      return card;
    });
    await waitFor(() => expect(selected.getAttribute("aria-expanded")).toBe("true"));
    await waitFor(() => expect(document.activeElement).toBe(selected));
    // Only that one is open.
    expect(
      panel.querySelector(`[data-comment-card="${otherId}"]`)?.getAttribute("aria-expanded"),
    ).toBe("false");
    expect(zeke.docCalls.some((call) => call.name === "openDoc")).toBe(true);
  });

  it("shows a resolved comment under Resolved, and marks nothing read for a read item", async () => {
    const { zeke, user } = setUp();
    const list = await openInbox(user);
    await user.click(cardOf(list, resolvedId));

    expect(markReadCalls(zeke)).toEqual([]);
    await screen.findByRole("main", { name: "Board update" });
    const panel = await screen.findByRole("complementary", { name: "Comments" });
    await waitFor(() =>
      expect(
        within(panel).getByRole("button", { name: "Resolved, 1" }).getAttribute("aria-pressed"),
      ).toBe("true"),
    );
    const selected = panel.querySelector<HTMLElement>(`[data-comment-card="${resolvedId}"]`);
    expect(selected?.getAttribute("aria-expanded")).toBe("true");
    expect(panel.querySelector(`[data-comment-card="${mentionId}"]`)).toBeNull();
  });

  it("shows that comment once: opening the doc again later leaves Comments closed", async () => {
    const { user } = setUp();
    const list = await openInbox(user);
    await user.click(cardOf(list, mentionId));
    const panel = await screen.findByRole("complementary", { name: "Comments" });
    await waitFor(() =>
      expect(
        panel.querySelector(`[data-comment-card="${mentionId}"]`)?.getAttribute("aria-expanded"),
      ).toBe("true"),
    );
    await user.click(within(panel).getByRole("button", { name: "Close comments" }));
    expect(screen.queryByRole("complementary", { name: "Comments" })).toBeNull();

    // Away to a channel, then back: Docs opens the same doc again, a page of its own.
    const places = screen.getByRole("navigation", { name: "Places" });
    await user.click(within(places).getByRole("button", { name: "Home" }));
    await waitFor(() => expect(screen.queryByRole("main", { name: "Board update" })).toBeNull());
    await openDocsPlace(user);
    await screen.findByRole("main", { name: "Board update" });
    const shared = within(docsNav()).getByRole("list", { name: "Shared in channels" });
    await user.click(within(shared).getByRole("button", { name: "Board update" }));
    await screen.findByRole("main", { name: "Board update" });
    // Give the comments time to load, as the first opening waited for them.
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(screen.queryByRole("complementary", { name: "Comments" })).toBeNull();
  });
});

const cardOfLink = (list: HTMLElement) => {
  const card = list.querySelector<HTMLElement>(
    `[data-inbox-item="doc_public_link:${launchPlan.id}"]`,
  );
  if (card === null) throw new Error("No card for that public link.");
  return card;
};

describe("A public link card", () => {
  it("says which doc and who turned its link on, unread", async () => {
    const { user } = setUp([publicLinkCard, mentionCard]);
    const list = await openInbox(user);
    const card = cardOfLink(list);
    expect(card.textContent).toContain("Launch plan");
    expect(card.textContent).toContain("Public link");
    expect(card.textContent).toContain("Grace Hopper turned on a public link");
    expect(card.querySelector("[data-unread-dot]")).not.toBeNull();
  });

  it("marks it read and opens its doc in Docs", async () => {
    const { zeke, user } = setUp([publicLinkCard]);
    const list = await openInbox(user);
    await user.click(cardOfLink(list));
    expect(markReadCalls(zeke)).toEqual([
      [...at, { kind: "doc_public_link", docId: launchPlan.id }],
    ]);
    expect(await screen.findByRole("main", { name: "Launch plan" })).toBeTruthy();
    expect(screen.queryByRole("complementary", { name: "Comments" })).toBeNull();
  });
});
