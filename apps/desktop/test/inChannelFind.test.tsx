// @vitest-environment jsdom
import { act, cleanup, render, screen, waitFor, within } from "@testing-library/react";
import { userEvent } from "@testing-library/user-event";
import type { ChannelsViewEncoded, MessagesViewEncoded, WorkspacesViewEncoded } from "@zeke/shared";
import { afterEach, describe, expect, it, vi } from "vitest";
import { App } from "../src/renderer/App.tsx";
import { readQuickSwitcherRecents } from "../src/renderer/lib/quickSwitcherRecents.ts";
import type { SearchAnswer, SearchHitEncoded } from "../src/searchIpc.ts";
import {
  adaAccount,
  emptyChannels,
  emptyMessages,
  emptyView,
  emptyWorkspaces,
  installDialogShims,
  stubZeke,
} from "./fakeZeke.tsx";

/*
 * Search inside the channel (⌘F, Ctrl+F here, or the header's Search): the
 * drawer in the right pane, scoped to the channel, its filters asking the
 * server (From, Has file, Has link, Pinned), the results, a result
 * bringing its message into view and marking it, ↑ ↓ and Enter, "Jump to
 * latest", Escape giving the focus back, the handoff to the workspace's
 * search, and the drawer belonging to the channel it opened in.
 */

installDialogShims();

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  localStorage.clear();
});

const engineId = "w-engine";
const grace = { userId: "u-grace", name: "Grace Hopper" };

type WorkspaceChannels = NonNullable<ChannelsViewEncoded["workspace"]>;
type ChannelEncoded = WorkspaceChannels["channels"][number];
type ChannelMessages = NonNullable<MessagesViewEncoded["channel"]>;
type MessageEncoded = ChannelMessages["messages"][number];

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

const channel = (id: string, name: string): ChannelEncoded => ({
  id,
  name,
  visibility: "public",
  isGeneral: name === "general",
  isInChannel: true,
  isCreator: false,
  memberCount: 3,
  conversation: null,
});

const general = channel("c-general", "general");
const design = channel("c-design", "design");

const channels: ChannelsViewEncoded = {
  ...emptyChannels,
  workspace: {
    accountId: adaAccount.id,
    workspaceId: engineId,
    status: "loaded",
    channels: [general, design],
    selectedChannelId: general.id,
    viewedChannel: null,
    people: null,
    browse: null,
    candidates: null,
  },
};

const message = (sequence: number, text: string, extra: Partial<MessageEncoded> = {}) => ({
  id: `m-${sequence}`,
  sequence,
  position: sequence,
  author: grace,
  isOwn: false,
  text,
  sentAt: new Date(Date.UTC(2026, 10, 25, 10, sequence)).toISOString(),
  event: null,
  thread: null,
  reply: null,
  mentions: null,
  mentionsReader: false,
  editedAt: null,
  change: 0,
  canEdit: false,
  deleted: false,
  reactions: [],
  ...extra,
});

const generalMessages = [
  message(1, "Deploy is scheduled for Friday"),
  message(2, "Lunch?"),
  message(3, "The deploy went out"),
  message(4, "", { deleted: true }),
  message(5, "Rolling back the DEPLOY now"),
];

const messagesView = (channelId: string): MessagesViewEncoded => ({
  ...emptyMessages,
  channel: {
    accountId: adaAccount.id,
    workspaceId: engineId,
    channelId,
    status: "loaded",
    messages: channelId === general.id ? generalMessages : [message(9, "Mockups for the deploy")],
    hasOlder: false,
    olderStatus: "idle",
    unsent: [],
    unsentReplies: [],
    thread: null,
    sendQueueStatus: "idle",
    queueFull: null,
    savedOnComputer: true,
    edits: [],
    deletes: [],
    editAvailability: "available",
    moderates: false,
    reactionFailures: [],
  },
});

type MessageHitEncoded = Extract<SearchHitEncoded, { _tag: "SearchMessageHit" }>;

const hit = (sequence: number, excerpt: string, extra: Partial<MessageHitEncoded> = {}) =>
  ({
    _tag: "SearchMessageHit",
    messageId: `m-${sequence}`,
    sequence,
    parentMessageId: null,
    channelId: general.id,
    channelKind: "channel",
    channelName: "general",
    channelVisibility: "public",
    people: [],
    slackPeople: [],
    author: { _tag: "Person", userId: grace.userId, name: grace.name, image: null },
    slackAuthor: null,
    excerpt,
    excerptCutBefore: false,
    excerptCut: false,
    createdAt: new Date(Date.UTC(2026, 10, 25, 10, sequence)).toISOString(),
    replyCount: 0,
    fileCount: 0,
    hasLink: false,
    ...extra,
  }) satisfies MessageHitEncoded;

const deployHits = [
  hit(5, "Rolling back the DEPLOY now", { isPinned: true }),
  hit(3, "The deploy went out", { replyCount: 2 }),
  hit(1, "Deploy is scheduled for Friday", { fileCount: 1 }),
];

const members = {
  _tag: "MembersView",
  workspace: {
    accountId: adaAccount.id,
    workspaceId: engineId,
    status: "loaded",
    members: [
      {
        userId: grace.userId,
        name: grace.name,
        email: "grace@test.invalid",
        image: null,
        role: "member",
        accessEndsAt: null,
        joinedAt: "2026-11-01T12:00:00.000Z",
        accessEnded: false,
        isYou: false,
      },
    ],
    invites: [],
    createdInvite: null,
  },
  notice: null,
} as const;

function renderGeneral(
  searchAnswer?: (options: Parameters<typeof window.zeke.searchWorkspace>[2]) => SearchAnswer,
) {
  const zeke = stubZeke({
    view: { ...emptyView, accounts: [adaAccount] },
    workspaces,
    channels,
    members,
    messages: messagesView(general.id),
    selectsListedChannels: true,
    searchAnswer:
      searchAnswer ??
      ((options): SearchAnswer => ({
        status: "loaded",
        results: {
          _tag: "SearchResults",
          tab: "messages",
          hits: options.pinned === true ? deployHits.filter((each) => each.isPinned) : deployHits,
          nextCursor: null,
        },
      })),
  });
  render(<App />);
  return zeke;
}

const drawer = () => document.querySelector<HTMLElement>("[data-channel-search]");
const searchBox = () =>
  screen.getByRole<HTMLInputElement>("searchbox", { name: "Search in #general" });
const composer = () =>
  screen.getByRole<HTMLTextAreaElement>("textbox", { name: "Message #general" });
const results = () => screen.findByRole("list", { name: "Results" });

async function openSearch(user: ReturnType<typeof userEvent.setup>) {
  await screen.findByRole("region", { name: "Messages in #general" });
  composer().focus();
  await user.keyboard("{Control>}f{/Control}");
  return waitFor(() => {
    const shown = drawer();
    if (shown === null) throw new Error("No Search drawer yet");
    return shown;
  });
}

describe("Search in the channel", () => {
  it("opens in the right pane with Ctrl+F, scoped to the channel, its box focused", async () => {
    renderGeneral();
    const user = userEvent.setup();
    const shown = await openSearch(user);
    expect(within(shown).getByRole("heading", { name: "Search" })).toBeTruthy();
    expect(shown.querySelector("[data-find-scope]")?.textContent).toBe("in:#general");
    expect(document.activeElement).toBe(searchBox());
    expect(within(shown).getByText(/Search every message here/)).toBeTruthy();
    // The header's Search shows it open.
    const button = screen.getByRole("button", { name: "Search in #general" });
    expect(button.getAttribute("aria-expanded")).toBe("true");
  });

  it("searches the channel's whole history, and its filters ask the server", async () => {
    const zeke = renderGeneral();
    const user = userEvent.setup();
    await openSearch(user);
    await user.type(searchBox(), "deploy");
    const list = await results();
    expect(within(list).getAllByRole("listitem")).toHaveLength(3);
    expect(screen.getByText("3 results")).toBeTruthy();
    const asked = zeke.searchCalls.at(-1);
    expect(asked?.options).toMatchObject({ q: "deploy", channelId: general.id, tab: "messages" });
    // Chips: in a thread, pinned, a file; the words found in clay.
    expect(within(list).getByText("In a thread · 2 replies")).toBeTruthy();
    expect(within(list).getByText("Pinned")).toBeTruthy();
    expect(within(list).getByText("1 file")).toBeTruthy();

    await user.click(screen.getByRole("button", { name: "Pinned" }));
    await waitFor(() => expect(zeke.searchCalls.at(-1)?.options.pinned).toBe(true));
    await waitFor(async () =>
      expect(within(await results()).getAllByRole("listitem")).toHaveLength(1),
    );
    await user.click(screen.getByRole("button", { name: "Has file" }));
    await waitFor(() => expect(zeke.searchCalls.at(-1)?.options.hasFile).toBe(true));
    await user.click(screen.getByRole("button", { name: "Has link" }));
    await waitFor(() => expect(zeke.searchCalls.at(-1)?.options.hasLink).toBe(true));

    await user.click(screen.getByRole("button", { name: /From/ }));
    await user.click(await screen.findByRole("menuitem", { name: grace.name }));
    await waitFor(() => expect(zeke.searchCalls.at(-1)?.options.authorUserId).toBe(grace.userId));
    expect(drawer()?.querySelector("[data-from-chip]")?.textContent).toContain(
      `from:@${grace.name}`,
    );
  });

  it("brings a result's message into view, marked, with Jump to latest; ↑ ↓ and Enter step", async () => {
    const zeke = renderGeneral();
    const user = userEvent.setup();
    await openSearch(user);
    await user.type(searchBox(), "deploy");
    const list = await results();
    const second = within(list).getAllByRole("button")[1];
    if (second === undefined) throw new Error("No second result");
    await user.click(second);
    await waitFor(() => expect(zeke.openSearchResultCalls.length).toBe(1));
    expect(zeke.openSearchResultCalls[0]?.target).toEqual({
      channelId: general.id,
      parentMessageId: null,
      messageId: "m-3",
    });
    await waitFor(() =>
      expect(
        document.querySelector<HTMLElement>('[data-message-id="m-3"]')?.dataset["findMatch"],
      ).toBe("active"),
    );
    expect(within(list).getAllByRole("button")[1]?.getAttribute("aria-current")).toBe("true");
    const jump = await screen.findByRole("button", { name: /Jump to latest/ });
    await user.click(jump);
    await waitFor(() =>
      expect(screen.queryByRole("button", { name: /Jump to latest/ })).toBeNull(),
    );

    searchBox().focus();
    // From the result shown (the second), one step down is the third.
    await user.keyboard("{ArrowDown}{Enter}");
    await waitFor(() => expect(zeke.openSearchResultCalls.length).toBe(2));
    expect(zeke.openSearchResultCalls[1]?.target.messageId).toBe("m-1");
  });

  it("hands the words to the workspace's search, in this channel", async () => {
    renderGeneral();
    const user = userEvent.setup();
    await openSearch(user);
    await user.type(searchBox(), "deploy");
    await user.click(screen.getByRole("button", { name: /Search all workspace/ }));
    await waitFor(() => expect(drawer()).toBeNull());
    expect(readQuickSwitcherRecents(adaAccount.id, engineId).searches).toEqual([
      "in:#general deploy",
    ]);
  });

  it("closes with Escape, giving the focus back, and belongs to the channel it opened in", async () => {
    const zeke = renderGeneral();
    const user = userEvent.setup();
    await openSearch(user);
    await user.type(searchBox(), "deploy");
    // The box first, then the drawer.
    await user.keyboard("{Escape}");
    expect(searchBox().value).toBe("");
    await user.keyboard("{Escape}");
    await waitFor(() => expect(drawer()).toBeNull());
    expect(document.activeElement).toBe(composer());

    await openSearch(user);
    act(() => {
      zeke.pushChannels({
        ...channels,
        workspace:
          channels.workspace === null
            ? null
            : { ...channels.workspace, selectedChannelId: design.id },
      });
      zeke.pushMessages(messagesView(design.id));
    });
    await waitFor(() => expect(drawer()).toBeNull());
  });

  it("loads older search matches via Show more using nextCursor", async () => {
    const olderHit = hit(10, "Older deploy note");
    const page2Cursor = { key: "2026-11-25T10:00:00.000Z", id: "m-1", rank: null } as const;
    const zeke = renderGeneral((options): SearchAnswer => {
      if (options.cursor?.id === page2Cursor.id) {
        return {
          status: "loaded",
          results: {
            _tag: "SearchResults",
            tab: "messages",
            hits: [olderHit],
            nextCursor: null,
          },
        };
      }
      return {
        status: "loaded",
        results: {
          _tag: "SearchResults",
          tab: "messages",
          hits: deployHits,
          nextCursor: page2Cursor,
        },
      };
    });
    const user = userEvent.setup();
    await openSearch(user);
    await user.type(searchBox(), "deploy");
    const list = await results();
    expect(within(list).getAllByRole("listitem")).toHaveLength(3);
    const showMore = await screen.findByRole("button", { name: "Show more" });
    await user.click(showMore);
    await waitFor(() => expect(within(list).getAllByRole("listitem")).toHaveLength(4));
    expect(zeke.searchCalls.at(-1)?.options.cursor).toEqual(page2Cursor);
    expect(screen.queryByRole("button", { name: "Show more" })).toBeNull();
  });
});
