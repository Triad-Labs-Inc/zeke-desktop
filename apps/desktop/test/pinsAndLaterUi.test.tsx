// @vitest-environment jsdom
import { act, cleanup, render, screen, waitFor, within } from "@testing-library/react";
import { userEvent } from "@testing-library/user-event";
import type { ChannelsViewEncoded, MessagesViewEncoded, WorkspacesViewEncoded } from "@zeke/shared";
import { afterEach, describe, expect, it, vi } from "vitest";
import { App } from "../src/renderer/App.tsx";
import type { SavedItemsViewEncoded } from "@zeke/shared";
import type { PinsAnswer } from "../src/pinsIpc.ts";
import { savedItem } from "./savedItemFixtures.ts";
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
 * Pinning and "Save for later" in the window: the header's pinned count
 * and its Pinned drawer, the pinned cue on a row, the bar's Save and the
 * More menu's Save, Remind me and Pin (by who may), and Later on the rail:
 * its badge of due reminders, its tabs and groups, its cards' Complete,
 * and the pane's reminder strip with Snooze and Clear.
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

const pinnedGeneral: ChannelEncoded = { ...general, pinnedCount: 2 };

const channelsWith = (
  list: ReadonlyArray<ChannelEncoded>,
  selected = general.id,
): ChannelsViewEncoded => ({
  ...channels,
  workspace:
    channels.workspace === null
      ? null
      : { ...channels.workspace, channels: [...list], selectedChannelId: selected },
});

const messagesWith = (
  list: ReadonlyArray<MessageEncoded>,
  extra: Partial<ChannelMessages> = {},
): MessagesViewEncoded => {
  const view = messagesView(general.id);
  return view.channel === null
    ? view
    : { ...view, channel: { ...view.channel, messages: [...list], ...extra } };
};

const pinsAnswer: PinsAnswer = {
  status: "loaded",
  list: {
    _tag: "PinnedMessagesList",
    totalCount: 1,
    nextCursor: null,
    items: [
      {
        id: "m-1",
        channelId: general.id,
        sequence: 1,
        position: 1,
        parentMessageId: null,
        text: "Deploy is scheduled for Friday",
        mentions: null,
        author: { _tag: "Person", userId: grace.userId, name: grace.name, image: null },
        slackAuthor: null,
        createdAt: "2026-11-25T10:01:00.000Z",
        editedAt: null,
        replyCount: 0,
        files: [],
        docShared: null,
        pinnedByUserId: adaAccount.id,
        pinnedByName: "Ada Lovelace",
        pinnedAt: "2026-12-20T09:00:00.000Z",
        isSaved: false,
      },
    ],
  },
};

const pinnedMessage = message(1, "Deploy is scheduled for Friday", {
  pinned: { pinnedByName: "Ada Lovelace", pinnedAt: "2026-12-20T09:00:00.000Z" },
});

function renderWith(options: {
  readonly list?: ReadonlyArray<ChannelEncoded>;
  readonly messages?: MessagesViewEncoded;
  readonly role?: "owner" | "member";
  readonly savedItems?: SavedItemsViewEncoded;
}) {
  const zeke = stubZeke({
    view: { ...emptyView, accounts: [adaAccount] },
    workspaces: {
      ...workspaces,
      accounts: workspaces.accounts.map((account) => ({
        ...account,
        workspaces: account.workspaces.map((each) => ({ ...each, role: options.role ?? "owner" })),
      })),
    },
    channels: channelsWith(options.list ?? [general, design]),
    messages: options.messages ?? messagesWith([message(1, "Deploy is scheduled for Friday")]),
    selectsListedChannels: true,
    pinsAnswer: () => pinsAnswer,
    ...(options.savedItems === undefined ? {} : { savedItems: options.savedItems }),
  });
  render(<App />);
  return zeke;
}

const rowOf = async (text: string) => {
  const list = await screen.findByRole("region", { name: "Messages in #general" });
  const found = within(list).getByText(text).closest("li");
  if (found === null) throw new Error(`No row for ${text}`);
  return found;
};

async function openMore(user: ReturnType<typeof userEvent.setup>, row: HTMLElement) {
  await user.hover(row);
  const bar = within(row).getByRole("toolbar", { name: "Message actions" });
  await user.click(within(bar).getByRole("button", { name: "More" }));
  return screen.findByRole("menu");
}

const menuWords = (menu: HTMLElement) =>
  within(menu)
    .getAllByRole("menuitem")
    .map((item) => item.textContent);

describe("Pins on the channel page", () => {
  it("shows the pinned count in the header only above 0, and opens the Pinned drawer", async () => {
    const zeke = renderWith({ list: [pinnedGeneral, design] });
    const user = userEvent.setup();
    const pill = await screen.findByRole("button", { name: "2 pinned messages" });
    expect(pill.textContent).toBe("2");
    await user.click(pill);
    const drawer = await waitFor(() => {
      const found = document.querySelector<HTMLElement>("[data-channel-pins]");
      if (found === null) throw new Error("No Pinned drawer yet");
      return found;
    });
    expect(pill.getAttribute("aria-expanded")).toBe("true");
    expect(pill.textContent).toBe("2 pinned");
    const card = await within(drawer).findByRole("listitem");
    expect(card.textContent).toContain("Pinned by Ada Lovelace");
    expect(card.textContent).toContain("Deploy is scheduled for Friday");
    expect(within(drawer).getByText("#general · 1")).toBeTruthy();

    await user.click(within(card).getByRole("button", { name: /Jump to message/ }));
    await waitFor(() =>
      expect(zeke.openSearchResultCalls.at(-1)?.target).toEqual({
        channelId: general.id,
        parentMessageId: null,
        messageId: "m-1",
      }),
    );
    await user.click(within(card).getByRole("button", { name: "Unpin" }));
    expect(zeke.pinCalls.at(-1)).toEqual({
      name: "unpinMessage",
      args: [adaAccount.id, engineId, general.id, "m-1"],
    });
    await user.click(within(card).getByRole("button", { name: /Save/ }));
    expect(zeke.savedCalls.at(-1)?.name).toBe("saveMessage");

    await user.keyboard("{Escape}");
    await waitFor(() => expect(document.querySelector("[data-channel-pins]")).toBeNull());
  });

  it("keeps a channel with no pins calm: no pinned button", async () => {
    renderWith({});
    await screen.findByRole("region", { name: "Messages in #general" });
    expect(screen.queryByRole("button", { name: /pinned message/ })).toBeNull();
  });

  it("marks a pinned message in the list with who pinned it, on the warm band", async () => {
    renderWith({ messages: messagesWith([pinnedMessage, message(2, "Lunch?")]) });
    const row = await rowOf("Deploy is scheduled for Friday");
    expect(row.dataset["pinned"]).toBe("true");
    expect(row.querySelector("[data-pinned-cue]")?.textContent).toContain("Pinned by Ada Lovelace");
    expect((await rowOf("Lunch?")).querySelector("[data-pinned-cue]")).toBeNull();
  });

  it("offers Pin and Unpin in More by who may: in the channel, previewing, archived", async () => {
    const user = userEvent.setup();
    renderWith({ messages: messagesWith([pinnedMessage, message(2, "Lunch?")]), role: "member" });
    let menu = await openMore(user, await rowOf("Lunch?"));
    expect(menuWords(menu)).toContain("Pin to #generalP");
    await user.keyboard("{Escape}");
    menu = await openMore(user, await rowOf("Deploy is scheduled for Friday"));
    expect(menuWords(menu)).toContain("Unpin from #generalP");
    await user.keyboard("{Escape}");
    cleanup();

    // Only viewing a public channel: Save, but no Pin.
    renderWith({
      list: [{ ...general, isInChannel: false }, design],
      messages: messagesWith([message(2, "Lunch?")]),
      role: "member",
    });
    menu = await openMore(user, await rowOf("Lunch?"));
    expect(menuWords(menu)).toContain("Save for laterS");
    expect(menuWords(menu).some((words) => (words ?? "").startsWith("Pin"))).toBe(false);
    await user.keyboard("{Escape}");
    cleanup();

    // Archived: read-only, its pins stay.
    renderWith({
      list: [{ ...general, archivedAt: "2026-12-01T00:00:00.000Z" }, design],
      messages: messagesWith([pinnedMessage, message(2, "Lunch?")]),
      role: "member",
    });
    menu = await openMore(user, await rowOf("Deploy is scheduled for Friday"));
    expect(menuWords(menu).some((words) => (words ?? "").includes("pin"))).toBe(false);
  });

  it("pins from More, with P", async () => {
    const zeke = renderWith({ messages: messagesWith([message(2, "Lunch?")]) });
    const user = userEvent.setup();
    const menu = await openMore(user, await rowOf("Lunch?"));
    await user.click(within(menu).getByRole("menuitem", { name: "Pin to #general" }));
    expect(zeke.pinCalls.at(-1)).toEqual({
      name: "pinMessage",
      args: [adaAccount.id, engineId, general.id, "m-2"],
    });
  });
});

describe("Save for later in the list", () => {
  it("saves from the bar's bookmark, and shows a saved one filled", async () => {
    const zeke = renderWith({
      messages: messagesWith([message(2, "Lunch?"), message(3, "Ship it", { isSaved: true })]),
    });
    const user = userEvent.setup();
    const row = await rowOf("Lunch?");
    await user.hover(row);
    const bar = within(row).getByRole("toolbar", { name: "Message actions" });
    const save = within(bar).getByRole("button", { name: "Save for later" });
    expect(save.getAttribute("aria-pressed")).toBe("false");
    await user.click(save);
    expect(zeke.savedCalls.at(-1)).toEqual({
      name: "saveMessage",
      args: [adaAccount.id, engineId, general.id, "m-2"],
    });

    const saved = await rowOf("Ship it");
    await user.hover(saved);
    const savedBar = within(saved).getByRole("toolbar", { name: "Message actions" });
    const filled = within(savedBar).getByRole("button", { name: "Saved" });
    expect(filled.getAttribute("aria-pressed")).toBe("true");
    await user.click(filled);
    expect(zeke.savedCalls.at(-1)?.name).toBe("unsaveMessage");
  });

  it("reminds from More's Remind me about this, at the time picked", async () => {
    const zeke = renderWith({ messages: messagesWith([message(2, "Lunch?")]) });
    const user = userEvent.setup();
    const menu = await openMore(user, await rowOf("Lunch?"));
    await user.click(within(menu).getByRole("menuitem", { name: "Remind me about this" }));
    const before = Date.now();
    await user.click(await screen.findByRole("menuitem", { name: "In 1 hour" }));
    const call = zeke.savedCalls.at(-1);
    expect(call?.name).toBe("saveMessage");
    const remindAt = Date.parse(String(call?.args[4]));
    expect(remindAt).toBeGreaterThanOrEqual(before + 3_600_000 - 1_000);
    expect(remindAt).toBeLessThanOrEqual(Date.now() + 3_600_000 + 1_000);
  });

  it("asks for a custom date and time in a dialog", async () => {
    const zeke = renderWith({ messages: messagesWith([message(2, "Lunch?")]) });
    const user = userEvent.setup();
    const menu = await openMore(user, await rowOf("Lunch?"));
    await user.click(within(menu).getByRole("menuitem", { name: "Remind me about this" }));
    await user.click(await screen.findByRole("menuitem", { name: "Custom date & time…" }));
    const dialog = await screen.findByRole("dialog", { name: "Remind me" });
    const next = new Date(Date.now() + 2 * 24 * 3_600_000);
    const day = `${next.getFullYear()}-${String(next.getMonth() + 1).padStart(2, "0")}-${String(next.getDate()).padStart(2, "0")}`;
    const dateInput = within(dialog).getByLabelText<HTMLInputElement>("Date");
    await user.clear(dateInput);
    await user.type(dateInput, day);
    const timeInput = within(dialog).getByLabelText<HTMLInputElement>("Time");
    await user.clear(timeInput);
    await user.type(timeInput, "09:30");
    await user.click(within(dialog).getByRole("button", { name: "Set reminder" }));
    const call = zeke.savedCalls.at(-1);
    expect(call?.name).toBe("saveMessage");
    const at = new Date(String(call?.args[4]));
    expect(at.getHours()).toBe(9);
    expect(at.getMinutes()).toBe(30);
  });
});

const laterView = (
  items: ReadonlyArray<ReturnType<typeof savedItem>>,
  extra: Partial<NonNullable<SavedItemsViewEncoded["workspace"]>> = {},
): SavedItemsViewEncoded => ({
  _tag: "SavedItemsView",
  workspace: {
    accountId: adaAccount.id,
    workspaceId: engineId,
    status: "in_progress",
    remindersOnly: false,
    items: items.map((item) => ({ ...item, workspaceId: engineId })),
    counts: {
      inProgress: items.length,
      archived: 0,
      completed: 0,
      due: items.filter((item) => item.isDue).length,
    },
    hasMore: false,
    reloading: false,
    loadingMore: false,
    loadStatus: "loaded",
    error: null,
    ...extra,
  },
});

const dueItem = savedItem("11111111-1111-4111-8111-111111111111", "m-1", general.id, {
  remindAt: "2026-11-25T08:00:00.000Z",
  isDue: true,
  text: "Deploy is scheduled for Friday",
});
const plainItem = savedItem("22222222-2222-4222-8222-222222222222", "m-2", general.id, {
  text: "Lunch?",
});

describe("Later", () => {
  it("sits under Inbox on the rail, with a badge of due reminders only", async () => {
    renderWith({ savedItems: laterView([dueItem, plainItem]) });
    const places = await screen.findByRole("navigation", { name: "Places" });
    const later = within(places).getByRole("button", { name: /^Later/ });
    expect(later.querySelector("[data-rail-count]")?.textContent).toBe("1");
    expect(later.textContent).toContain("1 reminder due");
    cleanup();
    renderWith({ savedItems: laterView([plainItem]) });
    const quiet = within(await screen.findByRole("navigation", { name: "Places" })).getByRole(
      "button",
      { name: /^Later/ },
    );
    expect(quiet.querySelector("[data-rail-count]")).toBeNull();
  });

  it("lists in progress as Due & upcoming then Saved, with tabs and Reminders", async () => {
    const zeke = renderWith({ savedItems: laterView([dueItem, plainItem]) });
    const user = userEvent.setup();
    await user.click(
      within(await screen.findByRole("navigation", { name: "Places" })).getByRole("button", {
        name: /^Later/,
      }),
    );
    const due = await screen.findByRole("region", { name: "Due & upcoming" });
    expect(within(due).getByText(/Overdue/)).toBeTruthy();
    expect(within(due).getByText("Deploy is scheduled for Friday")).toBeTruthy();
    const saved = screen.getByRole("region", { name: "Saved" });
    expect(within(saved).getByText("Lunch?")).toBeTruthy();
    expect(document.querySelector('[data-reminder-pill="due"]')).toBeTruthy();

    await user.click(screen.getByRole("radio", { name: "Archived" }));
    expect(zeke.savedCalls.at(-1)).toEqual({
      name: "setSavedItemsStatus",
      args: [adaAccount.id, engineId, "archived"],
    });
    await user.click(screen.getByRole("button", { name: "Reminders" }));
    expect(zeke.savedCalls.at(-1)?.name).toBe("setSavedItemsRemindersOnly");
  });

  it("says so calmly when a tab holds nothing", async () => {
    renderWith({ savedItems: laterView([], { status: "completed" }) });
    const user = userEvent.setup();
    await user.click(
      within(await screen.findByRole("navigation", { name: "Places" })).getByRole("button", {
        name: /^Later/,
      }),
    );
    expect(await screen.findByText("No completed items")).toBeTruthy();
  });

  it("completes from a card, and opens a picked one beside the list with its reminder strip", async () => {
    const thread = {
      parentMessageId: "m-1",
      parent: message(1, "Deploy is scheduled for Friday", { isSaved: true }),
      replies: [],
      status: "loaded",
      hasOlder: false,
      olderStatus: "idle",
      unsent: [],
      newAfterSequence: null,
      following: false,
    } as const;
    const zeke = renderWith({ savedItems: laterView([dueItem, plainItem]) });
    const user = userEvent.setup();
    await user.click(
      within(await screen.findByRole("navigation", { name: "Places" })).getByRole("button", {
        name: /^Later/,
      }),
    );
    await screen.findByRole("region", { name: "Due & upcoming" });
    const card = document.querySelector<HTMLElement>(`[data-saved-item="${dueItem.id}"]`);
    const cardRow = card?.closest("li");
    if (card === null || cardRow === null || cardRow === undefined) throw new Error("No card");
    await user.click(within(cardRow).getByRole("button", { name: "Complete Grace's message" }));
    expect(zeke.savedCalls.at(-1)).toEqual({
      name: "updateSavedItem",
      args: [adaAccount.id, engineId, dueItem.id, { status: "completed" }],
    });

    await user.click(card);
    await waitFor(() =>
      expect(zeke.savedCalls.some((call) => call.name === "openSavedItem")).toBe(true),
    );
    expect(zeke.savedCalls.find((call) => call.name === "openSavedItem")?.args[2]).toEqual({
      channelId: general.id,
      parentMessageId: "m-1",
      messageId: null,
    });
    act(() => {
      // Simulate opening an item saved on another device whose cached local
      // thread message has isSaved unset: LaterPane must not crash with a
      // re-render loop when pane.item is still present.
      const { isSaved: _dropped, ...unsavedParent } = thread.parent;
      zeke.pushMessages(
        messagesWith([unsavedParent], {
          thread: { ...thread, parent: unsavedParent },
        }),
      );
    });
    const strip = await waitFor(() => {
      const found = document.querySelector<HTMLElement>("[data-reminder-strip]");
      if (found === null) throw new Error("No reminder strip yet");
      return found;
    });
    expect(strip.textContent).toContain("Reminder due");
    await user.click(within(strip).getByRole("button", { name: "Snooze 1h" }));
    const snooze = zeke.savedCalls.at(-1);
    expect(snooze?.name).toBe("updateSavedItem");
    expect(snooze?.args[3]).toHaveProperty("remindAt");
    await user.click(within(strip).getByRole("button", { name: "Clear" }));
    expect(zeke.savedCalls.at(-1)?.args[3]).toEqual({ remindAt: null });
    const pane = screen.getByRole("main", { name: "Later" });
    expect(within(pane).getByRole("button", { name: /Open in channel/ })).toBeTruthy();
    await user.click(within(pane).getByRole("button", { name: "Archive" }));
    expect(zeke.savedCalls.at(-1)?.args[3]).toEqual({ status: "archived" });
    // Once the archived item leaves the In progress list, the pane reflects its
    // archived status (Move to In progress) and hides the overdue reminder strip.
    act(() => {
      zeke.pushSavedItems({
        _tag: "SavedItemsView",
        workspace: {
          accountId: adaAccount.id,
          workspaceId: engineId,
          status: "in_progress",
          remindersOnly: false,
          items: [plainItem],
          counts: { inProgress: 1, archived: 1, completed: 0, due: 0 },
          hasMore: false,
          reloading: false,
          loadingMore: false,
          loadStatus: "loaded",
          error: null,
        },
      });
    });
    await waitFor(() =>
      expect(within(pane).getByRole("button", { name: "Move to In progress" })).toBeTruthy(),
    );
    expect(document.querySelector("[data-reminder-strip]")).toBeNull();
  });
});
