// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { userEvent } from "@testing-library/user-event";
import type {
  ChannelsViewEncoded,
  MessageSendOutcome,
  MessagesViewEncoded,
  WorkspaceRole,
  WorkspacesViewEncoded,
} from "@zeke/shared";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { goneDeleteBatch } from "@zeke/shared/unsentMessages";
import { App } from "../src/renderer/App.tsx";
import { deleteBatchesOf } from "../src/renderer/components/messages-not-sent.tsx";
import { sendingPausedText } from "../src/renderer/components/sending-paused.tsx";
import { formatTime } from "../src/renderer/lib/messageGroups.ts";
import {
  adaAccount,
  chooseChannelAction,
  emptyChannels,
  emptyMessages,
  emptyView,
  emptyWorkspaces,
  graceAccount,
  installDialogShims,
  openAccountsSettings,
  stubZeke,
} from "./fakeZeke.tsx";

installDialogShims();

// Days are this computer's days; fix them, and the clock, so "Today" holds.
vi.stubEnv("TZ", "UTC");
const now = new Date("2026-11-25T12:00:00.000Z");

beforeEach(() => {
  // Only the clock: the timers user-event and React use stay real.
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(now);
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  removeFakeLayout();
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

type WorkspaceChannels = NonNullable<ChannelsViewEncoded["workspace"]>;
type ChannelEncoded = WorkspaceChannels["channels"][number];
type ChannelMessages = NonNullable<MessagesViewEncoded["channel"]>;
type MessageEncoded = ChannelMessages["messages"][number];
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

const general = channel("c-general", "general");
const design = channel("c-design", "design");
const lounge = channel("c-lounge", "lounge", { isInChannel: false, memberCount: 1 });

const channelsView = (
  selected: ChannelEncoded = general,
  extra: Partial<WorkspaceChannels> = {},
): ChannelsViewEncoded => ({
  ...emptyChannels,
  workspace: {
    accountId: adaAccount.id,
    workspaceId: engineId,
    status: "loaded",
    channels: [general, design],
    selectedChannelId: selected.id,
    viewedChannel: null,
    people: null,
    browse: null,
    candidates: null,
    ...extra,
  },
});

/** Reading #lounge without having joined it. */
const viewingLounge = channelsView(lounge, { viewedChannel: lounge });

const ada: Author = { userId: adaAccount.id, name: "Ada Lovelace" };
const grace: Author = { userId: "u-grace", name: "Grace Hopper" };

const message = (
  sequence: number,
  sentAt: string,
  author: Author = grace,
  text = `Message ${sequence}`,
): MessageEncoded => ({
  id: `m-${sequence}`,
  sequence,
  position: sequence,
  author,
  isOwn: author?.userId === adaAccount.id,
  text,
  sentAt,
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

/** `count` messages from Grace, a minute apart, ending an hour ago. */
const manyMessages = (count: number, firstSequence = 1) =>
  Array.from({ length: count }, (_, index) =>
    message(
      firstSequence + index,
      new Date(now.getTime() - 3_600_000 - (count - index) * 60_000).toISOString(),
    ),
  );

/** The messages view for `forChannel`, loaded, with `extra` over it. */
const messagesView = (
  extra: Partial<ChannelMessages> = {},
  forChannel: ChannelEncoded = general,
  notice: string | null = null,
): MessagesViewEncoded => ({
  ...emptyMessages,
  channel: {
    accountId: adaAccount.id,
    workspaceId: engineId,
    channelId: forChannel.id,
    status: "loaded",
    messages: [],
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
  notice,
});

const main = () => screen.getByRole("main");
const messageList = (name = "general") =>
  screen.findByRole("region", { name: `Messages in #${name}` });
const textBox = (name = "general") =>
  screen.findByRole<HTMLTextAreaElement>("textbox", { name: `Message #${name}` });
const sendCalls = (zeke: ReturnType<typeof stubZeke>) =>
  zeke.messageCalls.filter((call) => call.name === "sendMessage");
const retryCalls = (zeke: ReturnType<typeof stubZeke>) =>
  zeke.messageCalls.filter((call) => call.name === "retryUnsentMessage");
const deleteCalls = (zeke: ReturnType<typeof stubZeke>) =>
  zeke.messageCalls.filter((call) => call.name === "deleteUnsentMessage");

type UnsentRow = ChannelMessages["unsent"][number];

/** One of Ada's unsent messages, as the main process shows it. */
const unsentRow = (
  clientMessageId: string,
  text: string,
  status: UnsentRow["status"] = "waiting",
  problem: string | null = status === "not-sent" ? "Join this channel to post in it." : null,
  canDelete: boolean = status === "not-sent",
): UnsentRow => ({
  clientMessageId,
  text,
  status,
  problem,
  canDelete,
  canTryAgain: status === "not-sent",
  authorName: "Ada Lovelace",
  reply: null,
});

/** The messages view once `text` was queued: the answer to its send. */
const queued = (text: string, extra: Partial<ChannelMessages> = {}) =>
  messagesView({ unsent: [unsentRow(`q-${text}`, text)], ...extra });

/** A count of unsent messages for the messages view's `unsentCounts`. */
const unsentCount = (channelId: string, waiting: number, notSent = 0, workspaceId = engineId) => ({
  accountId: adaAccount.id,
  workspaceId,
  channelId,
  waiting,
  notSent,
  gone: 0,
});

/**
 * Makes `sendMessage` wait, as a slow server would: each call is recorded
 * like the others, and answers with the view passed to `answer`.
 */
function holdSends(zeke: ReturnType<typeof stubZeke>) {
  const waiting: Array<
    (answer: { outcome: MessageSendOutcome; view: MessagesViewEncoded }) => void
  > = [];
  window.zeke.sendMessage = (accountId, workspaceId, channelId, text) => {
    zeke.messageCalls.push({
      name: "sendMessage",
      arguments: [accountId, workspaceId, channelId, text],
    });
    return new Promise((resolve) => waiting.push(resolve));
  };
  return {
    answer: (view: MessagesViewEncoded, outcome: MessageSendOutcome = "queued") => {
      for (const resolve of waiting.splice(0)) resolve({ outcome, view });
    },
  };
}

/*
 * jsdom has no layout. The message list's scroller gets a scroll height,
 * a client height and a scroll position the test controls, clamped as a
 * browser clamps them.
 */
const fakeLayout = { scrollHeight: 1000, clientHeight: 400 };
const scrollTops = new WeakMap<Element, number>();
const isScroller = (element: HTMLElement) =>
  element.tagName === "SECTION" &&
  (element.getAttribute("aria-label") ?? "").startsWith("Messages in");

function installFakeLayout(scrollHeight = 1000, clientHeight = 400) {
  fakeLayout.scrollHeight = scrollHeight;
  fakeLayout.clientHeight = clientHeight;
  Object.defineProperty(HTMLElement.prototype, "scrollHeight", {
    configurable: true,
    get(this: HTMLElement) {
      return isScroller(this) ? fakeLayout.scrollHeight : 0;
    },
  });
  Object.defineProperty(HTMLElement.prototype, "clientHeight", {
    configurable: true,
    get(this: HTMLElement) {
      return isScroller(this) ? fakeLayout.clientHeight : 0;
    },
  });
  Object.defineProperty(HTMLElement.prototype, "scrollTop", {
    configurable: true,
    get(this: HTMLElement) {
      return scrollTops.get(this) ?? 0;
    },
    set(this: HTMLElement, value: number) {
      if (fakeLayout.clientHeight === 0) {
        // Hidden (`display: none`): a browser ignores it.
        return;
      }
      const highest = Math.max(0, fakeLayout.scrollHeight - fakeLayout.clientHeight);
      scrollTops.set(this, Math.min(Math.max(0, value), highest));
    },
  });
}

function removeFakeLayout() {
  for (const name of ["scrollHeight", "clientHeight", "scrollTop"]) {
    Reflect.deleteProperty(HTMLElement.prototype, name);
  }
}

/**
 * jsdom has no ResizeObserver either: this one tells its callback only
 * when `resizeAll` says the layout changed.
 */
const resizeCallbacks = new Set<() => void>();
class FakeResizeObserver {
  readonly #callback: () => void;
  constructor(callback: () => void) {
    this.#callback = callback;
  }
  observe() {
    resizeCallbacks.add(this.#callback);
  }
  disconnect() {
    resizeCallbacks.delete(this.#callback);
  }
}
const resizeAll = () => {
  for (const callback of resizeCallbacks) callback();
};

/**
 * Hides the message list as Settings does (`display: none`, which has no
 * size), from the main process's Settings….
 */
async function hideListBehindSettings(zeke: ReturnType<typeof stubZeke>) {
  act(() => zeke.pushOpenSettings("general"));
  await screen.findByRole("main", { name: "General" });
  fakeLayout.clientHeight = 0;
}

/** Closes Settings with Escape: the list has its size again, which its observer hears. */
async function showListAgain(user: ReturnType<typeof userEvent.setup>) {
  await user.keyboard("{Escape}");
  await waitFor(() => expect(screen.queryByRole("main", { name: "General" })).toBeNull());
  fakeLayout.clientHeight = 400;
  act(() => resizeAll());
}

/**
 * Each message row of `list` 50 pixels tall, one under the other in the
 * list's order, with the scroller at the top of the window: what
 * `getBoundingClientRect` answers, which jsdom leaves at 0.
 */
function installRowPositions(list: HTMLElement) {
  vi.spyOn(Element.prototype, "getBoundingClientRect").mockImplementation(function (this: Element) {
    const index = [...list.querySelectorAll("[data-message-id]")].indexOf(this);
    const top = index === -1 ? 0 : index * 50 - list.scrollTop;
    return DOMRect.fromRect({ x: 0, y: top, width: 0, height: index === -1 ? 0 : 50 });
  });
}

/** `messages` without message `id`, as a delete leaves them. */
const without = (messages: ReadonlyArray<MessageEncoded>, id: string) =>
  messages.filter((entry) => entry.id !== id);

/** 20 messages from Grace, 50 pixels each, in a 400 pixels tall list. */
const showTwenty = async (messages = manyMessages(20)) => {
  installFakeLayout(1000, 400);
  const zeke = stubZeke({
    view: oneAccount,
    workspaces: workspacesAs("member"),
    channels: channelsView(),
    messages: messagesView({ messages }),
  });
  render(<App />);
  const list = await messageList();
  installRowPositions(list);
  return { zeke, list, messages };
};

/** Scrolls the list to `top`, as the person would. */
function scrollTo(list: HTMLElement, top: number) {
  list.scrollTop = top;
  fireEvent.scroll(list);
}

describe("The message list", () => {
  it("shows each author's name, initial and time, and groups one person's messages", async () => {
    const yesterday = "2026-11-24T10:00:00.000Z";
    stubZeke({
      view: oneAccount,
      workspaces: workspacesAs("member"),
      channels: channelsView(),
      messages: messagesView({
        messages: [
          message(1, yesterday, ada, "First"),
          message(2, "2026-11-24T10:02:00.000Z", ada, "Grouped with the first"),
          message(3, "2026-11-25T09:00:00.000Z", grace, "Good morning"),
          message(4, "2026-11-25T09:01:00.000Z", null, "From someone gone"),
        ],
      }),
    });
    render(<App />);
    const list = await messageList();
    expect(
      within(list)
        .getAllByRole("heading", { level: 2 })
        .map((heading) => heading.textContent),
    ).toEqual(["Yesterday", "Today"]);
    const items = within(list).getAllByRole("listitem");
    expect(items).toHaveLength(4);

    const [first, grouped, morning, gone] = [items[0]!, items[1]!, items[2]!, items[3]!];
    expect(first.textContent).toContain("Ada Lovelace");
    expect(within(first).getByText("A")).toBeTruthy();
    expect(within(first).getByText(formatTime(yesterday)).getAttribute("datetime")).toBe(yesterday);
    // A grouped message has no avatar or visible name, but a screen reader
    // still reads who wrote it and when.
    expect(within(grouped).queryByText("A")).toBeNull();
    expect(within(grouped).getByText("Ada Lovelace").className).toContain("sr-only");
    expect(grouped.querySelector("time")?.getAttribute("datetime")).toBe(
      "2026-11-24T10:02:00.000Z",
    );
    expect(grouped.textContent).toContain("Grouped with the first");
    expect(within(morning).getByText("G")).toBeTruthy();
    expect(within(gone).getByText("?")).toBeTruthy();
    expect(gone.textContent).toContain("Deleted account");
    expect(gone.textContent).toContain("From someone gone");
    // At the very top, with nothing older.
    expect(list.textContent).toContain("This is the start of #general.");
  });

  it("shows Markdown, keeps hostile text as text, and opens links through the main process", async () => {
    const zeke = stubZeke({
      view: oneAccount,
      workspaces: workspacesAs("member"),
      channels: channelsView(),
      messages: messagesView({
        messages: [
          message(1, "2026-11-25T09:00:00.000Z", grace, "**Bold** <script>alert(1)</script>"),
          message(
            2,
            "2026-11-25T09:01:00.000Z",
            grace,
            "Read [the docs](https://example.com/docs)",
          ),
        ],
      }),
    });
    render(<App />);
    const list = await messageList();
    expect(within(list).getByText("Bold").tagName).toBe("STRONG");
    expect(list.querySelector("script")).toBeNull();
    expect(list.textContent).toContain("<script>alert(1)</script>");

    const link = within(list).getByRole("link", { name: "the docs" });
    // `fireEvent` returns false when the default (following the link) was prevented.
    expect(fireEvent.click(link)).toBe(false);
    await waitFor(() =>
      expect(zeke.messageCalls).toEqual([
        { name: "openMessageLink", arguments: ["https://example.com/docs"] },
      ]),
    );
    expect(window.location.href).not.toContain("example.com");
  });

  it("says it is loading while no view about this channel has come", async () => {
    stubZeke({
      view: oneAccount,
      workspaces: workspacesAs("member"),
      channels: channelsView(),
      // The view is still about #design, the channel shown before.
      messages: messagesView({ messages: manyMessages(3) }, design),
    });
    render(<App />);
    expect(await screen.findByText("Loading the messages…")).toBeTruthy();
    expect(screen.queryByText("Message 1")).toBeNull();
    expect(screen.queryByRole("region", { name: /Messages in/ })).toBeNull();
  });

  it("offers Try again when nothing could load, and never says there are no messages", async () => {
    const zeke = stubZeke({
      view: oneAccount,
      workspaces: workspacesAs("member"),
      channels: channelsView(),
      messages: messagesView({ status: "unreachable" }),
      answerMessages: { refreshMessages: messagesView() },
    });
    const user = userEvent.setup();
    render(<App />);
    const problem = await screen.findByRole("alert");
    expect(problem.textContent).toBe("Zeke could not load the messages in this channel.");
    expect(screen.queryByText("No messages yet.")).toBeNull();
    await user.click(within(main()).getByRole("button", { name: "Try again" }));
    expect(zeke.messageCalls).toEqual([{ name: "refreshMessages", arguments: [] }]);
    expect(await screen.findByText("No messages yet.")).toBeTruthy();
    expect(screen.getByText("Write the first one below.")).toBeTruthy();
  });

  it("keeps the messages it has when the server cannot be asked, with a quiet sign and Try again", async () => {
    const zeke = stubZeke({
      view: oneAccount,
      workspaces: workspacesAs("member"),
      channels: channelsView(),
      messages: messagesView({ status: "unreachable", messages: manyMessages(2) }),
    });
    const user = userEvent.setup();
    render(<App />);
    const list = await messageList();
    expect(within(list).getAllByRole("listitem")).toHaveLength(2);
    expect(within(list).getByRole("status").textContent).toBe(
      "Zeke could not check for newer messages, so some may be missing.",
    );
    // Messages on screen are never replaced by an error.
    expect(screen.queryByRole("alert")).toBeNull();
    await user.click(within(list).getByRole("button", { name: "Try again" }));
    expect(zeke.messageCalls).toEqual([{ name: "refreshMessages", arguments: [] }]);
  });

  it("shows saved history while the server is out of reach, quietly, and never as the channel's start", async () => {
    // As at start-up offline: the account is not confirmed, and every list
    // is the local cache's, a run that begins at message 501.
    const offline = workspacesAs("member");
    stubZeke({
      view: { ...emptyView, accounts: [{ ...adaAccount, status: "unreachable" }] },
      workspaces: {
        ...offline,
        accounts: offline.accounts.map((list) => ({ ...list, status: "unconfirmed" })),
      },
      channels: channelsView(general, { status: "unreachable" }),
      messages: messagesView({
        status: "unreachable",
        messages: manyMessages(3, 501),
        hasOlder: true,
      }),
    });
    render(<App />);
    const list = await messageList();
    expect(
      within(list)
        .getAllByRole("listitem")
        .map((item) => within(item).getByText(/^Message /).textContent),
    ).toEqual(["Message 501", "Message 502", "Message 503"]);
    expect(within(list).getByRole("status").textContent).toBe(
      "Zeke could not check for newer messages, so some may be missing.",
    );
    // Older messages exist before the first one shown: nothing claims this
    // is where the channel starts.
    expect(within(list).queryByText(/This is the start of/)).toBeNull();
    expect(within(list).getByRole("button", { name: "Load older messages" })).toBeTruthy();
    // The channels say so in the sidebar; nothing stands in front of the history.
    const sidebar = screen.getByRole("complementary", { name: "Workspace" });
    expect(within(sidebar).getByText("Zeke could not load the channels.")).toBeTruthy();
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("does not invite someone who cannot post to write the first message", async () => {
    stubZeke({
      view: oneAccount,
      workspaces: workspacesAs("member"),
      channels: viewingLounge,
      messages: messagesView({}, lounge),
    });
    render(<App />);
    expect(await screen.findByText("No messages yet.")).toBeTruthy();
    expect(screen.queryByText("Write the first one below.")).toBeNull();
  });

  it("offers older messages when none is loaded but older ones exist, never No messages yet", async () => {
    // The newest messages are all replies in threads, which the list leaves out.
    const zeke = stubZeke({
      view: oneAccount,
      workspaces: workspacesAs("member"),
      channels: channelsView(),
      messages: messagesView({ messages: [], hasOlder: true }),
    });
    const user = userEvent.setup();
    render(<App />);
    const list = await messageList();
    expect(screen.queryByText("No messages yet.")).toBeNull();
    expect(within(list).queryByText(/This is the start of/)).toBeNull();
    await user.click(within(list).getByRole("button", { name: "Load older messages" }));
    expect(zeke.messageCalls).toEqual([
      { name: "loadOlderMessages", arguments: [adaAccount.id, engineId, general.id] },
    ]);
  });

  it("loads the newest messages again when the window gets focus", async () => {
    const zeke = stubZeke({
      view: oneAccount,
      workspaces: workspacesAs("member"),
      channels: channelsView(),
      messages: messagesView({ messages: manyMessages(1) }),
    });
    render(<App />);
    await messageList();
    act(() => {
      window.dispatchEvent(new Event("focus"));
    });
    expect(zeke.messageCalls).toEqual([{ name: "refreshMessages", arguments: [] }]);
  });

  it("shows the messages notice above the page", async () => {
    stubZeke({
      view: oneAccount,
      workspaces: workspacesAs("member"),
      channels: channelsView(),
      messages: messagesView(
        { messages: manyMessages(1) },
        general,
        "Zeke could not open that link.",
      ),
    });
    render(<App />);
    await messageList();
    expect(within(main()).getByRole("alert").textContent).toBe("Zeke could not open that link.");
  });
});

describe("Scrolling the messages", () => {
  it("brings a notification's message into view once, when its row is drawn", async () => {
    installFakeLayout(1000, 400);
    const scrolledTo: Array<{ id: string | undefined; options: unknown }> = [];
    vi.spyOn(Element.prototype, "scrollIntoView").mockImplementation(function (
      this: Element,
      options?: boolean | ScrollIntoViewOptions,
    ) {
      scrolledTo.push({
        id: this instanceof HTMLElement ? this.dataset["messageId"] : undefined,
        options,
      });
    });
    const reveal = { messageId: "m-25", id: 1 };
    const zeke = stubZeke({
      view: oneAccount,
      workspaces: workspacesAs("member"),
      channels: channelsView(),
      // Not loaded yet: nothing to bring into view.
      messages: messagesView({ messages: manyMessages(20), reveal }),
    });
    render(<App />);
    const list = await messageList();
    expect(scrolledTo).toEqual([]);
    expect(list.scrollTop).toBe(600);

    act(() => zeke.pushMessages(messagesView({ messages: manyMessages(30), reveal })));
    expect(scrolledTo).toEqual([{ id: "m-25", options: { block: "center" } }]);

    // The same ask again does nothing; a new one, for the same message, does.
    act(() => zeke.pushMessages(messagesView({ messages: manyMessages(31), reveal })));
    expect(scrolledTo).toHaveLength(1);
    act(() =>
      zeke.pushMessages(messagesView({ messages: manyMessages(31), reveal: { ...reveal, id: 2 } })),
    );
    expect(scrolledTo).toHaveLength(2);
    // Each was reported once, so the main process drops it.
    expect(
      zeke.messageCalls
        .filter((call) => call.name === "revealHandled")
        .map((call) => call.arguments),
    ).toEqual([
      [adaAccount.id, engineId, general.id, 1],
      [adaAccount.id, engineId, general.id, 2],
    ]);
  });

  it("shows the channel's page for a click while Members is shown, and never scrolls to it twice", async () => {
    installFakeLayout(1000, 400);
    const scrolledTo: Array<string | undefined> = [];
    vi.spyOn(Element.prototype, "scrollIntoView").mockImplementation(function (this: Element) {
      scrolledTo.push(this instanceof HTMLElement ? this.dataset["messageId"] : undefined);
    });
    const zeke = stubZeke({
      view: oneAccount,
      workspaces: workspacesAs("member"),
      channels: channelsView(),
      messages: messagesView({ messages: manyMessages(20) }),
    });
    const user = userEvent.setup();
    render(<App />);
    await messageList();
    const sidebar = screen.getByRole("complementary", { name: "Workspace" });
    await user.click(within(sidebar).getByRole("button", { name: "Members" }));
    expect(await screen.findByRole("heading", { level: 1, name: "Members" })).toBeTruthy();

    // The click on a notification: the channel's page comes back, and the
    // message is brought into view and reported, once.
    act(() =>
      zeke.pushMessages(
        messagesView({ messages: manyMessages(20), reveal: { messageId: "m-5", id: 7 } }),
      ),
    );
    await messageList();
    await waitFor(() => expect(scrolledTo).toEqual(["m-5"]));
    const handled = () => zeke.messageCalls.filter((call) => call.name === "revealHandled");
    expect(handled().map((call) => call.arguments)).toEqual([
      [adaAccount.id, engineId, general.id, 7],
    ]);

    // Members and back: the list is drawn again, and does not scroll to it again.
    act(() => zeke.pushMessages(messagesView({ messages: manyMessages(20) })));
    await user.click(within(sidebar).getByRole("button", { name: "Members" }));
    await user.click(within(sidebar).getByRole("button", { name: "general" }));
    await messageList();
    expect(scrolledTo).toEqual(["m-5"]);

    // A target with no message (a plain reply's thread) shows the page and is reported at once.
    await user.click(within(sidebar).getByRole("button", { name: "Members" }));
    act(() =>
      zeke.pushMessages(
        messagesView({ messages: manyMessages(20), reveal: { messageId: null, id: 8 } }),
      ),
    );
    await messageList();
    await waitFor(() => expect(handled()).toHaveLength(2));
    expect(scrolledTo).toEqual(["m-5"]);
  });

  it("opens at the newest message, and follows new ones only for someone at the bottom", async () => {
    installFakeLayout(1000, 400);
    const zeke = stubZeke({
      view: oneAccount,
      workspaces: workspacesAs("member"),
      channels: channelsView(),
      messages: messagesView({ messages: manyMessages(20) }),
    });
    render(<App />);
    const list = await messageList();
    expect(list.scrollTop).toBe(600);

    // At the bottom: a new message keeps it there.
    fakeLayout.scrollHeight = 1100;
    act(() => zeke.pushMessages(messagesView({ messages: manyMessages(21) })));
    expect(list.scrollTop).toBe(700);

    // Scrolled up to read: a new message moves nothing.
    scrollTo(list, 400);
    fakeLayout.scrollHeight = 1200;
    act(() => zeke.pushMessages(messagesView({ messages: manyMessages(22) })));
    expect(list.scrollTop).toBe(400);
  });

  it("goes to the bottom after the person's own send, even when scrolled up", async () => {
    installFakeLayout(1000, 400);
    const before = manyMessages(20);
    const sent = message(21, now.toISOString(), ada, "Mine");
    stubZeke({
      view: oneAccount,
      workspaces: workspacesAs("member"),
      channels: channelsView(),
      messages: messagesView({ messages: before }),
      answerMessages: { sendMessage: messagesView({ messages: [...before, sent] }) },
    });
    const user = userEvent.setup();
    render(<App />);
    const list = await messageList();
    scrollTo(list, 400);
    await user.type(await textBox(), "Mine");
    fakeLayout.scrollHeight = 1100;
    await user.keyboard("{Enter}");
    await waitFor(() => expect(within(list).getAllByRole("listitem")).toHaveLength(21));
    expect(list.scrollTop).toBe(700);
  });

  it("loads older messages once near the top, and keeps the same message in view when they arrive", async () => {
    installFakeLayout(1000, 400);
    const newest = manyMessages(20, 51);
    const zeke = stubZeke({
      view: oneAccount,
      workspaces: workspacesAs("member"),
      channels: channelsView(),
      messages: messagesView({ messages: newest, hasOlder: true }),
    });
    render(<App />);
    const list = await messageList();
    expect(zeke.messageCalls).toEqual([]);

    scrollTo(list, 100);
    const loadOlder = {
      name: "loadOlderMessages",
      arguments: [adaAccount.id, engineId, general.id],
    };
    expect(zeke.messageCalls).toEqual([loadOlder]);
    act(() =>
      zeke.pushMessages(messagesView({ messages: newest, hasOlder: true, olderStatus: "loading" })),
    );
    expect(within(list).getByRole("status").textContent).toBe("Loading older messages…");
    scrollTo(list, 50);
    expect(zeke.messageCalls).toEqual([loadOlder]);

    // Fifty older messages, 500 pixels tall, arrive above.
    fakeLayout.scrollHeight = 1500;
    act(() =>
      zeke.pushMessages(
        messagesView({ messages: [...manyMessages(50, 1), ...newest], hasOlder: false }),
      ),
    );
    expect(list.scrollTop).toBe(550);
    expect(within(list).getAllByRole("listitem")).toHaveLength(70);
    expect(list.textContent).toContain("This is the start of #general.");
  });

  it("anchors to the visible message body across an older prepend that merges its group", async () => {
    installFakeLayout(1072, 400);
    // Oldest loaded message starts a group (day heading + author header above its body).
    const newest = manyMessages(20, 51);
    const zeke = stubZeke({
      view: oneAccount,
      workspaces: workspacesAs("member"),
      channels: channelsView(),
      messages: messagesView({ messages: newest, hasOlder: true }),
    });
    render(<App />);
    const list = await messageList();

    // Non-overlapping row layout: each row's header height is computed from its
    // rendered DayHeading (`h2`), so merging "m-51" into a prepended same-author,
    // same-day group drops its 72px header automatically.
    const bodyHeight = 50;
    vi.spyOn(Element.prototype, "getBoundingClientRect").mockImplementation(function (
      this: Element,
    ) {
      if (this === list) {
        return DOMRect.fromRect({ x: 0, y: 0, width: 600, height: 400 });
      }
      const rows = [...list.querySelectorAll<HTMLElement>("[data-message-id]")];
      const row = this.closest<HTMLElement>("[data-message-id]");
      if (row === null) {
        return DOMRect.fromRect({ x: 0, y: 0, width: 0, height: 0 });
      }
      const index = rows.indexOf(row);
      if (index === -1) {
        return DOMRect.fromRect({ x: 0, y: 0, width: 0, height: 0 });
      }
      let rowTop = 0;
      for (let i = 0; i < index; i += 1) {
        rowTop += (rows[i]!.querySelector("h2") !== null ? 72 : 0) + bodyHeight;
      }
      const headerHeight = row.querySelector("h2") !== null ? 72 : 0;
      if (this.hasAttribute("data-message-body")) {
        return DOMRect.fromRect({
          x: 0,
          y: rowTop + headerHeight - list.scrollTop,
          width: 500,
          height: bodyHeight,
        });
      }
      if (this === row) {
        return DOMRect.fromRect({
          x: 0,
          y: rowTop - list.scrollTop,
          width: 600,
          height: headerHeight + bodyHeight,
        });
      }
      return DOMRect.fromRect({ x: 0, y: 0, width: 0, height: 0 });
    });

    // User scrolls near the top so "m-51" is the anchor: its body starts at 72px,
    // which is 52px below the viewport top when scrollTop is 20.
    scrollTo(list, 20);
    // 5 older messages from Grace on the same day prepend (72px header on "m-46" + 5*50px = 322px)
    // and "m-51" merges into Grace's group, losing its own 72px header.
    // An unrelated +40px change below the viewport is also included in scrollHeight.
    fakeLayout.scrollHeight = 1072 + 250 + 40;
    act(() =>
      zeke.pushMessages(
        messagesView({ messages: [...manyMessages(5, 46), ...newest], hasOlder: false }),
      ),
    );
    // "m-51"'s body moved from content y=72 to y=322 (+250px), so scrollTop moves from
    // 20 to 270 — keeping its body at exact viewport offset 322 - 270 = 52px, ignoring
    // the +40px change below.
    expect(list.scrollTop).toBe(270);
  });

  it("keeps the visible message anchored when content above expands while scrolled up", async () => {
    installFakeLayout(1000, 400);
    vi.stubGlobal("ResizeObserver", FakeResizeObserver);
    const messages = manyMessages(20);
    const zeke = stubZeke({
      view: oneAccount,
      workspaces: workspacesAs("member"),
      channels: channelsView(),
      messages: messagesView({ messages }),
    });
    render(<App />);
    const list = await messageList();

    // Row positions shift down by `aboveGrowth` when an image/preview or reaction above grows.
    let aboveGrowth = 0;
    vi.spyOn(Element.prototype, "getBoundingClientRect").mockImplementation(function (
      this: Element,
    ) {
      if (this === list) {
        return DOMRect.fromRect({ x: 0, y: 0, width: 600, height: 400 });
      }
      const rows = [...list.querySelectorAll<HTMLElement>("[data-message-id]")];
      const row = this.closest<HTMLElement>("[data-message-id]");
      if (row === null) {
        return DOMRect.fromRect({ x: 0, y: 0, width: 0, height: 0 });
      }
      const index = rows.indexOf(row);
      if (index === -1) {
        return DOMRect.fromRect({ x: 0, y: 0, width: 0, height: 0 });
      }
      const shift = index >= 4 ? aboveGrowth : 0;
      const top = index * 50 + shift - list.scrollTop;
      if (this.hasAttribute("data-message-body")) {
        return DOMRect.fromRect({ x: 0, y: top + 10, width: 500, height: 22 });
      }
      if (this === row) {
        return DOMRect.fromRect({ x: 0, y: top, width: 600, height: 50 });
      }
      return DOMRect.fromRect({ x: 0, y: 0, width: 0, height: 0 });
    });

    // Scrolled up to m-7 (scrollTop=300, m-7 body at content y=310).
    scrollTo(list, 300);
    // An image in m-3 (above viewport) finishes loading and adds 180px via ResizeObserver.
    aboveGrowth = 180;
    fakeLayout.scrollHeight = 1180;
    act(() => resizeAll());
    // scrollTop compensates by +180 so m-7's body stays at viewport y=10.
    expect(list.scrollTop).toBe(480);

    // A reaction pill added to m-2 (above viewport) grows it by 32px in the same render.
    const withReactionAbove = messages.map((entry) =>
      entry.id === "m-2"
        ? { ...entry, reactions: [{ emoji: "🎉", count: 1, reacted: false, people: [] }] }
        : entry,
    );
    aboveGrowth = 212;
    fakeLayout.scrollHeight = 1212;
    act(() => zeke.pushMessages(messagesView({ messages: withReactionAbove })));
    // useLayoutEffect compensates by +32 so m-7's body stays pinned at viewport y=10.
    expect(list.scrollTop).toBe(512);
  });

  it("does not trigger unsolicited older-message loads while still at the bottom", async () => {
    installFakeLayout(1000, 400);
    const zeke = stubZeke({
      view: oneAccount,
      workspaces: workspacesAs("member"),
      channels: channelsView(),
      messages: messagesView({ messages: manyMessages(20, 51), hasOlder: true }),
    });
    render(<App />);
    const list = await messageList();
    // Initial scrollToBottom sets scrollTop = 600 (<= 1200) and fires a scroll event in Chromium.
    expect(list.scrollTop).toBe(600);
    fireEvent.scroll(list);
    expect(zeke.messageCalls).toEqual([]);
  });

  describe("when a row leaves", () => {
    it("keeps what is being read in place when the first loaded row leaves", async () => {
      const { zeke, list, messages } = await showTwenty();
      scrollTo(list, 300);
      fakeLayout.scrollHeight = 950;
      act(() => zeke.pushMessages(messagesView({ messages: without(messages, "m-1") })));
      // Row 2 moved up by 50 into the first row's place: so did the view.
      expect(list.scrollTop).toBe(250);
    });

    it("moves nothing when a row leaves within or below the view", async () => {
      const { zeke, list, messages } = await showTwenty();
      scrollTo(list, 300);
      fakeLayout.scrollHeight = 950;
      act(() => zeke.pushMessages(messagesView({ messages: without(messages, "m-10") })));
      expect(list.scrollTop).toBe(300);
    });

    it("never goes to the bottom for the last row leaving under someone reading above, even after their own", async () => {
      const mine = message(19, now.toISOString(), ada, "Mine");
      const rows = [...manyMessages(18), mine, message(20, now.toISOString())];
      const { zeke, list } = await showTwenty(rows);
      scrollTo(list, 300);
      fakeLayout.scrollHeight = 950;
      act(() => zeke.pushMessages(messagesView({ messages: without(rows, "m-20") })));
      expect(list.scrollTop).toBe(300);
    });

    it("stays at the bottom for someone who was there", async () => {
      const { zeke, list, messages } = await showTwenty();
      expect(list.scrollTop).toBe(600);
      fakeLayout.scrollHeight = 950;
      act(() => zeke.pushMessages(messagesView({ messages: without(messages, "m-20") })));
      expect(list.scrollTop).toBe(550);
    });

    it("takes a row that grew (its first reaction) for no removal: the bottom stays the bottom, and nothing above moves", async () => {
      const { zeke, list, messages } = await showTwenty();
      expect(list.scrollTop).toBe(600);
      const withPill = messages.map((entry) =>
        entry.id === "m-20"
          ? { ...entry, reactions: [{ emoji: "🎉", count: 1, reacted: false, people: [] }] }
          : entry,
      );
      // The last row 32 pixels taller with its pills.
      fakeLayout.scrollHeight = 1032;
      act(() => zeke.pushMessages(messagesView({ messages: withPill })));
      expect(within(list).getByRole("toolbar", { name: "Reactions" })).toBeTruthy();
      expect(list.scrollTop).toBe(632);
      // Reading above, the pills going moves nothing either.
      scrollTo(list, 300);
      fakeLayout.scrollHeight = 1000;
      act(() => zeke.pushMessages(messagesView({ messages })));
      expect(within(list).queryByRole("toolbar", { name: "Reactions" })).toBeNull();
      expect(list.scrollTop).toBe(300);
    });
  });

  describe("while Settings hides the list", () => {
    it("keeps someone who scrolled up where they were when another person's message arrives", async () => {
      installFakeLayout(1000, 400);
      vi.stubGlobal("ResizeObserver", FakeResizeObserver);
      const zeke = stubZeke({
        view: oneAccount,
        workspaces: workspacesAs("member"),
        channels: channelsView(),
        messages: messagesView({ messages: manyMessages(20) }),
      });
      const user = userEvent.setup();
      render(<App />);
      const list = await messageList();
      scrollTo(list, 400);

      await hideListBehindSettings(zeke);
      fakeLayout.scrollHeight = 1100;
      act(() => zeke.pushMessages(messagesView({ messages: manyMessages(21) })));
      await showListAgain(user);
      expect(list.scrollTop).toBe(400);
    });

    it("keeps the same message in view when older messages arrived meanwhile", async () => {
      installFakeLayout(1000, 400);
      vi.stubGlobal("ResizeObserver", FakeResizeObserver);
      const newest = manyMessages(20, 51);
      const zeke = stubZeke({
        view: oneAccount,
        workspaces: workspacesAs("member"),
        channels: channelsView(),
        messages: messagesView({ messages: newest, hasOlder: true }),
      });
      const user = userEvent.setup();
      render(<App />);
      const list = await messageList();
      scrollTo(list, 100);

      await hideListBehindSettings(zeke);
      // Fifty older messages, 500 pixels tall, arrive above while it is hidden.
      fakeLayout.scrollHeight = 1500;
      act(() =>
        zeke.pushMessages(
          messagesView({ messages: [...manyMessages(50, 1), ...newest], hasOlder: false }),
        ),
      );
      expect(list.scrollTop).toBe(100);
      await showListAgain(user);
      expect(list.scrollTop).toBe(600);
    });

    it("goes to the bottom once shown when the person's own message arrived meanwhile", async () => {
      installFakeLayout(1000, 400);
      vi.stubGlobal("ResizeObserver", FakeResizeObserver);
      const before = manyMessages(20);
      const zeke = stubZeke({
        view: oneAccount,
        workspaces: workspacesAs("member"),
        channels: channelsView(),
        messages: messagesView({ messages: before }),
      });
      const user = userEvent.setup();
      render(<App />);
      const list = await messageList();
      scrollTo(list, 400);

      await hideListBehindSettings(zeke);
      // Sent from another computer, say: the person's own, while scrolled up.
      fakeLayout.scrollHeight = 1100;
      act(() =>
        zeke.pushMessages(
          messagesView({ messages: [...before, message(21, now.toISOString(), ada, "Mine")] }),
        ),
      );
      await showListAgain(user);
      expect(list.scrollTop).toBe(700);
    });

    it("closes Settings for a notification's click, and brings its message into view once shown", async () => {
      installFakeLayout(1000, 400);
      vi.stubGlobal("ResizeObserver", FakeResizeObserver);
      const scrolledTo: Array<string | undefined> = [];
      vi.spyOn(Element.prototype, "scrollIntoView").mockImplementation(function (this: Element) {
        scrolledTo.push(this instanceof HTMLElement ? this.dataset["messageId"] : undefined);
      });
      const zeke = stubZeke({
        view: oneAccount,
        workspaces: workspacesAs("member"),
        channels: channelsView(),
        messages: messagesView({ messages: manyMessages(20) }),
      });
      render(<App />);
      await messageList();

      await hideListBehindSettings(zeke);
      act(() =>
        zeke.pushMessages(
          messagesView({ messages: manyMessages(20), reveal: { messageId: "m-5", id: 3 } }),
        ),
      );
      await waitFor(() => expect(screen.queryByRole("main", { name: "General" })).toBeNull());
      // Hidden, it cannot be scrolled to: nothing yet, and nothing reported.
      expect(scrolledTo).toEqual([]);
      const handled = () => zeke.messageCalls.filter((call) => call.name === "revealHandled");
      expect(handled()).toEqual([]);

      fakeLayout.clientHeight = 400;
      act(() => resizeAll());
      expect(scrolledTo).toEqual(["m-5"]);
      expect(handled().map((call) => call.arguments)).toEqual([
        [adaAccount.id, engineId, general.id, 3],
      ]);
    });
  });

  it("offers loading older messages as a button, and Try again when it failed", async () => {
    const zeke = stubZeke({
      view: oneAccount,
      workspaces: workspacesAs("member"),
      channels: channelsView(),
      messages: messagesView({ messages: manyMessages(3), hasOlder: true }),
    });
    const user = userEvent.setup();
    render(<App />);
    const list = await messageList();
    const loadOlder = {
      name: "loadOlderMessages",
      arguments: [adaAccount.id, engineId, general.id],
    };
    await user.click(within(list).getByRole("button", { name: "Load older messages" }));
    expect(zeke.messageCalls).toEqual([loadOlder]);

    act(() =>
      zeke.pushMessages(
        messagesView({ messages: manyMessages(3), hasOlder: true, olderStatus: "failed" }),
      ),
    );
    expect(within(list).getByRole("alert").textContent).toBe("Zeke could not load older messages.");
    expect(within(list).queryByRole("button", { name: "Load older messages" })).toBeNull();
    await user.click(within(list).getByRole("button", { name: "Try again" }));
    expect(zeke.messageCalls).toEqual([loadOlder, loadOlder]);
  });
});

/**
 * Ada's and Grace's accounts, both members of the same workspace, which
 * has the same channel ids whichever account it is reached through.
 */
const graceSignedIn = { ...graceAccount, status: "signed-in" } as const;

const workspacesFor = (accountId: string): WorkspacesViewEncoded => ({
  ...emptyWorkspaces,
  accounts: [adaAccount.id, graceSignedIn.id].map((id) => ({
    accountId: id,
    status: "loaded" as const,
    workspaces: [{ id: engineId, name: "Analytical Engine", role: "member" as const }],
  })),
  selected: { accountId, workspaceId: engineId },
});

const channelsFor = (accountId: string): ChannelsViewEncoded => {
  const view = channelsView();
  return { ...view, workspace: { ...view.workspace!, accountId } };
};

const messagesFor = (accountId: string): MessagesViewEncoded => {
  const view = messagesView();
  return { ...view, channel: { ...view.channel!, accountId } };
};

describe("The text box", () => {
  it("sends with Enter exactly as typed, starts a new line with Shift+Enter, and empties once queued", async () => {
    const zeke = stubZeke({
      view: oneAccount,
      workspaces: workspacesAs("member"),
      channels: channelsView(),
      messages: messagesView(),
      answerMessages: { sendMessage: queued("  Line one\nLine two ") },
    });
    const user = userEvent.setup();
    render(<App />);
    const box = await textBox();
    expect(box.getAttribute("placeholder")).toBe("Message #general");
    await user.type(box, "  Line one{Shift>}{Enter}{/Shift}Line two ");
    expect(box.value).toBe("  Line one\nLine two ");
    expect(sendCalls(zeke)).toEqual([]);

    await user.keyboard("{Enter}");
    expect(sendCalls(zeke)).toEqual([
      {
        name: "sendMessage",
        arguments: [adaAccount.id, engineId, general.id, "  Line one\nLine two "],
      },
    ]);
    await waitFor(() => expect(box.value).toBe(""));
    expect(document.activeElement).toBe(box);
  });

  it("sends with the Send button, which is off while there is nothing to send", async () => {
    const zeke = stubZeke({
      view: oneAccount,
      workspaces: workspacesAs("member"),
      channels: channelsView(),
      messages: messagesView(),
      answerMessages: { sendMessage: queued("Hello") },
    });
    const user = userEvent.setup();
    render(<App />);
    const box = await textBox();
    const send = within(main()).getByRole("button", { name: "Send" });
    expect(send.hasAttribute("disabled")).toBe(true);
    await user.type(box, "   ");
    await user.keyboard("{Enter}");
    expect(send.hasAttribute("disabled")).toBe(true);
    expect(sendCalls(zeke)).toEqual([]);

    await user.clear(box);
    await user.keyboard("{Enter}");
    expect(sendCalls(zeke)).toEqual([]);

    await user.type(box, "Hello");
    await user.click(send);
    expect(sendCalls(zeke).map((call) => call.arguments.at(-1))).toEqual(["Hello"]);
    await waitFor(() => expect(box.value).toBe(""));
    expect(document.activeElement).toBe(box);
  });

  it("does not send on an Enter that confirms an input method's word", async () => {
    const zeke = stubZeke({
      view: oneAccount,
      workspaces: workspacesAs("member"),
      channels: channelsView(),
      messages: messagesView(),
    });
    const user = userEvent.setup();
    render(<App />);
    const box = await textBox();
    await user.type(box, "こんにちは");

    fireEvent.compositionStart(box);
    fireEvent.keyDown(box, { key: "Enter" });
    fireEvent.compositionEnd(box);
    fireEvent.keyDown(box, { key: "Enter", isComposing: true });
    fireEvent.keyDown(box, { key: "Enter", keyCode: 229 });
    expect(sendCalls(zeke)).toEqual([]);

    fireEvent.keyDown(box, { key: "Enter" });
    expect(sendCalls(zeke).map((call) => call.arguments.at(-1))).toEqual(["こんにちは"]);
  });

  it("says when a message is too long, and sends one of exactly 10,000 characters", async () => {
    const zeke = stubZeke({
      view: oneAccount,
      workspaces: workspacesAs("member"),
      channels: channelsView(),
      messages: messagesView(),
    });
    const user = userEvent.setup();
    render(<App />);
    const box = await textBox();
    await user.click(box);
    await user.paste("a".repeat(10_001));
    // Nothing is cut: the whole paste is there.
    expect(box.value).toHaveLength(10_001);
    const problem = within(main()).getByRole("alert");
    expect(problem.textContent).toBe("This message is 1 character too long.");
    expect(box.getAttribute("aria-invalid")).toBe("true");
    expect(box.getAttribute("aria-describedby")).toBe(problem.id);
    await user.keyboard("{Enter}");
    expect(within(main()).getByRole("button", { name: "Send" }).hasAttribute("disabled")).toBe(
      true,
    );
    expect(sendCalls(zeke)).toEqual([]);

    await user.keyboard("{Backspace}");
    expect(within(main()).queryByRole("alert")).toBeNull();
    expect(box.getAttribute("aria-invalid")).toBe("false");
    expect(main().textContent).toContain("10,000 of 10,000 characters");
    await user.keyboard("{Enter}");
    expect(sendCalls(zeke).map((call) => call.arguments.at(-1))).toEqual(["a".repeat(10_000)]);
  });

  it("keeps the text, editable, when the main process does not answer a send", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const zeke = stubZeke({
      view: oneAccount,
      workspaces: workspacesAs("member"),
      channels: channelsView(),
      messages: messagesView(),
    });
    window.zeke.sendMessage = (accountId, workspaceId, channelId, text) => {
      zeke.messageCalls.push({
        name: "sendMessage",
        arguments: [accountId, workspaceId, channelId, text],
      });
      return Promise.reject(new Error("The main process is gone"));
    };
    const user = userEvent.setup();
    render(<App />);
    const box = await textBox();
    await user.type(box, "Still here{Enter}");
    expect(await within(main()).findByText("Zeke could not do that. Try again.")).toBeTruthy();
    expect(box.value).toBe("Still here");
    expect(box.readOnly).toBe(false);

    // Nothing is held, so Enter sends it again as a new message.
    await user.type(box, "!{Enter}");
    expect(sendCalls(zeke).map((call) => call.arguments.at(-1))).toEqual([
      "Still here",
      "Still here!",
    ]);
  });

  it("keeps the text when the main process did not queue it", async () => {
    // A cap was reached meanwhile.
    const zeke = stubZeke({
      view: oneAccount,
      workspaces: workspacesAs("member"),
      channels: channelsView(),
      messages: messagesView(),
      sendOutcome: "queue-full",
    });
    const user = userEvent.setup();
    render(<App />);
    const box = await textBox();
    await user.type(box, "Kept{Enter}");
    expect(sendCalls(zeke)).toHaveLength(1);
    await waitFor(() => expect(box.readOnly).toBe(false));
    expect(box.value).toBe("Kept");
  });

  it("sends once on a double Enter before the main process answers", async () => {
    const zeke = stubZeke({
      view: oneAccount,
      workspaces: workspacesAs("member"),
      channels: channelsView(),
      messages: messagesView(),
    });
    const held = holdSends(zeke);
    const user = userEvent.setup();
    render(<App />);
    const box = await textBox();
    await user.type(box, "Once");
    fireEvent.keyDown(box, { key: "Enter" });
    fireEvent.keyDown(box, { key: "Enter" });
    expect(sendCalls(zeke).map((call) => call.arguments.at(-1))).toEqual(["Once"]);
    expect(box.value).toBe("Once");
    expect(box.readOnly).toBe(true);

    await act(async () => held.answer(queued("Once")));
    expect(box.value).toBe("");
    expect(box.readOnly).toBe(false);
    expect(document.activeElement).toBe(box);
  });

  it("clears the draft of the channel a message was queued in, even after switching away", async () => {
    const zeke = stubZeke({
      view: oneAccount,
      workspaces: workspacesAs("member"),
      channels: channelsView(),
      messages: messagesView(),
      answerChannels: { selectChannel: channelsView(design) },
    });
    const held = holdSends(zeke);
    const user = userEvent.setup();
    render(<App />);
    await user.type(await textBox(), "Sent from general{Enter}");
    // The person moves on before the main process answers; its answer is
    // about #design, so it holds no row of #general to recognise.
    const sidebar = screen.getByRole("complementary", { name: "Workspace" });
    await user.click(within(sidebar).getByRole("button", { name: "design" }));
    await textBox("design");
    await act(async () => held.answer(messagesView({}, design)));
    act(() => zeke.pushChannels(channelsView(general)));
    expect((await textBox()).value).toBe("");
    expect(sendCalls(zeke)).toHaveLength(1);
  });

  it("does not show a message handed over again when the person comes back before the answer", async () => {
    const zeke = stubZeke({
      view: oneAccount,
      workspaces: workspacesAs("member"),
      channels: channelsView(),
      messages: messagesView(),
      answerChannels: { selectChannel: channelsView(design) },
    });
    const held = holdSends(zeke);
    const user = userEvent.setup();
    render(<App />);
    await user.type(await textBox(), "Handed over{Enter}");
    const sidebar = screen.getByRole("complementary", { name: "Workspace" });
    await user.click(within(sidebar).getByRole("button", { name: "design" }));
    await textBox("design");
    // Back in #general while the call is still out: the text is no draft.
    act(() => zeke.pushChannels(channelsView(general)));
    expect((await textBox()).value).toBe("");
    await act(async () => held.answer(queued("Handed over")));
    expect((await textBox()).value).toBe("");
    expect(sendCalls(zeke)).toHaveLength(1);
  });

  it("keeps both texts when one not queued comes back after the person wrote another", async () => {
    const zeke = stubZeke({
      view: oneAccount,
      workspaces: workspacesAs("member"),
      channels: channelsView(),
      messages: messagesView(),
      answerChannels: { selectChannel: channelsView(design) },
    });
    const held = holdSends(zeke);
    const user = userEvent.setup();
    render(<App />);
    await user.type(await textBox(), "Handed over{Enter}");
    const sidebar = screen.getByRole("complementary", { name: "Workspace" });
    await user.click(within(sidebar).getByRole("button", { name: "design" }));
    await textBox("design");
    // Back in #general while the call is out, the person writes another.
    act(() => zeke.pushChannels(channelsView(general)));
    await user.type(await textBox(), "Written since");
    // A cap was reached meanwhile: the first was not queued.
    await act(async () => held.answer(messagesView(), "queue-full"));
    expect((await textBox()).value).toBe("Handed over\nWritten since");
    // And it stays the draft when the person comes back again.
    act(() => zeke.pushChannels(channelsView(design)));
    await textBox("design");
    act(() => zeke.pushChannels(channelsView(general)));
    expect((await textBox()).value).toBe("Handed over\nWritten since");
  });

  it("stops at a cap of the queue and says why", async () => {
    const full = Array.from({ length: 100 }, (_, index) => unsentRow(`u-${index}`, "Hi"));
    const zeke = stubZeke({
      view: oneAccount,
      workspaces: workspacesAs("member"),
      channels: channelsView(),
      messages: {
        ...messagesView({ unsent: full, queueFull: { scope: "channel", count: 100 } }),
        unsentCounts: [unsentCount(general.id, 100)],
      },
    });
    const user = userEvent.setup();
    render(<App />);
    const box = await textBox();
    await user.type(box, "One more{Enter}");
    expect(sendCalls(zeke)).toEqual([]);
    expect(within(main()).getByRole("button", { name: "Send" }).hasAttribute("disabled")).toBe(
      true,
    );
    expect(main().textContent).toContain(
      "100 messages in this channel have not been sent yet. Wait for them to send, or delete some that were not sent.",
    );
  });

  it("keeps what was typed in each channel while switching between them", async () => {
    const zeke = stubZeke({
      view: oneAccount,
      workspaces: workspacesAs("member"),
      channels: channelsView(),
      messages: messagesView(),
      answerChannels: { selectChannel: channelsView(design) },
    });
    const user = userEvent.setup();
    render(<App />);
    await user.type(await textBox(), "Half written");
    const sidebar = screen.getByRole("complementary", { name: "Workspace" });
    await user.click(within(sidebar).getByRole("button", { name: "design" }));
    const designBox = await textBox("design");
    expect(designBox.value).toBe("");
    await user.type(designBox, "Other");
    act(() => zeke.pushChannels(channelsView(general)));
    expect((await textBox()).value).toBe("Half written");
    act(() => zeke.pushChannels(channelsView(design)));
    expect((await textBox("design")).value).toBe("Other");
  });

  it("keeps each account's text apart when the same workspace is open through two accounts", async () => {
    const showAccount = (accountId: string) =>
      act(() => {
        zeke.pushWorkspaces(workspacesFor(accountId));
        zeke.pushChannels(channelsFor(accountId));
        zeke.pushMessages(messagesFor(accountId));
      });
    const zeke = stubZeke({
      view: { ...emptyView, accounts: [adaAccount, graceSignedIn] },
      workspaces: workspacesFor(adaAccount.id),
      channels: channelsFor(adaAccount.id),
      messages: messagesFor(adaAccount.id),
    });
    const user = userEvent.setup();
    render(<App />);
    await user.type(await textBox(), "Written as Ada");

    showAccount(graceSignedIn.id);
    const graceBox = await textBox();
    expect(graceBox.value).toBe("");
    expect(within(main()).getByRole("button", { name: "Send" }).hasAttribute("disabled")).toBe(
      true,
    );
    await user.click(graceBox);
    await user.keyboard("{Enter}");
    expect(sendCalls(zeke)).toEqual([]);

    showAccount(adaAccount.id);
    const adaBox = await textBox();
    expect(adaBox.value).toBe("Written as Ada");
    await user.click(adaBox);
    await user.keyboard("{Enter}");
    expect(sendCalls(zeke)).toEqual([
      { name: "sendMessage", arguments: [adaAccount.id, engineId, general.id, "Written as Ada"] },
    ]);
  });

  it("lets a guest post in a channel they are in", async () => {
    stubZeke({
      view: oneAccount,
      workspaces: workspacesAs("guest"),
      channels: channelsView(),
      messages: messagesView(),
    });
    render(<App />);
    expect(await textBox()).toBeTruthy();
  });
});

/** One of Ada's messages not sent because #`channelName` is gone, for "Messages not sent". */
const gone = (clientMessageId: string, text: string, channelName: string) => ({
  accountId: adaAccount.id,
  workspaceId: engineId,
  workspaceName: "Analytical Engine",
  channelId: `c-${channelName}`,
  channelName,
  clientMessageId,
  text,
  problem: null,
  canTryAgain: false,
  reply: null,
});

/** The messages view while offline, with `waiting` messages waiting in #general. */
const offlineMessages = (
  waiting: number,
  sendQueueStatus: "offline" | "unconfirmed" = "offline",
) => ({
  ...messagesView({
    unsent: Array.from({ length: waiting }, (_, index) => unsentRow(`u-${index}`, "Hi")),
    sendQueueStatus,
  }),
  unsentCounts: [unsentCount(general.id, waiting)],
});

describe("Sending paused", () => {
  it("shows one notice with Retry all while sending is paused, the messages still waiting", async () => {
    const paused = {
      ...messagesView({
        unsent: [unsentRow("u-1", "First"), unsentRow("u-2", "Second")],
        sendingPaused: true,
      }),
      unsentCounts: [unsentCount(general.id, 2)],
    };
    const zeke = stubZeke({
      view: oneAccount,
      workspaces: workspacesAs("member"),
      channels: channelsView(),
      messages: paused,
    });
    const user = userEvent.setup();
    render(<App />);
    const notice = await screen.findByRole("status", { name: "Sending paused" });
    expect(notice.textContent).toContain(sendingPausedText);
    expect(screen.getAllByRole("status", { name: "Sending paused" })).toHaveLength(1);
    // The messages keep waiting: no Not sent, no Try again on a row.
    const list = await messageList();
    expect(within(list).queryAllByRole("button", { name: "Try again" })).toHaveLength(0);
    expect(within(list).getAllByRole("listitem").at(-1)?.textContent).toContain("Waiting to send");
    const retryAll = within(notice).getByRole("button", {
      name: "Retry all",
      description: sendingPausedText,
    });
    await user.click(retryAll);
    expect(zeke.messageCalls.filter((call) => call.name === "retryAllUnsent")).toEqual([
      { name: "retryAllUnsent", arguments: [adaAccount.id, engineId, general.id] },
    ]);
  });

  it("shows no notice while sending is not paused", async () => {
    stubZeke({
      view: oneAccount,
      workspaces: workspacesAs("member"),
      channels: channelsView(),
      messages: messagesView({ unsent: [unsentRow("u-1", "First")] }),
    });
    render(<App />);
    await messageList();
    expect(screen.queryByRole("status", { name: "Sending paused" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Retry all" })).toBeNull();
  });
});

describe("Unsent messages", () => {
  it("shows waiting, sending and not-sent messages after the loaded ones, with Try again and Delete", async () => {
    const zeke = stubZeke({
      view: oneAccount,
      workspaces: workspacesAs("member"),
      channels: channelsView(),
      messages: messagesView({
        messages: [message(1, now.toISOString())],
        unsent: [
          unsentRow("u-1", "Refused one", "not-sent"),
          unsentRow("u-2", "Going now", "sending"),
          unsentRow("u-3", "Waits its turn"),
        ],
      }),
    });
    const user = userEvent.setup();
    render(<App />);
    const list = await messageList();
    const rows = within(list).getAllByRole("listitem");
    expect(rows.map((row) => row.textContent)).toEqual([
      expect.stringContaining("Message 1"),
      expect.stringContaining("Refused one"),
      expect.stringContaining("Going now"),
      expect.stringContaining("Waits its turn"),
    ]);
    expect(rows[1]?.textContent).toContain("Not sent. Join this channel to post in it.");
    expect(rows[2]?.textContent).toContain("Sending…");
    expect(rows[3]?.textContent).toContain("Waiting to send");
    // Each row says where its message stands. One waiting or being sent
    // dims, and shows its status line, only after a second (styles.css);
    // the line stays in the page all along, for a screen reader.
    expect(rows.slice(1).map((row) => row.dataset["status"])).toEqual([
      "not-sent",
      "sending",
      "waiting",
    ]);
    // Only a message not sent offers Try again and Delete, each described
    // by the message's reason and text for a screen reader.
    const tryAgain = within(list).getByRole("button", {
      name: "Try again",
      description: /Join this channel to post in it\.\s*Refused one/,
    });
    expect(within(list).getAllByRole("button", { name: "Try again" })).toHaveLength(1);
    // A normal send says nothing under the text box: the row says "Sending…".
    expect(main().textContent).not.toContain("Sending 2");

    await user.click(tryAgain);
    await user.click(
      within(list).getByRole("button", { name: "Delete", description: /Refused one/ }),
    );
    expect(retryCalls(zeke).map((call) => call.arguments)).toEqual([
      [adaAccount.id, engineId, general.id, "u-1"],
    ]);
    expect(deleteCalls(zeke).map((call) => call.arguments)).toEqual([
      [adaAccount.id, engineId, general.id, "u-1"],
    ]);
  });

  it("draws Not sent as a hairline card and Waiting to send with a clock, never a stripe", async () => {
    stubZeke({
      view: oneAccount,
      workspaces: workspacesAs("member"),
      channels: channelsView(),
      messages: messagesView({
        unsent: [
          unsentRow("u-1", "Refused one", "not-sent"),
          unsentRow("u-2", "Going now", "sending"),
          unsentRow("u-3", "Waits its turn"),
        ],
      }),
    });
    render(<App />);
    const list = await messageList();
    const [refused, going, waiting] = within(list).getAllByRole("listitem");
    const card = refused?.querySelector<HTMLElement>("[data-unsent-card]");
    expect(card?.className).toMatch(/(^| )border( |$)/);
    expect(card?.className).not.toMatch(/border-l/);
    expect(within(card ?? list).getByRole("button", { name: "Try again" })).toBeTruthy();
    expect(within(card ?? list).getByRole("button", { name: "Delete" })).toBeTruthy();
    // Only the one not sent is a card; only the one waiting has the clock,
    // which a screen reader skips.
    expect(going?.querySelector("[data-unsent-card]")).toBeNull();
    expect(waiting?.querySelector("[data-unsent-card]")).toBeNull();
    const clock = waiting?.querySelector("svg.lucide-clock-3");
    expect(clock?.getAttribute("aria-hidden")).toBe("true");
    expect(going?.querySelector("svg.lucide-clock-3")).toBeNull();
    expect(refused?.querySelector("svg.lucide-clock-3")).toBeNull();
  });

  it("offers Delete beside a waiting message that failed a try, but not Try again", async () => {
    const zeke = stubZeke({
      view: oneAccount,
      workspaces: workspacesAs("member"),
      channels: channelsView(),
      messages: messagesView({
        unsent: [
          unsentRow("u-1", "Keeps failing", "waiting", null, true),
          unsentRow("u-2", "Waits its turn"),
        ],
      }),
    });
    const user = userEvent.setup();
    render(<App />);
    const list = await messageList();
    const rows = within(list).getAllByRole("listitem");
    expect(rows[0]?.textContent).toContain("Waiting to send");
    expect(within(list).getAllByRole("button", { name: "Delete" })).toHaveLength(1);
    expect(within(list).queryByRole("button", { name: "Try again" })).toBeNull();
    await user.click(
      within(list).getByRole("button", {
        name: "Delete",
        description: /Waiting to send\s*Keeps failing/,
      }),
    );
    expect(deleteCalls(zeke).map((call) => call.arguments)).toEqual([
      [adaAccount.id, engineId, general.id, "u-1"],
    ]);
  });

  it("shows unsent messages in a channel with nothing loaded yet", async () => {
    stubZeke({
      view: oneAccount,
      workspaces: workspacesAs("member"),
      channels: channelsView(),
      messages: messagesView({ status: "unreachable", unsent: [unsentRow("u-1", "Hello?")] }),
    });
    render(<App />);
    const list = await messageList();
    expect(list.textContent).toContain("Hello?");
    expect(list.textContent).not.toContain("This is the start of");
    expect(main().textContent).not.toContain("No messages yet.");
  });

  it("says plainly that the app is offline and how many wait, in place of the list's quiet line", async () => {
    const zeke = stubZeke({
      view: oneAccount,
      workspaces: workspacesAs("member"),
      channels: channelsView(),
      messages: {
        ...messagesView({
          status: "unreachable",
          messages: [message(1, now.toISOString())],
          unsent: [unsentRow("u-1", "One"), unsentRow("u-2", "Two")],
          sendQueueStatus: "offline",
        }),
        unsentCounts: [unsentCount(general.id, 2), unsentCount(design.id, 3)],
      },
    });
    const user = userEvent.setup();
    render(<App />);
    await messageList();
    expect(main().textContent).toContain(
      "You are offline. 2 messages here and 3 in other channels are waiting to send.",
    );
    expect(main().textContent).not.toContain("some may be missing");
    // The text box stays usable offline.
    expect((await textBox()).readOnly).toBe(false);
    await user.click(within(main()).getByRole("button", { name: "Try again" }));
    expect(zeke.messageCalls.some((call) => call.name === "refreshMessages")).toBe(true);
  });

  it("tells screen readers when what the status line says changes, not each new count", async () => {
    const zeke = stubZeke({
      view: oneAccount,
      workspaces: workspacesAs("member"),
      channels: channelsView(),
      messages: offlineMessages(1),
    });
    render(<App />);
    await messageList();
    const announced = () =>
      [
        ...main().querySelectorAll(
          '[aria-live="polite"].sr-only:not([data-file-problems]):not([data-download-announcements])',
        ),
      ].map((region) => region.textContent);
    expect(announced()).toEqual(["You are offline. 1 message is waiting to send."]);
    // One more waits: the line on screen says so, quietly.
    act(() => zeke.pushMessages(offlineMessages(2)));
    expect(main().textContent).toContain("You are offline. 2 messages are waiting to send.");
    expect(announced()).toEqual(["You are offline. 1 message is waiting to send."]);
    // Something else holds now: announced.
    act(() => zeke.pushMessages(offlineMessages(2, "unconfirmed")));
    expect(announced()).toEqual(["Zeke is checking your sign-in. 2 messages are waiting to send."]);
  });

  it("says when the sign-in is being checked, and when messages are not saved on this computer", async () => {
    const zeke = stubZeke({
      view: oneAccount,
      workspaces: workspacesAs("member"),
      channels: channelsView(),
      messages: messagesView({ unsent: [unsentRow("u-1", "One")], sendQueueStatus: "unconfirmed" }),
    });
    render(<App />);
    await messageList();
    expect(main().textContent).toContain(
      "Zeke is checking your sign-in. 1 message is waiting to send.",
    );
    act(() =>
      zeke.pushMessages(
        messagesView({ unsent: [unsentRow("u-1", "One")], savedOnComputer: false }),
      ),
    );
    expect(main().textContent).toContain(
      "Zeke could not save your unsent messages on this computer yet. Keep Zeke open until they send.",
    );
    // Nothing to try again there: the main process keeps writing by itself.
    expect(within(main()).queryByRole("button", { name: "Try again" })).toBeNull();
  });

  it("lists messages whose channel is gone in Messages not sent, to delete them", async () => {
    const rows = [
      gone("g-1", "First plan", "plans"),
      gone("g-2", "Second plan", "plans"),
      gone("g-3", "A secret", "secrets"),
    ];
    const zeke = stubZeke({
      view: oneAccount,
      workspaces: workspacesAs("member"),
      channels: channelsView(),
      messages: {
        ...messagesView(
          {},
          general,
          "You are no longer in #plans, or it no longer exists. 2 messages you wrote there were not sent.",
        ),
        goneUnsent: rows,
      },
    });
    const user = userEvent.setup();
    render(<App />);
    await textBox();
    await user.click(within(main()).getByRole("button", { name: "See messages not sent" }));
    const dialog = await screen.findByRole("dialog", { name: "Messages not sent" });
    const plans = within(dialog).getByRole("region", { name: "Analytical Engine, #plans" });
    expect(
      within(plans)
        .getAllByRole("listitem")
        .map((row) => row.textContent),
    ).toEqual([expect.stringContaining("First plan"), expect.stringContaining("Second plan")]);
    await user.click(
      within(dialog).getByRole("button", { name: "Delete", description: "A secret" }),
    );
    const deleteAll = within(dialog).getByRole("button", { name: "Delete all" });
    await user.click(deleteAll);
    // Asked once more, in an alert dialog that takes the keyboard focus.
    const confirm = await screen.findByRole("alertdialog", {
      name: "Delete all messages not sent?",
    });
    await waitFor(() => expect(confirm.contains(document.activeElement)).toBe(true));
    // Cancel gives the focus back to Delete all, which stayed on the page.
    await user.click(within(confirm).getByRole("button", { name: "Cancel" }));
    await waitFor(() => expect(document.activeElement).toBe(deleteAll));
    await user.click(deleteAll);
    const again = await screen.findByRole("alertdialog", {
      name: "Delete all messages not sent?",
    });
    await user.click(within(again).getByRole("button", { name: "Delete 3 messages for good" }));
    expect(
      zeke.messageCalls
        .filter((call) => call.name === "deleteGoneUnsent")
        .map((call) => call.arguments),
    ).toEqual([
      [adaAccount.id, ["g-3"]],
      [adaAccount.id, ["g-1", "g-2", "g-3"]],
    ]);
  });

  it("deletes all in batches the main process accepts, and closes once none is left", async () => {
    const rows = Array.from({ length: goneDeleteBatch + 1 }, (_, index) =>
      gone(`g-${index}`, `Plan ${index}`, "plans"),
    );
    const zeke = stubZeke({
      view: oneAccount,
      workspaces: workspacesAs("member"),
      channels: channelsView(),
      messages: { ...messagesView(), goneUnsent: rows },
      // Every message is gone after the delete.
      answerMessages: { deleteGoneUnsent: messagesView() },
    });
    const user = userEvent.setup();
    render(<App />);
    await textBox();
    await user.click(within(main()).getByRole("button", { name: "See messages not sent" }));
    const dialog = await screen.findByRole("dialog", { name: "Messages not sent" });
    await user.click(within(dialog).getByRole("button", { name: "Delete all" }));
    const confirm = await screen.findByRole("alertdialog", {
      name: "Delete all messages not sent?",
    });
    await user.click(
      within(confirm).getByRole("button", {
        name: `Delete ${goneDeleteBatch + 1} messages for good`,
      }),
    );
    await waitFor(() =>
      expect(screen.queryByRole("dialog", { name: "Messages not sent" })).toBeNull(),
    );
    expect(
      zeke.messageCalls
        .filter((call) => call.name === "deleteGoneUnsent")
        .map((call) => {
          const [accountId, ids] = call.arguments;
          return [accountId, Array.isArray(ids) ? ids.length : 0];
        }),
    ).toEqual([
      [adaAccount.id, goneDeleteBatch],
      [adaAccount.id, 1],
    ]);
    // Nothing is left to show, so the way to the dialog is gone too. (Where
    // the focus lands then needs layout, which jsdom does not have.)
    expect(within(main()).queryByRole("button", { name: "See messages not sent" })).toBeNull();
  });

  it("splits a delete into one batch per account, each at most the main process's limit", () => {
    const rows = [
      ...Array.from({ length: goneDeleteBatch * 2 + 1 }, (_, index) =>
        gone(`a-${index}`, "Ada's", "plans"),
      ),
      { ...gone("g-0", "Grace's", "plans"), accountId: "grace" },
    ];
    expect(
      deleteBatchesOf(rows).map((batch) => [batch.accountId, batch.clientMessageIds.length]),
    ).toEqual([
      [adaAccount.id, goneDeleteBatch],
      [adaAccount.id, goneDeleteBatch],
      [adaAccount.id, 1],
      ["grace", 1],
    ]);
    expect(deleteBatchesOf(rows).flatMap((batch) => batch.clientMessageIds)).toEqual(
      rows.map((row) => row.clientMessageId),
    );
  });

  it("shows the way to Messages not sent whenever there are any, with or without a notice", async () => {
    stubZeke({
      view: oneAccount,
      workspaces: workspacesAs("member"),
      channels: channelsView(),
      messages: { ...messagesView(), goneUnsent: [gone("g-1", "First plan", "plans")] },
    });
    render(<App />);
    await textBox();
    expect(within(main()).getByRole("button", { name: "See messages not sent" })).toBeTruthy();
  });

  it("offers Try again, with the reason, for a message refused in a hidden conversation", async () => {
    const refused = {
      ...gone("h-1", "Are you there?", "@Grace"),
      problem: "This person is no longer in the workspace.",
      canTryAgain: true,
    };
    const zeke = stubZeke({
      view: oneAccount,
      workspaces: workspacesAs("member"),
      channels: channelsView(),
      messages: { ...messagesView(), goneUnsent: [gone("g-1", "First plan", "plans"), refused] },
    });
    const user = userEvent.setup();
    render(<App />);
    await textBox();
    await user.click(within(main()).getByRole("button", { name: "See messages not sent" }));
    const dialog = await screen.findByRole("dialog", { name: "Messages not sent" });
    expect(dialog.textContent).toContain("This person is no longer in the workspace.");
    // Only the hidden conversation's message may be tried again.
    expect(within(dialog).getAllByRole("button", { name: "Try again" })).toHaveLength(1);
    expect(
      within(dialog).queryByRole("button", { name: "Try again", description: "First plan" }),
    ).toBeNull();
    await user.click(
      within(dialog).getByRole("button", { name: "Try again", description: "Are you there?" }),
    );
    expect(
      zeke.messageCalls
        .filter((call) => call.name === "retryUnsentMessage")
        .map((call) => call.arguments),
    ).toEqual([[adaAccount.id, engineId, "c-@Grace", "h-1"]]);
  });

  it("opens Messages not sent from the account's row in Settings", async () => {
    stubZeke({
      view: oneAccount,
      workspaces: workspacesAs("member"),
      channels: channelsView(),
      messages: { ...messagesView(), goneUnsent: [gone("g-1", "First plan", "plans")] },
    });
    const user = userEvent.setup();
    render(<App />);
    const accounts = await openAccountsSettings(user);
    await user.click(within(accounts).getByRole("button", { name: "See messages not sent" }));
    const dialog = await screen.findByRole("dialog", { name: "Messages not sent" });
    expect(dialog.textContent).toContain("First plan");
  });

  it("keeps the list's quiet line when nothing waits", async () => {
    stubZeke({
      view: oneAccount,
      workspaces: workspacesAs("member"),
      channels: channelsView(),
      messages: messagesView({
        status: "unreachable",
        messages: [message(1, now.toISOString())],
        sendQueueStatus: "offline",
      }),
    });
    render(<App />);
    await messageList();
    expect(main().textContent).toContain("some may be missing");
    expect(main().textContent).not.toContain("You are offline");
  });

  it("warns before leaving a channel that holds unsent messages", async () => {
    const zeke = stubZeke({
      view: oneAccount,
      workspaces: workspacesAs("member"),
      channels: channelsView(design),
      messages: {
        ...messagesView({ unsent: [unsentRow("u-1", "One", "not-sent")] }, design),
        unsentCounts: [unsentCount(design.id, 1, 1)],
      },
    });
    const user = userEvent.setup();
    render(<App />);
    await chooseChannelAction(user, "Leave channel");
    const confirm = await screen.findByRole("alertdialog", { name: "Leave #design?" });
    expect(confirm.textContent).toContain("2 messages have not been sent. Leaving deletes them.");
    await user.click(within(confirm).getByRole("button", { name: "Cancel" }));
    expect(zeke.channelCalls).toEqual([]);
    await chooseChannelAction(user, "Leave channel");
    await user.click(
      within(await screen.findByRole("alertdialog")).getByRole("button", { name: "Leave anyway" }),
    );
    expect(zeke.channelCalls).toEqual([
      { name: "leaveChannel", arguments: [adaAccount.id, engineId, design.id] },
    ]);
  });

  it("warns before leaving a channel when the unsent messages could not be checked", async () => {
    stubZeke({
      view: oneAccount,
      workspaces: workspacesAs("member"),
      channels: channelsView(design),
      // The account's file was busy: none counted, but there may be some.
      messages: { ...messagesView({}, design), uncheckedAccounts: [adaAccount.id] },
    });
    const user = userEvent.setup();
    render(<App />);
    await chooseChannelAction(user, "Leave channel");
    const confirm = await screen.findByRole("alertdialog", { name: "Leave #design?" });
    expect(confirm.textContent).toContain(
      "Zeke could not check for unsent messages. Leaving deletes any there are.",
    );
    expect(within(confirm).getByRole("button", { name: "Leave anyway" })).toBeTruthy();
  });

  it("warns before signing out an account with unsent messages, and Cancel keeps everything", async () => {
    const zeke = stubZeke({
      view: oneAccount,
      workspaces: workspacesAs("member"),
      channels: channelsView(),
      messages: { ...messagesView(), unsentCounts: [unsentCount(design.id, 2)] },
    });
    const user = userEvent.setup();
    render(<App />);
    const page = await openAccountsSettings(user);
    await user.click(within(page).getByRole("button", { name: `Sign out ${adaAccount.email}` }));
    const confirm = await screen.findByRole("alertdialog", {
      name: `Sign out of ${adaAccount.email}?`,
    });
    expect(confirm.textContent).toContain(
      "2 messages have not been sent. Signing out deletes them.",
    );
    await user.click(within(confirm).getByRole("button", { name: "Cancel" }));
    expect(zeke.calls).toEqual([]);

    await user.click(within(page).getByRole("button", { name: `Sign out ${adaAccount.email}` }));
    await user.click(
      within(await screen.findByRole("alertdialog")).getByRole("button", {
        name: "Sign out anyway",
      }),
    );
    expect(zeke.calls).toEqual([{ name: "signOut", argument: adaAccount.id }]);
  });

  it("signs out at once when nothing waits", async () => {
    const zeke = stubZeke({
      view: oneAccount,
      workspaces: workspacesAs("member"),
      channels: channelsView(),
      messages: messagesView(),
    });
    const user = userEvent.setup();
    render(<App />);
    const page = await openAccountsSettings(user);
    await user.click(within(page).getByRole("button", { name: `Sign out ${adaAccount.email}` }));
    expect(screen.queryByRole("alertdialog")).toBeNull();
    expect(zeke.calls).toEqual([{ name: "signOut", argument: adaAccount.id }]);
  });

  it("warns before signing out when the unsent messages could not be checked", async () => {
    const zeke = stubZeke({
      view: oneAccount,
      workspaces: workspacesAs("member"),
      channels: channelsView(),
      // The account's file was busy: none counted, but there may be some.
      messages: { ...messagesView(), uncheckedAccounts: [adaAccount.id] },
    });
    const user = userEvent.setup();
    render(<App />);
    const page = await openAccountsSettings(user);
    await user.click(within(page).getByRole("button", { name: `Sign out ${adaAccount.email}` }));
    const confirm = await screen.findByRole("alertdialog", {
      name: `Sign out of ${adaAccount.email}?`,
    });
    expect(confirm.textContent).toContain(
      "Zeke could not check for unsent messages. Signing out deletes any there are.",
    );
    await user.click(within(confirm).getByRole("button", { name: "Cancel" }));
    expect(zeke.calls).toEqual([]);
  });

  it("says what a signed-out account still holds, and warns before Remove", async () => {
    const zeke = stubZeke({
      view: { ...emptyView, accounts: [{ ...adaAccount, status: "signed-out" }] },
      messages: { ...emptyMessages, unsentCounts: [unsentCount(general.id, 1)] },
    });
    const user = userEvent.setup();
    render(<App />);
    const page = await openAccountsSettings(user);
    expect(page.textContent).toContain("1 message not sent yet. It sends after you sign in again.");
    await user.click(within(page).getByRole("button", { name: `Remove ${adaAccount.email}` }));
    const confirm = await screen.findByRole("alertdialog", {
      name: `Remove ${adaAccount.email}?`,
    });
    expect(confirm.textContent).toContain(
      "1 message has not been sent. Removing this account deletes it.",
    );
    await user.click(within(confirm).getByRole("button", { name: "Remove anyway" }));
    expect(zeke.calls).toEqual([{ name: "signOut", argument: adaAccount.id }]);
  });
});

describe("Reading a channel without joining it", () => {
  it("offers Join #lounge in place of the text box, then the text box once joined", async () => {
    const joined = { ...lounge, isInChannel: true, memberCount: 2 };
    const zeke = stubZeke({
      view: oneAccount,
      workspaces: workspacesAs("member"),
      channels: viewingLounge,
      messages: messagesView({ messages: manyMessages(2) }, lounge),
      answerChannels: {
        joinChannel: channelsView(joined, { channels: [general, design, joined] }),
      },
    });
    const user = userEvent.setup();
    render(<App />);
    await messageList("lounge");
    expect(main().textContent).toContain("You are previewing #lounge");
    expect(main().textContent).toContain(
      "Join this public channel to post messages, react, and get unread updates.",
    );
    expect(screen.queryByRole("textbox")).toBeNull();
    // The header lets them see who is in it, but not rename or leave it.
    const header = within(main()).getByRole("banner");
    expect(within(header).getByRole("button", { name: "1 person" })).toBeTruthy();
    expect(within(header).queryByRole("button", { name: "Channel actions" })).toBeNull();

    await user.click(within(main()).getByRole("button", { name: "Join #lounge" }));
    expect(zeke.channelCalls).toEqual([
      { name: "joinChannel", arguments: [adaAccount.id, engineId, lounge.id] },
    ]);
    expect(await textBox("lounge")).toBeTruthy();
    expect(main().textContent).not.toContain("You are previewing #lounge");
  });

  it("draws the bar with a hairline all round, and keeps Join pending while the join is out", async () => {
    stubZeke({
      view: oneAccount,
      workspaces: workspacesAs("member"),
      channels: viewingLounge,
      messages: messagesView({ messages: manyMessages(2) }, lounge),
    });
    const join: { answer?: (view: ChannelsViewEncoded) => void } = {};
    window.zeke.joinChannel = () =>
      new Promise<ChannelsViewEncoded>((resolve) => {
        join.answer = resolve;
      });
    const user = userEvent.setup();
    render(<App />);
    await messageList("lounge");
    const bar = main().querySelector<HTMLElement>("[data-preview-bar]");
    expect(bar?.className).toMatch(/(^| )border( |$)/);
    expect(bar?.className).not.toMatch(/border-l/);
    const button = within(main()).getByRole("button", { name: "Join #lounge" });
    await user.click(button);
    await waitFor(() => expect(button.hasAttribute("data-pending")).toBe(true));
    await act(async () => {
      join.answer?.(viewingLounge);
      await Promise.resolve();
    });
    await waitFor(() => expect(button.hasAttribute("data-pending")).toBe(false));
  });

  it("is opened from Browse channels with View", async () => {
    const zeke = stubZeke({
      view: oneAccount,
      workspaces: workspacesAs("member"),
      channels: channelsView(general, {
        browse: { status: "loaded", channels: [design, general, lounge] },
      }),
      messages: messagesView(),
      answerChannels: { viewChannel: viewingLounge },
    });
    const user = userEvent.setup();
    render(<App />);
    const sidebar = await screen.findByRole("complementary", { name: "Workspace" });
    await user.click(await within(sidebar).findByRole("button", { name: "Browse channels" }));
    const dialog = await screen.findByRole("dialog", { name: "Browse channels" });
    expect(within(dialog).getByRole("button", { name: "Join #lounge" })).toBeTruthy();
    expect(within(dialog).queryByRole("button", { name: "View #design" })).toBeNull();
    await user.click(within(dialog).getByRole("button", { name: "View #lounge" }));
    expect(zeke.channelCalls.at(-1)).toEqual({
      name: "viewChannel",
      arguments: [adaAccount.id, engineId, lounge.id],
    });
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(screen.getByRole("heading", { level: 1, name: "lounge" })).toBeTruthy();
    expect(main().textContent).toContain("You are previewing #lounge");
  });
});
