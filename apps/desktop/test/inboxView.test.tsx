// @vitest-environment jsdom
import { act, cleanup, render, screen, waitFor, within } from "@testing-library/react";
import { userEvent } from "@testing-library/user-event";
import type {
  ChannelsViewEncoded,
  InboxViewEncoded,
  MessagesViewEncoded,
  NotificationSettingsViewEncoded,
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
import { mentionItem, reactionItem, savedReminderItem, threadItem } from "./inboxFakes.ts";

/*
 * The Inbox in the window: its count on the rail, the sidebar-width list
 * with Unreads, Mark all read, the filters and the paused line, its
 * cards, and an item picked into the pane beside it, a mention in its
 * channel's list and a reply in its thread, each with Mark read and the
 * way to its place. The fake main process (`fakeZeke.tsx`,
 * `fakeInbox.ts`) records the calls; a test pushes what the real one
 * would answer.
 */

// The wait before a card that just moved takes a press: no test here is about it.
vi.mock("../src/renderer/lib/pressInPlace.ts", () => ({ usePressInPlace: () => undefined }));

installDialogShims();

beforeAll(async () => {
  await loadEmojiNames();
});

vi.stubEnv("TZ", "UTC");
const now = new Date("2026-12-07T12:00:00.000Z");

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

type WorkspaceInbox = NonNullable<InboxViewEncoded["workspace"]>;
type InboxItemEncoded = WorkspaceInbox["items"][number];
type ChannelMessages = NonNullable<MessagesViewEncoded["channel"]>;
type MessageEncoded = ChannelMessages["messages"][number];
type OpenThread = NonNullable<ChannelMessages["thread"]>;

const general = {
  id: "c-general",
  name: "general",
  visibility: "public",
  isGeneral: true,
  isInChannel: true,
  isCreator: false,
  memberCount: 2,
  conversation: null,
} as const;

const channelsView: ChannelsViewEncoded = {
  ...emptyChannels,
  workspace: {
    accountId: adaAccount.id,
    workspaceId: engineId,
    status: "loaded",
    channels: [general],
    selectedChannelId: general.id,
    viewedChannel: null,
    people: null,
    browse: null,
    candidates: null,
  },
};

const message = (
  sequence: number,
  text: string,
  extra: Partial<MessageEncoded> = {},
): MessageEncoded => ({
  id: `m-${sequence}`,
  sequence,
  position: sequence,
  author: grace,
  isOwn: false,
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

const shipIt = message(2, "Shall we ship it?", {
  thread: {
    replyCount: 1,
    lastReplyAt: "2026-12-07T11:12:00.000Z",
    lastReplySequence: 12,
    recentRepliers: [grace],
    following: true,
    lastSeenSequence: 2,
    hasNew: true,
  },
});
const plan = message(4, "Can you look at the plan?", { mentionsReader: true });

const messagesView = (thread: OpenThread | null): MessagesViewEncoded => ({
  ...emptyMessages,
  channel: {
    accountId: adaAccount.id,
    workspaceId: engineId,
    channelId: general.id,
    status: "loaded",
    messages: [shipIt, plan],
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

const shipItThread: OpenThread = {
  parentMessageId: shipIt.id,
  parent: shipIt,
  replies: [
    message(12, "Not this one", {
      reply: {
        parentMessageId: shipIt.id,
        parentSequence: 2,
        parentExcerpt: shipIt.text,
        parentExcerptCut: false,
        alsoInChannel: false,
      },
    }),
  ],
  status: "loaded",
  hasOlder: false,
  olderStatus: "idle",
  unsent: [],
  newAfterSequence: null,
  following: true,
};

const planItem = mentionItem(plan.id, general.id);
const shipItItem = threadItem(shipIt.id, general.id, { lastReplySequence: 12 });
const doneItem = reactionItem("m-6", general.id, { isUnread: false });

const inboxView = (
  items: ReadonlyArray<InboxItemEncoded>,
  extra: Partial<WorkspaceInbox> = {},
): InboxViewEncoded => ({
  _tag: "InboxView",
  workspace: {
    accountId: adaAccount.id,
    workspaceId: engineId,
    filter: "all",
    unreadsOnly: false,
    items: [...items],
    unreadCount: items.filter((each) => each.isUnread).length,
    hasMore: false,
    loadingMore: false,
    status: "loaded",
    error: null,
    markingAllRead: false,
    ...extra,
  },
});

const settingsView = (pausedUntil: string | null): NotificationSettingsViewEncoded => ({
  _tag: "NotificationSettingsView",
  accounts: [
    {
      accountId: adaAccount.id,
      status: "loaded",
      notifyAbout: "direct-and-mentions",
      showMessage: true,
      playSound: true,
      notifyReactions: true,
      pausedUntil,
      saving: false,
      notice: null,
    },
  ],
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
    channels: channelsView,
    messages: messagesView(null),
    inbox: inboxView([planItem, shipItItem, doneItem]),
    ...options,
  });
  render(<App />);
  return zeke;
}

const places = () => screen.findByRole("navigation", { name: "Places" });
const inboxPlace = async () => within(await places()).getByRole("button", { name: /^Inbox/ });
const callsNamed = (zeke: ReturnType<typeof stubZeke>, name: string) =>
  zeke.inboxCalls.filter((call) => call.name === name).map((call) => call.args);

async function openInbox(user: ReturnType<typeof userEvent.setup>) {
  await user.click(await inboxPlace());
  return screen.findByRole("navigation", { name: "Inbox" });
}

describe("Inbox on the rail", () => {
  it("counts unread items, up to 99+, and shows no count with none", async () => {
    const zeke = renderApp();
    const inbox = await inboxPlace();
    await waitFor(() => expect(inbox.querySelector("[data-rail-count]")?.textContent).toBe("2"));
    expect(inbox.textContent).toContain("2 unread items");

    act(() => zeke.pushInbox(inboxView([planItem], { unreadCount: 120 })));
    await waitFor(() => expect(inbox.querySelector("[data-rail-count]")?.textContent).toBe("99+"));

    act(() => zeke.pushInbox(inboxView([doneItem])));
    await waitFor(() => expect(inbox.querySelector("[data-rail-count]")).toBeNull());
    expect(inbox.textContent).not.toContain("unread");
  });
});

describe("The Inbox list", () => {
  it("keeps the user's resizable sidebar width with a card for each item, and a calm pane", async () => {
    const user = userEvent.setup();
    const zeke = renderApp();
    const list = await openInbox(user);
    const column = screen.getByRole("complementary", { name: "Workspace" }).parentElement;
    expect(column?.classList.contains("w-80")).toBe(false);
    expect(column?.style.width).toBe("300px");
    expect(screen.getByRole("separator", { name: "Resize sidebar" })).toBeTruthy();
    expect(screen.getByRole("heading", { name: "Inbox" })).toBeTruthy();
    const [mention, thread, reaction] = within(list).getAllByRole("listitem");
    expect(mention?.textContent).toContain("@you");
    expect(mention?.textContent).toContain("Can you look at the plan?");
    expect(mention?.querySelector("[data-unread-dot]")).not.toBeNull();
    expect(thread?.textContent).toContain("Thread");
    expect(thread?.textContent).toContain("Shall we ship it?");
    expect(reaction?.querySelector("[data-reaction-emojis]")).not.toBeNull();
    expect(reaction?.querySelector("[data-unread-dot]")).toBeNull();
    expect(screen.getByRole("main", { name: "Inbox" }).textContent).toContain(
      "Select an item from Inbox to view context",
    );
    // Nothing of a channel is on screen to mark read.
    await waitFor(() => expect(zeke.shownPageReports.at(-1)).toBe("other"));
  });

  it("asks the main process for a filter, Unreads only, and older activity", async () => {
    const user = userEvent.setup();
    const zeke = renderApp({
      answerInbox: {
        setInboxUnreadsOnly: inboxView([], { unreadsOnly: true }),
      },
    });
    await openInbox(user);
    const filters = screen.getByRole("radiogroup", { name: "Show in Inbox" });
    await user.click(within(filters).getByRole("radio", { name: "Mentions" }));
    expect(callsNamed(zeke, "setInboxFilter")).toEqual([[...at, "mentions"]]);

    await user.click(screen.getByRole("switch", { name: "Unreads" }));
    expect(callsNamed(zeke, "setInboxUnreadsOnly")).toEqual([[...at, true]]);
    expect(await screen.findByText("You're all caught up")).toBeTruthy();
    // An empty loaded list stays calm during a background reload (never flickers to "Loading…").
    act(() => zeke.pushInbox(inboxView([], { unreadsOnly: true, reloading: true })));
    expect(screen.getByText("You're all caught up")).toBeTruthy();
    expect(screen.queryByText("Loading your Inbox…")).toBeNull();

    await user.click(screen.getByRole("button", { name: "Show read activity" }));
    expect(callsNamed(zeke, "setInboxUnreadsOnly")).toEqual([
      [...at, true],
      [...at, false],
    ]);

    // While the list is read again, the next page would be refused: it waits.
    act(() => zeke.pushInbox(inboxView([planItem], { hasMore: true, reloading: true })));
    const older = await screen.findByRole("button", { name: "Show older activity" });
    expect(older.hasAttribute("disabled")).toBe(true);
    act(() => zeke.pushInbox(inboxView([planItem], { hasMore: true, reloading: false })));
    await waitFor(() => expect(older.hasAttribute("disabled")).toBe(false));
    await user.click(older);
    expect(callsNamed(zeke, "loadMoreInbox")).toEqual([at]);
  });

  it("marks everything read, and offers it only with something unread", async () => {
    const user = userEvent.setup();
    const zeke = renderApp();
    await openInbox(user);
    const markAll = screen.getByRole("button", { name: "Mark all read" });
    await user.click(markAll);
    expect(callsNamed(zeke, "markAllInboxRead")).toEqual([at]);

    act(() => zeke.pushInbox(inboxView([doneItem])));
    await waitFor(() => expect(markAll.getAttribute("aria-disabled")).toBe("true"));
    expect(markAll.hasAttribute("disabled")).toBe(false);
    await user.click(markAll);
    expect(callsNamed(zeke, "markAllInboxRead")).toHaveLength(1);
  });

  it("says until when notifications are paused, and Resume ends the pause", async () => {
    const user = userEvent.setup();
    const zeke = renderApp({ notificationSettings: settingsView("2026-12-07T15:30:00.000Z") });
    await openInbox(user);
    const paused = await waitFor(() => {
      const found = document.querySelector<HTMLElement>("[data-paused-line]");
      expect(found).not.toBeNull();
      return found!;
    });
    // The time reads in the computer's own time zone.
    expect(paused?.textContent).toMatch(
      /^Notifications paused until (tomorrow, )?\d{2}:\d{2}Resume$/,
    );
    await user.click(within(paused).getByRole("button", { name: "Resume" }));
    expect(zeke.notificationSettingsCalls.map((call) => call.settings.pausedUntil)).toEqual([null]);
  });

  it("shows no paused line once the pause is over", async () => {
    const user = userEvent.setup();
    renderApp({ notificationSettings: settingsView("2026-12-07T11:00:00.000Z") });
    await openInbox(user);
    expect(document.querySelector("[data-paused-line]")).toBeNull();
  });
});

describe("An item picked in the Inbox", () => {
  it("shows a mention in its channel's list, with Open channel and Mark read", async () => {
    const user = userEvent.setup();
    const zeke = renderApp();
    const list = await openInbox(user);
    const card = within(list).getAllByRole("button")[0]!;
    await user.click(card);
    expect(card.getAttribute("aria-current")).toBe("page");
    expect(callsNamed(zeke, "openInboxItem")).toEqual([
      [...at, { channelId: general.id, parentMessageId: null, messageId: plan.id }],
    ]);
    const pane = screen.getByRole("main", { name: "Inbox" });
    expect(await within(pane).findByRole("button", { name: "Open channel" })).toBeTruthy();
    expect(within(pane).getByText("Can you look at the plan?")).toBeTruthy();
    expect(within(pane).getByRole("textbox")).toBeTruthy();
    await waitFor(() => expect(zeke.shownPageReports.at(-1)).toBe("other"));

    await user.click(within(pane).getByRole("button", { name: "Mark read" }));
    expect(callsNamed(zeke, "markInboxItemRead")).toEqual([
      [...at, { kind: "mention", channelId: general.id, messageId: plan.id }],
    ]);

    await user.click(within(pane).getByRole("button", { name: "Open channel" }));
    expect(zeke.threadCalls.filter((call) => call.name === "revealThreadParent")).toHaveLength(1);
    expect(await screen.findByRole("region", { name: "Messages in #general" })).toBeTruthy();
    expect(screen.queryByRole("navigation", { name: "Inbox" })).toBeNull();
  });

  it("keeps Home's channel when Home is picked while the item's channel still opens", async () => {
    const user = userEvent.setup();
    const opening = Promise.withResolvers<void>();
    const random = { ...general, id: "c-random", name: "random", isGeneral: false } as const;
    const randomItem = mentionItem("m-30", random.id);
    const withChannels = (selectedChannelId: string): ChannelsViewEncoded => ({
      ...channelsView,
      workspace:
        channelsView.workspace === null
          ? null
          : { ...channelsView.workspace, channels: [general, random], selectedChannelId },
    });
    const zeke = renderApp({
      channels: withChannels(general.id),
      inbox: inboxView([randomItem, planItem]),
      inboxOpened: () => opening.promise,
      selectsListedChannels: true,
    });
    const list = await openInbox(user);
    await user.click(within(list).getAllByRole("button")[0]!);
    expect(callsNamed(zeke, "openInboxItem")).toEqual([
      [...at, { channelId: random.id, parentMessageId: null, messageId: "m-30" }],
    ]);
    await user.click(within(await places()).getByRole("button", { name: /^Home/ }));
    // Only now does the main process select the item's channel, and answer.
    act(() => zeke.pushChannels(withChannels(random.id)));
    await act(async () => opening.resolve());
    await waitFor(() =>
      expect(
        zeke.channelCalls
          .filter((call) => call.name === "selectChannel")
          .map((call) => call.arguments.at(-1)),
      ).toEqual([general.id]),
    );
    act(() => zeke.pushChannels(withChannels(general.id)));
    const sidebar = await screen.findByRole("complementary", { name: "Workspace" });
    await waitFor(() =>
      expect(
        within(sidebar)
          .getAllByRole("button")
          .find((button) => button.getAttribute("aria-current") === "page")?.textContent,
      ).toContain("general"),
    );
    expect(screen.queryByRole("navigation", { name: "Inbox" })).toBeNull();
  });

  it("restores an unjoined public channel via viewChannel when leaving Inbox mid-open", async () => {
    const user = userEvent.setup();
    const opening = Promise.withResolvers<void>();
    const viewedPublic = {
      ...general,
      id: "c-public",
      name: "announcements",
      isGeneral: false,
      isInChannel: false,
    } as const;
    const random = { ...general, id: "c-random", name: "random", isGeneral: false } as const;
    const randomItem = mentionItem("m-31", random.id);
    const viewedWorkspace = (selectedChannelId: string): ChannelsViewEncoded => ({
      ...channelsView,
      workspace:
        channelsView.workspace === null
          ? null
          : {
              ...channelsView.workspace,
              channels: [general, random],
              viewedChannel: selectedChannelId === viewedPublic.id ? viewedPublic : null,
              selectedChannelId,
            },
    });
    const zeke = renderApp({
      channels: viewedWorkspace(viewedPublic.id),
      inbox: inboxView([randomItem, planItem]),
      inboxOpened: () => opening.promise,
      answerChannels: { viewChannel: viewedWorkspace(viewedPublic.id) },
    });
    const list = await openInbox(user);
    await user.click(within(list).getAllByRole("button")[0]!);
    await user.click(within(await places()).getByRole("button", { name: /^Home/ }));
    act(() => zeke.pushChannels(viewedWorkspace(random.id)));
    await act(async () => opening.resolve());
    await waitFor(() =>
      expect(
        zeke.channelCalls
          .filter((call) => call.name === "viewChannel")
          .map((call) => call.arguments.at(-1)),
      ).toEqual([viewedPublic.id]),
    );
    expect(zeke.channelCalls.filter((call) => call.name === "selectChannel")).toEqual([]);
  });

  it("reloads Browse before viewing again when restoring a public channel whose browse list was cleared", async () => {
    const user = userEvent.setup();
    const opening = Promise.withResolvers<void>();
    const viewedPublic = {
      ...general,
      id: "c-public",
      name: "announcements",
      isGeneral: false,
      isInChannel: false,
    } as const;
    const random = { ...general, id: "c-random", name: "random", isGeneral: false } as const;
    const randomItem = mentionItem("m-32", random.id);
    const viewedWorkspace = (selectedChannelId: string): ChannelsViewEncoded => ({
      ...channelsView,
      workspace:
        channelsView.workspace === null
          ? null
          : {
              ...channelsView.workspace,
              channels: [general, random],
              viewedChannel: selectedChannelId === viewedPublic.id ? viewedPublic : null,
              selectedChannelId,
            },
    });
    const zeke = renderApp({
      channels: viewedWorkspace(viewedPublic.id),
      inbox: inboxView([randomItem, planItem]),
      inboxOpened: () => opening.promise,
      // First viewChannel answers with random still selected, triggering browseChannels + viewChannel.
      answerChannels: { viewChannel: viewedWorkspace(random.id) },
    });
    const list = await openInbox(user);
    await user.click(within(list).getAllByRole("button")[0]!);
    await user.click(within(await places()).getByRole("button", { name: /^Home/ }));
    act(() => zeke.pushChannels(viewedWorkspace(random.id)));
    await act(async () => opening.resolve());
    await waitFor(() =>
      expect(
        zeke.channelCalls
          .filter((call) => call.name === "viewChannel" || call.name === "browseChannels")
          .map((call) => call.name),
      ).toEqual(["viewChannel", "browseChannels", "viewChannel"]),
    );
  });

  it("shows a reply in its thread, with View in #general and Mark read", async () => {
    const user = userEvent.setup();
    const zeke = renderApp();
    const list = await openInbox(user);
    await user.click(within(list).getAllByRole("button")[1]!);
    expect(callsNamed(zeke, "openInboxItem")).toEqual([
      [
        ...at,
        {
          channelId: general.id,
          parentMessageId: shipIt.id,
          messageId: shipItItem.latestReply?.messageId ?? null,
        },
      ],
    ]);
    act(() => zeke.pushMessages(messagesView(shipItThread)));
    const pane = await screen.findByRole("complementary", { name: "Thread in #general" });
    expect(within(pane).getByText("Not this one")).toBeTruthy();
    // Only the thread is on screen: its replies are marked read, not the channel.
    await waitFor(() => expect(zeke.shownPageReports.at(-1)).toBe("thread"));

    await user.click(within(pane).getByRole("button", { name: "Mark read" }));
    expect(callsNamed(zeke, "markInboxItemRead")).toEqual([
      [
        ...at,
        {
          kind: "thread",
          channelId: general.id,
          messageId: shipIt.id,
          lastReplySequence: 12,
        },
      ],
    ]);

    await user.click(within(pane).getByRole("button", { name: "View in #general" }));
    expect(await screen.findByRole("region", { name: "Messages in #general" })).toBeTruthy();
  });

  it("offers no Mark read for an item already read", async () => {
    const user = userEvent.setup();
    renderApp();
    const list = await openInbox(user);
    await user.click(within(list).getAllByRole("button")[2]!);
    const pane = screen.getByRole("main", { name: "Inbox" });
    expect(await within(pane).findByRole("button", { name: "Open channel" })).toBeTruthy();
    expect(within(pane).queryByRole("button", { name: "Mark read" })).toBeNull();
  });

  it("shows a side thread panel when replying in thread from a picked main-list item", async () => {
    const user = userEvent.setup();
    const zeke = renderApp();
    const list = await openInbox(user);
    await user.click(within(list).getAllByRole("button")[0]!);
    const pane = screen.getByRole("main", { name: "Inbox" });
    await within(pane).findByRole("button", { name: "Open channel" });

    // Opening a thread from the main-list view shows the side thread panel beside the list.
    await user.click(within(pane).getByRole("button", { name: /1 reply/i }));
    expect(
      zeke.messageCalls.some(
        (call) => call.name === "openThread" && call.arguments.includes(shipIt.id),
      ),
    ).toBe(true);
    act(() => zeke.pushMessages(messagesView(shipItThread)));
    expect(await within(pane).findByRole("complementary", { name: "Thread" })).toBeTruthy();
    expect(within(pane).getByText("Not this one")).toBeTruthy();
    await waitFor(() => expect(zeke.shownPageReports.at(-1)).toBe("thread"));
  });
});

/** Lays out the lists of messages (jsdom lays out nothing), so a reveal can scroll; and records it. */
function layOutLists() {
  const scrolledTo: Array<string | undefined> = [];
  Object.defineProperty(HTMLElement.prototype, "clientHeight", {
    configurable: true,
    get(this: HTMLElement) {
      return this.hasAttribute("data-list-scroller") ? 400 : 0;
    },
  });
  vi.spyOn(Element.prototype, "scrollIntoView").mockImplementation(function (this: Element) {
    scrolledTo.push(this instanceof HTMLElement ? this.dataset["messageId"] : undefined);
  });
  return scrolledTo;
}

describe("A saved reminder in the Inbox", () => {
  const reminder = savedReminderItem(shipIt.id, general.id, { excerpt: "Shall we ship it?" });

  /** Its card and its two buttons. */
  const openReminder = async (options: Parameters<typeof renderApp>[0] = {}) => {
    const user = userEvent.setup();
    const zeke = renderApp({ inbox: inboxView([reminder, planItem]), ...options });
    const list = await openInbox(user);
    const complete = within(list).getByRole("button", { name: "Complete Grace Hopper's message" });
    const snooze = within(list).getByRole("button", {
      name: "Snooze 1h, Grace Hopper's message",
    });
    return { user, zeke, list, complete, snooze, card: within(list).getAllByRole("button")[0]! };
  };

  it("says whose message, where, its words and that it is a reminder", async () => {
    const { list, card } = await openReminder();
    expect(card.textContent).toContain("general");
    expect(card.textContent).toContain("Reminder");
    expect(card.textContent).toContain("Grace Hopper");
    expect(card.textContent).toContain("Shall we ship it?");
    // Only a reminder has the two buttons.
    expect(within(list).getAllByRole("button", { name: /^Complete/ })).toHaveLength(1);
    cleanup();

    const shared = { docId: "d-1", title: "Launch plan", role: "view" } as const;
    const withCard = await openReminder({
      inbox: inboxView([{ ...reminder, excerpt: "", docShared: shared }]),
    });
    expect(withCard.card.textContent).toContain("Shared Launch plan");
  });

  it("opens its message with its thread, and reads as read", async () => {
    const { user, zeke, card } = await openReminder();
    await user.click(card);
    expect(callsNamed(zeke, "openInboxItem")).toEqual([
      [...at, { channelId: general.id, parentMessageId: shipIt.id, messageId: null }],
    ]);
    expect(callsNamed(zeke, "markInboxItemRead")).toEqual([
      [
        ...at,
        {
          kind: "saved_reminder",
          channelId: general.id,
          messageId: shipIt.id,
          remindedAt: reminder.activityAt,
        },
      ],
    ]);
  });

  it("opens a doc card, which has no thread, in its channel's list", async () => {
    const docShared = { docId: "d-1", title: "Launch plan", role: "view" } as const;
    const { user, zeke, card } = await openReminder({
      inbox: inboxView([{ ...reminder, excerpt: "", docShared }]),
    });
    await user.click(card);
    expect(callsNamed(zeke, "openInboxItem")).toEqual([
      [...at, { channelId: general.id, parentMessageId: null, messageId: shipIt.id }],
    ]);
  });

  it("completes, and snoozes for an hour, without opening the message", async () => {
    const { user, zeke, complete, snooze } = await openReminder();
    await user.click(complete);
    await user.click(snooze);
    expect(zeke.savedCalls).toEqual([
      { name: "updateSavedItem", args: [...at, reminder.savedItemId, { status: "completed" }] },
      {
        name: "updateSavedItem",
        args: [...at, reminder.savedItemId, { remindAt: "2026-12-07T13:00:00Z" }],
      },
    ]);
    expect(callsNamed(zeke, "openInboxItem")).toEqual([]);
  });

  it("stays and says why when it could not be completed, as offline", async () => {
    const why = "Zeke could not change that saved message. Try again in a moment.";
    const { user, zeke, complete, list } = await openReminder({
      savedAnswer: { ok: false, message: why },
    });
    await user.click(complete);
    expect((await within(list).findByRole("alert")).textContent).toBe(why);
    expect(callsNamed(zeke, "openInboxItem")).toEqual([]);
    expect(within(list).getByText("Shall we ship it?")).toBeTruthy();
  });
});

describe("Bringing an Inbox item into view", () => {
  afterEach(() => {
    Reflect.deleteProperty(HTMLElement.prototype, "clientHeight");
  });

  it("brings a mention into view in its channel's list, from the window alone", async () => {
    const scrolledTo = layOutLists();
    const user = userEvent.setup();
    const zeke = renderApp();
    const list = await openInbox(user);
    await user.click(within(list).getAllByRole("button")[0]!);
    const pane = screen.getByRole("main", { name: "Inbox" });
    await within(pane).findByRole("button", { name: "Open channel" });
    await waitFor(() => expect(scrolledTo).toEqual([plan.id]));
    // Not the main process's reveal: nothing to report back, and the Inbox stays.
    expect(zeke.messageCalls.filter((call) => call.name === "revealHandled")).toEqual([]);
    expect(screen.getByRole("navigation", { name: "Inbox" })).toBeTruthy();

    // Picking it again brings it into view again.
    await user.click(within(list).getAllByRole("button")[0]!);
    await waitFor(() => expect(scrolledTo).toEqual([plan.id, plan.id]));
  });

  it("brings an older mention into view once the main process loads its page", async () => {
    const scrolledTo = layOutLists();
    const user = userEvent.setup();
    const older = message(1, "An older plan", { mentionsReader: true });
    const zeke = renderApp({ inbox: inboxView([mentionItem(older.id, general.id), planItem]) });
    const list = await openInbox(user);
    await user.click(within(list).getAllByRole("button")[0]!);
    const pane = screen.getByRole("main", { name: "Inbox" });
    await within(pane).findByRole("button", { name: "Open channel" });
    expect(scrolledTo).toEqual([]);
    // The page before the newest arrives, as the main process pages back to it.
    const base = messagesView(null);
    act(() =>
      zeke.pushMessages({
        ...base,
        channel: { ...base.channel!, messages: [older, ...base.channel!.messages] },
      }),
    );
    await waitFor(() => expect(scrolledTo).toEqual([older.id]));
  });

  it("opens a reply's thread and brings the reply into view there", async () => {
    const scrolledTo = layOutLists();
    const user = userEvent.setup();
    const reply = shipItThread.replies[0]!;
    const replyItem = threadItem(shipIt.id, general.id, {
      lastReplySequence: reply.sequence,
      latestReply: { ...shipItItem.latestReply!, messageId: reply.id },
    });
    const zeke = renderApp({ inbox: inboxView([planItem, replyItem, doneItem]) });
    const list = await openInbox(user);
    await user.click(within(list).getAllByRole("button")[1]!);
    act(() => zeke.pushMessages(messagesView(shipItThread)));
    const pane = await screen.findByRole("complementary", { name: "Thread in #general" });
    expect(within(pane).getByText("Not this one")).toBeTruthy();
    await waitFor(() => expect(scrolledTo).toEqual([reply.id]));
    expect(screen.getByRole("navigation", { name: "Inbox" })).toBeTruthy();
  });

  it("leaves the Inbox for a notification's click, even in the channel picked there", async () => {
    const scrolledTo = layOutLists();
    const user = userEvent.setup();
    const zeke = renderApp();
    const list = await openInbox(user);
    await user.click(within(list).getAllByRole("button")[0]!);
    await within(screen.getByRole("main", { name: "Inbox" })).findByRole("button", {
      name: "Open channel",
    });

    const base = messagesView(null);
    act(() =>
      zeke.pushMessages({
        ...base,
        channel: { ...base.channel!, reveal: { messageId: shipIt.id, id: 41 } },
      }),
    );
    await waitFor(() => expect(screen.queryByRole("navigation", { name: "Inbox" })).toBeNull());
    expect(screen.queryByRole("main", { name: "Inbox" })).toBeNull();
    expect(await screen.findByRole("region", { name: "Messages in #general" })).toBeTruthy();
    await waitFor(() => expect(scrolledTo.at(-1)).toBe(shipIt.id));
    expect(
      zeke.messageCalls
        .filter((call) => call.name === "revealHandled")
        .map((call) => call.arguments),
    ).toEqual([[...at, general.id, 41]]);
  });
});

describe("Mark read in the Inbox's pane", () => {
  it("keeps the keyboard's place once the item reads as read", async () => {
    const user = userEvent.setup();
    const read = { ...planItem, isUnread: false };
    renderApp({
      answerInbox: { markInboxItemRead: inboxView([read, shipItItem, doneItem]) },
    });
    const list = await openInbox(user);
    await user.click(within(list).getAllByRole("button")[0]!);
    const pane = screen.getByRole("main", { name: "Inbox" });
    await user.click(await within(pane).findByRole("button", { name: "Mark read" }));
    const line = await waitFor(() => {
      const found = pane.querySelector<HTMLElement>("[data-marked-read]");
      expect(found).not.toBeNull();
      return found!;
    });
    expect(line.textContent).toBe("Read");
    expect(document.activeElement).toBe(line);
    expect(within(pane).queryByRole("button", { name: "Mark read" })).toBeNull();
  });
});

describe("Inbox layout and shell scroll containment", () => {
  it("wraps each filter label in a truncating span inside a container-queried group", async () => {
    const user = userEvent.setup();
    renderApp();
    await openInbox(user);
    const filters = screen.getByRole("radiogroup", { name: "Show in Inbox" });
    expect(filters.parentElement?.classList.contains("@container")).toBe(true);
    const radios = within(filters).getAllByRole("radio");
    expect(radios.map((radio) => radio.textContent)).toEqual([
      "All",
      "Mentions",
      "Threads",
      "Reactions",
    ]);
    for (const radio of radios) {
      // `truncate` on an `inline-flex` button cannot ellipsize; the inner span carries it.
      expect(radio.classList.contains("truncate")).toBe(false);
      expect(radio.querySelector("span.truncate")?.textContent).toBe(radio.textContent);
    }
  });

  it("clips the app shell without making it scrollable and keeps list scrollers positioned", async () => {
    const user = userEvent.setup();
    renderApp();
    const list = await openInbox(user);
    await user.click(within(list).getAllByRole("button")[0]!);
    const messagesRegion = await screen.findByRole("region", { name: "Messages in #general" });

    // `overflow-clip` + `relative` prevents `scrollIntoView` from scrolling the outer frame.
    const shell = list.closest<HTMLElement>("[data-app-shell]");
    expect(shell).not.toBeNull();
    expect(shell?.classList.contains("overflow-clip")).toBe(true);
    expect(shell?.classList.contains("overflow-hidden")).toBe(false);
    expect(shell?.classList.contains("relative")).toBe(true);

    // Scrollers stay positioned so `sr-only` spans inside rows do not escape upward.
    expect(list.classList.contains("relative")).toBe(true);
    expect(messagesRegion.classList.contains("relative")).toBe(true);
  });
});
