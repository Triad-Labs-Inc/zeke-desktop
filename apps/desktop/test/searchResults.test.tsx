// @vitest-environment jsdom
import { act, cleanup, render, screen, waitFor, within } from "@testing-library/react";
import { userEvent } from "@testing-library/user-event";
import type {
  ChannelsViewEncoded,
  MembersViewEncoded,
  WorkspaceSearchOptions,
  WorkspacesViewEncoded,
} from "@zeke/shared";
import { afterEach, describe, expect, it, vi } from "vitest";
import { App } from "../src/renderer/App.tsx";
import { readQuickSwitcherRecents } from "../src/renderer/lib/quickSwitcherRecents.ts";
import type { SearchAnswer, SearchHitEncoded } from "../src/searchIpc.ts";
import {
  adaAccount,
  emptyChannels,
  emptyMembers,
  emptyView,
  emptyWorkspaces,
  installDialogShims,
  openMembers,
  stubZeke,
} from "./fakeZeke.tsx";
import type { FakeSearchOptions } from "./fakeSearch.ts";

/*
 * The search results in the main column: the filter tokens and the quick
 * filters, names that must match before anything is asked, the tabs with
 * their Sort and Type, the cards and their Jump, Load more, and what it
 * says with nothing to show, or when the search did not finish.
 */

installDialogShims();

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  localStorage.clear();
});

const engineId = "w-engine";
const ada = { userId: adaAccount.id, name: "Ada Lovelace" };
const grace = { userId: "u-grace", name: "Grace Hopper" };

type WorkspaceChannels = NonNullable<ChannelsViewEncoded["workspace"]>;
type ChannelEncoded = WorkspaceChannels["channels"][number];
type MessageHitEncoded = Extract<SearchHitEncoded, { _tag: "SearchMessageHit" }>;
type FileHitEncoded = Extract<SearchHitEncoded, { _tag: "SearchFileHit" }>;

const channel = (
  id: string,
  name: string,
  extra: Partial<ChannelEncoded> = {},
): ChannelEncoded => ({
  id,
  name,
  visibility: "public",
  isGeneral: name === "general",
  isInChannel: true,
  isCreator: false,
  memberCount: 3,
  conversation: null,
  ...extra,
});

const general = channel("c-general", "general");
const design = channel("c-design", "design");
const withGrace: ChannelEncoded = {
  ...channel("d-grace", "", { visibility: "private" }),
  memberCount: 2,
  conversation: {
    people: [
      { userId: ada.userId, name: ada.name, isYou: true, isInWorkspace: true },
      { userId: grace.userId, name: grace.name, isYou: false, isInWorkspace: true },
    ],
    isNotes: false,
    lastEntryAt: null,
  },
};

const workspaces: WorkspacesViewEncoded = {
  ...emptyWorkspaces,
  accounts: [
    {
      accountId: adaAccount.id,
      status: "loaded",
      workspaces: [{ id: engineId, name: "Analytical Engine", role: "owner" }],
    },
  ],
  selected: { accountId: adaAccount.id, workspaceId: engineId },
};

const channels: ChannelsViewEncoded = {
  ...emptyChannels,
  workspace: {
    accountId: adaAccount.id,
    workspaceId: engineId,
    status: "loaded",
    channels: [general, design, withGrace],
    selectedChannelId: general.id,
    viewedChannel: null,
    people: null,
    browse: null,
    candidates: {
      status: "loaded",
      people: [
        { userId: grace.userId, name: grace.name, email: "grace@example.com", role: "member" },
      ],
    },
  },
};

const memberOf = (userId: string, name: string, role: "owner" | "member") => ({
  userId,
  name,
  email: `${userId}@example.com`,
  image: null,
  role,
  accessEndsAt: null,
  joinedAt: "2026-01-01T00:00:00.000Z",
  accessEnded: false,
  isYou: userId === adaAccount.id,
});

const members: MembersViewEncoded = {
  ...emptyMembers,
  workspace: {
    accountId: adaAccount.id,
    workspaceId: engineId,
    status: "loaded",
    members: [
      memberOf(ada.userId, ada.name, "owner"),
      memberOf(grace.userId, grace.name, "member"),
    ],
    invites: null,
    createdInvite: null,
  },
};

const place = (where: ChannelEncoded) => ({
  channelId: where.id,
  channelKind: where.conversation === null ? ("channel" as const) : ("conversation" as const),
  channelName: where.conversation === null ? where.name : null,
  channelVisibility: where.visibility,
  people:
    where.conversation === null
      ? []
      : [
          { userId: ada.userId, name: ada.name, image: null, isInWorkspace: true },
          { userId: grace.userId, name: grace.name, image: null, isInWorkspace: true },
        ],
  slackPeople: [],
});

const messageHit = (
  messageId: string,
  excerpt: string,
  extra: Partial<MessageHitEncoded> = {},
): MessageHitEncoded => ({
  _tag: "SearchMessageHit",
  messageId,
  sequence: 1,
  parentMessageId: null,
  ...place(general),
  author: { _tag: "Person", ...grace, image: null },
  slackAuthor: null,
  excerpt,
  excerptCutBefore: false,
  excerptCut: false,
  createdAt: "2026-11-25T10:00:00.000Z",
  replyCount: 0,
  fileCount: 0,
  hasLink: false,
  ...extra,
});

const fileHit = (fileId: string, name: string, extra: Partial<FileHitEncoded> = {}) =>
  ({
    _tag: "SearchFileHit",
    fileId,
    messageId: `m-of-${fileId}`,
    sequence: 4,
    parentMessageId: null,
    ...place(design),
    name,
    kind: null,
    media: null,
    fileType: "pdf",
    size: 2_400_000,
    hasPreview: false,
    author: { _tag: "Person", ...grace, image: null },
    slackAuthor: null,
    createdAt: "2026-11-24T10:00:00.000Z",
    ...extra,
  }) satisfies FileHitEncoded;

const loaded = (
  options: WorkspaceSearchOptions,
  hits: ReadonlyArray<SearchHitEncoded>,
  nextCursor: { key: string; id: string; rank: string | null } | null = null,
): SearchAnswer => ({
  status: "loaded",
  results: { _tag: "SearchResults", tab: options.tab ?? "messages", hits, nextCursor },
});

/** `channels` with `channelId` on screen. */
const showing = (view: ChannelsViewEncoded, channelId: string): ChannelsViewEncoded => ({
  ...view,
  workspace: view.workspace === null ? null : { ...view.workspace, selectedChannelId: channelId },
});

/** `channels` once Browse's public channels came, `listed` (or could not, `unreachable`). */
const browsing = (
  listed: ReadonlyArray<ChannelEncoded>,
  status: "loaded" | "unreachable" = "loaded",
): ChannelsViewEncoded => {
  const workspace = channels.workspace;
  if (workspace === null) throw new Error("No workspace");
  return { ...channels, workspace: { ...workspace, browse: { status, channels: [...listed] } } };
};

const lab = channel("c-lab", "lab", { isInChannel: false });

/** Ada in the Analytical Engine as `role`. */
const workspacesAs = (role: "owner" | "guest"): WorkspacesViewEncoded => ({
  ...workspaces,
  accounts: [
    {
      accountId: adaAccount.id,
      status: "loaded",
      workspaces: [{ id: engineId, name: "Analytical Engine", role }],
    },
  ],
});

/**
 * Ada in the Analytical Engine, in #general. Opening a hit selects its
 * channel, as the main process does, unless `searchResultOpened` says
 * otherwise.
 */
function renderEngine(search: FakeSearchOptions & Parameters<typeof stubZeke>[0] = {}) {
  const shown = search.channels ?? channels;
  const zeke: ReturnType<typeof stubZeke> = stubZeke({
    view: { ...emptyView, accounts: [adaAccount] },
    workspaces,
    channels: shown,
    members,
    selectsListedChannels: true,
    // Browse lists the workspace's public channels: here only Ada's own.
    answerChannels: { browseChannels: browsing([general, design]) },
    searchResultOpened: (call) => {
      zeke.pushChannels(showing(shown, call.target.channelId));
      return Promise.resolve();
    },
    ...search,
  });
  render(<App />);
  return zeke;
}

/** Opens the results for `words` from the title bar's Search, as Ctrl+Enter does. */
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

const searchBoxOf = (results: HTMLElement) =>
  within(results).getByRole<HTMLInputElement>("searchbox", { name: "Search messages and files" });
const tokensOf = (results: HTMLElement) =>
  Array.from(results.querySelectorAll('button[aria-label^="Remove "]')).map((button) =>
    button.getAttribute("aria-label")?.replace(/^Remove /, ""),
  );
const resultsList = (results: HTMLElement) =>
  within(results).findByRole("list", { name: "Results" });

describe("The search bar's filters", () => {
  it("resolves in: and from: to the ids the server is asked for", async () => {
    const zeke = renderEngine();
    const user = userEvent.setup();
    const results = await openResults(user, "from:@Grace in:#design mockups");

    expect(tokensOf(results)).toEqual(["in:#design", "from:@Grace"]);
    expect(searchBoxOf(results).value).toBe("mockups");
    await waitFor(() =>
      expect(zeke.searchCalls.at(-1)?.options).toEqual({
        q: "mockups",
        tab: "messages",
        channelId: design.id,
        authorUserId: grace.userId,
        sort: "newest",
      }),
    );
  });

  it("asks nothing for a name that matches no channel, and offers to remove that filter", async () => {
    const zeke = renderEngine();
    const user = userEvent.setup();
    const results = await openResults(user, "in:#nowhere deploy");

    expect(await within(results).findByRole("heading", { name: "No results" })).toBeTruthy();
    expect(within(results).getByText(/No channel or conversation you can read/)).toBeTruthy();
    expect(zeke.searchCalls).toEqual([]);

    await user.click(within(results).getByRole("button", { name: "Remove in:#nowhere filter" }));
    await waitFor(() =>
      expect(zeke.searchCalls.at(-1)?.options).toEqual({
        q: "deploy",
        tab: "messages",
        sort: "newest",
      }),
    );
    expect(tokensOf(results)).toEqual([]);
  });

  it("offers to remove a from: that names nobody, never searching everyone instead", async () => {
    const zeke = renderEngine();
    const user = userEvent.setup();
    const results = await openResults(user, "from:@Linus deploy");

    expect(await within(results).findByText(/Nobody in this workspace has that name/)).toBeTruthy();
    expect(within(results).getByRole("button", { name: "Remove from:@Linus filter" })).toBeTruthy();
    expect(zeke.searchCalls).toEqual([]);
  });

  it("loads the public channels for an in: naming one Ada is not in, waits, then searches it", async () => {
    const zeke = renderEngine();
    const listed = Promise.withResolvers<ChannelsViewEncoded>();
    const browse = vi.spyOn(window.zeke, "browseChannels").mockReturnValue(listed.promise);
    const user = userEvent.setup();
    const results = await openResults(user, "in:#lab deploy");

    // Never "no such channel" while Browse's list is on its way, nor a search without it.
    expect(await within(results).findByText("Looking up your filters…")).toBeTruthy();
    expect(browse.mock.calls).toEqual([[ada.userId, engineId]]);
    expect(zeke.searchCalls).toEqual([]);
    await act(async () => listed.resolve(browsing([general, design, lab])));

    await waitFor(() =>
      expect(zeke.searchCalls.at(-1)?.options).toEqual({
        q: "deploy",
        tab: "messages",
        channelId: lab.id,
        sort: "newest",
      }),
    );
    expect(browse).toHaveBeenCalledTimes(1);
    expect(within(results).queryByText(/No channel or conversation/)).toBeNull();
  });

  it("never browses for a guest, who searches only their own channels", async () => {
    const zeke = renderEngine({ workspaces: workspacesAs("guest") });
    const user = userEvent.setup();
    const results = await openResults(user, "in:#lab deploy");

    expect(
      await within(results).findByText(/No channel or conversation you can read/),
    ).toBeTruthy();
    await user.click(within(results).getByRole("button", { name: "Add in: filter" }));
    await screen.findByRole("menuitem", { name: "design" });
    expect(zeke.channelCalls.filter((call) => call.name === "browseChannels")).toEqual([]);
    expect(zeke.searchCalls).toEqual([]);
  });

  it("says when the public channels could not load for an in:, and Try again loads them", async () => {
    const zeke = renderEngine();
    const browse = vi
      .spyOn(window.zeke, "browseChannels")
      .mockResolvedValueOnce(browsing([], "unreachable"))
      .mockResolvedValueOnce(browsing([general, design, lab]));
    const user = userEvent.setup();
    const results = await openResults(user, "in:#lab deploy");

    expect((await within(results).findByRole("alert")).textContent).toBe(
      "Zeke could not load the public channels to find in:#lab.",
    );
    expect(within(results).queryByText(/No channel or conversation/)).toBeNull();
    expect(zeke.searchCalls).toEqual([]);

    await user.click(within(results).getByRole("button", { name: "Try again" }));
    await waitFor(() =>
      expect(zeke.searchCalls.at(-1)?.options).toEqual({
        q: "deploy",
        tab: "messages",
        channelId: lab.id,
        sort: "newest",
      }),
    );
    expect(browse).toHaveBeenCalledTimes(2);
  });

  it("lists public channels Ada is not in under + in:, loading them as it opens", async () => {
    const zeke = renderEngine({
      answerChannels: { browseChannels: browsing([general, design, lab]) },
    });
    const user = userEvent.setup();
    const results = await openResults(user, "deploy");
    expect(zeke.channelCalls.filter((call) => call.name === "browseChannels")).toEqual([]);

    await user.click(within(results).getByRole("button", { name: "Add in: filter" }));
    await user.click(await screen.findByRole("menuitem", { name: "lab" }));
    expect(zeke.channelCalls.filter((call) => call.name === "browseChannels")).toHaveLength(1);
    await waitFor(() =>
      expect(zeke.searchCalls.at(-1)?.options).toEqual({
        q: "deploy",
        tab: "messages",
        channelId: lab.id,
        sort: "newest",
      }),
    );
  });

  it("searches the person picked from + from:, not another with the same name", async () => {
    const alex = memberOf("u-alex-1", "Alex Rivera", "member");
    const otherAlex = memberOf("u-alex-2", "Alex Rivera", "member");
    const workspace = members.workspace;
    if (workspace === null) throw new Error("No members");
    const zeke = renderEngine({
      members: {
        ...members,
        workspace: { ...workspace, members: [...workspace.members, alex, otherAlex] },
      },
    });
    const user = userEvent.setup();
    const results = await openResults(user, "deploy");

    await user.click(within(results).getByRole("button", { name: "Add from: filter" }));
    const alexes = await screen.findAllByRole("menuitem", { name: /^Alex Rivera/ });
    // Their emails tell them apart.
    expect(alexes.map((item) => item.textContent)).toEqual([
      "Alex Riverau-alex-1@example.com",
      "Alex Riverau-alex-2@example.com",
    ]);
    await user.click(alexes[1]!);

    expect(tokensOf(results)).toEqual(["from:@Alex Rivera"]);
    await waitFor(() =>
      expect(zeke.searchCalls.at(-1)?.options).toEqual({
        q: "deploy",
        tab: "messages",
        authorUserId: otherAlex.userId,
        sort: "newest",
      }),
    );
    // Words typed after keep the person picked.
    await user.type(searchBoxOf(results), " rollback{Enter}");
    await waitFor(() =>
      expect(zeke.searchCalls.at(-1)?.options).toEqual({
        q: "deploy rollback",
        tab: "messages",
        authorUserId: otherAlex.userId,
        sort: "newest",
      }),
    );
  });

  it("asks which person a from: two people answer to means, searching only once chosen", async () => {
    const alex = memberOf("u-alex-1", "Alex Rivera", "member");
    const otherAlex = memberOf("u-alex-2", "Alex Rivera", "member");
    const workspace = members.workspace;
    if (workspace === null) throw new Error("No members");
    const zeke = renderEngine({
      members: {
        ...members,
        workspace: { ...workspace, members: [...workspace.members, alex, otherAlex] },
      },
    });
    const user = userEvent.setup();
    const results = await openResults(user, 'from:@"Alex Rivera" deploy');

    expect(
      await within(results).findByRole("heading", { name: "Multiple people match “Alex Rivera”" }),
    ).toBeTruthy();
    expect(zeke.searchCalls).toEqual([]);
    const choices = within(results).getByRole("list", { name: "People who match" });
    expect(
      within(choices)
        .getAllByRole("button")
        .map((button) => button.getAttribute("aria-label")),
    ).toEqual([
      "Search from Alex Rivera, u-alex-1@example.com",
      "Search from Alex Rivera, u-alex-2@example.com",
    ]);
    expect(
      within(results).getByRole("button", { name: "Remove from:@Alex Rivera filter" }),
    ).toBeTruthy();

    await user.click(
      within(choices).getByRole("button", {
        name: "Search from Alex Rivera, u-alex-2@example.com",
      }),
    );
    await waitFor(() =>
      expect(zeke.searchCalls.at(-1)?.options).toEqual({
        q: "deploy",
        tab: "messages",
        authorUserId: otherAlex.userId,
        sort: "newest",
      }),
    );
    expect(zeke.searchCalls).toHaveLength(1);
  });

  it("removes a token with its ×, and the last one with Backspace at the start", async () => {
    const zeke = renderEngine();
    const user = userEvent.setup();
    const results = await openResults(user, "deploy has:file has:link");

    await user.click(within(results).getByRole("button", { name: "Remove has:link" }));
    expect(tokensOf(results)).toEqual(["has:file"]);
    await waitFor(() =>
      expect(zeke.searchCalls.at(-1)?.options).toEqual({
        q: "deploy",
        tab: "messages",
        hasFile: true,
        sort: "newest",
      }),
    );

    const box = searchBoxOf(results);
    box.setSelectionRange(0, 0);
    box.focus();
    await user.keyboard("{Backspace}");
    expect(tokensOf(results)).toEqual([]);
  });

  it("adds filters from the quick filters", async () => {
    const zeke = renderEngine();
    const user = userEvent.setup();
    const results = await openResults(user, "deploy");
    const quick = within(results).getByRole("group", { name: "Add a filter" });

    await user.click(within(quick).getByRole("button", { name: "Add in: filter" }));
    await user.click(await screen.findByRole("menuitem", { name: "design" }));
    await user.click(within(quick).getByRole("button", { name: "Add from: filter" }));
    await user.click(await screen.findByRole("menuitem", { name: "Me" }));
    const link = within(quick).getByRole("button", { name: "has:link" });
    expect(link.getAttribute("aria-pressed")).toBe("false");
    await user.click(link);
    expect(link.getAttribute("aria-pressed")).toBe("true");

    expect(tokensOf(results)).toEqual(["in:#design", "from:@me", "has:link"]);
    await waitFor(() =>
      expect(zeke.searchCalls.at(-1)?.options).toEqual({
        q: "deploy",
        tab: "messages",
        channelId: design.id,
        authorUserId: ada.userId,
        hasLink: true,
        sort: "newest",
      }),
    );
  });

  it("searches again on Enter, and keeps the search among the recent ones", async () => {
    const zeke = renderEngine();
    const user = userEvent.setup();
    const results = await openResults(user, "deploy");
    const box = searchBoxOf(results);

    await user.clear(box);
    await user.type(box, "rollback in:#general{Enter}");
    expect(tokensOf(results)).toEqual(["in:#general"]);
    await waitFor(() =>
      expect(zeke.searchCalls.at(-1)?.options).toEqual({
        q: "rollback",
        tab: "messages",
        channelId: general.id,
        sort: "newest",
      }),
    );
    expect(readQuickSwitcherRecents(adaAccount.id, engineId).searches).toEqual([
      "in:#general rollback",
      "deploy",
    ]);
  });

  it("shows how to search, asking nothing, once nothing is left to search for", async () => {
    const zeke = renderEngine();
    const user = userEvent.setup();
    const results = await openResults(user, "has:file");
    await waitFor(() => expect(zeke.searchCalls).toHaveLength(1));

    await user.click(within(results).getByRole("button", { name: "Remove has:file" }));
    expect(
      await within(results).findByRole("heading", { name: "Search Analytical Engine" }),
    ).toBeTruthy();
    expect(zeke.searchCalls).toHaveLength(1);
  });
});

describe("The tabs", () => {
  it("are Messages, Docs, Files, Channels and People, with Sort and Type where they apply", async () => {
    const zeke = renderEngine();
    const user = userEvent.setup();
    const results = await openResults(user, "deploy");

    const tabs = within(results).getAllByRole("tab");
    expect(tabs.map((tab) => tab.textContent)).toEqual([
      "Messages",
      "Docs",
      "Files",
      "Channels",
      "People",
    ]);
    expect(results.textContent).not.toMatch(/agent/i);
    expect(within(results).getByRole("combobox", { name: "Sort" })).toBeTruthy();
    expect(within(results).queryByRole("combobox", { name: "Type" })).toBeNull();

    await user.click(within(results).getByRole("combobox", { name: "Sort" }));
    await user.click(await screen.findByRole("option", { name: "Relevant" }));
    await waitFor(() => expect(zeke.searchCalls.at(-1)?.options.sort).toBe("relevant"));

    await user.click(within(results).getByRole("tab", { name: "Files" }));
    await user.click(within(results).getByRole("combobox", { name: "Type" }));
    await user.click(await screen.findByRole("option", { name: "PDFs" }));
    await waitFor(() =>
      expect(zeke.searchCalls.at(-1)?.options).toEqual({
        q: "deploy",
        tab: "files",
        fileType: "pdf",
        sort: "relevant",
      }),
    );

    await user.click(within(results).getByRole("tab", { name: "People" }));
    await waitFor(() =>
      expect(zeke.searchCalls.at(-1)?.options).toEqual({ q: "deploy", tab: "people" }),
    );
    expect(within(results).queryByRole("combobox", { name: "Sort" })).toBeNull();
    expect(within(results).queryByRole("combobox", { name: "Type" })).toBeNull();
  });

  it("leaves filters out of the Channels and People tabs", async () => {
    const zeke = renderEngine();
    const user = userEvent.setup();
    const results = await openResults(user, "design has:file");
    await user.click(within(results).getByRole("tab", { name: "Channels" }));
    await waitFor(() =>
      expect(zeke.searchCalls.at(-1)?.options).toEqual({ q: "design", tab: "channels" }),
    );
  });
});

describe("The cards", () => {
  it("marks the matching words of a message, says where and who, and jumps to it", async () => {
    const zeke = renderEngine({
      searchAnswer: (options) =>
        loaded(options, [
          messageHit("m-1", "The deploy went out", { excerptCutBefore: true, replyCount: 2 }),
          messageHit("m-2", "Deploy rolled back", {
            parentMessageId: "m-0",
            ...place(withGrace),
          }),
        ]),
    });
    const user = userEvent.setup();
    const results = await openResults(user, "deploy");
    const list = await resultsList(results);
    const [first, reply] = within(list).getAllByRole("article");
    if (first === undefined || reply === undefined) throw new Error("Two cards");

    expect(Array.from(first.querySelectorAll("mark")).map((mark) => mark.textContent)).toEqual([
      "deploy",
    ]);
    expect(first.textContent).toContain("…The deploy went out");
    expect(first.textContent).toContain("#general");
    expect(first.textContent).toContain("Grace Hopper");
    expect(first.textContent).toContain("2 replies");
    expect(reply.textContent).toContain("Thread reply");
    expect(results.innerHTML).not.toContain("<script");

    await user.click(within(reply).getByRole("button", { name: "Jump to thread" }));
    expect(zeke.openSearchResultCalls).toEqual([
      {
        accountId: adaAccount.id,
        workspaceId: engineId,
        target: { channelId: withGrace.id, parentMessageId: "m-0", messageId: "m-2" },
      },
    ]);
    await waitFor(() => expect(screen.queryByRole("main", { name: "Search results" })).toBeNull());
  });

  it("jumps to a message in the main list with Jump", async () => {
    const zeke = renderEngine({
      searchAnswer: (options) => loaded(options, [messageHit("m-1", "The deploy went out")]),
    });
    const user = userEvent.setup();
    const results = await openResults(user, "deploy");
    const list = await resultsList(results);
    await user.click(within(list).getByRole("button", { name: "Jump" }));
    expect(zeke.openSearchResultCalls.at(-1)?.target).toEqual({
      channelId: general.id,
      parentMessageId: null,
      messageId: "m-1",
    });
  });

  it("shows a file's name, size and place, and jumps to its message", async () => {
    const zeke = renderEngine({
      searchAnswer: (options) => loaded(options, [fileHit("f-1", "deploy-plan.pdf")]),
    });
    const user = userEvent.setup();
    const results = await openResults(user, "deploy");
    await user.click(within(results).getByRole("tab", { name: "Files" }));
    const list = await resultsList(results);
    const card = within(list).getByRole("article");

    expect(card.querySelector("mark")?.textContent).toBe("deploy");
    expect(card.textContent).toContain("deploy-plan.pdf");
    expect(card.textContent).toContain("2.4 MB");
    expect(card.textContent).toContain("#design");
    await user.click(within(card).getByRole("button", { name: "Jump to message" }));
    expect(zeke.openSearchResultCalls.at(-1)?.target).toEqual({
      channelId: design.id,
      parentMessageId: null,
      messageId: "m-of-f-1",
    });
  });

  it("lists channels with their members and Joined, and opens one", async () => {
    const zeke = renderEngine({
      searchAnswer: (options) =>
        loaded(options, [
          {
            _tag: "SearchChannelHit",
            channelId: design.id,
            name: "design",
            visibility: "private",
            isGeneral: false,
            isMember: true,
            memberCount: 3,
            createdAt: "2026-01-01T00:00:00.000Z",
          },
        ]),
    });
    const user = userEvent.setup();
    const results = await openResults(user, "design");
    await user.click(within(results).getByRole("tab", { name: "Channels" }));
    const list = await resultsList(results);
    const row = within(list).getByRole("button");

    expect(row.textContent).toContain("3 members");
    expect(row.textContent).toContain("Joined");
    expect(row.textContent).toContain("private");
    await user.click(row);
    await screen.findByRole("heading", { level: 1, name: "design" });
    expect(screen.queryByRole("main", { name: "Search results" })).toBeNull();
    // The main process shows it, as for any hit.
    expect(zeke.openSearchResultCalls.at(-1)?.target).toEqual({
      channelId: design.id,
      parentMessageId: null,
      messageId: null,
    });
  });

  it("opens a public channel Ada has not joined through the main process, as from Browse", async () => {
    const zeke = renderEngine({
      searchAnswer: (options) =>
        loaded(options, [
          {
            _tag: "SearchChannelHit",
            channelId: lab.id,
            name: "lab",
            visibility: "public",
            isGeneral: false,
            isMember: false,
            memberCount: 5,
            createdAt: "2026-01-01T00:00:00.000Z",
          },
        ]),
      searchResultOpened: (call) => {
        const workspace = channels.workspace;
        if (workspace !== null) {
          zeke.pushChannels({
            ...channels,
            workspace: {
              ...workspace,
              selectedChannelId: call.target.channelId,
              viewedChannel: lab,
            },
          });
        }
        return Promise.resolve();
      },
    });
    const user = userEvent.setup();
    const results = await openResults(user, "lab");
    await user.click(within(results).getByRole("tab", { name: "Channels" }));
    const list = await resultsList(results);
    await user.click(within(list).getByRole("button"));

    await screen.findByRole("heading", { level: 1, name: "lab" });
    expect(zeke.openSearchResultCalls.at(-1)?.target).toEqual({
      channelId: lab.id,
      parentMessageId: null,
      messageId: null,
    });
    // The window itself neither browses nor views: the main process did both.
    expect(
      zeke.channelCalls.filter(
        (call) => call.name === "viewChannel" || call.name === "browseChannels",
      ),
    ).toEqual([]);
  });

  it("lists people with their role, marks Ada as you, and opens the DM with Grace", async () => {
    renderEngine({
      searchAnswer: (options) =>
        loaded(options, [
          {
            _tag: "SearchPersonHit",
            userId: ada.userId,
            name: ada.name,
            image: null,
            role: "owner",
            isSelf: true,
          },
          {
            _tag: "SearchPersonHit",
            userId: grace.userId,
            name: grace.name,
            image: null,
            role: "member",
            isSelf: false,
          },
        ]),
    });
    const user = userEvent.setup();
    const results = await openResults(user, "a");
    await user.click(within(results).getByRole("tab", { name: "People" }));
    const list = await resultsList(results);
    const [you, other] = within(list).getAllByRole("button");
    if (you === undefined || other === undefined) throw new Error("Two people");

    expect(you.textContent).toContain("(you)");
    expect(you.textContent).toContain("Owner");
    expect(other.textContent).not.toContain("(you)");
    await user.click(other);
    await screen.findByRole("heading", { level: 1, name: "Grace Hopper" });
  });
});

describe("Paging and recovery", () => {
  it("loads more after the last hit, with the server's cursor", async () => {
    const cursor = { key: "2026-11-25T10:00:00.000000Z", id: "m-1", rank: null };
    const zeke = renderEngine({
      searchAnswer: (options) =>
        options.cursor === undefined
          ? loaded(options, [messageHit("m-1", "First deploy")], cursor)
          : loaded(options, [messageHit("m-2", "Second deploy")]),
    });
    const user = userEvent.setup();
    const results = await openResults(user, "deploy");
    const list = await resultsList(results);
    expect(within(list).getAllByRole("article")).toHaveLength(1);

    await user.click(within(results).getByRole("button", { name: "Load more" }));
    await waitFor(() => expect(within(list).getAllByRole("article")).toHaveLength(2));
    expect(zeke.searchCalls.at(-1)?.options.cursor).toEqual(cursor);
    expect(within(results).queryByRole("button", { name: "Load more" })).toBeNull();
  });

  it("keeps the hits already loaded when Load more fails, and says so calmly", async () => {
    const cursor = { key: "2026-11-25T10:00:00.000000Z", id: "m-1", rank: null };
    renderEngine({
      searchAnswer: (options) =>
        options.cursor === undefined
          ? loaded(options, [messageHit("m-1", "First deploy")], cursor)
          : { status: "error", message: "Zeke could not reach the server." },
    });
    const user = userEvent.setup();
    const results = await openResults(user, "deploy");
    const list = await resultsList(results);

    await user.click(within(results).getByRole("button", { name: "Load more" }));
    expect((await within(results).findByRole("alert")).textContent).toBe(
      "Zeke could not reach the server.",
    );
    expect(within(list).getAllByRole("article")).toHaveLength(1);
    expect(within(list).getByRole("article").textContent).toContain("First deploy");
    expect(within(results).getByRole("button", { name: "Load more" })).toBeTruthy();
  });

  it("drops an older search's answer that arrives after a newer one", async () => {
    const first = Promise.withResolvers<SearchAnswer>();
    renderEngine({
      searchAnswer: (options) =>
        options.q === "deploy"
          ? first.promise
          : loaded(options, [messageHit("m-2", "Rollback done")]),
    });
    const user = userEvent.setup();
    const results = await openResults(user, "deploy");
    const box = searchBoxOf(results);
    await user.clear(box);
    await user.type(box, "rollback{Enter}");
    const list = await resultsList(results);
    expect(within(list).getByRole("article").textContent).toContain("Rollback done");

    await act(async () =>
      first.resolve(loaded({ q: "deploy" }, [messageHit("m-1", "The deploy went out")])),
    );
    expect(within(list).getAllByRole("article")).toHaveLength(1);
    expect(within(list).getByRole("article").textContent).toContain("Rollback done");
  });

  it("offers ways out of no results: remove a filter, reset the type, or search messages", async () => {
    const zeke = renderEngine();
    const user = userEvent.setup();
    const results = await openResults(user, "deploy has:file");
    await user.click(within(results).getByRole("tab", { name: "Files" }));
    await user.click(within(results).getByRole("combobox", { name: "Type" }));
    await user.click(await screen.findByRole("option", { name: "Images" }));

    expect(
      await within(results).findByRole("heading", { name: "No results for “deploy”" }),
    ).toBeTruthy();
    const ways = ["Remove has:file filter", "Reset file type", "Search messages instead"];
    for (const way of ways) {
      expect(within(results).getByRole("button", { name: way })).toBeTruthy();
    }
    await user.click(within(results).getByRole("button", { name: "Reset file type" }));
    await waitFor(() => expect(zeke.searchCalls.at(-1)?.options.fileType).toBeUndefined());
    await user.click(
      await within(results).findByRole("button", { name: "Search messages instead" }),
    );
    expect(
      within(results).getByRole("tab", { name: "Messages" }).getAttribute("aria-selected"),
    ).toBe("true");
  });

  it("says when a search did not finish, and Try again asks again", async () => {
    let fail = true;
    const zeke = renderEngine({
      searchAnswer: (options) =>
        fail
          ? { status: "error", message: "Zeke could not reach the server." }
          : loaded(options, [messageHit("m-1", "The deploy went out")]),
    });
    const user = userEvent.setup();
    const results = await openResults(user, "deploy");

    expect(
      await within(results).findByRole("heading", { name: "Search did not finish" }),
    ).toBeTruthy();
    expect(within(results).getByRole("alert").textContent).toBe("Zeke could not reach the server.");
    fail = false;
    await user.click(within(results).getByRole("button", { name: "Try again" }));
    await resultsList(results);
    expect(zeke.searchCalls).toHaveLength(2);
  });
});

describe("Leaving the results", () => {
  it("closes with Close search, and leaves for a channel picked in the sidebar", async () => {
    renderEngine();
    const user = userEvent.setup();
    let results = await openResults(user, "deploy");
    await user.click(within(results).getByRole("button", { name: "Close search" }));
    await screen.findByRole("heading", { level: 1, name: "general" });
    expect(screen.queryByRole("main", { name: "Search results" })).toBeNull();

    results = await openResults(user, "deploy");
    expect(results).toBeTruthy();
    await user.click(screen.getByRole("button", { name: /^design/ }));
    await screen.findByRole("heading", { level: 1, name: "design" });
    expect(screen.queryByRole("main", { name: "Search results" })).toBeNull();
  });

  it("stay as they are under Settings, which Back only closes", async () => {
    renderEngine({
      searchAnswer: (options) =>
        loaded(options, [messageHit("m-1", "Mockups for the deploy", place(design))]),
    });
    const user = userEvent.setup();
    const results = await openResults(user, "deploy");
    await openMembers(user);
    const back = screen.getByRole("button", { name: "Go back" });
    await user.click(back);
    expect(screen.queryByRole("main", { name: "Members" })).toBeNull();
    expect(screen.getByRole("main", { name: "Search results" })).toBe(results);
    await user.click(back);
    await screen.findByRole("heading", { level: 1, name: "general" });
  });

  it("closes with Escape from anywhere on the page, the focus landing on the channel", async () => {
    const zeke = renderEngine();
    const user = userEvent.setup();
    const results = await openResults(user, "deploy");
    expect(zeke.stopOpeningSearch.calls).toBe(1);
    within(results).getByRole("tab", { name: "Files" }).focus();
    await user.keyboard("{Escape}");

    const heading = await screen.findByRole("heading", { level: 1, name: "general" });
    expect(screen.queryByRole("main", { name: "Search results" })).toBeNull();
    expect(document.activeElement).toBe(heading);
  });

  it("stops a Jump still paging back once Ada moves on to Members or the Inbox", async () => {
    const zeke = renderEngine({
      searchAnswer: (options) =>
        loaded(options, [messageHit("m-1", "Mockups for the deploy", place(design))]),
    });
    const user = userEvent.setup();
    let results = await openResults(user, "deploy");
    // Opening the results stops any hit opened before.
    expect(zeke.stopOpeningSearch.calls).toBe(1);
    await user.click(within(await resultsList(results)).getByRole("button", { name: "Jump" }));
    await screen.findByRole("heading", { level: 1, name: "design" });
    expect(zeke.openSearchResultCalls).toHaveLength(1);
    // The Jump itself stops nothing of its own.
    expect(zeke.stopOpeningSearch.calls).toBe(1);

    // Its page back is still out in the main process: Invite stops it.
    const sidebar = screen.getByRole("complementary", { name: "Workspace" });
    await user.click(
      within(screen.getByRole("navigation", { name: "Places" })).getByRole("button", {
        name: "Invite",
      }),
    );
    expect(await screen.findByRole("heading", { level: 1, name: "Invite people" })).toBeTruthy();
    expect(zeke.stopOpeningSearch.calls).toBe(2);
    // Once stopped, a further move asks nothing more.
    await user.click(within(sidebar).getByRole("button", { name: /^general/ }));
    expect(zeke.stopOpeningSearch.calls).toBe(2);

    // Another Jump, then the Inbox.
    results = await openResults(user, "deploy");
    expect(zeke.stopOpeningSearch.calls).toBe(3);
    await user.click(within(await resultsList(results)).getByRole("button", { name: "Jump" }));
    await screen.findByRole("heading", { level: 1, name: "design" });
    const places = await screen.findByRole("navigation", { name: "Places" });
    await user.click(within(places).getByRole("button", { name: /^Inbox/ }));
    await screen.findByRole("navigation", { name: "Inbox" });
    expect(zeke.stopOpeningSearch.calls).toBe(4);
  });

  it("lets a channel picked in the sidebar win over a Jump still opening", async () => {
    const random = channel("c-random", "random");
    const withRandom = showing(
      {
        ...channels,
        workspace:
          channels.workspace === null
            ? null
            : { ...channels.workspace, channels: [general, design, random, withGrace] },
      },
      general.id,
    );
    const opening = Promise.withResolvers<void>();
    const zeke = renderEngine({
      channels: withRandom,
      searchAnswer: (options) =>
        loaded(options, [messageHit("m-1", "Mockups for the deploy", place(design))]),
      searchResultOpened: () => opening.promise,
    });
    const user = userEvent.setup();
    const results = await openResults(user, "deploy");
    const list = await resultsList(results);
    await user.click(within(list).getByRole("button", { name: "Jump" }));
    await waitFor(() => expect(screen.queryByRole("main", { name: "Search results" })).toBeNull());

    await user.click(screen.getByRole("button", { name: /^random/ }));
    // Only now does the main process show the hit's channel, and answer.
    act(() => zeke.pushChannels(showing(withRandom, design.id)));
    await act(async () => opening.resolve());

    const selected = () =>
      zeke.channelCalls
        .filter((call) => call.name === "selectChannel")
        .map((call) => call.arguments.at(-1));
    await waitFor(() => expect(selected()).toEqual([random.id, random.id]));
    // The main process tells every window once it selected it again.
    act(() => zeke.pushChannels(showing(withRandom, random.id)));
    await screen.findByRole("heading", { level: 1, name: "random" });
  });

  it("lets a channel picked in the sidebar win over a conversation still starting from People", async () => {
    const linus = { userId: "u-linus", name: "Linus Torvalds" };
    const withLinus: ChannelEncoded = {
      ...withGrace,
      id: "d-linus",
      conversation: {
        people: [
          { userId: ada.userId, name: ada.name, isYou: true, isInWorkspace: true },
          { userId: linus.userId, name: linus.name, isYou: false, isInWorkspace: true },
        ],
        isNotes: false,
        lastEntryAt: null,
      },
    };
    const workspace = channels.workspace;
    if (workspace === null || workspace.candidates === null) throw new Error("No channels");
    const candidates = {
      ...workspace.candidates,
      people: [
        ...workspace.candidates.people,
        {
          userId: linus.userId,
          name: linus.name,
          email: "linus@example.com",
          role: "member" as const,
        },
      ],
    };
    const shown: ChannelsViewEncoded = { ...channels, workspace: { ...workspace, candidates } };
    const zeke = renderEngine({
      channels: shown,
      searchAnswer: (options) =>
        loaded(options, [
          {
            _tag: "SearchPersonHit",
            userId: linus.userId,
            name: linus.name,
            image: null,
            role: "member",
            isSelf: false,
          },
        ]),
    });
    const starting = Promise.withResolvers<ChannelsViewEncoded>();
    const start = vi.spyOn(window.zeke, "startConversation").mockReturnValue(starting.promise);
    const user = userEvent.setup();
    const results = await openResults(user, "linus");
    await user.click(within(results).getByRole("tab", { name: "People" }));
    const list = await resultsList(results);
    const row = within(list).getByRole("button");
    await user.click(row);
    await user.click(row);

    expect(start).toHaveBeenCalledTimes(1);
    expect(row.getAttribute("aria-busy")).toBe("true");
    expect(row.getAttribute("aria-disabled")).toBe("true");

    await user.click(screen.getByRole("button", { name: /^design/ }));
    await screen.findByRole("heading", { level: 1, name: "design" });
    // Only now does the conversation start, and the main process select it.
    const startedWorkspace = {
      ...workspace,
      candidates,
      channels: [...workspace.channels, withLinus],
    };
    const started = {
      ...shown,
      workspace: { ...startedWorkspace, selectedChannelId: withLinus.id },
    };
    act(() => zeke.pushChannels(started));
    await act(async () => starting.resolve(started));

    await waitFor(() =>
      expect(
        zeke.channelCalls
          .filter((call) => call.name === "selectChannel")
          .map((call) => call.arguments.at(-1)),
      ).toEqual([design.id, design.id]),
    );
    act(() =>
      zeke.pushChannels({
        ...shown,
        workspace: { ...startedWorkspace, selectedChannelId: design.id },
      }),
    );
    await screen.findByRole("heading", { level: 1, name: "design" });
    expect(screen.queryByRole("heading", { level: 1, name: linus.name })).toBeNull();
  });
});
