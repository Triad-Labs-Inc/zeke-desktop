// @vitest-environment jsdom
import { cleanup, render, screen, waitFor, within } from "@testing-library/react";
import { userEvent } from "@testing-library/user-event";
import type { MembersViewEncoded, WorkspaceSearchOptions } from "@zeke/shared";
import { afterEach, describe, expect, it, vi } from "vitest";
import { App } from "../src/renderer/App.tsx";
import type { SearchAnswer, SearchHitEncoded } from "../src/searchIpc.ts";
import {
  channel,
  channelsView,
  engineDocs,
  engineId,
  general,
  installEditorShims,
  oneAccount,
  workspacesAs,
} from "./docsFixtures.tsx";
import { fakeDoc } from "./fakeDocs.ts";
import { adaAccount, emptyMembers, installDialogShims, stubZeke } from "./fakeZeke.tsx";
import type { FakeSearchOptions } from "./fakeSearch.ts";

/*
 * The Docs tab of the search results: its place among the tabs, `in:` and
 * `from:` (a doc's channels and its owner) without the `has:` filters, a
 * card per doc with its title and text marked, who it is shared with, its
 * owner and when it was edited; and a doc opened in Docs from its card.
 */

installDialogShims();
installEditorShims();

afterEach(() => {
  cleanup();
  window.localStorage.clear();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

type DocHitEncoded = Extract<SearchHitEncoded, { _tag: "SearchDocHit" }>;

const design = channel("c-design", "design");
const docId = "d-board";

const memberOf = (userId: string, name: string) => ({
  userId,
  name,
  email: `${userId}@test.invalid`,
  image: null,
  role: "member" as const,
  accessEndsAt: null,
  joinedAt: "2026-01-01T00:00:00.000Z",
  accessEnded: false,
  isYou: userId === adaAccount.id,
});

const membersView: MembersViewEncoded = {
  ...emptyMembers,
  workspace: {
    accountId: adaAccount.id,
    workspaceId: engineId,
    status: "loaded",
    members: [memberOf(adaAccount.id, "Ada Lovelace"), memberOf("u-grace", "Grace Hopper")],
    invites: null,
    createdInvite: null,
  },
};

const docHit = (id: string, title: string, extra: Partial<DocHitEncoded> = {}): DocHitEncoded => ({
  _tag: "SearchDocHit",
  docId: id,
  title,
  ownerId: "u-grace",
  ownerName: "Grace Hopper",
  isOwner: false,
  isShared: true,
  role: "comment",
  sharedChannelNames: ["design", "general"],
  excerpt: "the board wants the activation number by Friday",
  excerptCutBefore: true,
  excerptCut: true,
  editedAt: new Date(Date.now() - 3 * 86_400_000).toISOString(),
  updatedAt: new Date(Date.now() - 3 * 86_400_000).toISOString(),
  ...extra,
});

const boardHit = docHit(docId, "Board update");
const notesHit = docHit("d-notes", "My board notes", {
  ownerId: adaAccount.id,
  ownerName: "Ada Lovelace",
  isOwner: true,
  isShared: false,
  role: "edit",
  sharedChannelNames: [],
  excerpt: "",
  excerptCutBefore: false,
  excerptCut: false,
});
const sharedHit = docHit("d-shared", "", {
  sharedChannelNames: [],
  excerpt: "Board",
  excerptCutBefore: false,
  excerptCut: false,
});

const loaded = (
  options: WorkspaceSearchOptions,
  hits: ReadonlyArray<SearchHitEncoded>,
): SearchAnswer => ({
  status: "loaded",
  results: { _tag: "SearchResults", tab: options.tab ?? "messages", hits, nextCursor: null },
});

function setUp(search: FakeSearchOptions = {}) {
  const zeke = stubZeke({
    view: oneAccount,
    workspaces: workspacesAs("owner"),
    channels: channelsView([general, design]),
    members: membersView,
    docs: engineDocs([
      fakeDoc(docId, "Board update", {
        isOwner: false,
        isShared: true,
        ownerId: "u-grace",
        ownerName: "Grace Hopper",
        role: "comment",
      }),
    ]),
    searchAnswer: (options) =>
      loaded(options, options.tab === "docs" ? [boardHit, notesHit, sharedHit] : []),
    ...search,
  });
  render(<App />);
  return { zeke, user: userEvent.setup() };
}

async function openResults(user: ReturnType<typeof userEvent.setup>, words: string) {
  await user.click(await screen.findByRole("button", { name: "Search Analytical Engine" }));
  const dialog = await screen.findByRole("dialog", { name: "Search Analytical Engine" });
  await user.type(
    within(dialog).getByRole("combobox", { name: "Jump to a channel or person" }),
    words,
  );
  await user.keyboard("{Control>}{Enter}{/Control}");
  return screen.findByRole("main", { name: "Search results" });
}

const docCards = (results: HTMLElement) =>
  Array.from(results.querySelectorAll<HTMLElement>('[data-search-hit="doc"]'));
const marked = (element: Element) =>
  Array.from(element.querySelectorAll("mark")).map((mark) => mark.textContent);

describe("The Docs tab", () => {
  it("sits after Messages, and searches docs with Sort and no Type", async () => {
    const { zeke, user } = setUp();
    const results = await openResults(user, "board");
    const tabs = within(results).getAllByRole("tab");
    expect(tabs.map((tab) => tab.textContent)).toEqual([
      "Messages",
      "Docs",
      "Files",
      "Channels",
      "People",
    ]);

    await user.click(within(results).getByRole("tab", { name: "Docs" }));
    await waitFor(() =>
      expect(zeke.searchCalls.at(-1)?.options).toEqual({ q: "board", tab: "docs", sort: "newest" }),
    );
    expect(within(results).getByRole("combobox", { name: "Sort" })).toBeTruthy();
    expect(within(results).queryByRole("combobox", { name: "Type" })).toBeNull();

    await user.click(within(results).getByRole("combobox", { name: "Sort" }));
    await user.click(await screen.findByRole("option", { name: "Relevant" }));
    await waitFor(() => expect(zeke.searchCalls.at(-1)?.options.sort).toBe("relevant"));
  });

  it("takes in: and from:, never has:, whose quick filters leave while Docs shows", async () => {
    const { zeke, user } = setUp();
    const results = await openResults(user, "from:@Grace in:#design has:file board");
    const filters = within(results).getByRole("group", { name: "Add a filter" });
    expect(within(filters).getByRole("button", { name: "has:file" })).toBeTruthy();

    await user.click(within(results).getByRole("tab", { name: "Docs" }));
    await waitFor(() =>
      expect(zeke.searchCalls.at(-1)?.options).toEqual({
        q: "board",
        tab: "docs",
        channelId: design.id,
        authorUserId: "u-grace",
        sort: "newest",
      }),
    );
    expect(within(filters).queryByRole("button", { name: "has:file" })).toBeNull();
    expect(within(filters).queryByRole("button", { name: "has:link" })).toBeNull();
    expect(within(filters).getByRole("button", { name: "Add in: filter" })).toBeTruthy();
    expect(within(filters).getByRole("button", { name: "Add from: filter" })).toBeTruthy();
  });

  it("offers only in: and from: as ways out of no docs", async () => {
    const { user } = setUp({ searchAnswer: (options) => loaded(options, []) });
    const results = await openResults(user, "in:#design has:link board");
    await user.click(within(results).getByRole("tab", { name: "Docs" }));
    expect(await within(results).findByText("No results for “board”")).toBeTruthy();
    expect(within(results).getByRole("button", { name: "Remove in:#design filter" })).toBeTruthy();
    expect(within(results).queryByRole("button", { name: "Remove has:link filter" })).toBeNull();
    expect(within(results).getByRole("button", { name: "Search messages instead" })).toBeTruthy();
  });

  it("asks nothing with only has: on Docs, and says what Docs finds", async () => {
    const { zeke, user } = setUp();
    const results = await openResults(user, "has:file");
    await user.click(within(results).getByRole("tab", { name: "Docs" }));
    expect(await within(results).findByText(/Find docs you can open/)).toBeTruthy();
    expect(zeke.searchCalls.some((call) => call.options.tab === "docs")).toBe(false);
  });
});

describe("A doc card", () => {
  it("marks the title and text found, with who it is shared with, its owner and when", async () => {
    const { user } = setUp();
    const results = await openResults(user, "board");
    await user.click(within(results).getByRole("tab", { name: "Docs" }));
    await waitFor(() => expect(docCards(results)).toHaveLength(3));
    const [board, notes, shared] = docCards(results);

    expect(marked(board ?? results)).toEqual(["Board", "board"]);
    expect(board?.textContent).toContain("…the board wants the activation number by Friday…");
    expect(board?.querySelector("[data-doc-meta]")?.textContent).toContain("#design, #general");
    expect(board?.textContent).toContain("Grace Hopper");
    expect(board?.querySelector("time")?.getAttribute("datetime")).toBe(boardHit.editedAt);

    expect(notes?.querySelector("[data-doc-meta]")?.textContent).toContain("Private");
    expect(notes?.querySelector("[data-doc-meta]")?.textContent).toContain("You");
    expect(notes?.textContent).not.toContain("…");

    expect(shared?.textContent).toContain("Untitled");
    expect(shared?.querySelector("[data-doc-meta]")?.textContent).toContain("Shared");
  });

  it("opens its doc in Docs", async () => {
    const { zeke, user } = setUp();
    const results = await openResults(user, "board");
    await user.click(within(results).getByRole("tab", { name: "Docs" }));
    await waitFor(() => expect(docCards(results)).toHaveLength(3));
    await user.click(docCards(results)[0] ?? results);

    expect(await screen.findByRole("main", { name: "Board update" })).toBeTruthy();
    expect(screen.queryByRole("main", { name: "Search results" })).toBeNull();
    await waitFor(() =>
      expect(zeke.docCalls.find((call) => call.name === "openDoc")?.args).toEqual([
        adaAccount.id,
        engineId,
        docId,
      ]),
    );
  });
});
