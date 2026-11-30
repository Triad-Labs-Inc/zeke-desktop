// @vitest-environment jsdom
import { act, cleanup, render, screen, waitFor, within } from "@testing-library/react";
import { userEvent } from "@testing-library/user-event";
import type {
  ChannelsViewEncoded,
  LiveViewEncoded,
  MessagesViewEncoded,
  WorkspacesViewEncoded,
} from "@zeke/shared";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { App } from "../src/renderer/App.tsx";
import {
  adaAccount,
  emptyChannels,
  emptyLive,
  emptyMessages,
  emptyView,
  emptyWorkspaces,
  installDialogShims,
  stubZeke,
} from "./fakeZeke.tsx";

/*
 * Reactions in the window: the pills under a message and their tooltip,
 * the bar's quick reactions and Add reaction, the list's one emoji
 * picker, the line under a press that did not take, and where reactions
 * are off or absent. The fake main process records the calls; a test
 * gives the view the real one would answer with.
 */

installDialogShims();

vi.stubEnv("TZ", "UTC");
const now = new Date("2026-11-25T12:00:00.000Z");

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(now);
  // The emoji picker measures its rows; jsdom lays nothing out.
  vi.stubGlobal(
    "ResizeObserver",
    class {
      observe() {}
      unobserve() {}
      disconnect() {}
    },
  );
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const engineId = "w-engine";
const ada = { userId: adaAccount.id, name: "Ada Lovelace" };
const grace = { userId: "u-grace", name: "Grace Hopper" };
const alan = { userId: "u-alan", name: "Alan Turing" };

type WorkspaceChannels = NonNullable<ChannelsViewEncoded["workspace"]>;
type ChannelEncoded = WorkspaceChannels["channels"][number];
type ChannelMessages = NonNullable<MessagesViewEncoded["channel"]>;
type MessageEncoded = ChannelMessages["messages"][number];
type ReactionEncoded = MessageEncoded["reactions"][number];
type FailureEncoded = ChannelMessages["reactionFailures"][number];

const workspaces: WorkspacesViewEncoded = {
  ...emptyWorkspaces,
  accounts: [
    {
      accountId: adaAccount.id,
      status: "loaded",
      workspaces: [{ id: engineId, name: "Analytical Engine", role: "member" }],
    },
  ],
  selected: { accountId: adaAccount.id, workspaceId: engineId },
};

const general: ChannelEncoded = {
  id: "c-general",
  name: "general",
  visibility: "public",
  isGeneral: true,
  isInChannel: true,
  isCreator: false,
  memberCount: 3,
  conversation: null,
};

const lounge: ChannelEncoded = {
  ...general,
  id: "c-lounge",
  name: "lounge",
  isGeneral: false,
  isInChannel: false,
  memberCount: 1,
};

const channelsOn = (shown: ChannelEncoded): ChannelsViewEncoded => ({
  ...emptyChannels,
  workspace: {
    accountId: adaAccount.id,
    workspaceId: engineId,
    status: "loaded",
    channels: [general],
    selectedChannelId: shown.id,
    viewedChannel: shown.isInChannel ? null : shown,
    people: null,
    browse: null,
    candidates: null,
  },
});

const reaction = (
  emoji: string,
  count: number,
  reacted: boolean,
  people: ReadonlyArray<{ userId: string; name: string }> = [],
): ReactionEncoded => ({ emoji, count, reacted, people: [...people] });

const message = (
  sequence: number,
  text: string,
  extra: Partial<MessageEncoded> = {},
  author = grace,
): MessageEncoded => {
  const own = author.userId === adaAccount.id;
  return {
    id: `m-${sequence}`,
    sequence,
    author,
    isOwn: own,
    text,
    sentAt: new Date(now.getTime() - 3_600_000 + sequence * 60_000).toISOString(),
    event: null,
    thread: null,
    reply: null,
    mentions: null,
    mentionsReader: false,
    editedAt: null,
    change: 0,
    canEdit: own,
    deleted: false,
    reactions: [],
    ...extra,
  };
};

const renewed = message(1, "Northwind renewed for two years.", {
  reactions: [
    reaction("🎉", 4, true, [grace, alan, { userId: "u-priya", name: "Priya" }]),
    reaction("👍", 2, false, [grace, alan]),
  ],
});
const plain = message(2, "Contract is in the shared folder.", {}, ada);

const messagesView = (
  extra: Partial<ChannelMessages> = {},
  channel: ChannelEncoded = general,
): MessagesViewEncoded => ({
  ...emptyMessages,
  channel: {
    accountId: adaAccount.id,
    workspaceId: engineId,
    channelId: channel.id,
    status: "loaded",
    messages: [renewed, plain],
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

const liveView = (connection: "connected" | "reconnecting"): LiveViewEncoded => ({
  ...emptyLive,
  workspace: {
    accountId: adaAccount.id,
    workspaceId: engineId,
    connection,
    presence: [],
    othersOffline: false,
    typing: null,
  },
});

function renderReactions(options: Partial<Parameters<typeof stubZeke>[0]> = {}) {
  const zeke = stubZeke({
    view: { ...emptyView, accounts: [adaAccount] },
    workspaces,
    channels: channelsOn(general),
    messages: messagesView(),
    ...options,
  });
  render(<App />);
  return zeke;
}

const at = [adaAccount.id, engineId, general.id];

/**
 * The emoji the picker's Enter would pick once its search for "grinning"
 * has settled: the picker applies a search's results in the background
 * (an idle callback, at most 100 ms later), so a footer read as soon as it
 * says "Grinning" can belong to an earlier letter's results.
 */
const settledPick = async (dialog: HTMLElement) => {
  const footer = dialog.querySelector("[data-slot=emoji-picker-footer]");
  await waitFor(() => expect(footer?.textContent).toMatch(/Grinning/));
  await act(() => new Promise((resolve) => setTimeout(resolve, 150)));
  return footer?.firstElementChild?.textContent ?? "";
};
const mainList = (name = "general") =>
  screen.findByRole("region", { name: `Messages in #${name}` });
const rowOf = (list: HTMLElement, text: string) =>
  within(list)
    .getAllByRole("listitem")
    .find((item) => item.textContent?.includes(text))!;
const callsNamed = (zeke: ReturnType<typeof stubZeke>, name: string) =>
  zeke.messageCalls.filter((call) => call.name === name).map((call) => call.arguments);
const pillsOf = (row: HTMLElement) => within(row).queryByRole("toolbar", { name: "Reactions" });
const barOf = (row: HTMLElement) => within(row).getByRole("toolbar", { name: "Message actions" });

describe("The pills under a message", () => {
  it("show each emoji and count in order of first use, the person's own pressed, then Add reaction", async () => {
    renderReactions();
    const list = await mainList();
    const pills = pillsOf(rowOf(list, "Northwind"))!;
    const buttons = within(pills).getAllByRole("button");
    expect(buttons.map((button) => button.textContent)).toEqual(["🎉4", "👍2", ""]);
    expect(buttons.map((button) => button.getAttribute("aria-label"))).toEqual([
      "🎉, 4 reactions, including yours",
      "👍, 2 reactions",
      "Add reaction",
    ]);
    expect(buttons.map((button) => button.getAttribute("aria-pressed"))).toEqual([
      "true",
      "false",
      null,
    ]);
    // One tab stop for the whole row.
    expect(buttons.filter((button) => button.tabIndex === 0)).toHaveLength(1);
  });

  it("show nothing, not even Add reaction, on a message with no reactions", async () => {
    renderReactions();
    const list = await mainList();
    expect(pillsOf(rowOf(list, "Contract"))).toBeNull();
    expect(within(rowOf(list, "Contract")).queryByRole("button", { name: "Add reaction" })).toBe(
      null,
    );
  });

  it("add the person's reaction or take it back, leaving the counting to the main process", async () => {
    const zeke = renderReactions();
    const list = await mainList();
    const user = userEvent.setup();
    const pills = pillsOf(rowOf(list, "Northwind"))!;
    await user.click(within(pills).getByRole("button", { name: "👍, 2 reactions" }));
    expect(callsNamed(zeke, "setReaction")).toEqual([[...at, "m-1", "👍", true]]);
    expect(zeke.composerChoiceCalls).toEqual([]);
    await user.click(
      within(pills).getByRole("button", { name: "🎉, 4 reactions, including yours" }),
    );
    expect(callsNamed(zeke, "setReaction")).toEqual([
      [...at, "m-1", "👍", true],
      [...at, "m-1", "🎉", false],
    ]);
    expect(zeke.composerChoiceCalls).toEqual([]);
  });

  it("keep the focus when a pill the person pressed goes: the next, the previous, then the bar", async () => {
    const mine = message(3, "Lunch at noon?", {
      reactions: [reaction("🍕", 1, true), reaction("🥗", 1, true), reaction("🌮", 1, true)],
    });
    const viewWith = (reactions: ReadonlyArray<ReactionEncoded>) =>
      messagesView({ messages: [renewed, plain, { ...mine, reactions: [...reactions] }] });
    const zeke = renderReactions({ messages: viewWith(mine.reactions) });
    const list = await mainList();
    const user = userEvent.setup();
    const pills = () => pillsOf(rowOf(list, "Lunch"));
    // From the keyboard: the middle pill, taken back, goes; the next one has the focus.
    within(pills()!).getByRole("button", { name: "🥗, 1 reaction, including yours" }).focus();
    await user.keyboard("{Enter}");
    expect(callsNamed(zeke, "setReaction").at(-1)).toEqual([...at, "m-3", "🥗", false]);
    act(() => zeke.pushMessages(viewWith([reaction("🍕", 1, true), reaction("🌮", 1, true)])));
    expect(document.activeElement?.getAttribute("aria-label")).toBe(
      "🌮, 1 reaction, including yours",
    );
    // The last one, with the mouse: the previous one.
    await user.click(within(pills()!).getByRole("button", { name: /^🌮/ }));
    act(() => zeke.pushMessages(viewWith([reaction("🍕", 1, true)])));
    expect(document.activeElement?.getAttribute("aria-label")).toBe(
      "🍕, 1 reaction, including yours",
    );
    // The only one: the row of pills goes, and Add reaction in the bar has it.
    await user.keyboard(" ");
    act(() => zeke.pushMessages(viewWith([])));
    expect(pills()).toBeNull();
    await waitFor(() =>
      expect(document.activeElement?.getAttribute("aria-label")).toBe("Add reaction"),
    );
    expect(within(barOf(rowOf(list, "Lunch"))).getByRole("button", { name: "Add reaction" })).toBe(
      document.activeElement,
    );
  });

  it("forget a press whose pill stays, so pills going later move no focus", async () => {
    const lunch = message(3, "Lunch at noon?", { reactions: [reaction("🍕", 2, false, [grace])] });
    const viewWith = (reactions: ReadonlyArray<ReactionEncoded>) =>
      messagesView({ messages: [renewed, plain, { ...lunch, reactions: [...reactions] }] });
    const zeke = renderReactions({ messages: viewWith(lunch.reactions) });
    const list = await mainList();
    const user = userEvent.setup();
    const pills = () => pillsOf(rowOf(list, "Lunch"));
    // An add: the pill shows it, and stays.
    await user.click(within(pills()!).getByRole("button", { name: "🍕, 2 reactions" }));
    act(() => zeke.pushMessages(viewWith([reaction("🍕", 3, true, [grace])])));
    // A take-back that leaves Grace's: the pill shows it, and stays.
    await user.click(within(pills()!).getByRole("button", { name: /^🍕/ }));
    act(() => zeke.pushMessages(viewWith([reaction("🍕", 2, false, [grace])])));
    // Later the focus is nowhere, and the pills go for another reason.
    act(() => {
      if (document.activeElement instanceof HTMLElement) document.activeElement.blur();
    });
    act(() => zeke.pushMessages(viewWith([])));
    expect(pills()).toBeNull();
    await act(() => new Promise((resolve) => setTimeout(resolve, 0)));
    expect(document.activeElement).toBe(document.body);
  });

  it("show who reacted in a tooltip: the emoji, then the names", async () => {
    renderReactions();
    const list = await mainList();
    const user = userEvent.setup();
    const pills = pillsOf(rowOf(list, "Northwind"))!;
    await user.hover(within(pills).getByRole("button", { name: /^🎉/ }));
    const tooltip = await screen.findByRole("tooltip");
    await waitFor(() =>
      expect(tooltip.textContent).toBe("🎉Grace Hopper, Alan Turing, Priya and you"),
    );
    await user.hover(within(pills).getByRole("button", { name: /^👍/ }));
    await waitFor(() =>
      expect(screen.getByRole("tooltip").textContent).toBe("👍Grace Hopper and Alan Turing"),
    );
  });

  it("open the list's emoji picker from Add reaction, with the recent emoji, where a pick reacts", async () => {
    const zeke = renderReactions({
      composerChoices: {
        _tag: "ComposerChoicesView",
        formattingShown: true,
        recentEmoji: ["🎉"],
        quickReactions: ["👍", "✅", "🎉"],
      },
    });
    const list = await mainList();
    const user = userEvent.setup();
    const pills = pillsOf(rowOf(list, "Northwind"))!;
    const add = within(pills).getByRole("button", { name: "Add reaction" });
    await user.click(add);
    const dialog = await screen.findByRole("dialog", { name: "Add reaction" });
    expect(add.getAttribute("aria-expanded")).toBe("true");
    // The message box's recent emoji, the same list on this computer.
    const recent = await within(dialog).findByRole("group", { name: "Recently used" });
    expect(
      within(recent)
        .getAllByRole("button")
        .map((button) => button.textContent),
    ).toEqual(["🎉"]);
    const search = within(dialog).getByRole("searchbox", { name: "Search emoji" });
    await waitFor(() => expect(document.activeElement).toBe(search));
    await user.type(search, "grinning");
    const picked = await settledPick(dialog);
    expect(picked).not.toBe("");
    await user.keyboard("{Enter}");
    expect(callsNamed(zeke, "setReaction")).toEqual([[...at, "m-1", picked, true]]);
    // A use of the emoji, as a pick in the message box is; the main
    // process counts the reaction itself.
    expect(zeke.composerChoiceCalls).toEqual([{ name: "rememberEmoji", emoji: picked }]);
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(document.activeElement).toBe(add);
    // A pick of an emoji Ada reacted with takes hers back: no use of it.
    await user.click(add);
    const again = await screen.findByRole("dialog", { name: "Add reaction" });
    const recentAgain = await within(again).findByRole("group", { name: "Recently used" });
    const party = within(recentAgain)
      .getAllByRole("button")
      .find((button) => button.textContent === "🎉");
    await user.click(party!);
    expect(callsNamed(zeke, "setReaction").at(-1)).toEqual([...at, "m-1", "🎉", false]);
    expect(zeke.composerChoiceCalls).toEqual([{ name: "rememberEmoji", emoji: picked }]);
  });

  it("show in the thread panel too, on the parent and the replies", async () => {
    const reply = message(5, "Great news", {
      reply: {
        parentMessageId: renewed.id,
        parentSequence: renewed.sequence,
        parentExcerpt: "",
        parentExcerptCut: false,
        alsoInChannel: false,
      },
      reactions: [reaction("❤️", 1, false, [alan])],
    });
    const zeke = renderReactions({
      messages: messagesView({
        thread: {
          parentMessageId: renewed.id,
          parent: renewed,
          replies: [reply],
          status: "loaded",
          hasOlder: false,
          olderStatus: "idle",
          unsent: [],
        },
      }),
    });
    const panel = await screen.findByRole("complementary", { name: "Thread" });
    const user = userEvent.setup();
    const replyPills = pillsOf(rowOf(panel, "Great news"))!;
    await user.click(within(replyPills).getByRole("button", { name: "❤️, 1 reaction" }));
    expect(callsNamed(zeke, "setReaction")).toEqual([[...at, "m-5", "❤️", true]]);
    expect(pillsOf(rowOf(panel, "Northwind"))).not.toBeNull();
  });
});

describe("The bar over a message", () => {
  it("starts with the quick reactions, a divider and Add reaction, before Reply in thread and More", async () => {
    renderReactions();
    const list = await mainList();
    const user = userEvent.setup();
    const row = rowOf(list, "Northwind");
    await user.hover(row);
    const bar = barOf(row);
    expect(
      within(bar)
        .getAllByRole("button")
        .map((button) => button.getAttribute("aria-label")),
    ).toEqual([
      "React with 👍",
      "React with ✅",
      "React with 🎉",
      "Add reaction",
      "Reply in thread",
      "More",
    ]);
    expect(within(bar).getByRole("separator")).toBeTruthy();
    // Pressed where the person already reacted with it.
    expect(
      within(bar)
        .getAllByRole("button", { name: /^React with/ })
        .map((button) => button.getAttribute("aria-pressed")),
    ).toEqual(["false", "false", "true"]);
  });

  it("reacts in one press, or takes the person's reaction back", async () => {
    const zeke = renderReactions();
    const list = await mainList();
    const user = userEvent.setup();
    const row = rowOf(list, "Northwind");
    await user.hover(row);
    await user.click(within(barOf(row)).getByRole("button", { name: "React with ✅" }));
    await user.click(within(barOf(row)).getByRole("button", { name: "React with 🎉" }));
    expect(callsNamed(zeke, "setReaction")).toEqual([
      [...at, "m-1", "✅", true],
      [...at, "m-1", "🎉", false],
    ]);
    expect(zeke.composerChoiceCalls).toEqual([]);
  });

  it("follows the quick reactions the main process keeps", async () => {
    const zeke = renderReactions();
    const list = await mainList();
    const user = userEvent.setup();
    const row = rowOf(list, "Contract");
    await user.hover(row);
    zeke.pushComposerChoices({
      _tag: "ComposerChoicesView",
      formattingShown: true,
      recentEmoji: [],
      quickReactions: ["🚀", "👍", "✅"],
    });
    await waitFor(() =>
      expect(
        within(barOf(row))
          .getAllByRole("button", { name: /^React with/ })[0]
          ?.getAttribute("aria-label"),
      ).toBe("React with 🚀"),
    );
  });

  it("keeps the bar while its picker is open, wherever the pointer goes", async () => {
    const zeke = renderReactions();
    const list = await mainList();
    const user = userEvent.setup();
    const row = rowOf(list, "Contract");
    await user.hover(row);
    const add = within(barOf(row)).getByRole("button", { name: "Add reaction" });
    await user.click(add);
    const dialog = await screen.findByRole("dialog", { name: "Add reaction" });
    await user.hover(rowOf(list, "Northwind"));
    await user.hover(dialog);
    expect(within(row).getByRole("toolbar", { name: "Message actions" })).toBeTruthy();
    expect(
      within(rowOf(list, "Northwind")).queryByRole("toolbar", { name: "Message actions" }),
    ).toBe(null);
    const search = within(dialog).getByRole("searchbox", { name: "Search emoji" });
    // Off the list: an emoji under the pointer becomes the active one.
    await user.hover(search);
    await user.type(search, "grinning");
    const picked = await settledPick(dialog);
    await user.keyboard("{Enter}");
    expect(callsNamed(zeke, "setReaction")).toEqual([[...at, "m-2", picked, true]]);
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    // The focus is back on Add reaction, in the bar that stayed.
    expect(document.activeElement?.getAttribute("aria-label")).toBe("Add reaction");
    expect(document.activeElement?.closest("[data-message-id]")).toBe(row);
  });
});

describe("When reactions are off", () => {
  it("are off without a connection, saying why, and the pills do not press", async () => {
    const zeke = renderReactions({ messages: messagesView({ editAvailability: "offline" }) });
    const list = await mainList();
    const user = userEvent.setup();
    const row = rowOf(list, "Northwind");
    const pills = pillsOf(row)!;
    const thumbs = within(pills).getByRole("button", { name: /^👍/ });
    expect(thumbs.getAttribute("aria-disabled")).toBe("true");
    expect(pills.getAttribute("aria-describedby")).not.toBeNull();
    expect(document.getElementById(pills.getAttribute("aria-describedby")!)?.textContent).toBe(
      "You are offline",
    );
    await user.click(thumbs);
    await user.hover(row);
    const quick = within(barOf(row)).getByRole("button", { name: "React with ✅" });
    expect(quick.getAttribute("aria-disabled")).toBe("true");
    await user.click(quick);
    const add = within(barOf(row)).getByRole("button", { name: "Add reaction" });
    expect(add.getAttribute("aria-disabled")).toBe("true");
    await user.click(add);
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(callsNamed(zeke, "setReaction")).toEqual([]);
  });

  it("are off while the live connection reconnects", async () => {
    renderReactions({ live: liveView("reconnecting") });
    const list = await mainList();
    const pills = pillsOf(rowOf(list, "Northwind"))!;
    expect(within(pills).getByRole("button", { name: /^🎉/ }).getAttribute("aria-disabled")).toBe(
      "true",
    );
  });

  it("show the pills but offer nothing to someone only reading the channel", async () => {
    const zeke = renderReactions({
      channels: channelsOn(lounge),
      messages: messagesView({}, lounge),
    });
    const list = await mainList("lounge");
    const user = userEvent.setup();
    const row = rowOf(list, "Northwind");
    const pills = pillsOf(row)!;
    expect(within(pills).queryByRole("button", { name: "Add reaction" })).toBeNull();
    await user.click(within(pills).getByRole("button", { name: /^👍/ }));
    await user.hover(row);
    expect(within(barOf(row)).queryByRole("button", { name: /^React with/ })).toBeNull();
    expect(within(barOf(row)).queryByRole("button", { name: "Add reaction" })).toBeNull();
    expect(zeke.messageCalls.filter((call) => call.name === "setReaction")).toEqual([]);
  });

  it("turn Add reaction off at 20 different emoji, with the reason, while the pills still press", async () => {
    const emoji = ["😀", "😁", "😂", "🤣", "😃", "😄", "😅", "😆", "😉", "😊"].concat([
      "😋",
      "😎",
      "😍",
      "😘",
      "🥰",
      "😗",
      "😙",
      "🥲",
      "😚",
      "🙂",
    ]);
    const full = message(3, "So many feelings", {
      reactions: emoji.map((one, index) =>
        reaction(one, 1, index === 0, index === 0 ? [] : [grace]),
      ),
    });
    const zeke = renderReactions({ messages: messagesView({ messages: [full] }) });
    const list = await mainList();
    const user = userEvent.setup();
    const row = rowOf(list, "So many");
    const pills = pillsOf(row)!;
    const add = within(pills).getByRole("button", { name: "Add reaction" });
    expect(add.getAttribute("aria-disabled")).toBe("true");
    await user.hover(add);
    await waitFor(() =>
      expect(
        screen
          .getAllByRole("tooltip")
          .some((tip) => tip.textContent === "A message holds up to 20 different emoji"),
      ).toBe(true),
    );
    await user.click(add);
    expect(screen.queryByRole("dialog")).toBeNull();
    await user.click(within(pills).getByRole("button", { name: /^😁/ }));
    expect(callsNamed(zeke, "setReaction")).toEqual([[...at, "m-3", "😁", true]]);
    // In the bar, a quick reaction the message does not carry is off too.
    await user.hover(row);
    const quick = within(barOf(row)).getByRole("button", { name: "React with 👍" });
    expect(quick.getAttribute("aria-disabled")).toBe("true");
    const barAdd = within(barOf(row)).getByRole("button", { name: "Add reaction" });
    expect(barAdd.getAttribute("aria-disabled")).toBe("true");
    // Off, they take the pointer for their tooltips, and show no hover.
    for (const off of [quick, barAdd, add]) {
      expect(off.className).toContain("data-disabled:pointer-events-auto");
      expect(off.className).toContain("data-disabled:hover:bg-transparent");
    }
  });

  it("are not offered on a deleted message, a history line, an unsent message or one being deleted", async () => {
    const tombstone = message(4, "", {
      author: null,
      deleted: true,
      thread: {
        replyCount: 1,
        lastReplyAt: "2026-11-25T11:30:00.000Z",
        lastReplySequence: 9,
        recentRepliers: [grace],
        following: false,
        lastSeenSequence: 9,
        hasNew: false,
      },
    });
    const going = message(
      6,
      "On its way out",
      { reactions: [reaction("👍", 1, false, [grace])] },
      ada,
    );
    renderReactions({
      messages: messagesView({
        messages: [tombstone, going],
        deletes: [{ messageId: going.id, status: "deleting", problem: null }],
        unsent: [
          {
            clientMessageId: "x-1",
            text: "Not saved yet",
            authorName: ada.name,
            status: "waiting",
            problem: null,
            canDelete: false,
            reply: null,
          },
        ],
      }),
    });
    const list = await mainList();
    const user = userEvent.setup();
    expect(within(list).queryByRole("toolbar", { name: "Reactions" })).toBeNull();
    for (const text of ["deleted", "On its way out", "Not saved yet"]) {
      await user.hover(rowOf(list, text));
      expect(within(rowOf(list, text)).queryByRole("button", { name: /^React with/ })).toBeNull();
    }
  });
});

/** A press of 👍 on Northwind that did not take, as the main process shows it. */
const failed = (extra: Partial<FailureEncoded>): FailureEncoded => ({
  messageId: renewed.id,
  emoji: "👍",
  on: true,
  problem: "offline",
  ...extra,
});

describe("A press that did not take", () => {
  it.each([
    [{ problem: "offline" }, "Reaction not added. You are offline."],
    [{ problem: "sign-in" }, "Reaction not added. Zeke is checking your sign-in."],
    [{ problem: "not-allowed" }, "Reaction not added. You cannot react to messages here."],
    [{ problem: "person-left" }, "Reaction not added. This person is no longer in the workspace."],
    [{ problem: "not-done" }, "Reaction not added. Zeke could not add it."],
    [{ problem: "not-done", on: false }, "Reaction not removed. Zeke could not remove it."],
    [{ problem: "offline", on: false }, "Reaction not removed. You are offline."],
  ] as const)("says why (%o), with Try again and Dismiss", async (extra, words) => {
    const zeke = renderReactions({
      messages: messagesView({ reactionFailures: [failed(extra)] }),
    });
    const list = await mainList();
    const user = userEvent.setup();
    const row = rowOf(list, "Northwind");
    expect(row.textContent).toContain(`👍 ${words}`);
    await user.click(within(row).getByRole("button", { name: "Try again" }));
    await user.click(within(row).getByRole("button", { name: "Dismiss" }));
    expect(callsNamed(zeke, "retryReaction")).toEqual([[...at, "m-1", "👍"]]);
    expect(callsNamed(zeke, "dismissReactionFailure")).toEqual([[...at, "m-1", "👍"]]);
  });

  it("offers Try again too when the message had too many different emoji", async () => {
    renderReactions({
      messages: messagesView({
        reactionFailures: [failed({ emoji: "🚀", problem: "too-many" })],
      }),
    });
    const list = await mainList();
    const row = rowOf(list, "Northwind");
    expect(row.textContent).toContain(
      "🚀 Reaction not added. A message holds up to 20 different emoji.",
    );
    // Someone may have taken one back since.
    expect(within(row).getByRole("button", { name: "Try again" })).toBeTruthy();
    expect(within(row).getByRole("button", { name: "Dismiss" })).toBeTruthy();
  });

  it("is announced only when it appears on a row already drawn", async () => {
    const zeke = renderReactions({
      messages: messagesView({ reactionFailures: [failed({})] }),
    });
    const list = await mainList();
    // There when the channel opened: read with its row.
    expect(rowOf(list, "Northwind").textContent).toContain("👍 Reaction not added.");
    expect(within(rowOf(list, "Northwind")).queryByRole("alert")).toBeNull();
    act(() =>
      zeke.pushMessages(
        messagesView({ reactionFailures: [failed({}), failed({ emoji: "🎉", on: false })] }),
      ),
    );
    // Only the one that came while the person looks.
    expect(
      within(rowOf(list, "Northwind"))
        .getAllByRole("alert")
        .map((line) => line.textContent),
    ).toEqual(["🎉 Reaction not removed. You are offline."]);
  });

  it("shows under a message that has no pills left", async () => {
    renderReactions({
      messages: messagesView({
        reactionFailures: [failed({ messageId: plain.id, emoji: "🎉" })],
      }),
    });
    const list = await mainList();
    const row = rowOf(list, "Contract");
    expect(pillsOf(row)).toBeNull();
    expect(row.textContent).toContain("🎉 Reaction not added. You are offline.");
  });
});
