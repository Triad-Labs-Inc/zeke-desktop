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
 * Pinning and saving messages in the window: the header's pinned count and
 * its Pinned drawer, the pinned cue on a row, the bar's Save and the More
 * menu's Save, Remind me and Pin (by who may), and Saved in Home: its row
 * and number, its tabs, its rows' Complete, and the panel on the right with
 * its reminder strip, Snooze and Clear.
 */

/** Whether a press must wait for its row, as it does in the app. Most tests press at once. */
const place = vi.hoisted(() => ({ isWaitedFor: false }));
vi.mock("../src/renderer/lib/pressInPlace.ts", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/renderer/lib/pressInPlace.ts")>();
  return {
    usePressInPlace: (box: Parameters<typeof actual.usePressInPlace>[0]) =>
      actual.usePressInPlace(box, place.isWaitedFor),
  };
});

installDialogShims();

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  localStorage.clear();
  place.isWaitedFor = false;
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
  readonly findSavedItem?: NonNullable<Parameters<typeof stubZeke>[0]>["findSavedItem"];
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
    ...(options.findSavedItem === undefined ? {} : { findSavedItem: options.findSavedItem }),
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
    expect(menuWords(menu)).toContain("SaveS");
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

describe("Save in the list", () => {
  it("saves from the bar's bookmark, and shows a saved one filled", async () => {
    const zeke = renderWith({
      messages: messagesWith([message(2, "Lunch?"), message(3, "Ship it", { isSaved: true })]),
    });
    const user = userEvent.setup();
    const row = await rowOf("Lunch?");
    await user.hover(row);
    const bar = within(row).getByRole("toolbar", { name: "Message actions" });
    const save = within(bar).getByRole("button", { name: "Save" });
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

const savedView = (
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

const sidebar = () => screen.getByRole("complementary", { name: "Workspace" });
const savedRow = () => within(sidebar()).findByRole("button", { name: /^Saved/ });
const placeButton = (name: string) =>
  within(screen.getByRole("navigation", { name: "Places" })).getByRole("button", { name });

/** Opens Saved from Home's sidebar, and resolves to its page. */
async function openSaved(user: ReturnType<typeof userEvent.setup>) {
  await screen.findByRole("navigation", { name: "Places" });
  await user.click(await savedRow());
  return screen.findByRole("main", { name: "Saved" });
}

const itemButton = (id: string) => {
  const found = document.querySelector<HTMLElement>(`[data-saved-item="${id}"]`);
  if (found === null) throw new Error("No such saved message");
  return found;
};

const dueThread = {
  parentMessageId: "m-1",
  parent: message(1, "Deploy is scheduled for Friday", { isSaved: true }),
  replies: [],
  status: "loaded",
  hasOlder: false,
  olderStatus: "idle",
  unsent: [],
  newAfterSequence: null,
  following: false,
} satisfies NonNullable<ChannelMessages["thread"]>;

/** The messages view once the main process opened the due item's thread. */
const dueOpened = (parent: MessageEncoded = dueThread.parent) =>
  messagesWith([parent], { thread: { ...dueThread, parent } });

const panel = () => screen.findByRole("complementary", { name: "Thread" });

describe("Saved in Home", () => {
  it("is a row under Chats with how many are in progress, and nothing at 0; the rail has no Later", async () => {
    const zeke = renderWith({ savedItems: savedView([dueItem, plainItem]) });
    const places = await screen.findByRole("navigation", { name: "Places" });
    expect(within(places).queryByRole("button", { name: /Later|Saved/ })).toBeNull();
    const row = await savedRow();
    expect(row.querySelector("[data-saved-count]")?.textContent).toBe("2");
    expect(row.textContent).toContain("2 in progress");
    // A due reminder is the Inbox's to say.
    expect(row.textContent).not.toContain("due");

    act(() => zeke.pushSavedItems(savedView([])));
    expect(row.querySelector("[data-saved-count]")).toBeNull();
    expect(row.textContent).toBe("Saved");
  });

  it("opens its list in the middle, Home staying lit and the sidebar staying Home's", async () => {
    renderWith({ savedItems: savedView([dueItem, plainItem]) });
    const user = userEvent.setup();
    const page = await openSaved(user);
    expect((await savedRow()).getAttribute("aria-current")).toBe("page");
    expect(placeButton("Home").getAttribute("aria-current")).toBe("page");
    const generalRow = within(sidebar()).getByRole("button", { name: "general" });
    expect(generalRow.getAttribute("aria-current")).toBeNull();

    expect(page.textContent).toContain("Only you can see this");
    const rows = within(within(page).getByRole("list", { name: "Saved messages" })).getAllByRole(
      "listitem",
    );
    expect(rows).toHaveLength(2);
    expect(rows[0]?.textContent).toContain("Grace in #general");
    expect(rows[0]?.textContent).toContain("Deploy is scheduled for Friday");
    expect(rows[0]?.querySelector('[data-reminder-chip="due"]')?.textContent).toMatch(/^Due /);
    expect(rows[1]?.querySelector("[data-reminder-chip]")).toBeNull();

    // A channel leaves it.
    await user.click(generalRow);
    expect(await screen.findByRole("heading", { level: 1, name: "general" })).toBeTruthy();
    expect((await savedRow()).getAttribute("aria-current")).toBeNull();
  });

  it("has its tabs in order, with the count, and the Reminders switch", async () => {
    const zeke = renderWith({ savedItems: savedView([dueItem, plainItem]) });
    const user = userEvent.setup();
    const page = await openSaved(user);
    const tabs = within(page).getAllByRole("tab");
    expect(tabs.map((tab) => tab.textContent)).toEqual(["In progress2", "Completed", "Archived"]);
    await user.click(within(page).getByRole("tab", { name: "Archived" }));
    expect(zeke.savedCalls.at(-1)).toEqual({
      name: "setSavedItemsStatus",
      args: [adaAccount.id, engineId, "archived"],
    });
    await user.click(within(page).getByRole("button", { name: "Reminders" }));
    expect(zeke.savedCalls.at(-1)).toEqual({
      name: "setSavedItemsRemindersOnly",
      args: [adaAccount.id, engineId, true],
    });
  });

  it("says so calmly when a tab holds nothing, and offers Try again when it did not load", async () => {
    const zeke = renderWith({ savedItems: savedView([], { status: "completed" }) });
    const user = userEvent.setup();
    const page = await openSaved(user);
    expect(within(page).getByText("No completed items")).toBeTruthy();
    const problem = "Zeke could not load your saved messages.";
    act(() => zeke.pushSavedItems(savedView([], { loadStatus: "error", error: problem })));
    expect(within(page).getByRole("alert").textContent).toBe(problem);
    await user.click(within(page).getByRole("button", { name: "Try again" }));
    expect(zeke.savedCalls.at(-1)?.name).toBe("refreshSavedItems");
  });

  it("is a stop for Back, Forward and Recents, and Threads leads out of it", async () => {
    renderWith({ savedItems: savedView([plainItem]) });
    const user = userEvent.setup();
    await openSaved(user);
    await user.click(placeButton("Inbox"));
    await screen.findByRole("main", { name: "Inbox" });
    await user.click(screen.getByRole("button", { name: "Go back" }));
    expect(await screen.findByRole("main", { name: "Saved" })).toBeTruthy();
    await user.click(screen.getByRole("button", { name: "Recents" }));
    const recents = await screen.findByRole("menu", { name: "Recents" });
    expect(within(recents).getByRole("menuitem", { name: "Saved" })).toBeTruthy();
    await user.keyboard("{Escape}");

    await user.click(within(sidebar()).getByRole("radio", { name: "Threads" }));
    expect(await screen.findByRole("main", { name: "Thread" })).toBeTruthy();
    expect(placeButton("Home").getAttribute("aria-current")).toBe("page");
    await user.click(within(sidebar()).getByRole("radio", { name: "Chats" }));
    expect(await screen.findByRole("heading", { level: 1, name: "general" })).toBeTruthy();
    await user.click(screen.getByRole("button", { name: "Go back" }));
    expect(await screen.findByRole("main", { name: "Saved" })).toBeTruthy();
  });

  it("completes from a row, and says why when that failed", async () => {
    const zeke = renderWith({ savedItems: savedView([dueItem, plainItem]) });
    const user = userEvent.setup();
    const page = await openSaved(user);
    const row = itemButton(dueItem.id).closest("li");
    if (row === null) throw new Error("No row");
    await user.click(within(row).getByRole("button", { name: "Complete Grace's message" }));
    expect(zeke.savedCalls.at(-1)).toEqual({
      name: "updateSavedItem",
      args: [adaAccount.id, engineId, dueItem.id, { status: "completed" }],
    });
    const problem = "Zeke could not change that saved message. Try again in a moment.";
    vi.spyOn(window.zeke, "updateSavedItem").mockResolvedValue({ ok: false, message: problem });
    await user.click(within(row).getByRole("button", { name: "Complete Grace's message" }));
    expect((await within(page).findByRole("alert")).textContent).toBe(problem);
  });
});

/** Complete on the row of the saved message `id`. */
const complete = (id: string) => {
  const row = itemButton(id).closest("li");
  if (row === null) throw new Error("No row");
  return within(row).getByRole("button", { name: "Complete Grace's message" });
};

describe("A double click on Complete", () => {
  it("completes one message, not the next one that moved under the pointer", async () => {
    place.isWaitedFor = true;
    const observers: Array<{ readonly seen: Set<Element>; readonly tell: () => void }> = [];
    vi.stubGlobal(
      "ResizeObserver",
      class {
        readonly seen = new Set<Element>();
        constructor(callback: () => void) {
          observers.push({ seen: this.seen, tell: callback });
        }
        observe(element: Element) {
          this.seen.add(element);
        }
        unobserve(element: Element) {
          this.seen.delete(element);
        }
        disconnect() {
          this.seen.clear();
        }
      },
    );
    const realNow = performance.now.bind(performance);
    const clockAhead = vi.spyOn(performance, "now");
    const zeke = renderWith({ savedItems: savedView([dueItem, plainItem]) });
    const user = userEvent.setup();
    await openSaved(user);
    const completed = () =>
      zeke.savedCalls.filter(({ name }) => name === "updateSavedItem").map(({ args }) => args[2]);
    clockAhead.mockImplementation(() => realNow() + 600);
    await user.click(complete(dueItem.id));
    expect(completed()).toEqual([dueItem.id]);
    // The row above goes, and the next one takes its place under the pointer.
    const actions = complete(plainItem.id).parentElement;
    if (actions === null) throw new Error("No actions");
    const rect = vi.spyOn(actions, "getBoundingClientRect");
    rect.mockReturnValue(new DOMRect(0, 40, 60, 28));
    act(() => zeke.pushSavedItems(savedView([plainItem])));
    const row = actions.closest("li");
    for (const { seen, tell } of observers) {
      if (row !== null && seen.has(row)) tell();
    }
    await user.click(complete(plainItem.id));
    expect(completed()).toEqual([dueItem.id]);
    clockAhead.mockImplementation(() => realNow() + 1_300);
    await user.click(complete(plainItem.id));
    expect(completed()).toEqual([dueItem.id, plainItem.id]);
  });
});

describe("A saved message on the right of the list", () => {
  it("shows it as another device left it, once the list was read again without it", async () => {
    const elsewhere = {
      ...dueItem,
      status: "completed" as const,
      isDue: false,
      updatedAt: "2026-12-21T09:00:00.000Z",
    };
    const zeke = renderWith({
      savedItems: savedView([dueItem, plainItem]),
      findSavedItem: (id) => (id === dueItem.id ? elsewhere : undefined),
    });
    const user = userEvent.setup();
    await openSaved(user);
    await user.click(itemButton(dueItem.id));
    act(() => zeke.pushMessages(dueOpened()));
    const side = await panel();
    expect(side.querySelector("[data-reminder-strip]")).not.toBeNull();
    const lookUps = () => zeke.savedCalls.filter(({ name }) => name === "findSavedItem").length;
    expect(lookUps()).toBe(0);

    // Completed on the phone: the list was read again.
    act(() => zeke.pushSavedItems(savedView([plainItem])));
    expect(await within(side).findByRole("button", { name: "Reopen" })).toBeTruthy();
    expect(side.querySelector("[data-reminder-strip]")).toBeNull();
    expect(lookUps()).toBe(1);

    // In progress again there: the list has it, and wins.
    const again = { ...dueItem, updatedAt: "2026-12-21T10:00:00.000Z" };
    act(() => zeke.pushSavedItems(savedView([again, plainItem])));
    expect(await within(side).findByRole("button", { name: "Complete" })).toBeTruthy();
    expect(lookUps()).toBe(1);
  });

  it("opens its thread there, with Snooze, Clear and Archive, and stays once it left the tab", async () => {
    const zeke = renderWith({ savedItems: savedView([dueItem, plainItem]) });
    const user = userEvent.setup();
    const page = await openSaved(user);
    await user.click(itemButton(dueItem.id));
    expect(zeke.savedCalls.at(-1)).toEqual({
      name: "openSavedItem",
      args: [
        adaAccount.id,
        engineId,
        { channelId: general.id, parentMessageId: "m-1", messageId: null },
      ],
    });
    expect(itemButton(dueItem.id).getAttribute("aria-current")).toBe("true");
    expect((await savedRow()).getAttribute("aria-current")).toBe("page");
    // A cached copy from before another device saved it does not say so.
    const { isSaved: _dropped, ...unsavedParent } = dueThread.parent;
    act(() => zeke.pushMessages(dueOpened(unsavedParent)));
    const side = await panel();
    // The list stays beside it.
    expect(within(page).getByRole("list", { name: "Saved messages" })).toBeTruthy();
    expect(side.textContent).not.toContain("Removed from Saved");

    const strip = side.querySelector<HTMLElement>("[data-reminder-strip]");
    if (strip === null) throw new Error("No reminder strip");
    expect(strip.textContent).toMatch(/^Reminder due · \d/);
    await user.click(within(strip).getByRole("button", { name: "Snooze 1h" }));
    expect(zeke.savedCalls.at(-1)?.args[3]).toHaveProperty("remindAt");
    await user.click(within(strip).getByRole("button", { name: "Clear" }));
    expect(zeke.savedCalls.at(-1)?.args[3]).toEqual({ remindAt: null });
    await user.click(within(side).getByRole("button", { name: "Archive" }));
    expect(zeke.savedCalls.at(-1)?.args[3]).toEqual({ status: "archived" });
    act(() => zeke.pushSavedItems(savedView([plainItem])));
    expect(await within(side).findByRole("button", { name: "Move to In progress" })).toBeTruthy();
    expect(side.querySelector("[data-reminder-strip]")).toBeNull();
    expect((await savedRow()).textContent).toContain("1 in progress");
  });

  it("closes with Escape or Close, the focus back on its row and the list staying", async () => {
    const zeke = renderWith({ savedItems: savedView([dueItem, plainItem]) });
    const user = userEvent.setup();
    const page = await openSaved(user);
    await user.click(itemButton(dueItem.id));
    act(() => zeke.pushMessages(dueOpened()));
    const box = await within(await panel()).findByRole("textbox", { name: "Reply in thread" });
    await waitFor(() => expect(document.activeElement).toBe(box));
    await user.keyboard("{Escape}");
    await waitFor(() => expect(within(page).queryByRole("complementary")).toBeNull());
    expect(zeke.messageCalls.filter((call) => call.name === "closeThread")).toEqual([
      { name: "closeThread", arguments: [adaAccount.id, engineId, general.id] },
    ]);
    expect(document.activeElement).toBe(itemButton(dueItem.id));

    // Its row gone meanwhile: the page's heading takes the focus.
    await user.click(itemButton(dueItem.id));
    act(() => zeke.pushMessages(dueOpened()));
    await panel();
    act(() => zeke.pushSavedItems(savedView([plainItem])));
    await user.click(screen.getByRole("button", { name: "Close thread" }));
    await waitFor(() => expect(within(page).queryByRole("complementary")).toBeNull());
    expect(document.activeElement).toBe(within(page).getByRole("heading", { name: "Saved" }));
  });

  it("says a message was removed from Saved, and keeps its thread", async () => {
    const zeke = renderWith({ savedItems: savedView([dueItem]) });
    const user = userEvent.setup();
    await openSaved(user);
    await user.click(itemButton(dueItem.id));
    act(() => zeke.pushMessages(dueOpened()));
    const side = await panel();
    act(() => {
      zeke.pushSavedItems(savedView([]));
      zeke.pushMessages(dueOpened(message(1, "Deploy is scheduled for Friday")));
    });
    expect(await within(side).findByText("Removed from Saved")).toBeTruthy();
    expect(within(side).queryByRole("button", { name: "Archive" })).toBeNull();
  });

  it("takes a message removed and saved again as the new item it is", async () => {
    const zeke = renderWith({ savedItems: savedView([dueItem]) });
    const user = userEvent.setup();
    await openSaved(user);
    await user.click(itemButton(dueItem.id));
    act(() => zeke.pushMessages(dueOpened()));
    const side = await panel();
    act(() => {
      zeke.pushSavedItems(savedView([]));
      zeke.pushMessages(dueOpened(message(1, "Deploy is scheduled for Friday")));
    });
    await within(side).findByText("Removed from Saved");

    // Saved again: nothing of the old item comes back before the list has the new one.
    act(() => zeke.pushMessages(dueOpened()));
    expect(side.querySelector("[data-reminder-strip]")).toBeNull();
    expect(within(side).queryByRole("button", { name: "Complete" })).toBeNull();
    const again = { ...dueItem, id: "55555555-5555-4555-8555-555555555555" };
    act(() => zeke.pushSavedItems(savedView([{ ...again, remindAt: null, isDue: false }])));
    expect(side.querySelector("[data-reminder-strip]")).toBeNull();
    expect(itemButton(again.id).getAttribute("aria-current")).toBe("true");
    await user.click(within(side).getByRole("button", { name: "Complete" }));
    expect(zeke.savedCalls.at(-1)?.args[2]).toBe(again.id);
  });

  it("leaves its channel without the thread it opened, also when that opens late", async () => {
    const zeke = renderWith({ savedItems: savedView([dueItem]) });
    const calls = () => zeke.messageCalls.filter((call) => /^(open|close)Thread$/.test(call.name));
    const opening = Promise.withResolvers<void>();
    const user = userEvent.setup();
    await openSaved(user);
    vi.spyOn(window.zeke, "openSavedItem").mockReturnValue(opening.promise);
    await user.click(itemButton(dueItem.id));
    const back = screen.getByRole("button", { name: "Go back" });
    await user.click(back);
    expect(await screen.findByRole("heading", { level: 1, name: "general" })).toBeTruthy();
    const closed = { name: "closeThread", arguments: [adaAccount.id, engineId, general.id] };
    expect(calls()).toEqual([closed]);
    // The main process opened it after all: closed again.
    await act(async () => opening.resolve());
    expect(calls()).toEqual([closed, closed]);
  });

  it("puts back the thread its channel had open before Saved", async () => {
    const before = { ...dueThread, parentMessageId: "m-2", parent: message(2, "Lunch?") };
    const zeke = renderWith({
      savedItems: savedView([dueItem]),
      messages: messagesWith([message(2, "Lunch?")], { thread: before }),
    });
    const user = userEvent.setup();
    await panel();
    await openSaved(user);
    await user.click(itemButton(dueItem.id));
    act(() => zeke.pushMessages(dueOpened()));
    await panel();
    await user.click(screen.getByRole("button", { name: "Go back" }));
    expect(zeke.messageCalls.at(-1)).toEqual({
      name: "openThread",
      arguments: [adaAccount.id, engineId, general.id, "m-2"],
    });
  });

  it("puts back the thread of the channel gone back to, from a message of another", async () => {
    const before = { ...dueThread, parentMessageId: "m-2", parent: message(2, "Lunch?") };
    const elsewhere = { ...dueItem, channelId: design.id };
    const zeke = renderWith({
      savedItems: savedView([elsewhere]),
      messages: messagesWith([message(2, "Lunch?")], { thread: before }),
    });
    const user = userEvent.setup();
    await panel();
    await openSaved(user);
    await user.click(itemButton(elsewhere.id));
    // The main process selects the message's channel.
    act(() => zeke.pushChannels(channelsWith([general, design], design.id)));
    await user.click(screen.getByRole("button", { name: "Go back" }));
    await waitFor(() =>
      expect(zeke.messageCalls.at(-1)).toEqual({
        name: "openThread",
        arguments: [adaAccount.id, engineId, general.id, "m-2"],
      }),
    );
    expect(zeke.channelCalls.at(-1)).toEqual({
      name: "selectChannel",
      arguments: [adaAccount.id, engineId, general.id],
    });
  });

  it("brings the saved first message of a long thread into view, once its replies are there", async () => {
    // jsdom lays nothing out; a list with no height counts as hidden.
    vi.spyOn(Element.prototype, "clientHeight", "get").mockReturnValue(400);
    const scrolledTo: Array<string | undefined> = [];
    vi.spyOn(Element.prototype, "scrollIntoView").mockImplementation(function (this: Element) {
      scrolledTo.push(this instanceof HTMLElement ? this.dataset["messageId"] : undefined);
    });
    const parent = {
      ...dueThread.parent,
      thread: {
        replyCount: 2,
        lastReplyAt: "2026-11-25T10:20:00.000Z",
        lastReplySequence: 6,
        recentRepliers: [],
        following: false,
        lastSeenSequence: 6,
        hasNew: false,
      },
    };
    const zeke = renderWith({ savedItems: savedView([dueItem]) });
    const user = userEvent.setup();
    await openSaved(user);
    await user.click(itemButton(dueItem.id));
    const opened = (extra: Partial<NonNullable<ChannelMessages["thread"]>>) =>
      messagesWith([parent], { thread: { ...dueThread, parent, ...extra } });
    act(() => zeke.pushMessages(opened({ status: "loading" })));
    await panel();
    // Its replies would push it out of sight again.
    expect(scrolledTo).toEqual([]);
    act(() => zeke.pushMessages(opened({ replies: [message(6, "One"), message(7, "Two")] })));
    expect(scrolledTo).toEqual(["m-1"]);
  });

  it("says so when the message's channel cannot be opened any more, and can be closed", async () => {
    const elsewhere = savedItem("33333333-3333-4333-8333-333333333333", "m-7", "c-gone", {
      text: "From a channel you left",
    });
    renderWith({ savedItems: savedView([elsewhere]) });
    const user = userEvent.setup();
    const page = await openSaved(user);
    await user.click(itemButton(elsewhere.id));
    expect(await within(page).findByText(/Zeke could not open this message/)).toBeTruthy();
    await user.click(within(page).getByRole("button", { name: "Close" }));
    expect(within(page).queryByRole("complementary")).toBeNull();
    expect(document.activeElement).toBe(itemButton(elsewhere.id));
  });

  it("shows a doc's card in its channel's list, and asks for no thread", async () => {
    const docShared = { docId: "d-plan", title: "The plan", role: "view" } as const;
    const card = savedItem("44444444-4444-4444-8444-444444444444", "m-2", general.id, {
      text: "",
      docShared,
    });
    const shared = message(2, "Shared a doc", { docShared, isSaved: true });
    const zeke = renderWith({ savedItems: savedView([card]) });
    const user = userEvent.setup();
    await openSaved(user);
    await user.click(itemButton(card.id));
    expect(zeke.savedCalls.at(-1)).toEqual({
      name: "openSavedItem",
      args: [
        adaAccount.id,
        engineId,
        { channelId: general.id, parentMessageId: null, messageId: "m-2" },
      ],
    });
    act(() => zeke.pushMessages(messagesWith([message(1, "Lunch?"), shared])));
    let side = await screen.findByRole("complementary", { name: "Saved message" });
    const list = within(side).getByRole("region", { name: "Messages in #general" });
    expect(list.textContent).toContain("The plan");
    expect(within(side).getByRole("button", { name: "Archive" })).toBeTruthy();

    // A thread of another message there takes the panel, and gives it the focus back.
    const other = { ...dueThread, parent: message(1, "Lunch?") };
    within(side).getByRole("textbox", { name: "Message #general" }).focus();
    act(() => zeke.pushMessages(messagesWith([message(1, "Lunch?"), shared], { thread: other })));
    const box = await within(await panel()).findByRole("textbox", { name: "Reply in thread" });
    await waitFor(() => expect(document.activeElement).toBe(box));
    await user.keyboard("{Escape}");
    side = await screen.findByRole("complementary", { name: "Saved message" });
    await waitFor(() => expect(document.activeElement).toBe(side));

    // A card's row has no menu, so the panel removes it.
    await user.click(within(side).getByRole("button", { name: "Remove from Saved" }));
    expect(zeke.savedCalls.at(-1)).toEqual({
      name: "deleteSavedItem",
      args: [adaAccount.id, engineId, card.id],
    });
    act(() => zeke.pushSavedItems(savedView([])));
    expect(await within(side).findByText("Removed from Saved")).toBeTruthy();
    expect(within(side).queryByRole("button", { name: "Archive" })).toBeNull();

    // Saved again on another device and completed there: it left the tab, but is saved.
    const again = { ...card, id: "55555555-5555-4555-8555-555555555555" };
    act(() => zeke.pushSavedItems(savedView([again])));
    await within(side).findByRole("button", { name: "Archive" });
    act(() => zeke.pushSavedItems(savedView([])));
    expect(within(side).queryByText("Removed from Saved")).toBeNull();
    expect(within(side).getByRole("button", { name: "Archive" })).toBeTruthy();
    await user.click(within(side).getByRole("button", { name: "Close" }));
    expect(screen.queryByRole("complementary", { name: "Saved message" })).toBeNull();
  });

  it("goes to where the message was written with Open in channel", async () => {
    const zeke = renderWith({ savedItems: savedView([dueItem]) });
    const user = userEvent.setup();
    await openSaved(user);
    await user.click(itemButton(dueItem.id));
    act(() => zeke.pushMessages(dueOpened()));
    await user.click(within(await panel()).getByRole("button", { name: "Open in channel" }));
    expect(await screen.findByRole("heading", { level: 1, name: "general" })).toBeTruthy();
    expect((await savedRow()).getAttribute("aria-current")).toBeNull();
    // Its thread stays open beside it there.
    expect(zeke.messageCalls.some((call) => call.name === "closeThread")).toBe(false);
  });
});
