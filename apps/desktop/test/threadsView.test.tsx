// @vitest-environment jsdom
import { act, cleanup, render, screen, waitFor, within } from "@testing-library/react";
import { userEvent } from "@testing-library/user-event";
import type {
  ChannelsViewEncoded,
  FollowedThreadsViewEncoded,
  MessagesViewEncoded,
} from "@zeke/shared";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { App } from "../src/renderer/App.tsx";
import { loadEmojiNames } from "../src/renderer/lib/emojiNames.ts";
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
 * Home's Threads view in the window: the Chats | Threads switch and its
 * dot, the followed threads' list inside Home's sidebar with its Unreads
 * switch and empty states, a thread picked into the pane with Follow and
 * the NEW line, and "View in", which goes back to Chats. The fake main
 * process (`fakeZeke.tsx`, `fakeThreads.ts`) records the calls; a test
 * pushes what the real one would answer.
 */

installDialogShims();

beforeAll(async () => {
  await loadEmojiNames();
});

vi.stubEnv("TZ", "UTC");
const now = new Date("2026-11-25T12:00:00.000Z");

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(now);
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const engineId = "w-engine";
const at = [adaAccount.id, engineId];
const grace = { userId: "u-grace", name: "Grace Hopper" };

type WorkspaceChannels = NonNullable<ChannelsViewEncoded["workspace"]>;
type ChannelEncoded = WorkspaceChannels["channels"][number];
type ChannelMessages = NonNullable<MessagesViewEncoded["channel"]>;
type MessageEncoded = ChannelMessages["messages"][number];
type OpenThread = NonNullable<ChannelMessages["thread"]>;
type ThreadItem = NonNullable<FollowedThreadsViewEncoded["workspace"]>["items"][number];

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
  memberCount: 2,
  conversation: null,
  ...extra,
});

const general = channel("c-general", "general");
const plans = channel("c-plans", "plans", { visibility: "private" });

const channelsView = (selected: ChannelEncoded = general): ChannelsViewEncoded => ({
  ...emptyChannels,
  workspace: {
    accountId: adaAccount.id,
    workspaceId: engineId,
    status: "loaded",
    channels: [general, plans],
    selectedChannelId: selected.id,
    viewedChannel: null,
    people: null,
    browse: null,
    candidates: null,
  },
});

const message = (
  sequence: number,
  text: string,
  author = grace,
  extra: Partial<MessageEncoded> = {},
): MessageEncoded => ({
  id: `m-${sequence}`,
  sequence,
  position: sequence,
  author,
  isOwn: author.userId === adaAccount.id,
  text,
  sentAt: new Date(now.getTime() - 3_600_000 + sequence * 60_000).toISOString(),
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

const shipIt = message(1, "Shall we ship it?", grace, {
  thread: {
    replyCount: 2,
    lastReplyAt: "2026-11-25T11:12:00.000Z",
    lastReplySequence: 12,
    recentRepliers: [grace],
    following: true,
    lastSeenSequence: 11,
    hasNew: true,
  },
});

const replyTo = (sequence: number, text: string): MessageEncoded =>
  message(sequence, text, grace, {
    reply: {
      parentMessageId: shipIt.id,
      parentSequence: 1,
      parentExcerpt: shipIt.text,
      parentExcerptCut: false,
      alsoInChannel: false,
    },
  });

const messagesView = (thread: OpenThread | null, forChannel = general): MessagesViewEncoded => ({
  ...emptyMessages,
  channel: {
    accountId: adaAccount.id,
    workspaceId: engineId,
    channelId: forChannel.id,
    status: "loaded",
    messages: [shipIt],
    hasOlder: false,
    olderStatus: "idle",
    unsent: [],
    unsentReplies: [],
    thread,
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

const shipItThread = (extra: Partial<OpenThread> = {}): OpenThread => ({
  parentMessageId: shipIt.id,
  parent: shipIt,
  replies: [replyTo(11, "Seen this one"), replyTo(12, "Not this one")],
  status: "loaded",
  hasOlder: false,
  olderStatus: "idle",
  unsent: [],
  newAfterSequence: 11,
  following: true,
  ...extra,
});

const item = (
  parentMessageId: string,
  where: ChannelEncoded,
  extra: Partial<ThreadItem> = {},
): ThreadItem => ({
  channelId: where.id,
  channelKind: "channel",
  channelName: where.name,
  channelVisibility: where.visibility,
  people: [],
  slackPeople: [],
  parentMessageId,
  parentSequence: 1,
  parentAuthor: { _tag: "Person", ...grace, image: null },
  parentSlackAuthor: null,
  parentExcerpt: "Shall we ship it?",
  parentExcerptCut: false,
  parentCreatedAt: "2026-11-25T11:00:00.000Z",
  parentFileCount: 0,
  replyCount: 2,
  lastReplyAt: "2026-11-25T11:12:00.000Z",
  lastReplySequence: 12,
  lastSeenSequence: 11,
  following: true,
  hasNew: false,
  recentRepliers: [grace],
  latestReply: {
    messageId: "m-12",
    sequence: 12,
    author: { _tag: "Person", ...grace, image: null },
    slackAuthor: null,
    excerpt: "Not this one",
    excerptCut: false,
    createdAt: "2026-11-25T11:12:00.000Z",
    fileCount: 0,
  },
  ...extra,
});

const threadsView = (
  items: ReadonlyArray<ThreadItem>,
  extra: Partial<NonNullable<FollowedThreadsViewEncoded["workspace"]>> = {},
): FollowedThreadsViewEncoded => ({
  _tag: "FollowedThreadsView",
  workspace: {
    accountId: adaAccount.id,
    workspaceId: engineId,
    items: [...items],
    hasMore: false,
    hasUnread: items.some((each) => each.hasNew),
    unreadsOnly: false,
    status: "loaded",
    loadingMore: false,
    error: null,
    ...extra,
  },
});

const shipItItem = item(shipIt.id, general, { hasNew: true });
const plansItem = item("m-40", plans, {
  parentExcerpt: "",
  parentFileCount: 2,
  lastReplyAt: "2026-11-25T10:00:00.000Z",
  latestReply: null,
  replyCount: 1,
});

function renderApp(options: Partial<Parameters<typeof stubZeke>[0]> = {}) {
  const zeke = stubZeke({
    view: { ...emptyView, accounts: [adaAccount] },
    workspaces: {
      ...emptyWorkspaces,
      accounts: [
        {
          accountId: adaAccount.id,
          status: "loaded",
          workspaces: [{ id: engineId, name: "Analytical Engine", role: "member" }],
        },
      ],
      selected: { accountId: adaAccount.id, workspaceId: engineId },
    },
    channels: channelsView(),
    messages: messagesView(null),
    followedThreads: threadsView([shipItItem, plansItem]),
    ...options,
  });
  render(<App />);
  return zeke;
}

const homeSwitch = () => screen.findByRole("radiogroup", { name: "Home view" });
const threadsRadio = async () =>
  within(await homeSwitch()).getByRole("radio", { name: /^Threads/ });
const chatsRadio = async () => within(await homeSwitch()).getByRole("radio", { name: "Chats" });
const threadsList = () => screen.findByRole("navigation", { name: "Threads" });
const callsNamed = (zeke: ReturnType<typeof stubZeke>, name: string) =>
  zeke.threadCalls.filter((call) => call.name === name).map((call) => call.args);

async function openThreads(user: ReturnType<typeof userEvent.setup>) {
  await user.click(await threadsRadio());
  return threadsList();
}

describe("Home's Chats | Threads switch", () => {
  it("shows a clay dot on Threads only while a followed thread has news", async () => {
    const zeke = renderApp();
    const threads = within(await homeSwitch()).getByRole("radio", {
      name: "Threads, unread replies",
    });
    expect(threads.querySelector("[data-threads-dot]")).not.toBeNull();

    act(() => zeke.pushFollowedThreads(threadsView([plansItem])));
    await waitFor(() => expect(threads.querySelector("[data-threads-dot]")).toBeNull());
    expect(within(await homeSwitch()).getByRole("radio", { name: "Threads" })).toBe(threads);
  });

  it("keeps the same sidebar column, workspace header, and Home controls across Chats and Threads", async () => {
    const user = userEvent.setup();
    renderApp();
    expect(screen.queryByRole("navigation", { name: "Threads" })).toBeNull();
    const sidebar = await screen.findByRole("complementary", { name: "Workspace" });
    const column = sidebar.parentElement;
    const widthBefore = column?.style.width;
    const classBefore = column?.className;
    expect(within(sidebar).getByRole("heading", { name: "Analytical Engine" })).toBeTruthy();
    expect(within(sidebar).getByRole("button", { name: "View options" })).toBeTruthy();
    expect(within(sidebar).getByRole("button", { name: "New message" })).toBeTruthy();

    const list = await openThreads(user);
    expect(column?.className).toBe(classBefore);
    expect(column?.style.width).toBe(widthBefore);
    expect(column?.classList.contains("w-80")).toBe(false);
    expect(within(sidebar).getByRole("heading", { name: "Analytical Engine" })).toBeTruthy();
    expect(within(sidebar).queryByRole("button", { name: "View options" })).toBeNull();
    expect(within(sidebar).getByRole("button", { name: "New message" })).toBeTruthy();
    expect(within(list).getAllByRole("listitem")).toHaveLength(2);
    expect(screen.getByRole("main", { name: "Thread" })?.textContent).toContain(
      "Select a thread to read replies",
    );

    await user.click(await chatsRadio());
    expect(screen.queryByRole("navigation", { name: "Threads" })).toBeNull();
    expect(screen.getByRole("navigation", { name: "Workspace pages" })).toBeTruthy();
    expect((await chatsRadio()).getAttribute("aria-checked")).toBe("true");
  });
  it("keeps the focus on the switch as arrow keys move between Chats and Threads", async () => {
    const user = userEvent.setup();
    renderApp();
    const chats = await chatsRadio();
    act(() => chats.focus());
    await user.keyboard("{ArrowRight}");
    await threadsList();
    expect(document.activeElement).toBe(await threadsRadio());
    await user.keyboard("{ArrowLeft}");
    await waitFor(() => expect(screen.queryByRole("navigation", { name: "Threads" })).toBeNull());
    expect(document.activeElement).toBe(await chatsRadio());
  });
});

describe("The Threads list", () => {
  it("shows each thread's unread orb, place, message, latest reply and reply count", async () => {
    const user = userEvent.setup();
    renderApp();
    const list = await openThreads(user);
    const [first, second] = within(list).getAllByRole("listitem");
    expect(first?.textContent).toContain("general");
    expect(first?.querySelector("[data-unread-dot]")).not.toBeNull();
    expect(first?.querySelector("[data-new-pill]")).toBeNull();
    expect(first?.textContent).toContain("Unread, ");
    expect(first?.textContent).not.toContain("NEW");
    expect(first?.textContent).toContain("Grace Hopper: Shall we ship it?");
    expect(first?.querySelector("[data-latest-reply]")?.textContent).toContain(
      "Grace Hopper: Not this one",
    );
    expect(first?.textContent).toContain("2 replies");
    expect(first?.textContent).toContain("48m");
    // A private channel's lock, a message sent with files only, no news.
    expect(within(second!).getByRole("button", { name: /plans, private/ })).toBeTruthy();
    expect(second?.textContent).toContain("2 files");
    expect(second?.querySelector("[data-unread-dot]")).toBeNull();
    expect(second?.querySelector("[data-new-pill]")).toBeNull();
    expect(second?.textContent).toContain("1 reply");
  });

  it("turns Unreads on through the main process, and says when nothing is unread", async () => {
    const user = userEvent.setup();
    const zeke = renderApp({
      answerThreads: { setThreadsUnreadsOnly: threadsView([], { unreadsOnly: true }) },
    });
    await openThreads(user);
    await user.click(screen.getByRole("switch", { name: "Unreads" }));
    expect(callsNamed(zeke, "setThreadsUnreadsOnly")).toEqual([[...at, true]]);
    expect(await screen.findByText("All caught up")).toBeTruthy();
    expect(screen.getByText("No unread threads right now.")).toBeTruthy();

    await user.click(screen.getByRole("button", { name: "Show all threads" }));
    expect(callsNamed(zeke, "setThreadsUnreadsOnly")).toEqual([
      [...at, true],
      [...at, false],
    ]);
  });

  it("says when there are no threads yet, and asks for older ones", async () => {
    const user = userEvent.setup();
    const zeke = renderApp({ followedThreads: threadsView([]) });
    await openThreads(user);
    expect(screen.getByText("No threads yet")).toBeTruthy();
    expect(
      screen.getByText("Threads you start, reply to, or follow will appear here."),
    ).toBeTruthy();

    act(() => zeke.pushFollowedThreads(threadsView([plansItem], { hasMore: true })));
    await user.click(await screen.findByRole("button", { name: "Show older threads" }));
    expect(callsNamed(zeke, "loadMoreFollowedThreads")).toEqual([at]);
  });

  it("says why older threads could not load, beside the button that tries again", async () => {
    const user = userEvent.setup();
    const zeke = renderApp();
    const list = await openThreads(user);
    const why = "Zeke could not load older threads. Try again in a moment.";
    act(() => zeke.pushFollowedThreads(threadsView([plansItem], { hasMore: true, error: why })));
    expect((await within(list).findByRole("alert")).textContent).toBe(why);
    expect(within(list).getByRole("button", { name: "Show older threads" })).toBeTruthy();
  });
});

/** Picks "Shall we ship it?" in the Threads list; the main process opens it. */
async function pickShipIt(user: ReturnType<typeof userEvent.setup>) {
  const zeke = renderApp();
  const list = await openThreads(user);
  const card = within(list).getAllByRole("button")[0]!;
  await user.click(card);
  expect(callsNamed(zeke, "openFollowedThread")).toEqual([[...at, general.id, shipIt.id]]);
  // What the main process answers: the thread open in its channel.
  act(() => zeke.pushMessages(messagesView(shipItThread())));
  const pane = await screen.findByRole("complementary", { name: "Thread in #general" });
  return { zeke, card, pane };
}

describe("A thread picked in the Threads view", () => {
  it("fills the pane with the thread, the NEW line above the first reply not seen", async () => {
    const user = userEvent.setup();
    const { zeke, card, pane } = await pickShipIt(user);
    expect(card.getAttribute("aria-current")).toBe("page");
    expect(within(pane).queryByRole("button", { name: "Close thread" })).toBeNull();
    const line = within(pane).getByRole("separator", { name: "New messages" });
    const seen = within(pane).getByText("Seen this one");
    const unseen = within(pane).getByText("Not this one");
    expect(seen.compareDocumentPosition(line) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(line.compareDocumentPosition(unseen) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    // Only the thread is on screen: its replies are marked read, not the channel.
    await waitFor(() => expect(zeke.shownPageReports.at(-1)).toBe("thread"));
  });

  it("follows and unfollows from the pane's header", async () => {
    const user = userEvent.setup();
    const { zeke, pane } = await pickShipIt(user);
    const following = within(pane).getByRole("button", { name: "Following" });
    expect(following.getAttribute("aria-pressed")).toBe("true");
    await user.click(following);
    expect(callsNamed(zeke, "setThreadFollow")).toEqual([[...at, general.id, shipIt.id, false]]);

    act(() => zeke.pushMessages(messagesView(shipItThread({ following: false }))));
    const follow = await within(pane).findByRole("button", { name: "Follow" });
    expect(follow.getAttribute("aria-pressed")).toBe("false");
  });

  it("stays on the channel Chats showed when Chats is picked while the thread still opens", async () => {
    const user = userEvent.setup();
    const opening = Promise.withResolvers<void>();
    const zeke = renderApp({ threadOpened: () => opening.promise, selectsListedChannels: true });
    const list = await openThreads(user);
    const plansCard = within(list)
      .getAllByRole("button")
      .find((button) => button.textContent?.includes("plans"));
    await user.click(plansCard!);
    expect(callsNamed(zeke, "openFollowedThread")).toEqual([[...at, plans.id, "m-40"]]);
    await user.click(await chatsRadio());
    // Only now does the main process select the thread's channel, and answer.
    act(() => zeke.pushChannels(channelsView(plans)));
    await act(async () => opening.resolve());
    await waitFor(() =>
      expect(
        zeke.channelCalls
          .filter((call) => call.name === "selectChannel")
          .map((call) => call.arguments.at(-1)),
      ).toEqual([general.id]),
    );
    // The main process says what it selected, as after any change.
    act(() => zeke.pushChannels(channelsView(general)));
    expect((await chatsRadio()).getAttribute("aria-checked")).toBe("true");
    const sidebar = await screen.findByRole("complementary", { name: "Workspace" });
    await waitFor(() =>
      expect(
        within(sidebar)
          .getAllByRole("button")
          .find((button) => button.getAttribute("aria-current") === "page")?.textContent,
      ).toContain("general"),
    );
  });

  it("goes back to Chats on its message with View in", async () => {
    const user = userEvent.setup();
    const { zeke, pane } = await pickShipIt(user);
    await user.click(within(pane).getByRole("button", { name: "View in #general" }));
    expect(callsNamed(zeke, "revealThreadParent")).toEqual([[...at, general.id, shipIt.id]]);
    expect((await chatsRadio()).getAttribute("aria-checked")).toBe("true");
    expect(screen.queryByRole("navigation", { name: "Threads" })).toBeNull();
    // The channel shows, with the thread still open beside it.
    expect(await screen.findByRole("region", { name: "Messages in #general" })).toBeTruthy();
    expect(screen.getByRole("complementary", { name: "Thread" })).toBeTruthy();
  });
});

describe("Follow in the thread panel beside a channel", () => {
  it("shows Follow for a thread not followed, and follows it", async () => {
    const user = userEvent.setup();
    const zeke = renderApp({
      messages: messagesView(shipItThread({ following: false, newAfterSequence: null })),
    });
    const panel = await screen.findByRole("complementary", { name: "Thread" });
    expect(within(panel).queryByRole("separator", { name: "New messages" })).toBeNull();
    await user.click(within(panel).getByRole("button", { name: "Follow" }));
    expect(callsNamed(zeke, "setThreadFollow")).toEqual([[...at, general.id, shipIt.id, true]]);
  });
});
