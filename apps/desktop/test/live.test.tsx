// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { userEvent } from "@testing-library/user-event";
import type {
  ChannelsViewEncoded,
  LiveViewEncoded,
  MembersViewEncoded,
  MessagesViewEncoded,
  WorkspaceRole,
  WorkspacesViewEncoded,
} from "@zeke/shared";
import { afterEach, describe, expect, it, vi } from "vitest";
import { App } from "../src/renderer/App.tsx";
import {
  adaAccount,
  emptyChannels,
  emptyLive,
  emptyMembers,
  emptyMessages,
  emptyView,
  emptyWorkspaces,
  installDialogShims,
  stubZeke,
} from "./fakeZeke.tsx";

installDialogShims();

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const oneAccount = { ...emptyView, accounts: [adaAccount] };
const engineId = "w-engine";

const workspacesAs = (role: WorkspaceRole): WorkspacesViewEncoded => ({
  ...emptyWorkspaces,
  accounts: [
    {
      accountId: adaAccount.id,
      status: "loaded",
      workspaces: [{ id: engineId, name: "Analytical Engine", role }],
    },
  ],
  selected: { accountId: adaAccount.id, workspaceId: engineId },
});

type MemberEncoded = NonNullable<MembersViewEncoded["workspace"]>["members"][number];

const member = (userId: string, name: string, role: WorkspaceRole): MemberEncoded => ({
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

const people = [
  member(adaAccount.id, "Ada Lovelace", "owner"),
  member("u-grace", "Grace Hopper", "member"),
  member("u-linus", "Linus Torvalds", "member"),
  member("u-alan", "Alan Turing", "member"),
];

const membersView: MembersViewEncoded = {
  ...emptyMembers,
  workspace: {
    accountId: adaAccount.id,
    workspaceId: engineId,
    status: "loaded",
    members: people,
    invites: null,
    createdInvite: null,
  },
};

type WorkspaceChannels = NonNullable<ChannelsViewEncoded["workspace"]>;
type ChannelEncoded = WorkspaceChannels["channels"][number];

const general: ChannelEncoded = {
  id: "c-general",
  name: "general",
  visibility: "public",
  isGeneral: true,
  isInChannel: true,
  isCreator: false,
  memberCount: 4,
  conversation: null,
};

const channelsView = (extra: Partial<WorkspaceChannels> = {}): ChannelsViewEncoded => ({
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
    ...extra,
  },
});

type MessageEncoded = NonNullable<MessagesViewEncoded["channel"]>["messages"][number];

const message = (sequence: number, text: string): MessageEncoded => ({
  id: `m-${sequence}`,
  sequence,
  position: sequence,
  author: { userId: "u-grace", name: "Grace Hopper" },
  isOwn: false,
  text,
  sentAt: "2026-11-25T09:00:00.000Z",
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
    messages,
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

type WorkspaceLive = NonNullable<LiveViewEncoded["workspace"]>;

const liveView = (extra: Partial<WorkspaceLive> = {}): LiveViewEncoded => ({
  _tag: "LiveView",
  workspace: {
    accountId: adaAccount.id,
    workspaceId: engineId,
    connection: "connected",
    presence: [
      { userId: adaAccount.id, presence: "online" },
      { userId: "u-grace", presence: "online" },
      { userId: "u-linus", presence: "away" },
    ],
    othersOffline: true,
    typing: { channelId: general.id, userIds: [], threads: [] },
    ...extra,
  },
});

const openMembers = async (user: ReturnType<typeof userEvent.setup>) => {
  const sidebar = await screen.findByRole("complementary", { name: "Workspace" });
  await user.click(await within(sidebar).findByRole("button", { name: "Members" }));
};

/** The presence dots of each person in `list`, by name, in order. */
const dotsIn = (list: HTMLElement) =>
  within(list)
    .getAllByRole("listitem")
    .map((row) => {
      const name = people.find((person) => row.textContent?.includes(person.name))?.name;
      const dot = within(row).queryByRole("img");
      return [name, dot?.getAttribute("aria-label") ?? null];
    });

describe("Presence dots", () => {
  it("show on the Members page, offline for those the room says nothing about", async () => {
    const user = userEvent.setup();
    const zeke = stubZeke({
      view: oneAccount,
      workspaces: workspacesAs("owner"),
      members: membersView,
      channels: channelsView(),
      live: liveView(),
    });
    render(<App />);
    await openMembers(user);
    const list = await screen.findByRole("list", { name: "People" });
    expect(dotsIn(list)).toEqual([
      ["Ada Lovelace", "Online"],
      ["Grace Hopper", "Online"],
      ["Linus Torvalds", "Away"],
      ["Alan Turing", "Offline"],
    ]);

    // The connection drops: no dots rather than stale ones.
    act(() =>
      zeke.pushLive(liveView({ connection: "connecting", presence: null, othersOffline: false })),
    );
    expect(dotsIn(list).map(([, dot]) => dot)).toEqual([null, null, null, null]);
  });

  it("show no dot, for a guest, on people the room does not tell them about", async () => {
    const user = userEvent.setup();
    stubZeke({
      view: oneAccount,
      workspaces: workspacesAs("guest"),
      members: membersView,
      channels: channelsView(),
      live: liveView({ othersOffline: false }),
    });
    render(<App />);
    await openMembers(user);
    const list = await screen.findByRole("list", { name: "People" });
    expect(dotsIn(list).at(-1)).toEqual(["Alan Turing", null]);
  });

  it("show in a channel's people list", async () => {
    const user = userEvent.setup();
    stubZeke({
      view: oneAccount,
      workspaces: workspacesAs("owner"),
      members: membersView,
      channels: channelsView({
        people: {
          channelId: general.id,
          status: "loaded",
          people: people.slice(0, 3).map(({ userId, name, email, image, role, isYou }) => ({
            userId,
            name,
            email,
            image,
            role,
            isYou,
          })),
        },
      }),
      messages: messagesView([]),
      live: liveView(),
    });
    render(<App />);
    await user.click(await screen.findByRole("button", { name: "4 people" }));
    const dialog = await screen.findByRole("complementary", { name: "Channel details" });
    const list = await within(dialog).findByRole("list", { name: "People in this channel" });
    expect(dotsIn(list)).toEqual([
      ["Ada Lovelace", "Online"],
      ["Grace Hopper", "Online"],
      ["Linus Torvalds", "Away"],
    ]);
  });

  it("show nowhere else, such as beside a message's author", async () => {
    stubZeke({
      view: oneAccount,
      workspaces: workspacesAs("owner"),
      members: membersView,
      channels: channelsView(),
      messages: messagesView([message(1, "Hello")]),
      live: liveView(),
    });
    render(<App />);
    const list = await screen.findByRole("region", { name: "Messages in #general" });
    expect(within(list).queryAllByRole("img", { name: /Online|Away|Offline/ })).toEqual([]);
  });
});

const renderChannel = (live: LiveViewEncoded) => {
  const zeke = stubZeke({
    view: oneAccount,
    workspaces: workspacesAs("member"),
    members: membersView,
    channels: channelsView(),
    messages: messagesView([message(1, "Hello")]),
    live,
  });
  render(<App />);
  return zeke;
};
const typingLine = () =>
  screen
    .getByRole("main")
    .querySelector(
      "[aria-live=polite]:not([data-file-problems]):not([data-download-announcements])",
    );

describe("Typing", () => {
  it("pairs who is typing on the left with the keys on the right, in one row that keeps its place", async () => {
    const zeke = renderChannel(liveView());
    await screen.findByRole("textbox", { name: "Message #general" });
    const hint = screen.getByText("Enter to send · Shift+Enter for new line");
    const row = hint.parentElement;
    expect(row?.className).toContain("h-[18px]");
    act(() =>
      zeke.pushLive(
        liveView({ typing: { channelId: general.id, userIds: ["u-grace"], threads: [] } }),
      ),
    );
    // The typing words come first (the second copy is the screen readers'),
    // the keys last; the same row and hint stay.
    expect(row?.firstElementChild?.textContent).toBe("Grace Hopper is typing…");
    expect(row?.lastElementChild).toBe(hint);
    expect(screen.getByText("Enter to send · Shift+Enter for new line")).toBe(hint);
  });

  it("says who is typing under the text box, by name, and keeps its place when nobody is", async () => {
    const zeke = renderChannel(liveView());
    await screen.findByRole("textbox", { name: "Message #general" });
    // The line is there, empty, so its height is kept.
    expect(typingLine()?.textContent).toBe("");
    act(() =>
      zeke.pushLive(
        liveView({ typing: { channelId: general.id, userIds: ["u-grace"], threads: [] } }),
      ),
    );
    expect(typingLine()?.textContent).toBe("Grace Hopper is typing…");
    act(() =>
      zeke.pushLive(
        liveView({
          typing: { channelId: general.id, userIds: ["u-grace", "u-linus"], threads: [] },
        }),
      ),
    );
    expect(typingLine()?.textContent).toBe("Grace Hopper and Linus Torvalds are typing…");
    act(() =>
      zeke.pushLive(
        liveView({
          typing: { channelId: general.id, userIds: ["u-grace", "u-linus", "u-alan"], threads: [] },
        }),
      ),
    );
    expect(typingLine()?.textContent).toBe("Several people are typing…");
    // Typing in another channel does not show here.
    act(() =>
      zeke.pushLive(
        liveView({ typing: { channelId: "c-other", userIds: ["u-grace"], threads: [] } }),
      ),
    );
    expect(typingLine()?.textContent).toBe("");
  });

  it("tells the main process while the person types, and when the box empties or the message is sent", async () => {
    const user = userEvent.setup();
    const zeke = renderChannel(liveView());
    const box = await screen.findByRole("textbox", { name: "Message #general" });
    await user.type(box, "Hi");
    await user.clear(box);
    await user.type(box, "Yo{Enter}");
    const reports = zeke.liveCalls
      .filter((call) => call.name === "reportTyping")
      .map((call) => call.arguments);
    const at = [adaAccount.id, engineId, general.id];
    expect(reports).toEqual([
      [...at, true],
      [...at, true],
      [...at, false],
      [...at, true],
      [...at, true],
      [...at, false],
    ]);
  });
});

describe("The connection", () => {
  it("says Reconnecting… quietly, once, at the sidebar's foot while it is down for long, and nothing while it connects", async () => {
    const zeke = stubZeke({
      view: oneAccount,
      workspaces: workspacesAs("member"),
      channels: channelsView(),
      live: liveView({ connection: "connecting", presence: null }),
    });
    render(<App />);
    const sidebar = await screen.findByRole("complementary", { name: "Workspace" });
    expect(screen.queryByText("Reconnecting…")).toBeNull();
    act(() => zeke.pushLive(liveView({ connection: "reconnecting", presence: null })));
    const lines = screen.getAllByText("Reconnecting…");
    expect(lines).toHaveLength(1);
    const line = lines[0]!;
    expect(line.getAttribute("role")).toBe("status");
    // Under the sidebar, in the column's foot, not inside it.
    expect(sidebar.contains(line)).toBe(false);
    expect(sidebar.parentElement?.contains(line)).toBe(true);
    expect(screen.queryByRole("alert")).toBeNull();
    act(() => zeke.pushLive(liveView()));
    expect(screen.queryByText("Reconnecting…")).toBeNull();
    // A view about another workspace says nothing about this one.
    act(() =>
      zeke.pushLive({
        ...emptyLive,
        workspace: { ...liveView().workspace!, workspaceId: "w-other", connection: "reconnecting" },
      }),
    );
    expect(screen.queryByText("Reconnecting…")).toBeNull();
  });

  it("shows a message as soon as the main process pushes it, without focus or a reload", async () => {
    const zeke = stubZeke({
      view: oneAccount,
      workspaces: workspacesAs("member"),
      channels: channelsView(),
      messages: messagesView([message(1, "Hello")]),
      live: liveView(),
    });
    render(<App />);
    const list = await screen.findByRole("region", { name: "Messages in #general" });
    act(() => zeke.pushMessages(messagesView([message(1, "Hello"), message(2, "Live hello")])));
    expect(within(list).getByText("Live hello")).toBeTruthy();
    expect(zeke.messageCalls.filter((call) => call.name === "refreshMessages")).toEqual([]);
  });

  it("reports use at most every 30 seconds, and reconnects when the window gets focus", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-11-25T12:00:00.000Z"));
    const zeke = stubZeke({
      view: oneAccount,
      workspaces: workspacesAs("member"),
      channels: channelsView(),
      live: liveView(),
    });
    render(<App />);
    await screen.findByRole("complementary", { name: "Workspace" });
    const uses = () => zeke.liveCalls.filter((call) => call.name === "reportLiveUse").length;
    fireEvent.pointerDown(document.body);
    fireEvent.keyDown(document.body, { key: "a" });
    expect(uses()).toBe(1);
    vi.setSystemTime(new Date("2026-11-25T12:00:29.000Z"));
    fireEvent.keyDown(document.body, { key: "a" });
    expect(uses()).toBe(1);
    vi.setSystemTime(new Date("2026-11-25T12:00:30.000Z"));
    fireEvent.pointerDown(document.body);
    expect(uses()).toBe(2);
    fireEvent.focus(window);
    expect(zeke.liveCalls.filter((call) => call.name === "refreshLive")).toHaveLength(1);
  });
});
