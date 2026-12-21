// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { userEvent } from "@testing-library/user-event";
import { button as buttonPrimitive } from "@ui-sdk/core/button";
import { mount } from "@ui-sdk/core/testing";
import type {
  ChannelsViewEncoded,
  LiveViewEncoded,
  MessagesViewEncoded,
  WorkspaceRole,
  WorkspacesViewEncoded,
} from "@zeke/shared";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { App } from "../src/renderer/App.tsx";
import { loadEmojiNames } from "../src/renderer/lib/emojiNames.ts";
import { formatTime } from "../src/renderer/lib/messageGroups.ts";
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
 * Threads in the window: "Reply in thread", the line under a message with
 * replies, the mark on a reply shown in the main list, and the panel with
 * its replies, its text box and its typing line. The fake main process
 * (`fakeZeke.tsx`) opens and closes threads as the real one does when a
 * test gives no answer of its own.
 */

installDialogShims();

// The emoji's names, which the quick reactions say, loaded before any row draws.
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

const oneAccount = { ...emptyView, accounts: [adaAccount] };
const engineId = "w-engine";

const workspacesAs = (role: WorkspaceRole = "member"): WorkspacesViewEncoded => ({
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

type WorkspaceChannels = NonNullable<ChannelsViewEncoded["workspace"]>;
type ChannelEncoded = WorkspaceChannels["channels"][number];
type ChannelMessages = NonNullable<MessagesViewEncoded["channel"]>;
type MessageEncoded = ChannelMessages["messages"][number];
type OpenThread = NonNullable<ChannelMessages["thread"]>;
type UnsentRow = ChannelMessages["unsent"][number];
type Author = MessageEncoded["author"];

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

const ada = { userId: adaAccount.id, name: "Ada Lovelace" };
const grace = { userId: "u-grace", name: "Grace Hopper" };
const alan = { userId: "u-alan", name: "Alan Turing" };

const general = channel("c-general", "general");
const design = channel("c-design", "design");
const lounge = channel("c-lounge", "lounge", { isInChannel: false });

/** A conversation of Ada and `others`; none is the notes. */
const conversation = (id: string, others: ReadonlyArray<{ userId: string; name: string }>) =>
  channel(id, "", {
    visibility: "private",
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

const notes = conversation("d-notes", []);
const withGrace = conversation("d-grace", [grace]);

const channelsView = (
  selected: ChannelEncoded = general,
  extra: Partial<WorkspaceChannels> = {},
): ChannelsViewEncoded => ({
  ...emptyChannels,
  workspace: {
    accountId: adaAccount.id,
    workspaceId: engineId,
    status: "loaded",
    channels: [general, design, notes, withGrace],
    selectedChannelId: selected.id,
    viewedChannel: null,
    people: null,
    browse: null,
    candidates: null,
    ...extra,
  },
});

const message = (
  sequence: number,
  text: string,
  extra: Partial<MessageEncoded> = {},
  author: Author = grace,
): MessageEncoded => ({
  id: `m-${sequence}`,
  sequence,
  position: sequence,
  author,
  isOwn: author?.userId === adaAccount.id,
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

const summary = (replyCount: number, lastReplyAt = "2026-11-25T11:14:00.000Z") => ({
  replyCount,
  lastReplyAt,
  lastReplySequence: 10 + replyCount,
  recentRepliers: [{ userId: grace.userId, name: grace.name }],
  following: false,
  lastSeenSequence: 0,
  hasNew: false,
});

/** A reply to `parent`, shown in the main list too when `alsoInChannel`. */
const reply = (
  sequence: number,
  text: string,
  parent: MessageEncoded,
  alsoInChannel = false,
  author: Author = grace,
): MessageEncoded =>
  message(
    sequence,
    text,
    {
      reply: {
        parentMessageId: parent.id,
        parentSequence: parent.sequence,
        parentExcerpt: parent.text.slice(0, 80),
        parentExcerptCut: parent.text.length > 80,
        alsoInChannel,
      },
    },
    author,
  );

const shipIt = message(1, "Shall we ship it?", { thread: summary(3) });
const lunch = message(2, "Lunch?");

const messagesView = (
  extra: Partial<ChannelMessages> = {},
  forChannel: ChannelEncoded = general,
): MessagesViewEncoded => ({
  ...emptyMessages,
  channel: {
    accountId: adaAccount.id,
    workspaceId: engineId,
    channelId: forChannel.id,
    status: "loaded",
    messages: [shipIt, lunch],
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
    ...extra,
  },
});

const openThread = (
  parent: MessageEncoded | null,
  extra: Partial<OpenThread> = {},
): OpenThread => ({
  parentMessageId: parent?.id ?? "m-1",
  parent,
  replies: [],
  status: "loaded",
  hasOlder: false,
  olderStatus: "idle",
  unsent: [],
  newAfterSequence: null,
  following: false,
  ...extra,
});

/** The messages view with the thread of `shipIt` open, holding `replies`. */
const withThread = (extra: Partial<OpenThread> = {}, view: Partial<ChannelMessages> = {}) =>
  messagesView({ thread: openThread(shipIt, extra), ...view });

const unsentRow = (
  clientMessageId: string,
  text: string,
  status: UnsentRow["status"] = "waiting",
  replyTo: UnsentRow["reply"] = null,
): UnsentRow => ({
  clientMessageId,
  text,
  status,
  problem: status === "not-sent" ? "This message can't be replied to." : null,
  canDelete: status === "not-sent",
  canTryAgain: status === "not-sent",
  authorName: "Ada Lovelace",
  reply: replyTo,
});

const replyTo = (parent: MessageEncoded, alsoInChannel = false) => ({
  parentMessageId: parent.id,
  parentExcerpt: parent.text,
  parentExcerptCut: false,
  alsoInChannel,
});

const liveView = (
  typing: NonNullable<LiveViewEncoded["workspace"]>["typing"],
): LiveViewEncoded => ({
  _tag: "LiveView",
  workspace: {
    accountId: adaAccount.id,
    workspaceId: engineId,
    connection: "connected",
    presence: [],
    othersOffline: false,
    typing,
  },
});

function renderThreads(
  options: Partial<Parameters<typeof stubZeke>[0]> & {
    messages: MessagesViewEncoded;
    selected?: ChannelEncoded;
  },
) {
  const zeke = stubZeke({
    view: oneAccount,
    workspaces: workspacesAs(),
    channels: channelsView(options.selected),
    ...options,
  });
  render(<App />);
  return zeke;
}

const mainList = (name = "#general") =>
  screen.findByRole("region", { name: `Messages in ${name}` });
const panel = () => screen.getByRole("complementary", { name: "Thread" });
const findPanel = () => screen.findByRole("complementary", { name: "Thread" });
const queryPanel = () => screen.queryByRole("complementary", { name: "Thread" });
const panelBox = () =>
  within(panel()).getByRole<HTMLTextAreaElement>("textbox", { name: "Reply in thread" });
const rowOf = (list: HTMLElement, text: string) =>
  within(list)
    .getAllByRole("listitem")
    .find((item) => item.textContent?.includes(text))!;
const callsNamed = (zeke: ReturnType<typeof stubZeke>, name: string) =>
  zeke.messageCalls.filter((call) => call.name === name).map((call) => call.arguments);
const at = [adaAccount.id, engineId, general.id];
const followCalls = (zeke: ReturnType<typeof stubZeke>) =>
  zeke.threadCalls.filter((call) => call.name === "setThreadFollow").map((call) => call.args);

/** Points at `row`, which mounts the bar over its message, and gives the bar. */
async function barAt(user: ReturnType<typeof userEvent.setup>, row: HTMLElement) {
  await user.hover(row);
  return within(row).getByRole("toolbar", { name: "Message actions" });
}

/** Clicks Reply in thread in the bar of `row`, pointing at the row first. */
async function replyInThread(user: ReturnType<typeof userEvent.setup>, row: HTMLElement) {
  await user.click(within(await barAt(user, row)).getByRole("button", { name: "Reply in thread" }));
}

/** The bar over `row`'s message, which must have it already. */
const barOf = (row: HTMLElement) => within(row).getByRole("toolbar", { name: "Message actions" });

const allBars = (list: HTMLElement) =>
  within(list).queryAllByRole("toolbar", { name: "Message actions" });

describe("Reply in thread", () => {
  it("is on every written message, opens its thread in the panel, and gives the panel's text box the focus", async () => {
    const zeke = renderThreads({ messages: messagesView() });
    const list = await mainList();
    const lunchRow = rowOf(list, "Lunch?");
    expect(queryPanel()).toBeNull();
    const user = userEvent.setup();
    await replyInThread(user, lunchRow);
    expect(callsNamed(zeke, "openThread")).toEqual([[...at, lunch.id]]);
    const shown = await findPanel();
    expect(within(shown).getByText("#general")).toBeTruthy();
    expect(within(shown).getByText("Lunch?")).toBeTruthy();
    expect(document.activeElement).toBe(panelBox());
    // The main list stays usable beside it.
    await barAt(user, rowOf(list, "Shall we ship it?"));
    expect(within(list).getAllByRole("button", { name: "Reply in thread" })).toHaveLength(1);
    expect(screen.getByRole("textbox", { name: "Message #general" })).toBeTruthy();
  });

  it("mounts one bar in the list, on the row under the pointer", async () => {
    renderThreads({ messages: messagesView() });
    const list = await mainList();
    expect(allBars(list)).toEqual([]);
    const user = userEvent.setup();
    const bar = await barAt(user, rowOf(list, "Lunch?"));
    expect(allBars(list)).toEqual([bar]);
    await barAt(user, rowOf(list, "Shall we ship it?"));
    expect(allBars(list)).toHaveLength(1);
    expect(within(rowOf(list, "Lunch?")).queryByRole("toolbar")).toBeNull();
    // Rows stay laid out without `content-visibility: auto`, so the bar is never clipped.
    expect(rowOf(list, "Shall we ship it?").className).not.toContain("content-visibility");
    expect(rowOf(list, "Lunch?").className).not.toContain("content-visibility");
    await user.unhover(rowOf(list, "Shall we ship it?"));
    await waitFor(() => expect(allBars(list)).toEqual([]));
  });

  it("is reached from the keyboard: Tab into a row brings its bar, on its first button", async () => {
    renderThreads({ messages: messagesView() });
    const list = await mainList();
    const lunchRow = rowOf(list, "Lunch?");
    // Each row holds one plain button in the bar's place, out of sight.
    const standIn = within(lunchRow).getByRole("button", { name: "Message actions" });
    expect(standIn.className).toContain("sr-only");
    act(() => standIn.focus());
    const bar = within(lunchRow).getByRole("toolbar", { name: "Message actions" });
    // The first is the first quick reaction.
    expect(document.activeElement).toBe(
      within(bar).getByRole("button", { name: "React with thumbs up" }),
    );
    expect(allBars(list)).toEqual([bar]);
  });

  it("is on no history line and no unsent message", async () => {
    const line = message(
      3,
      "",
      {
        event: { people: [grace], sharedHistory: true },
      },
      ada,
    );
    renderThreads({
      selected: withGrace,
      messages: messagesView(
        { messages: [line], unsent: [unsentRow("q-1", "Not yet", "waiting")] },
        withGrace,
      ),
    });
    const list = await mainList("Grace Hopper");
    expect(within(list).getAllByRole("listitem")).toHaveLength(2);
    const user = userEvent.setup();
    for (const row of within(list).getAllByRole("listitem")) {
      await user.hover(row);
      expect(within(list).queryByRole("button", { name: "Reply in thread" })).toBeNull();
    }
  });

  it("on a reply shown in the main list opens the thread it belongs to", async () => {
    const alsoSent = reply(5, "Yes, today", shipIt, true);
    const zeke = renderThreads({ messages: messagesView({ messages: [shipIt, lunch, alsoSent] }) });
    const list = await mainList();
    const user = userEvent.setup();
    await replyInThread(user, rowOf(list, "Yes, today"));
    expect(callsNamed(zeke, "openThread")).toEqual([[...at, shipIt.id]]);
    expect(within(await findPanel()).getByText("Shall we ship it?")).toBeTruthy();
  });
});

const buttonNames = (bar: HTMLElement) =>
  within(bar)
    .getAllByRole("button")
    .map((button) => button.getAttribute("aria-label"));

describe("The bar over a message", () => {
  it("holds Reply in thread, Save for later and More in the main list, no Reply in the panel", async () => {
    renderThreads({ messages: withThread({ replies: [reply(11, "Ship it", shipIt)] }) });
    const list = await mainList();
    const user = userEvent.setup();
    // After the reactions' part (`message-reactions.tsx`).
    const reactions = [
      "React with thumbs up",
      "React with check mark button",
      "React with party popper",
      "Add reaction",
    ];
    expect(buttonNames(await barAt(user, rowOf(list, "Lunch?")))).toEqual([
      ...reactions,
      "Reply in thread",
      "Save for later",
      "More",
    ]);
    expect(buttonNames(await barAt(user, rowOf(list, "Shall we ship it?")))).toEqual([
      ...reactions,
      "Reply in thread",
      "Save for later",
      "More",
    ]);
    const shown = await findPanel();
    // The parent and the reply: no Reply in thread, the thread being open already.
    for (const row of within(shown).getAllByRole("listitem")) {
      expect(buttonNames(await barAt(user, row))).toEqual([...reactions, "Save for later", "More"]);
    }
  });

  it("names its buttons by what their tooltips show", async () => {
    renderThreads({ messages: messagesView() });
    const user = userEvent.setup();
    const bar = await barAt(user, rowOf(await mainList(), "Lunch?"));
    await user.hover(within(bar).getByRole("button", { name: "Reply in thread" }));
    expect(await screen.findByRole("tooltip", { name: "Reply in thread" })).toBeTruthy();
    await user.hover(within(bar).getByRole("button", { name: "More" }));
    expect(await screen.findByRole("tooltip", { name: "More" })).toBeTruthy();
  });

  it("is one tab stop after the row's controls, with the arrow keys between its buttons", async () => {
    renderThreads({ messages: messagesView() });
    const list = await mainList();
    const shipRow = rowOf(list, "Shall we ship it?");
    const user = userEvent.setup();
    within(shipRow)
      .getByRole("button", { name: /3 replies/ })
      .focus();
    await user.tab();
    expect(document.activeElement).toBe(
      within(barOf(shipRow)).getByRole("button", { name: "React with thumbs up" }),
    );
    await user.keyboard("{ArrowRight}");
    expect(document.activeElement).toBe(
      within(barOf(shipRow)).getByRole("button", { name: "React with check mark button" }),
    );
    await user.keyboard("{End}");
    expect(document.activeElement).toBe(
      within(barOf(shipRow)).getByRole("button", { name: "More" }),
    );
    await user.tab();
    // The next row's bar, which came with the focus: the one bar in the list.
    expect(document.activeElement).toBe(
      within(barOf(rowOf(list, "Lunch?"))).getByRole("button", { name: "React with thumbs up" }),
    );
    expect(allBars(list)).toHaveLength(1);
    // Back: Shift+Tab leaves the bar for the row's own controls.
    await user.tab({ shift: true });
    expect(document.activeElement?.closest("[data-message-id]")).toBe(shipRow);
  });

  it("opens the thread with Reply in thread", async () => {
    const zeke = renderThreads({ messages: messagesView() });
    const user = userEvent.setup();
    await replyInThread(user, rowOf(await mainList(), "Lunch?"));
    expect(callsNamed(zeke, "openThread")).toEqual([[...at, lunch.id]]);
    expect(within(await findPanel()).getByText("Lunch?")).toBeTruthy();
  });

  it("copies the text as written, each mention as it shows, from More's Copy text", async () => {
    const mentioning = message(
      3,
      "*Ready*, <@u-grace>? Ask <@u-gone> and <!here>\nthen `<@u-grace>`",
      {
        mentions: { people: [grace], channel: false, here: true },
      },
    );
    renderThreads({ messages: messagesView({ messages: [shipIt, lunch, mentioning] }) });
    const row = rowOf(await mainList(), "Ready");
    const user = userEvent.setup();
    const more = within(await barAt(user, row)).getByRole("button", { name: "More" });
    await user.click(more);
    const menu = await screen.findByRole("menu");
    expect(more.getAttribute("aria-expanded")).toBe("true");
    expect(
      within(menu)
        .getAllByRole("menuitem")
        .map((item) => item.textContent),
    ).toEqual([
      "Copy link",
      "Copy text",
      "Save for laterS",
      "Remind me about this",
      "Pin to #generalP",
      "Mark unreadU",
    ]);
    await user.click(within(menu).getByRole("menuitem", { name: "Copy text" }));
    expect(await navigator.clipboard.readText()).toBe(
      "*Ready*, @Grace Hopper? Ask @unknown and @here\nthen `<@u-grace>`",
    );
    await waitFor(() => expect(screen.queryByRole("menu")).toBeNull());
  });

  it("keeps the bar shown while its menu is open", async () => {
    renderThreads({ messages: messagesView() });
    const list = await mainList();
    const row = rowOf(list, "Lunch?");
    const user = userEvent.setup();
    await user.click(within(await barAt(user, row)).getByRole("button", { name: "More" }));
    await screen.findByRole("menu");
    // The pointer goes to another row: the bar stays with the open menu.
    await user.hover(rowOf(list, "Shall we ship it?"));
    expect(allBars(list)).toEqual([barOf(row)]);
    await user.keyboard("{Escape}");
    await waitFor(() => expect(screen.queryByRole("menu")).toBeNull());
  });

  it("is on no history line and no unsent message", async () => {
    const line = message(3, "", { event: { people: [grace], sharedHistory: true } }, ada);
    renderThreads({
      selected: withGrace,
      messages: messagesView(
        {
          messages: [line],
          unsent: [unsentRow("q-1", "Not yet", "waiting"), unsentRow("q-2", "Nope", "not-sent")],
        },
        withGrace,
      ),
    });
    const list = await mainList("Grace Hopper");
    expect(within(list).getAllByRole("listitem")).toHaveLength(3);
    const user = userEvent.setup();
    for (const row of within(list).getAllByRole("listitem")) {
      await user.hover(row);
      expect(within(list).queryByRole("toolbar")).toBeNull();
      expect(within(list).queryByRole("button", { name: "Message actions" })).toBeNull();
    }
    // The message not sent keeps its own actions.
    expect(within(rowOf(list, "Nope")).getByRole("button", { name: "Try again" })).toBeTruthy();
  });
});

describe("The line under a message with replies", () => {
  it("says how many replies and when the last came, follows the view, and opens the thread", async () => {
    const one = message(1, "Shall we ship it?", { thread: summary(1) });
    const zeke = renderThreads({ messages: messagesView({ messages: [one, lunch] }) });
    const list = await mainList();
    const time = formatTime("2026-11-25T11:14:00.000Z");
    expect(within(list).getByRole("button", { name: `1 reply · Last reply ${time}` })).toBeTruthy();
    // No line under a message without replies.
    expect(
      within(rowOf(list, "Lunch?")).queryByRole("button", { name: /repl(y|ies) ·/ }),
    ).toBeNull();

    const later = "2026-11-25T11:40:00.000Z";
    act(() =>
      zeke.pushMessages(messagesView({ messages: [{ ...one, thread: summary(3, later) }, lunch] })),
    );
    const line = within(list).getByRole("button", {
      name: `3 replies · Last reply ${formatTime(later)}`,
    });
    const user = userEvent.setup();
    await user.click(line);
    expect(callsNamed(zeke, "openThread")).toEqual([[...at, one.id]]);
    expect(await findPanel()).toBeTruthy();
  });

  it("says the day of a last reply on another day", async () => {
    const yesterday = message(1, "Shall we ship it?", {
      thread: summary(2, "2026-11-24T09:05:00.000Z"),
    });
    const older = message(2, "Lunch?", { thread: summary(4, "2026-11-20T09:05:00.000Z") });
    const lastYear = message(3, "Hello", { thread: summary(5, "2025-11-20T09:05:00.000Z") });
    renderThreads({ messages: messagesView({ messages: [yesterday, older, lastYear] }) });
    const list = await mainList();
    expect(
      within(list).getByRole("button", {
        name: `2 replies · Last reply yesterday at ${formatTime("2026-11-24T09:05:00.000Z")}`,
      }),
    ).toBeTruthy();
    expect(
      within(list).getByRole("button", { name: "4 replies · Last reply 20 Nov" }),
    ).toBeTruthy();
    expect(
      within(list).getByRole("button", { name: "5 replies · Last reply 20 Nov 2025" }),
    ).toBeTruthy();
  });

  it("says when the person's replies there wait or were not sent, also with no reply saved yet", async () => {
    const zeke = renderThreads({
      messages: messagesView({
        unsentReplies: [
          { parentMessageId: shipIt.id, waiting: 1, notSent: 2 },
          { parentMessageId: lunch.id, waiting: 0, notSent: 1 },
        ],
      }),
    });
    const list = await mainList();
    const time = formatTime("2026-11-25T11:14:00.000Z");
    expect(
      within(list).getByRole("button", {
        name: `3 replies · Last reply ${time} · 1 reply waiting to send · 2 replies not sent`,
      }),
    ).toBeTruthy();
    const user = userEvent.setup();
    await user.click(within(list).getByRole("button", { name: "1 reply not sent" }));
    expect(callsNamed(zeke, "openThread")).toEqual([[...at, lunch.id]]);
  });
});

/** The avatars' letters in a reply line, in order: a deleted account shows "?". */
const avatarLetters = (line: HTMLElement) =>
  [...line.querySelectorAll('[data-slot="avatar"]')].map((avatar) => avatar.textContent);

describe("The reply line's repliers, New and View thread", () => {
  const time = formatTime("2026-11-25T11:14:00.000Z");

  it("shows the recent repliers newest first, a deleted account as ?, and New when there is news", async () => {
    const busyThread = {
      ...summary(3),
      recentRepliers: [
        { userId: alan.userId, name: alan.name },
        { userId: "u-gone", name: null },
        { userId: grace.userId, name: grace.name },
      ],
      hasNew: true,
    };
    const busy = message(1, "Shall we ship it?", { thread: busyThread });
    const zeke = renderThreads({ messages: messagesView({ messages: [busy, lunch] }) });
    const list = await mainList();
    const line = within(list).getByRole("button", {
      name: `3 replies · new replies · Last reply ${time}`,
    });
    expect(avatarLetters(line)).toEqual(["A", "?", "G"]);
    expect(within(line).getByText("New")).toBeTruthy();

    // Seen: no New, and the name says no new replies.
    act(() =>
      zeke.pushMessages(
        messagesView({ messages: [{ ...busy, thread: { ...busyThread, hasNew: false } }, lunch] }),
      ),
    );
    const seen = within(list).getByRole("button", { name: `3 replies · Last reply ${time}` });
    expect(within(seen).queryByText("New")).toBeNull();
  });

  it("holds View thread for hover and keyboard focus, and keeps its name and its button", async () => {
    const zeke = renderThreads({ messages: messagesView({ messages: [shipIt, lunch] }) });
    const list = await mainList();
    const line = within(list).getByRole("button", { name: `3 replies · Last reply ${time}` });
    // Both texts are drawn, one shown by CSS at a time, so the line keeps its height.
    expect(within(line).getByText(`Last reply ${time}`)).toBeTruthy();
    expect(within(line).getByText("View thread")).toBeTruthy();

    // Hovered or focused, the name still says what the thread holds.
    const user = userEvent.setup();
    await user.hover(line);
    expect(line.getAttribute("aria-label")).toBe(`3 replies · Last reply ${time}`);
    act(() => line.focus());
    await user.keyboard("{Enter}");
    expect(callsNamed(zeke, "openThread")).toEqual([[...at, shipIt.id]]);
  });
});

describe("The mark on a reply shown in the main list", () => {
  it("shows the start of the message it answers as plain text, and opens the thread", async () => {
    const hostile = message(1, "**Bold**   <img src=x onerror=alert(1)>\n\nnext line", {
      thread: summary(1),
    });
    const long = message(2, "a ".repeat(60));
    const zeke = renderThreads({
      messages: messagesView({
        messages: [
          hostile,
          long,
          reply(3, "Agreed", hostile, true),
          reply(4, "Long one", long, true),
        ],
      }),
    });
    const list = await mainList();
    const mark = within(list).getByRole("button", {
      name: "replied to a thread: **Bold** <img src=x onerror=alert(1)> next line",
    });
    // Characters, never Markdown or HTML.
    expect(mark.querySelector("strong, img")).toBeNull();
    expect(list.querySelector("img")).toBeNull();
    // A parent longer than the excerpt is marked as cut.
    expect(
      within(list).getByRole("button", { name: `replied to a thread: ${"a ".repeat(40).trim()}…` }),
    ).toBeTruthy();
    const user = userEvent.setup();
    await user.click(mark);
    expect(callsNamed(zeke, "openThread")).toEqual([[...at, hostile.id]]);
  });

  it("is on an unsent reply sent with Also send to, with the channel's unsent messages", async () => {
    const zeke = renderThreads({
      messages: messagesView({
        unsent: [unsentRow("q-1", "On its way", "waiting", replyTo(shipIt, true))],
        unsentReplies: [{ parentMessageId: shipIt.id, waiting: 1, notSent: 0 }],
      }),
    });
    const list = await mainList();
    const row = rowOf(list, "On its way");
    expect(row.textContent).toContain("Waiting to send");
    const user = userEvent.setup();
    await user.hover(row);
    expect(within(row).queryByRole("button", { name: "Reply in thread" })).toBeNull();
    await user.click(
      within(row).getByRole("button", { name: "replied to a thread: Shall we ship it?" }),
    );
    expect(callsNamed(zeke, "openThread")).toEqual([[...at, shipIt.id]]);
  });
});

describe("A search result's reply", () => {
  afterEach(() => {
    Reflect.deleteProperty(HTMLElement.prototype, "clientHeight");
  });

  it("is brought into view in its thread's panel and reported, never in the main list", async () => {
    // Lays out the lists (jsdom lays out nothing), so a reveal can scroll; and records it.
    Object.defineProperty(HTMLElement.prototype, "clientHeight", {
      configurable: true,
      get(this: HTMLElement) {
        return this.hasAttribute("data-list-scroller") ? 400 : 0;
      },
    });
    const scrolledTo: Array<string | undefined> = [];
    vi.spyOn(Element.prototype, "scrollIntoView").mockImplementation(function (this: Element) {
      scrolledTo.push(this instanceof HTMLElement ? this.dataset["messageId"] : undefined);
    });
    const older = reply(5, "The older reply found", shipIt);
    const replies = [
      older,
      ...Array.from({ length: 8 }, (_, index) => reply(6 + index, `Reply ${index}`, shipIt)),
    ];
    const zeke = renderThreads({ messages: withThread({ replies }) });
    await findPanel();
    await mainList();
    expect(scrolledTo).toEqual([]);

    act(() =>
      zeke.pushMessages(
        withThread(
          { replies },
          { reveal: { messageId: older.id, threadParentId: shipIt.id, id: 12 } },
        ),
      ),
    );
    await waitFor(() => expect(scrolledTo).toEqual([older.id]));
    expect(within(panel()).getByText("The older reply found")).toBeTruthy();
    await waitFor(() => expect(callsNamed(zeke, "revealHandled")).toEqual([[...at, 12]]));
  });

  it("of another thread is left to the main process, the main list taking nothing", async () => {
    Object.defineProperty(HTMLElement.prototype, "clientHeight", {
      configurable: true,
      get(this: HTMLElement) {
        return this.hasAttribute("data-list-scroller") ? 400 : 0;
      },
    });
    const scrolledTo: Array<string | undefined> = [];
    vi.spyOn(Element.prototype, "scrollIntoView").mockImplementation(function (this: Element) {
      scrolledTo.push(this instanceof HTMLElement ? this.dataset["messageId"] : undefined);
    });
    const zeke = renderThreads({ messages: withThread({ replies: [reply(5, "Here", shipIt)] }) });
    await findPanel();
    // Names a message of the main list, but as a reply of another thread.
    act(() =>
      zeke.pushMessages(
        withThread(
          { replies: [reply(5, "Here", shipIt)] },
          { reveal: { messageId: lunch.id, threadParentId: "m-other", id: 13 } },
        ),
      ),
    );
    await mainList();
    expect(scrolledTo).toEqual([]);
    expect(callsNamed(zeke, "revealHandled")).toEqual([]);
  });
});

describe("The thread panel", () => {
  it("shows the message, how many replies, and the replies in order, grouped as in the main list", async () => {
    renderThreads({
      messages: withThread({
        replies: [
          reply(5, "First", shipIt, false, ada),
          reply(6, "Second, grouped", shipIt, false, ada),
          reply(7, "Third", shipIt, true, grace),
        ],
      }),
    });
    const shown = await findPanel();
    expect(within(shown).getByText("Shall we ship it?")).toBeTruthy();
    expect(within(shown).getByText("3 replies")).toBeTruthy();
    const replies = within(within(shown).getByRole("list", { name: "Replies" })).getAllByRole(
      "listitem",
    );
    expect(replies.map((item) => item.textContent)).toEqual([
      expect.stringContaining("First"),
      expect.stringContaining("Second, grouped"),
      expect.stringContaining("Third"),
    ]);
    // The second is grouped with the first: no avatar of its own.
    expect(within(replies[0]!).getByText("A")).toBeTruthy();
    expect(within(replies[1]!).queryByText("A")).toBeNull();
    expect(within(replies[2]!).getByText("G")).toBeTruthy();
    // Replies in the panel offer no thread, and carry no mark.
    const user = userEvent.setup();
    await user.hover(replies[0]!);
    expect(within(replies[0]!).getByRole("toolbar")).toBeTruthy();
    expect(within(shown).queryByRole("button", { name: "Reply in thread" })).toBeNull();
    expect(within(shown).queryByRole("button", { name: /replied to a thread/ })).toBeNull();
    expect(within(shown).queryByRole("button", { name: /Last reply/ })).toBeNull();
  });

  it("loads older replies, says it is loading, and offers Try again after a failure", async () => {
    const replies = [reply(5, "Newest", shipIt)];
    const zeke = renderThreads({ messages: withThread({ replies, hasOlder: true }) });
    const shown = await findPanel();
    const user = userEvent.setup();
    await user.click(within(shown).getByRole("button", { name: "Load older replies" }));
    expect(callsNamed(zeke, "loadOlderReplies")).toEqual([[...at, shipIt.id]]);

    act(() => zeke.pushMessages(withThread({ replies, hasOlder: true, olderStatus: "loading" })));
    expect(within(panel()).getByRole("status").textContent).toBe("Loading older replies…");

    act(() => zeke.pushMessages(withThread({ replies, hasOlder: true, olderStatus: "failed" })));
    expect(within(panel()).getByRole("alert").textContent).toBe(
      "Zeke could not load older replies.",
    );
    await user.click(within(panel()).getByRole("button", { name: "Try again" }));
    expect(callsNamed(zeke, "loadOlderReplies")).toHaveLength(2);
  });

  it("anchors to the parent on parent resize, and to a reply when older replies prepend", async () => {
    let scrollHeight = 800;
    let parentHeight = 150;
    const resizeCallbacks = new Set<() => void>();
    vi.stubGlobal(
      "ResizeObserver",
      class {
        readonly #cb: () => void;
        constructor(cb: () => void) {
          this.#cb = cb;
        }
        observe() {
          resizeCallbacks.add(this.#cb);
        }
        disconnect() {
          resizeCallbacks.delete(this.#cb);
        }
      },
    );
    const scrollTops = new WeakMap<Element, number>();
    Object.defineProperty(HTMLElement.prototype, "clientHeight", {
      configurable: true,
      get(this: HTMLElement) {
        return this.hasAttribute("data-list-scroller") && this.closest("aside") !== null ? 400 : 0;
      },
    });
    Object.defineProperty(HTMLElement.prototype, "scrollHeight", {
      configurable: true,
      get(this: HTMLElement) {
        return this.hasAttribute("data-list-scroller") && this.closest("aside") !== null
          ? scrollHeight
          : 0;
      },
    });
    Object.defineProperty(HTMLElement.prototype, "scrollTop", {
      configurable: true,
      get(this: HTMLElement) {
        return scrollTops.get(this) ?? 0;
      },
      set(this: HTMLElement, value: number) {
        if (!this.hasAttribute("data-list-scroller") || this.closest("aside") === null) return;
        scrollTops.set(this, Math.min(Math.max(0, value), Math.max(0, scrollHeight - 400)));
      },
    });
    try {
      const newestReplies = Array.from({ length: 12 }, (_, index) =>
        reply(20 + index, `Reply ${20 + index}`, shipIt),
      );
      const zeke = renderThreads({
        messages: withThread({ replies: newestReplies, hasOlder: true }),
      });
      const shown = await findPanel();
      const scroller = shown.querySelector<HTMLElement>("[data-list-scroller]")!;
      vi.spyOn(Element.prototype, "getBoundingClientRect").mockImplementation(function (
        this: Element,
      ) {
        if (this === scroller) {
          return DOMRect.fromRect({ x: 0, y: 0, width: 400, height: 400 });
        }
        const rows = [...scroller.querySelectorAll<HTMLElement>("[data-message-id]")];
        const row = this.closest<HTMLElement>("[data-message-id]");
        if (row === null) {
          return DOMRect.fromRect({ x: 0, y: 0, width: 0, height: 0 });
        }
        const index = rows.indexOf(row);
        if (index === -1) {
          return DOMRect.fromRect({ x: 0, y: 0, width: 0, height: 0 });
        }
        // Parent row sits at y=0..parentHeight, replies start 50px below it (50px each).
        const top = index === 0 ? 0 : parentHeight + 50 + (index - 1) * 50;
        const height = index === 0 ? parentHeight : 50;
        if (this.hasAttribute("data-message-body")) {
          return DOMRect.fromRect({
            x: 0,
            y: top + 10 - scroller.scrollTop,
            width: 350,
            height: height - 20,
          });
        }
        if (this === row) {
          return DOMRect.fromRect({ x: 0, y: top - scroller.scrollTop, width: 400, height });
        }
        return DOMRect.fromRect({ x: 0, y: 0, width: 0, height: 0 });
      });

      // Scroll near the top while reading the parent (scrollTop=50 < parent bottom 150).
      scroller.scrollTop = 50;
      fireEvent.scroll(scroller);

      // A link preview appears at the bottom of the parent (+120px): parent's top did not
      // move, so reading the parent stays put instead of jumping down by 120px.
      parentHeight = 270;
      scrollHeight = 920;
      act(() => {
        for (const cb of resizeCallbacks) cb();
      });
      expect(scroller.scrollTop).toBe(50);

      // 4 older replies (200px) prepend below the parent: uses the reply prependAnchor so
      // Reply 20 stays anchored and scrollTop shifts 50 -> 250.
      const olderReplies = Array.from({ length: 4 }, (_, index) =>
        reply(16 + index, `Reply ${16 + index}`, shipIt),
      );
      scrollHeight = 1120;
      act(() =>
        zeke.pushMessages(
          withThread({ replies: [...olderReplies, ...newestReplies], hasOlder: false }),
        ),
      );
      expect(scroller.scrollTop).toBe(250);
    } finally {
      for (const name of ["scrollHeight", "clientHeight", "scrollTop"]) {
        Reflect.deleteProperty(HTMLElement.prototype, name);
      }
    }
  });

  it("says plainly while it loads, when it is not on this computer, and when there is no such thread", async () => {
    const zeke = renderThreads({
      messages: messagesView({ thread: openThread(null, { status: "loading" }) }),
    });
    expect(within(await findPanel()).getByRole("status").textContent).toBe("Loading the thread…");

    act(() =>
      zeke.pushMessages(messagesView({ thread: openThread(null, { status: "unreachable" }) })),
    );
    expect(within(panel()).getByRole("alert").textContent).toBe(
      "This thread is not on this computer yet, and Zeke could not reach the server to load it.",
    );
    expect(within(panel()).queryByRole("textbox")).toBeNull();
    const user = userEvent.setup();
    await user.click(within(panel()).getByRole("button", { name: "Try again" }));
    expect(callsNamed(zeke, "refreshMessages")).toEqual([[]]);

    act(() =>
      zeke.pushMessages(messagesView({ thread: openThread(null, { status: "not-found" }) })),
    );
    expect(panel().textContent).toContain("This thread is not in #general.");
    expect(within(panel()).queryByRole("textbox")).toBeNull();
    await user.click(within(panel()).getAllByRole("button", { name: "Close thread" }).at(-1)!);
    expect(callsNamed(zeke, "closeThread")).toEqual([at]);
    await waitFor(() => expect(queryPanel()).toBeNull());
  });

  it("shows the person's unsent replies whatever the thread's status, with Try again and Delete", async () => {
    const refused = unsentRow("u-1", "To nothing", "not-sent", replyTo(shipIt));
    const zeke = renderThreads({
      messages: messagesView({
        thread: openThread(null, { status: "not-found", unsent: [refused] }),
      }),
    });
    const user = userEvent.setup();
    for (const status of ["not-found", "unreachable", "loading"] as const) {
      act(() =>
        zeke.pushMessages(
          messagesView({ thread: openThread(null, { status, unsent: [refused] }) }),
        ),
      );
      const shown = await findPanel();
      expect(within(shown).getByText("To nothing")).toBeTruthy();
      expect(
        within(shown).getByRole("button", { name: "Try again", description: /To nothing/ }),
      ).toBeTruthy();
    }
    act(() =>
      zeke.pushMessages(
        messagesView({ thread: openThread(null, { status: "not-found", unsent: [refused] }) }),
      ),
    );
    await user.click(
      within(panel()).getByRole("button", { name: "Delete", description: /To nothing/ }),
    );
    expect(callsNamed(zeke, "deleteUnsentMessage")).toEqual([[...at, "u-1"]]);
  });

  it("keeps the replies it has when the server cannot be asked, with the quiet line", async () => {
    renderThreads({
      messages: withThread({ status: "unreachable", replies: [reply(5, "Kept", shipIt)] }),
    });
    const shown = await findPanel();
    expect(within(shown).getByText("Kept")).toBeTruthy();
    expect(within(shown).getByRole("status").textContent).toBe(
      "Zeke could not check for newer messages, so some may be missing.",
    );
    expect(within(shown).queryByRole("alert")).toBeNull();
  });

  it("closes with its button and with Escape, giving the focus back to what opened it", async () => {
    const zeke = renderThreads({ messages: messagesView() });
    const list = await mainList();
    const user = userEvent.setup();
    const lunchRow = rowOf(list, "Lunch?");
    const replyButton = () =>
      within(barOf(lunchRow)).getByRole("button", { name: "Reply in thread" });
    await replyInThread(user, lunchRow);
    await findPanel();
    // The pointer went to the panel, and the bar with it: closing brings
    // the row's bar back for the focus, on the same button.
    await user.click(within(panel()).getByRole("button", { name: "Close thread" }));
    await waitFor(() => expect(queryPanel()).toBeNull());
    expect(document.activeElement).toBe(replyButton());

    await user.click(replyButton());
    await findPanel();
    expect(document.activeElement).toBe(panelBox());
    await user.keyboard("{Escape}");
    await waitFor(() => expect(queryPanel()).toBeNull());
    expect(callsNamed(zeke, "closeThread")).toEqual([at, at]);
    expect(document.activeElement).toBe(replyButton());
  });

  it("marks the message it hangs under in the main list, and no reply shown there", async () => {
    const alsoSent = reply(5, "Yes, today", shipIt, true);
    const zeke = renderThreads({ messages: messagesView({ messages: [shipIt, lunch, alsoSent] }) });
    const list = await mainList();
    const openRows = () =>
      within(list)
        .getAllByRole("listitem")
        .filter((item) => item.dataset["threadOpen"] === "true");
    expect(openRows()).toEqual([]);

    act(() =>
      zeke.pushMessages(
        messagesView({ messages: [shipIt, lunch, alsoSent], thread: openThread(shipIt) }),
      ),
    );
    await findPanel();
    expect(openRows()).toEqual([rowOf(list, "Shall we ship it?")]);

    act(() =>
      zeke.pushMessages(
        messagesView({ messages: [shipIt, lunch, alsoSent], thread: openThread(lunch) }),
      ),
    );
    await waitFor(() => expect(openRows()).toEqual([rowOf(list, "Lunch?")]));
  });

  it("is replaced when another thread opens, and goes when the channel changes", async () => {
    const zeke = renderThreads({
      messages: withThread({ replies: [reply(5, "About shipping", shipIt)] }),
    });
    const shown = await findPanel();
    expect(within(shown).getByText("About shipping")).toBeTruthy();
    const user = userEvent.setup();
    await replyInThread(user, rowOf(await mainList(), "Lunch?"));
    await waitFor(() => expect(within(panel()).queryByText("About shipping")).toBeNull());
    expect(screen.getAllByRole("complementary", { name: "Thread" })).toHaveLength(1);
    expect(within(panel()).getByText("Lunch?")).toBeTruthy();

    // Another channel on screen: a view still about #general shows no thread.
    act(() => zeke.pushChannels(channelsView(design)));
    expect(queryPanel()).toBeNull();
    act(() => zeke.pushMessages(messagesView({}, design)));
    expect(await mainList("#design")).toBeTruthy();
    expect(queryPanel()).toBeNull();
  });
});

describe("The thread's text box", () => {
  it("sends a reply in the thread, also to the channel only when checked, and unchecks after each send", async () => {
    const zeke = renderThreads({ messages: withThread() });
    await findPanel();
    const user = userEvent.setup();
    const checkbox = within(panel()).getByRole("checkbox", { name: "Also send to #general" });
    expect(checkbox.getAttribute("aria-checked")).toBe("false");
    await user.type(panelBox(), "Plain{Enter}");
    await user.click(checkbox);
    expect(checkbox.getAttribute("aria-checked")).toBe("true");
    await user.type(panelBox(), "Also here{Enter}");
    await waitFor(() => expect(checkbox.getAttribute("aria-checked")).toBe("false"));
    expect(callsNamed(zeke, "sendMessage")).toEqual([
      [...at, "Plain", { parentMessageId: shipIt.id, alsoInChannel: false }],
      [...at, "Also here", { parentMessageId: shipIt.id, alsoInChannel: true }],
    ]);
  });

  it("opens the mention picker, whose Escape closes the picker and not the panel", async () => {
    const zeke = renderThreads({ messages: withThread() });
    await findPanel();
    // UI SDK opens the picker only for input it trusts; its testing
    // helpers send such events (see `mentions.test.tsx`).
    const typer = mount(buttonPrimitive, {}, "<root></root>");
    panelBox().focus();
    await act(() => typer.type("@ch"));
    const list = await screen.findByRole("listbox");
    expect(
      within(list)
        .getAllByRole("option")
        .map((option) => option.textContent),
    ).toEqual(["@channelEveryone in # general"]);
    await act(() => typer.keys("Escape"));
    await waitFor(() => expect(screen.queryByRole("listbox")).toBeNull());
    expect(queryPanel()).not.toBeNull();
    expect(panelBox().value).toBe("@ch");
    // Typing on in a dismissed match keeps it closed. A plain reply sends
    // @channel as a token, and never asks first.
    await act(() => typer.type("annel"));
    expect(screen.queryByRole("listbox")).toBeNull();
    await act(() => typer.keys("Enter"));
    typer.unmount();
    await waitFor(() =>
      expect(callsNamed(zeke, "sendMessage")).toEqual([
        [...at, "<!channel>", { parentMessageId: shipIt.id, alsoInChannel: false }],
      ]),
    );
    expect(screen.queryByRole("alertdialog")).toBeNull();
  });

  it("makes a person picked in the reply box one chip, and sends them as a mention", async () => {
    const zeke = renderThreads({
      messages: withThread(),
      channels: channelsView(general, {
        people: {
          channelId: general.id,
          status: "loaded",
          people: [ada, grace].map((person) => ({
            ...person,
            email: `${person.userId}@example.invalid`,
            image: null,
            role: "member" as const,
            isYou: person.userId === adaAccount.id,
          })),
        },
      }),
    });
    await findPanel();
    const typer = mount(buttonPrimitive, {}, "<root></root>");
    panelBox().focus();
    await act(() => typer.type("Thanks @gr"));
    await screen.findByRole("listbox");
    await act(() => typer.keys("Enter"));
    await waitFor(() => expect(panelBox().value).toBe("Thanks @Grace Hopper "));
    expect(
      [...panel().querySelectorAll("[data-composer-chips] [data-chip]")].map((chip) => [
        chip.textContent,
        chip.getAttribute("data-chip"),
      ]),
    ).toEqual([["@Grace Hopper", "other"]]);
    // Backspace twice from just after the chip: selected, then gone whole.
    panelBox().setSelectionRange(20, 20);
    fireEvent.keyDown(panelBox(), { key: "Backspace" });
    expect([panelBox().selectionStart, panelBox().selectionEnd]).toEqual([7, 20]);
    await act(() => typer.keys("Enter"));
    typer.unmount();
    await waitFor(() =>
      expect(callsNamed(zeke, "sendMessage")).toEqual([
        [...at, "Thanks <@u-grace> ", { parentMessageId: shipIt.id, alsoInChannel: false }],
      ]),
    );
  });

  it("starts unchecked for each thread opened", async () => {
    renderThreads({ messages: withThread() });
    await findPanel();
    const user = userEvent.setup();
    await user.click(within(panel()).getByRole("checkbox", { name: "Also send to #general" }));
    await replyInThread(user, rowOf(await mainList(), "Lunch?"));
    await waitFor(() => expect(within(panel()).getByText("Lunch?")).toBeTruthy());
    expect(
      within(panel())
        .getByRole("checkbox", { name: "Also send to #general" })
        .getAttribute("aria-checked"),
    ).toBe("false");
  });

  it.each([
    ["a direct message", withGrace, "Also send to direct message"],
    ["the notes", notes, "Also send to your notes"],
  ])("names the place in %s", async (_, place, label) => {
    renderThreads({
      selected: place,
      messages: messagesView({ thread: openThread(shipIt) }, place),
    });
    expect(within(await findPanel()).getByRole("checkbox", { name: label })).toBeTruthy();
  });

  it("keeps a draft per thread, apart from the channel's", async () => {
    renderThreads({ messages: withThread() });
    await findPanel();
    const user = userEvent.setup();
    await user.type(panelBox(), "About shipping");
    const channelBox = screen.getByRole("textbox", { name: "Message #general" });
    await user.type(channelBox, "In the channel");
    await replyInThread(user, rowOf(await mainList(), "Lunch?"));
    await waitFor(() => expect(within(panel()).getByText("Lunch?")).toBeTruthy());
    expect(panelBox().value).toBe("");
    await user.type(panelBox(), "About lunch");
    await replyInThread(user, rowOf(await mainList(), "Shall we ship it?"));
    await waitFor(() => expect(panelBox().value).toBe("About shipping"));
    expect(channelBox).toHaveProperty("value", "In the channel");
  });

  it("follows the channel's caps of the queue", async () => {
    const zeke = renderThreads({
      messages: withThread({}, { queueFull: { scope: "channel", count: 100 } }),
    });
    await findPanel();
    const user = userEvent.setup();
    await user.type(panelBox(), "One more{Enter}");
    expect(callsNamed(zeke, "sendMessage")).toEqual([]);
    expect(within(panel()).getByRole("button", { name: "Send" }).hasAttribute("disabled")).toBe(
      true,
    );
    expect(panel().textContent).toContain("100 messages in this channel have not been sent yet.");
  });

  it("is Join #lounge for someone reading a public channel, who reads the thread", async () => {
    renderThreads({
      selected: lounge,
      channels: channelsView(lounge, { viewedChannel: lounge }),
      messages: messagesView(
        { thread: openThread(shipIt, { replies: [reply(5, "Read me", shipIt)] }) },
        lounge,
      ),
    });
    const shown = await findPanel();
    expect(within(shown).getByText("Read me")).toBeTruthy();
    expect(within(shown).queryByRole("textbox")).toBeNull();
    expect(within(shown).getByRole("button", { name: "Join #lounge" })).toBeTruthy();
    // Without a text box, the panel's heading takes the focus (in an effect,
    // so a moment after the panel is found on a busy machine).
    await waitFor(() =>
      expect(document.activeElement).toBe(within(shown).getByRole("heading", { name: "Thread" })),
    );
  });
});

describe("Unsent replies in the panel", () => {
  it("show after the replies, with Try again and Delete calling the main process with the row's id", async () => {
    const zeke = renderThreads({
      messages: withThread({
        replies: [reply(5, "Saved", shipIt)],
        unsent: [
          unsentRow("q-1", "Refused", "not-sent", replyTo(shipIt)),
          unsentRow("q-2", "Waiting", "waiting", replyTo(shipIt)),
        ],
      }),
    });
    const shown = await findPanel();
    const replies = within(within(shown).getByRole("list", { name: "Replies" })).getAllByRole(
      "listitem",
    );
    expect(replies.map((item) => item.textContent)).toEqual([
      expect.stringContaining("Saved"),
      expect.stringContaining("Not sent. This message can't be replied to."),
      expect.stringContaining("Waiting to send"),
    ]);
    const user = userEvent.setup();
    await user.click(within(replies[1]!).getByRole("button", { name: "Try again" }));
    await user.click(within(replies[1]!).getByRole("button", { name: "Delete" }));
    expect(callsNamed(zeke, "retryUnsentMessage")).toEqual([[...at, "q-1"]]);
    expect(callsNamed(zeke, "deleteUnsentMessage")).toEqual([[...at, "q-1"]]);
  });
});

const typingLineIn = (container: HTMLElement) =>
  container.querySelector(
    "[aria-live=polite]:not([data-file-problems]):not([data-download-announcements])",
  )?.textContent;
const channelTypingLine = () =>
  [
    ...screen
      .getByRole("main")
      .querySelectorAll(
        "[aria-live=polite]:not([data-file-problems]):not([data-download-announcements])",
      ),
  ].find((element) => !panel().contains(element))?.textContent;

describe("Typing in a thread", () => {
  it("shows who types in the open thread only in its panel, and the channel's only in the channel's line", async () => {
    const zeke = renderThreads({ messages: withThread(), live: liveView(null) });
    await findPanel();
    act(() =>
      zeke.pushLive(
        liveView({
          channelId: general.id,
          userIds: [alan.userId],
          threads: [
            { parentMessageId: shipIt.id, userIds: [grace.userId] },
            { parentMessageId: lunch.id, userIds: [alan.userId, grace.userId] },
          ],
        }),
      ),
    );
    expect(typingLineIn(panel())).toBe("Grace Hopper is typing…");
    // Alan's name is not known to the window here.
    expect(channelTypingLine()).toBe("Someone is typing…");

    act(() =>
      zeke.pushLive(
        liveView({
          channelId: general.id,
          userIds: [],
          threads: [{ parentMessageId: lunch.id, userIds: [grace.userId] }],
        }),
      ),
    );
    expect(typingLineIn(panel())).toBe("");
    expect(channelTypingLine()).toBe("");
  });

  it("reports typing in the thread's box with its message, and in the channel's without", async () => {
    const zeke = renderThreads({ messages: withThread(), live: liveView(null) });
    await findPanel();
    const user = userEvent.setup();
    await user.type(panelBox(), "A");
    await user.type(screen.getByRole("textbox", { name: "Message #general" }), "B");
    expect(
      zeke.liveCalls.filter((call) => call.name === "reportTyping").map((call) => call.arguments),
    ).toEqual([
      [...at, true, shipIt.id],
      [...at, true],
    ]);
  });
});

/** A message of the gone #plans in "Messages not sent", a reply when it has an excerpt. */
const gone = (clientMessageId: string, text: string, parentExcerpt: string | null) => ({
  accountId: adaAccount.id,
  workspaceId: engineId,
  workspaceName: "Analytical Engine",
  channelId: "c-plans",
  channelName: "plans",
  clientMessageId,
  text,
  problem: null,
  canTryAgain: false,
  reply:
    parentExcerpt === null
      ? null
      : { parentMessageId: "m-9", parentExcerpt, parentExcerptCut: false, alsoInChannel: false },
});

describe("Messages not sent", () => {
  it("lists a reply refused because its thread cannot be replied to, saying why, with Delete", async () => {
    const zeke = renderThreads({
      messages: {
        ...messagesView(),
        goneUnsent: [
          {
            ...gone("g-1", "To nothing", "Shall we ship?"),
            channelId: general.id,
            channelName: "general",
            problem: "The message this replies to is not in this channel.",
          },
        ],
      },
    });
    await mainList();
    const user = userEvent.setup();
    await user.click(
      within(screen.getByRole("main")).getByRole("button", { name: "See messages not sent" }),
    );
    const dialog = await screen.findByRole("dialog", { name: "Messages not sent" });
    expect(within(dialog).getByText(/not in this channel/)).toBeTruthy();
    expect(within(dialog).queryByRole("button", { name: "Try again" })).toBeNull();
    await user.click(
      within(dialog).getByRole("button", { name: "Delete", description: /To nothing/ }),
    );
    expect(callsNamed(zeke, "deleteGoneUnsent")).toEqual([[adaAccount.id, ["g-1"]]]);
  });

  it("says a gone reply was a reply, with the start of its message", async () => {
    renderThreads({
      messages: {
        ...messagesView(),
        goneUnsent: [
          gone("g-1", "A reply", "Shall   we\nship?"),
          gone("g-2", "Another reply", ""),
          gone("g-3", "A message", null),
        ],
      },
    });
    await mainList();
    const user = userEvent.setup();
    await user.click(
      within(screen.getByRole("main")).getByRole("button", { name: "See messages not sent" }),
    );
    const dialog = await screen.findByRole("dialog", { name: "Messages not sent" });
    const rows = within(dialog).getAllByRole("listitem");
    expect(rows.map((row) => row.textContent)).toEqual([
      expect.stringContaining("A reply in a thread: Shall we ship?A reply"),
      expect.stringContaining("A reply in a threadAnother reply"),
      expect.not.stringContaining("thread"),
    ]);
  });
});

describe("The side panel's header and keyboard", () => {
  /** Ada's own reply in the thread of `shipIt`, which she may edit and delete. */
  const myReply = { ...reply(5, "My take", shipIt, false, ada), canEdit: true };

  it("is 400 pixels wide, says Thread and where, and follows the thread with its toggle", async () => {
    const zeke = renderThreads({ messages: withThread() });
    const shown = await findPanel();
    expect(shown.className).toContain("w-[400px]");
    expect(shown.className).toContain("border-l");
    const header = shown.querySelector("header")!;
    expect(within(header).getByRole("heading", { name: "Thread" })).toBeTruthy();
    expect(within(header).getByText("#general")).toBeTruthy();
    expect(within(header).getByRole("button", { name: "Close thread" })).toBeTruthy();
    const follow = within(header).getByRole("button", { name: "Follow" });
    expect(follow.getAttribute("aria-pressed")).toBe("false");
    const user = userEvent.setup();
    await user.click(follow);
    await waitFor(() => expect(followCalls(zeke)).toEqual([[...at, shipIt.id, true]]));
    act(() => zeke.pushMessages(withThread({ following: true })));
    const following = within(header).getByRole("button", { name: "Following" });
    expect(following.getAttribute("aria-pressed")).toBe("true");
    await user.click(following);
    await waitFor(() =>
      expect(followCalls(zeke)).toEqual([
        [...at, shipIt.id, true],
        [...at, shipIt.id, false],
      ]),
    );
  });

  it("leaves Escape in an edit box to the edit, then closes on the next Escape", async () => {
    const zeke = renderThreads({ messages: withThread({ replies: [myReply] }) });
    const shown = await findPanel();
    await waitFor(() => expect(document.activeElement).toBe(panelBox()));
    const user = userEvent.setup();
    // Up arrow in the empty reply box edits Ada's last reply.
    await user.keyboard("{ArrowUp}");
    const editBox = await within(rowOf(shown, "My take")).findByRole("textbox", {
      name: "Edit message",
    });
    expect(editBox).toBeTruthy();
    await user.keyboard("{Escape}");
    await waitFor(() =>
      expect(within(shown).queryByRole("textbox", { name: "Edit message" })).toBeNull(),
    );
    expect(queryPanel()).toBe(shown);
    expect(callsNamed(zeke, "closeThread")).toEqual([]);
    await user.keyboard("{Escape}");
    expect(callsNamed(zeke, "closeThread")).toEqual([at]);
    await waitFor(() => expect(queryPanel()).toBeNull());
    expect(document.activeElement).not.toBe(document.body);
  });

  it("leaves Escape in the delete confirmation to the dialog", async () => {
    const zeke = renderThreads({ messages: withThread({ replies: [myReply] }) });
    const shown = await findPanel();
    const user = userEvent.setup();
    await user.hover(rowOf(shown, "My take"));
    await user.click(within(barOf(rowOf(shown, "My take"))).getByRole("button", { name: "More" }));
    const menu = await screen.findByRole("menu");
    await user.click(within(menu).getByRole("menuitem", { name: /Delete message/ }));
    await screen.findByRole("alertdialog");
    await user.keyboard("{Escape}");
    await waitFor(() => expect(screen.queryByRole("alertdialog")).toBeNull());
    expect(queryPanel()).toBe(shown);
    expect(callsNamed(zeke, "closeThread")).toEqual([]);
    expect(callsNamed(zeke, "deleteMessage")).toEqual([]);
  });

  it("shows the reply count over a hairline the border's colour", async () => {
    renderThreads({ messages: withThread({ replies: [reply(5, "First", shipIt)] }) });
    const shown = await findPanel();
    const count = within(shown).getByText("3 replies");
    expect(count.querySelector("[aria-hidden=true]")?.className).toContain("bg-border");
  });
});

/** The rows of `list` on the open thread's band. */
const viewingOf = (list: HTMLElement) =>
  within(list)
    .getAllByRole("listitem")
    .filter((item) => item.dataset["threadOpen"] === "true");

describe("The message whose thread is open in the side panel", () => {
  it("sits on the band and says Viewing beside its thread line, in a channel and in a DM", async () => {
    for (const [place, name] of [
      [general, "#general"],
      [withGrace, "Grace Hopper"],
    ] as const) {
      const zeke = renderThreads({
        selected: place,
        messages: messagesView({}, place),
      });
      const list = await mainList(name);
      expect(viewingOf(list)).toEqual([]);
      expect(within(list).queryByText("· Viewing")).toBeNull();
      act(() => zeke.pushMessages(messagesView({ thread: openThread(shipIt) }, place)));
      await findPanel();
      const row = rowOf(list, "Shall we ship it?");
      expect(viewingOf(list)).toEqual([row]);
      expect(within(row).getByText("· Viewing")).toBeTruthy();
      const line = within(row).getByRole("button", { name: /3 replies/ });
      expect(line.getAttribute("aria-current")).toBe("true");
      // The body the list anchors to is untouched.
      expect(row.querySelectorAll("[data-message-body]")).toHaveLength(1);
      // Closed: no row says it any more.
      act(() => zeke.pushMessages(messagesView({}, place)));
      await waitFor(() => expect(queryPanel()).toBeNull());
      expect(viewingOf(list)).toEqual([]);
      expect(within(list).queryByText("· Viewing")).toBeNull();
      cleanup();
    }
  });

  it("says Viewing thread under a message with no reply yet", async () => {
    const zeke = renderThreads({ messages: messagesView() });
    const list = await mainList();
    act(() => zeke.pushMessages(messagesView({ thread: openThread(lunch) })));
    await findPanel();
    const row = rowOf(list, "Lunch?");
    expect(viewingOf(list)).toEqual([row]);
    expect(within(row).getByText("Viewing thread")).toBeTruthy();
    expect(within(rowOf(list, "Shall we ship it?")).queryByText(/Viewing/)).toBeNull();
  });
});

describe("Replies also sent to the main list", () => {
  it("carry ↳ and their thread's start in the main list, which opens the thread", async () => {
    const alsoSent = reply(5, "Yes, today", shipIt, true);
    const zeke = renderThreads({ messages: messagesView({ messages: [shipIt, lunch, alsoSent] }) });
    const row = rowOf(await mainList(), "Yes, today");
    const mark = within(row).getByRole("button", {
      name: "replied to a thread: Shall we ship it?",
    });
    expect(mark.textContent).toBe("↳replied to a thread: Shall we ship it?");
    const user = userEvent.setup();
    await user.click(mark);
    expect(callsNamed(zeke, "openThread")).toEqual([[...at, shipIt.id]]);
  });

  it("say Also sent to #channel in the panel, and Also sent to DM in a conversation", async () => {
    for (const [place, words] of [
      [general, "Also sent to #general"],
      [withGrace, "Also sent to DM"],
    ] as const) {
      renderThreads({
        selected: place,
        messages: messagesView(
          {
            thread: openThread(shipIt, {
              replies: [reply(5, "Broadcast", shipIt, true), reply(6, "Quiet", shipIt)],
            }),
          },
          place,
        ),
      });
      const shown = await findPanel();
      expect(within(rowOf(shown, "Broadcast")).getByText(words)).toBeTruthy();
      expect(within(rowOf(shown, "Quiet")).queryByText(/Also sent to/)).toBeNull();
      // The panel's rows carry no "replied to a thread" mark.
      expect(within(shown).queryByRole("button", { name: /replied to a thread/ })).toBeNull();
      cleanup();
    }
  });
});

/** The view with `shipIt`'s thread deleted, holding `unsent`. */
const deletedThread = (unsent: ReadonlyArray<UnsentRow> = []) =>
  messagesView({
    messages: [lunch],
    thread: openThread(null, {
      parentMessageId: shipIt.id,
      status: "deleted",
      unsent: [...unsent],
    }),
  });

describe("A thread whose parent was deleted", () => {
  it("keeps the replies under a bodiless tombstone, and the reply box", async () => {
    const tombstone = { ...shipIt, text: "", deleted: true };
    renderThreads({
      messages: messagesView({
        messages: [tombstone, lunch],
        thread: openThread(tombstone, { replies: [reply(5, "Still here", shipIt)] }),
      }),
    });
    const shown = await findPanel();
    const items = within(shown).getAllByRole("listitem");
    expect(items[0]?.textContent).toBe("This message was deleted.");
    expect(within(shown).getByText("Still here")).toBeTruthy();
    expect(panelBox()).toBeTruthy();
  });

  it("keeps each reply not sent to copy or discard, and the draft to copy, with Close thread", async () => {
    const refused = unsentRow("u-1", "Ship it Friday\nnot today", "not-sent", replyTo(shipIt));
    const zeke = renderThreads({ messages: withThread() });
    await findPanel();
    const user = userEvent.setup();
    await user.type(panelBox(), "Half a thought");
    act(() => zeke.pushMessages(deletedThread([refused])));
    const shown = panel();
    await waitFor(() => expect(shown.textContent).toContain("This message was deleted."));
    expect(within(shown).queryByRole("textbox")).toBeNull();

    const replyCard = within(shown).getByRole("region", {
      name: "Reply not sent · Parent deleted",
    });
    expect(replyCard.className).toContain("border-border");
    expect(within(replyCard).getByText(/Ship it Friday/).className).toContain(
      "whitespace-pre-wrap",
    );
    await user.click(within(replyCard).getByRole("button", { name: "Copy text" }));
    expect(await navigator.clipboard.readText()).toBe("Ship it Friday\nnot today");
    await waitFor(() =>
      expect(within(replyCard).getByRole("button", { name: "Copied" })).toBeTruthy(),
    );

    const draftCard = within(shown).getByRole("region", { name: "Your unsent draft was kept" });
    expect(within(draftCard).getByText("Half a thought")).toBeTruthy();
    expect(within(draftCard).queryByRole("button", { name: "Discard" })).toBeNull();
    await user.click(within(draftCard).getByRole("button", { name: "Copy draft" }));
    expect(await navigator.clipboard.readText()).toBe("Half a thought");

    await user.click(within(replyCard).getByRole("button", { name: "Discard" }));
    expect(callsNamed(zeke, "deleteUnsentMessage")).toEqual([[...at, "u-1"]]);
    // The view without it: the focus stays in the panel, never the page.
    act(() => zeke.pushMessages(deletedThread()));
    await waitFor(() =>
      expect(
        within(shown).queryByRole("region", { name: "Reply not sent · Parent deleted" }),
      ).toBeNull(),
    );
    expect(shown.contains(document.activeElement)).toBe(true);

    const closes = within(shown).getAllByRole("button", { name: "Close thread" });
    expect(closes).toHaveLength(2);
    expect(closes[1]!.closest("footer")?.className).toContain("border-t");
    await user.click(closes[1]!);
    expect(callsNamed(zeke, "closeThread")).toEqual([at]);
  });

  it("puts the focus on the panel when deleted elsewhere, never on Discard, Copy or Close", async () => {
    const refused = unsentRow("u-1", "To nothing", "not-sent", replyTo(shipIt));
    const zeke = renderThreads({ messages: withThread() });
    await findPanel();
    const user = userEvent.setup();
    await user.type(panelBox(), "Typing along");
    act(() => zeke.pushMessages(deletedThread([refused])));
    const shown = panel();
    await waitFor(() => expect(document.activeElement).toBe(shown));
    // A Space or Enter now presses nothing.
    await user.keyboard(" ");
    await user.keyboard("{Enter}");
    expect(callsNamed(zeke, "closeThread")).toEqual([]);
    expect(callsNamed(zeke, "deleteUnsentMessage")).toEqual([]);
  });

  it("lists attached file names on a files-only unsent reply and reflects sending status", async () => {
    const filesOnly: UnsentRow = {
      ...unsentRow("u-files", "", "not-sent", replyTo(shipIt)),
      files: [
        {
          id: "f-1",
          name: "architecture.pdf",
          size: 4096,
          kind: null,
          width: null,
          height: null,
          hasPreview: false,
        },
      ],
    };
    const inFlight: UnsentRow = {
      ...unsentRow("u-sending", "Still sending", "sending", replyTo(shipIt)),
      canDelete: false,
    };
    const zeke = renderThreads({ messages: deletedThread([filesOnly, inFlight]) });
    const shown = await findPanel();

    const filesCard = within(shown).getByRole("region", {
      name: "Reply not sent · Parent deleted",
    });
    expect(within(filesCard).getByText("architecture.pdf")).toBeTruthy();
    expect(within(filesCard).queryByRole("button", { name: "Copy text" })).toBeNull();
    const user = userEvent.setup();
    await user.click(within(filesCard).getByRole("button", { name: "Discard" }));
    expect(callsNamed(zeke, "deleteUnsentMessage")).toEqual([[...at, "u-files"]]);

    const sendingCard = within(shown).getByRole("region", { name: "Sending reply…" });
    expect(within(sendingCard).getByText("Still sending")).toBeTruthy();
    expect(within(sendingCard).queryByRole("button", { name: "Discard" })).toBeNull();
  });
});
