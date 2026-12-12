// @vitest-environment jsdom
import { act, cleanup, render, screen, waitFor, within } from "@testing-library/react";
import { userEvent } from "@testing-library/user-event";
import type {
  ChannelsViewEncoded,
  MessagesViewEncoded,
  UnreadViewEncoded,
  WorkspacesViewEncoded,
} from "@zeke/shared";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { App } from "../src/renderer/App.tsx";
import {
  adaAccount,
  emptyChannels,
  emptyMessages,
  emptyView,
  emptyWorkspaces,
  installDialogShims,
  stubZeke,
  openWorkspaceSwitcher,
} from "./fakeZeke.tsx";

/**
 * The window's unread marks: the sidebar's semibold channels, a direct
 * message's count, the rail's dot on another workspace, and the "NEW"
 * line in the list. Every one is checked through what a screen reader
 * gets, never through classes.
 */

installDialogShims();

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

const oneAccount = { ...emptyView, accounts: [adaAccount] };
const engineId = "w-engine";
const compilersId = "w-compilers";

const workspaces: WorkspacesViewEncoded = {
  ...emptyWorkspaces,
  accounts: [
    {
      accountId: adaAccount.id,
      status: "loaded",
      workspaces: [
        { id: engineId, name: "Analytical Engine", role: "member" },
        { id: compilersId, name: "Compilers", role: "member" },
      ],
    },
  ],
  selected: { accountId: adaAccount.id, workspaceId: engineId },
};

type WorkspaceChannels = NonNullable<ChannelsViewEncoded["workspace"]>;
type ChannelEncoded = WorkspaceChannels["channels"][number];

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
const ada = { userId: adaAccount.id, name: "Ada Lovelace" };
const grace = { userId: "u-grace", name: "Grace Hopper" };
const alan = { userId: "u-alan", name: "Alan Turing" };

const conversation = (
  id: string,
  others: ReadonlyArray<{ userId: string; name: string }>,
): ChannelEncoded => ({
  id,
  name: "",
  visibility: "private",
  isGeneral: false,
  isInChannel: true,
  isCreator: false,
  memberCount: others.length + 1,
  conversation: {
    people: [ada, ...others].map((person) => ({
      ...person,
      isYou: person.userId === adaAccount.id,
      isInWorkspace: true,
    })),
    isNotes: others.length === 0,
    lastEntryAt: null,
  },
});

const withGrace = conversation("d-grace", [grace]);
const group = conversation("d-group", [grace, alan]);

const channelsView: ChannelsViewEncoded = {
  ...emptyChannels,
  workspace: {
    accountId: adaAccount.id,
    workspaceId: engineId,
    status: "loaded",
    channels: [general, design, group, withGrace],
    selectedChannelId: general.id,
    viewedChannel: null,
    people: null,
    browse: null,
    candidates: null,
  },
};

type NotifySettings = UnreadViewEncoded["workspaces"][number]["notifySettings"];

/**
 * The unread view: `channels` unread in the Engine, and Compilers' state;
 * `engineSettings` and `compilersSettings` are each workspace's channel
 * settings.
 */
const unreadView = (
  channels: ReadonlyArray<{ channelId: string; unreadCount: number; mentionCount?: number }>,
  compilersUnread = false,
  newLine: UnreadViewEncoded["newLine"] = null,
  engineSettings: NotifySettings = [],
  compilersSettings: NotifySettings = [],
): UnreadViewEncoded => ({
  _tag: "UnreadView",
  workspaces: [
    {
      accountId: adaAccount.id,
      workspaceId: engineId,
      channels: channels.map((unreadChannel) => ({ mentionCount: 0, ...unreadChannel })),
      notifySettings: engineSettings,
    },
    {
      accountId: adaAccount.id,
      workspaceId: compilersId,
      channels: compilersUnread
        ? [{ channelId: "c-compilers", unreadCount: 1, mentionCount: 2 }]
        : [],
      notifySettings: compilersSettings,
    },
  ],
  newLine,
});

const sidebar = () => screen.getByRole("complementary", { name: "Workspace" });
/** What the rail's workspace button's tooltip says, which describes the button. */
const workspaceMenuDescription = () => {
  const button = screen.getByRole("button", { name: "Workspace menu" });
  const id = button.getAttribute("aria-describedby");
  return id === null ? "" : (document.getElementById(id)?.textContent ?? "");
};

describe("The sidebar's unread marks", () => {
  it("names an unread channel as unread, and gives a direct message its count", async () => {
    const zeke = stubZeke({
      view: oneAccount,
      workspaces,
      channels: channelsView,
      unread: unreadView([
        { channelId: design.id, unreadCount: 4 },
        { channelId: withGrace.id, unreadCount: 3 },
        { channelId: group.id, unreadCount: 120 },
      ]),
    });
    render(<App />);
    const channels = await waitFor(() => within(sidebar()).getByRole("list", { name: "Channels" }));
    expect(within(channels).getByRole("button", { name: "design, unread" })).toBeTruthy();
    // A read channel says nothing more, and a plain channel shows no number.
    expect(within(channels).getByRole("button", { name: "general" })).toBeTruthy();
    expect(within(channels).queryByText("4")).toBeNull();
    const directMessages = within(sidebar()).getByRole("list", { name: "Direct messages" });
    const graceRow = within(directMessages).getByRole("button", {
      name: "Grace Hopper, 3 unread messages",
    });
    expect(graceRow.textContent).toContain("3");
    const groupRow = within(directMessages).getByRole("button", {
      name: "Grace Hopper, Alan Turing, 3 people, more than 99 unread messages",
    });
    expect(groupRow.textContent).toContain("99+");

    // Read on another computer: the marks go.
    act(() => zeke.pushUnread(unreadView([])));
    await waitFor(() => within(channels).getByRole("button", { name: "design" }));
    expect(within(directMessages).getByRole("button", { name: "Grace Hopper" })).toBeTruthy();
  });

  it("says one unread message in the singular", async () => {
    stubZeke({
      view: oneAccount,
      workspaces,
      channels: channelsView,
      unread: unreadView([{ channelId: withGrace.id, unreadCount: 1 }]),
    });
    render(<App />);
    expect(
      await waitFor(() =>
        within(sidebar()).getByRole("button", { name: "Grace Hopper, 1 unread message" }),
      ),
    ).toBeTruthy();
  });
});

describe("The rail's unread dot", () => {
  it("marks another workspace with unread messages, never the one on screen", async () => {
    const zeke = stubZeke({
      view: oneAccount,
      workspaces,
      channels: channelsView,
      unread: unreadView([{ channelId: design.id, unreadCount: 1 }], true),
    });
    const user = userEvent.setup();
    render(<App />);
    await screen.findByRole("button", { name: "Workspace menu" });
    await waitFor(() =>
      expect(workspaceMenuDescription()).toBe("Analytical Engine · Unread in another workspace"),
    );
    const switcher = await openWorkspaceSwitcher(user);
    expect(
      within(switcher).getByRole("menuitem", { name: "Compilers, unread messages" }),
    ).toBeTruthy();
    expect(within(switcher).getByRole("menuitem", { name: "Analytical Engine" })).toBeTruthy();
    act(() => zeke.pushUnread(unreadView([{ channelId: design.id, unreadCount: 1 }], false)));
    await waitFor(() => within(switcher).getByRole("menuitem", { name: "Compilers" }));
    expect(workspaceMenuDescription()).toBe("Analytical Engine");
  });

  it("never lights for another account's workspace, even one of the same id", async () => {
    const view = unreadView([], false);
    stubZeke({
      view: oneAccount,
      workspaces,
      channels: channelsView,
      unread: {
        ...view,
        workspaces: [
          ...view.workspaces,
          {
            accountId: "u-grace",
            workspaceId: compilersId,
            channels: [{ channelId: "c-compilers", unreadCount: 4, mentionCount: 1 }],
            notifySettings: [],
          },
        ],
      },
    });
    const user = userEvent.setup();
    render(<App />);
    await screen.findByRole("button", { name: "Workspace menu" });
    await waitFor(() => expect(workspaceMenuDescription()).toBe("Analytical Engine"));
    const switcher = await openWorkspaceSwitcher(user);
    expect(within(switcher).getByRole("menuitem", { name: "Compilers" })).toBeTruthy();
  });

  it("lights for a muted channel only with a mention of the person, as the Dock counts", async () => {
    const muted = [{ channelId: "c-compilers", setting: "nothing" as const }];
    /** The Compilers' one channel, muted, with `mentionCount` mentions among 3 unread. */
    const compilersMuted = (mentionCount: number): UnreadViewEncoded => {
      const view = unreadView([], false, null, [], muted);
      return {
        ...view,
        workspaces: view.workspaces.map((workspace) =>
          workspace.workspaceId === compilersId
            ? {
                ...workspace,
                channels: [{ channelId: "c-compilers", unreadCount: 3, mentionCount }],
              }
            : workspace,
        ),
      };
    };
    const zeke = stubZeke({
      view: oneAccount,
      workspaces,
      channels: channelsView,
      unread: compilersMuted(0),
    });
    render(<App />);
    // Plain unread messages in a muted channel show nowhere.
    await screen.findByRole("button", { name: "Workspace menu" });
    await waitFor(() => expect(workspaceMenuDescription()).toBe("Analytical Engine"));
    // A mention of the person lights it.
    act(() => zeke.pushUnread(compilersMuted(1)));
    await waitFor(() =>
      expect(workspaceMenuDescription()).toBe("Analytical Engine · Unread in another workspace"),
    );
  });
});

describe("A muted channel in the sidebar", () => {
  it("says muted, keeps its mention count, and stops saying unread", async () => {
    stubZeke({
      view: oneAccount,
      workspaces,
      channels: channelsView,
      unread: unreadView(
        [
          { channelId: design.id, unreadCount: 4, mentionCount: 2 },
          { channelId: general.id, unreadCount: 5 },
          { channelId: withGrace.id, unreadCount: 3, mentionCount: 1 },
        ],
        false,
        null,
        [
          { channelId: design.id, setting: "nothing" },
          { channelId: general.id, setting: "nothing" },
          { channelId: withGrace.id, setting: "nothing" },
        ],
      ),
    });
    render(<App />);
    const channels = await waitFor(() => within(sidebar()).getByRole("list", { name: "Channels" }));
    const designRow = within(channels).getByRole("button", {
      name: "design, unread, muted, 2 mentions",
    });
    expect(designRow.textContent).toContain("2");
    expect(designRow.querySelector('[data-slot="muted-mark"]')).not.toBeNull();
    // Five plain unread messages in a muted channel: no ", unread" in its name.
    expect(within(channels).getByRole("button", { name: "general, muted" })).toBeTruthy();
    const directMessages = within(sidebar()).getByRole("list", { name: "Direct messages" });
    expect(
      within(directMessages).getByRole("button", {
        name: "Grace Hopper, muted, 1 mention",
      }),
    ).toBeTruthy();
    // Like a muted channel: a pill for the mention only, not its 3 unread messages.
    expect(within(directMessages).queryByRole("button", { name: /unread messages/ })).toBeNull();
  });
});

type ChannelMessages = NonNullable<MessagesViewEncoded["channel"]>;
type MessageEncoded = ChannelMessages["messages"][number];

const message = (
  sequence: number,
  author: { userId: string; name: string },
  minute: number,
): MessageEncoded => ({
  id: `m-${sequence}`,
  sequence,
  position: sequence,
  author,
  isOwn: author.userId === adaAccount.id,
  text: `Message ${sequence}`,
  sentAt: new Date(Date.UTC(2026, 10, 25, 11, minute)).toISOString(),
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
});

const messagesView = (messages: ReadonlyArray<MessageEncoded>): MessagesViewEncoded => ({
  ...emptyMessages,
  channel: {
    accountId: adaAccount.id,
    workspaceId: engineId,
    channelId: general.id,
    status: "loaded",
    messages: [...messages],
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

const lineInGeneral = (afterSequence: number) => ({
  accountId: adaAccount.id,
  workspaceId: engineId,
  channelId: general.id,
  afterSequence,
});

/** The items of the list, as text, with "NEW" where the line is. */
const listRows = async () => {
  const list = await screen.findByRole("region", { name: "Messages in #general" });
  return within(list)
    .getAllByRole("listitem")
    .map((row) => {
      const line = within(row).queryByRole("separator", { name: "New messages" });
      const text =
        within(row).queryByText(/^Message \d+$/)?.textContent ??
        within(row)
          .queryByRole("button", { name: /^Open / })
          ?.getAttribute("aria-label") ??
        "";
      return line === null ? text : `NEW ${text}`;
    });
};

describe("The NEW line", () => {
  it("sits above the first message past the read position that someone else wrote", async () => {
    stubZeke({
      view: oneAccount,
      workspaces,
      channels: channelsView,
      // Read up to 2; Ada's own 3 is not new to her, Grace's 4 is.
      messages: messagesView([
        message(1, grace, 0),
        message(2, grace, 1),
        message(3, ada, 2),
        message(4, grace, 3),
        message(5, grace, 4),
      ]),
      unread: unreadView([], false, lineInGeneral(2)),
    });
    render(<App />);
    expect(await listRows()).toEqual([
      "Message 1",
      "Message 2",
      "Message 3",
      "NEW Message 4",
      "Message 5",
    ]);
    // The first unread message starts a group, so its author shows, though
    // Grace wrote the one before it a minute earlier too.
    const list = await screen.findByRole("region", { name: "Messages in #general" });
    const fourth = within(list).getAllByRole("listitem")[3];
    if (fourth === undefined) throw new Error("No fourth row");
    expect(within(fourth).getByText("Grace Hopper")).toBeTruthy();
  });

  it("stays above the first unread written message when a doc card comes before it", async () => {
    stubZeke({
      view: oneAccount,
      workspaces,
      channels: channelsView,
      messages: messagesView([
        message(1, grace, 0),
        {
          ...message(2, grace, 1),
          text: "Shared a doc: Board update",
          docShared: { docId: "d-board", title: "Board update", role: "edit" },
        },
        message(3, grace, 2),
      ]),
      unread: unreadView([], false, lineInGeneral(1)),
    });
    render(<App />);
    expect(await listRows()).toEqual(["Message 1", "Open Board update", "NEW Message 3"]);
  });

  it("is not drawn for another channel's line, or with none", async () => {
    const zeke = stubZeke({
      view: oneAccount,
      workspaces,
      channels: channelsView,
      messages: messagesView([message(1, grace, 0), message(2, grace, 1)]),
      unread: unreadView([], false, { ...lineInGeneral(0), channelId: design.id }),
    });
    render(<App />);
    expect(await listRows()).toEqual(["Message 1", "Message 2"]);
    act(() => zeke.pushUnread(unreadView([], false, lineInGeneral(0))));
    await waitFor(async () => expect(await listRows()).toEqual(["NEW Message 1", "Message 2"]));
    act(() => zeke.pushUnread(unreadView([], false, null)));
    await waitFor(async () => expect(await listRows()).toEqual(["Message 1", "Message 2"]));
  });
});

describe("The channel's page", () => {
  it("tells the main process whether it is what the window shows", async () => {
    const zeke = stubZeke({
      view: oneAccount,
      workspaces,
      channels: channelsView,
      unread: unreadView([]),
    });
    const user = userEvent.setup();
    render(<App />);
    await waitFor(() => expect(zeke.shownPageReports.at(-1)).toBe("channel"));
    await user.click(within(sidebar()).getByRole("button", { name: "Members" }));
    await waitFor(() => expect(zeke.shownPageReports.at(-1)).toBe("other"));
    await user.click(within(sidebar()).getByRole("button", { name: "design" }));
    await waitFor(() => expect(zeke.shownPageReports.at(-1)).toBe("channel"));
  });

  it("is not what the window shows while Settings covers it", async () => {
    const zeke = stubZeke({
      view: oneAccount,
      workspaces,
      channels: channelsView,
      unread: unreadView([]),
    });
    const user = userEvent.setup();
    render(<App />);
    await waitFor(() => expect(zeke.shownPageReports.at(-1)).toBe("channel"));
    act(() => zeke.pushOpenSettings("general"));
    await waitFor(() => expect(zeke.shownPageReports.at(-1)).toBe("other"));
    await user.click(await screen.findByRole("button", { name: /^Back to / }));
    await waitFor(() => expect(zeke.shownPageReports.at(-1)).toBe("channel"));
  });
});
