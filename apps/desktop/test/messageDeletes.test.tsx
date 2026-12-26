// @vitest-environment jsdom
import { act, cleanup, render, screen, waitFor, within } from "@testing-library/react";
import { userEvent } from "@testing-library/user-event";
import type { ChannelsViewEncoded, MessagesViewEncoded, WorkspacesViewEncoded } from "@zeke/shared";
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
} from "./fakeZeke.tsx";

/*
 * Deleting a message in the window: "Delete message…" in More, Backspace,
 * the confirmation (its words, the quoted message, Cancel and Delete), a
 * delete on its way and one that failed, a deleted message that keeps its
 * replies, a thread whose parent is gone, and saving an edit empty. The
 * fake main process records the calls; a test gives the view the real one
 * would answer with.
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

const engineId = "w-engine";
const ada = { userId: adaAccount.id, name: "Ada Lovelace" };
const grace = { userId: "u-grace", name: "Grace Hopper" };

type WorkspaceChannels = NonNullable<ChannelsViewEncoded["workspace"]>;
type ChannelEncoded = WorkspaceChannels["channels"][number];
type ChannelMessages = NonNullable<MessagesViewEncoded["channel"]>;
type MessageEncoded = ChannelMessages["messages"][number];
type DeleteEncoded = ChannelMessages["deletes"][number];

const workspaces: WorkspacesViewEncoded = {
  ...emptyWorkspaces,
  accounts: [
    {
      accountId: adaAccount.id,
      status: "loaded",
      workspaces: [{ id: engineId, name: "Analytical Engine", role: "admin" }],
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

const channels: ChannelsViewEncoded = {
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
  author = grace,
): MessageEncoded => {
  const own = author.userId === adaAccount.id;
  return {
    id: `m-${sequence}`,
    sequence,
    position: sequence,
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

const fromGrace = message(1, "Shall we ship it?");
const mine = message(2, "The onboarding plan is in the shared folder", {}, ada);
/** Grace's, which Ada may delete as an admin of the workspace (`moderates`). */
const moderated = message(3, "Staging password is in my last DM");

const thread = {
  replyCount: 2,
  lastReplyAt: "2026-11-25T11:30:00.000Z",
  lastReplySequence: 11,
  recentRepliers: [grace],
  following: true,
  lastSeenSequence: 11,
  hasNew: false,
};

/** A deleted message that keeps its place for its two replies, as the main process shows it. */
const tombstone = message(4, "", {
  author: null,
  isOwn: false,
  canEdit: false,
  deleted: true,
  thread,
});

const messagesView = (extra: Partial<ChannelMessages> = {}): MessagesViewEncoded => ({
  ...emptyMessages,
  channel: {
    accountId: adaAccount.id,
    workspaceId: engineId,
    channelId: general.id,
    status: "loaded",
    messages: [fromGrace, mine, moderated],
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
    moderates: true,
    reactionFailures: [],
    ...extra,
  },
});

function renderDeletes(options: Partial<Parameters<typeof stubZeke>[0]> = {}) {
  const zeke = stubZeke({
    view: { ...emptyView, accounts: [adaAccount] },
    workspaces,
    channels,
    messages: messagesView(),
    ...options,
  });
  render(<App />);
  return zeke;
}

const at = [adaAccount.id, engineId, general.id];
const mainList = () => screen.findByRole("region", { name: "Messages in #general" });
const panel = () => screen.findByRole("complementary", { name: "Thread" });
const mainBox = () =>
  screen.getByRole<HTMLTextAreaElement>("textbox", { name: "Message #general" });
const rowOf = (list: HTMLElement, text: string) =>
  within(list)
    .getAllByRole("listitem")
    .find((item) => item.textContent?.includes(text))!;
const callsNamed = (zeke: ReturnType<typeof stubZeke>, name: string) =>
  zeke.messageCalls.filter((call) => call.name === name).map((call) => call.arguments);
const deleting = (messageId: string, problem: DeleteEncoded["problem"] = null): DeleteEncoded =>
  problem === null
    ? { messageId, status: "deleting", problem: null }
    : { messageId, status: "failed", problem };
/** An item's words, without the isolate marks around a key's hint. */
const wordsOf = (element: Element) => element.textContent?.replace(/[⁦-⁩]/g, "");

/** Opens the More menu of `row` and returns the menu. */
async function openMore(user: ReturnType<typeof userEvent.setup>, row: HTMLElement) {
  await user.hover(row);
  await user.click(
    within(within(row).getByRole("toolbar", { name: "Message actions" })).getByRole("button", {
      name: "More",
    }),
  );
  return screen.findByRole("menu");
}

/** Opens the confirmation of `row` from its More menu and returns it. */
async function deleteFromMenu(user: ReturnType<typeof userEvent.setup>, row: HTMLElement) {
  const menu = await openMore(user, row);
  await user.click(within(menu).getByRole("menuitem", { name: /Delete message/ }));
  return screen.findByRole("alertdialog");
}

describe("Delete message… in More", () => {
  it("is last, after a separator, on the messages the person may delete only", async () => {
    const zeke = renderDeletes();
    const list = await mainList();
    const user = userEvent.setup();
    let menu = await openMore(user, rowOf(list, "onboarding"));
    expect(within(menu).getAllByRole("menuitem").map(wordsOf)).toEqual([
      "Edit messageE",
      "Copy link",
      "Copy text",
      "Save for laterS",
      "Remind me about this",
      "Pin to #generalP",
      "Delete message…Backspace",
    ]);
    expect(within(menu).getByRole("separator")).toBeTruthy();
    const item = within(menu).getByRole("menuitem", { name: /Delete message/ });
    expect(item.getAttribute("aria-keyshortcuts")).toBe("Backspace Delete");
    // The key's hint is for the eye, in the item's own clay; the item says the key.
    const hint = item.querySelector("[data-slot=dropdown-menu-shortcut]");
    expect(hint?.getAttribute("aria-hidden")).toBe("true");
    expect(hint?.className).toContain("text-destructive");
    await user.keyboard("{Escape}");
    await waitFor(() => expect(screen.queryByRole("menu")).toBeNull());
    // Someone else's, as an admin.
    menu = await openMore(user, rowOf(list, "Staging"));
    expect(within(menu).getAllByRole("menuitem").map(wordsOf)).toEqual([
      "Copy link",
      "Copy text",
      "Save for laterS",
      "Remind me about this",
      "Pin to #generalP",
      "Mark unreadU",
      "Delete message…Backspace",
    ]);
    await user.keyboard("{Escape}");
    await waitFor(() => expect(screen.queryByRole("menu")).toBeNull());
    // Where the person may not delete others' messages: only their own.
    zeke.pushMessages(messagesView({ moderates: false }));
    menu = await openMore(user, rowOf(list, "Staging"));
    expect(within(menu).getAllByRole("menuitem").map(wordsOf)).toEqual([
      "Copy link",
      "Copy text",
      "Save for laterS",
      "Remind me about this",
      "Pin to #generalP",
      "Mark unreadU",
    ]);
    expect(within(menu).queryByRole("separator")).toBeNull();
  });

  it("is off without a connection, and says why, as Edit is", async () => {
    const zeke = renderDeletes({ messages: messagesView({ editAvailability: "offline" }) });
    const list = await mainList();
    const user = userEvent.setup();
    const menu = await openMore(user, rowOf(list, "onboarding"));
    const item = within(menu).getByRole("menuitem", {
      name: "Delete message…",
      description: "You are offline",
    });
    expect(item.getAttribute("aria-disabled")).toBe("true");
    // The key's hint shows only while the item is on.
    expect(item.textContent).not.toContain("Backspace");
    await user.click(item);
    await user.keyboard("{Escape}");
    await user.hover(rowOf(list, "onboarding"));
    await user.keyboard("{Backspace}");
    expect(screen.queryByRole("alertdialog")).toBeNull();
    expect(callsNamed(zeke, "deleteMessage")).toEqual([]);
  });
});

describe("The confirmation", () => {
  it("opens with Backspace on the row under the pointer, quoting the message, Cancel first", async () => {
    renderDeletes();
    const list = await mainList();
    const user = userEvent.setup();
    await user.hover(rowOf(list, "onboarding"));
    await user.keyboard("{Backspace}");
    const dialog = await screen.findByRole("alertdialog");
    expect(within(dialog).getByRole("heading", { name: "Delete this message?" })).toBeTruthy();
    expect(dialog.textContent).toContain("It is removed for everyone and cannot be brought back.");
    expect(dialog.textContent).not.toContain("is not told");
    // The message as the row shows it: author, time and text.
    expect(within(dialog).getByText("Ada Lovelace")).toBeTruthy();
    expect(within(dialog).getByText("11:02")).toBeTruthy();
    expect(within(dialog).getByText("The onboarding plan is in the shared folder")).toBeTruthy();
    expect(document.activeElement).toBe(within(dialog).getByRole("button", { name: "Cancel" }));
    expect(within(dialog).getByRole("button", { name: "Delete" })).toBeTruthy();
  });

  it("opens with Delete too, never for someone else's message the person may not delete", async () => {
    renderDeletes({ messages: messagesView({ moderates: false }) });
    const list = await mainList();
    const user = userEvent.setup();
    await user.hover(rowOf(list, "Shall we ship it?"));
    await user.keyboard("{Backspace}");
    await user.keyboard("{Delete}");
    expect(screen.queryByRole("alertdialog")).toBeNull();
    await user.hover(rowOf(list, "onboarding"));
    await user.keyboard("{Delete}");
    expect(await screen.findByRole("alertdialog")).toBeTruthy();
  });

  it("never opens while typing in a text box", async () => {
    renderDeletes();
    const list = await mainList();
    const user = userEvent.setup();
    await user.click(mainBox());
    await user.type(mainBox(), "ab");
    await user.hover(rowOf(list, "onboarding"));
    await user.keyboard("{Backspace}");
    expect(mainBox().value).toBe("a");
    expect(screen.queryByRole("alertdialog")).toBeNull();
  });

  it("names the author, and says they are not told, for an owner or admin's delete", async () => {
    renderDeletes();
    const list = await mainList();
    const user = userEvent.setup();
    const dialog = await deleteFromMenu(user, rowOf(list, "Staging"));
    expect(
      within(dialog).getByRole("heading", { name: "Delete Grace Hopper's message?" }),
    ).toBeTruthy();
    expect(dialog.textContent).toContain(
      "It is removed for everyone and cannot be brought back. Grace Hopper is not told.",
    );
    expect(within(dialog).getByText("Staging password is in my last DM")).toBeTruthy();
  });

  it("closes with Cancel, deleting nothing, and the focus goes back to the row's More", async () => {
    const zeke = renderDeletes();
    const list = await mainList();
    const user = userEvent.setup();
    const dialog = await deleteFromMenu(user, rowOf(list, "onboarding"));
    await user.click(within(dialog).getByRole("button", { name: "Cancel" }));
    await waitFor(() => expect(screen.queryByRole("alertdialog")).toBeNull());
    expect(callsNamed(zeke, "deleteMessage")).toEqual([]);
    await waitFor(() => expect(document.activeElement?.getAttribute("aria-label")).toBe("More"));
    expect(rowOf(list, "onboarding").contains(document.activeElement)).toBe(true);
  });

  it("closes with Escape too, deleting nothing, the focus back on the row's More, never the page", async () => {
    const zeke = renderDeletes();
    const list = await mainList();
    const user = userEvent.setup();
    const dialog = await deleteFromMenu(user, rowOf(list, "onboarding"));
    await waitFor(() => expect(dialog.contains(document.activeElement)).toBe(true));
    await user.keyboard("{Escape}");
    await waitFor(() => expect(screen.queryByRole("alertdialog")).toBeNull());
    expect(callsNamed(zeke, "deleteMessage")).toEqual([]);
    await waitFor(() => expect(document.activeElement?.getAttribute("aria-label")).toBe("More"));
    expect(rowOf(list, "onboarding").contains(document.activeElement)).toBe(true);
  });

  it("deletes once with Delete and closes when the main process answers", async () => {
    const zeke = renderDeletes({
      answerMessages: { deleteMessage: messagesView({ deletes: [deleting(mine.id)] }) },
    });
    const list = await mainList();
    const user = userEvent.setup();
    const dialog = await deleteFromMenu(user, rowOf(list, "onboarding"));
    await user.click(within(dialog).getByRole("button", { name: "Delete" }));
    await waitFor(() => expect(screen.queryByRole("alertdialog")).toBeNull());
    expect(callsNamed(zeke, "deleteMessage")).toEqual([[...at, mine.id]]);
    // The row says so meanwhile.
    expect(rowOf(list, "onboarding").textContent).toContain("Deleting…");
    // The row is on its way out: the focus goes to the message box.
    await waitFor(() => expect(document.activeElement).toBe(mainBox()));
  });

  it("closes when the delete failed at once, the row saying why with Try again", async () => {
    renderDeletes({
      answerMessages: {
        deleteMessage: messagesView({ deletes: [deleting(mine.id, "offline")] }),
      },
    });
    const list = await mainList();
    const user = userEvent.setup();
    const dialog = await deleteFromMenu(user, rowOf(list, "onboarding"));
    await user.click(within(dialog).getByRole("button", { name: "Delete" }));
    await waitFor(() => expect(screen.queryByRole("alertdialog")).toBeNull());
    const row = rowOf(list, "onboarding");
    expect(row.textContent).toContain("Not deleted. You are offline.");
    expect(within(row).getByRole("button", { name: "Try again" })).toBeTruthy();
    // The row stays: its More has the focus.
    await waitFor(() => expect(document.activeElement?.getAttribute("aria-label")).toBe("More"));
    expect(row.contains(document.activeElement)).toBe(true);
  });

  it("confirms with Enter on Delete", async () => {
    const zeke = renderDeletes();
    const list = await mainList();
    const user = userEvent.setup();
    const dialog = await deleteFromMenu(user, rowOf(list, "onboarding"));
    within(dialog).getByRole("button", { name: "Delete" }).focus();
    await user.keyboard("{Enter}");
    await waitFor(() => expect(screen.queryByRole("alertdialog")).toBeNull());
    expect(callsNamed(zeke, "deleteMessage")).toEqual([[...at, mine.id]]);
  });
});

describe("A delete not done yet", () => {
  it("dims the row, says Deleting…, and offers nothing on it", async () => {
    renderDeletes({ messages: messagesView({ deletes: [deleting(mine.id)] }) });
    const list = await mainList();
    const row = rowOf(list, "onboarding");
    expect(row.getAttribute("aria-busy")).toBe("true");
    expect(row.querySelector(".opacity-60")).not.toBeNull();
    expect(within(row).getByText("Deleting…").closest(".select-none")?.textContent).toBe(
      " Deleting…",
    );
    const user = userEvent.setup();
    await user.hover(row);
    expect(within(row).queryByRole("toolbar")).toBeNull();
    expect(within(row).queryByRole("button", { name: "Message actions" })).toBeNull();
    await user.keyboard("e");
    await user.keyboard("{Backspace}");
    expect(within(row).queryByRole("textbox")).toBeNull();
    expect(screen.queryByRole("alertdialog")).toBeNull();
    // Nor the Up arrow: it goes past it.
    await user.click(mainBox());
    await user.keyboard("{ArrowUp}");
    expect(screen.queryByRole("textbox", { name: "Edit message" })).toBeNull();
  });

  it("says why it failed, with Try again and Cancel", async () => {
    const zeke = renderDeletes({
      messages: messagesView({ deletes: [deleting(mine.id, "offline")] }),
    });
    const list = await mainList();
    const row = rowOf(list, "onboarding");
    expect(row.getAttribute("aria-busy")).toBeNull();
    expect(row.textContent).toContain("Not deleted. You are offline.");
    const user = userEvent.setup();
    await user.click(within(row).getByRole("button", { name: "Try again" }));
    expect(callsNamed(zeke, "retryMessageDelete")).toEqual([[...at, mine.id]]);
    await user.click(within(row).getByRole("button", { name: "Cancel" }));
    expect(callsNamed(zeke, "cancelMessageDelete")).toEqual([[...at, mine.id]]);
  });

  it("offers no Edit while it failed, by E, the Up arrow or the menu, until Cancel", async () => {
    const zeke = renderDeletes({
      messages: messagesView({ deletes: [deleting(mine.id, "offline")] }),
    });
    const list = await mainList();
    const user = userEvent.setup();
    const menu = await openMore(user, rowOf(list, "onboarding"));
    expect(within(menu).getAllByRole("menuitem").map(wordsOf)).toEqual([
      "Copy link",
      "Copy text",
      "Save for laterS",
      "Remind me about this",
      "Pin to #generalP",
      "Delete message…Backspace",
    ]);
    await user.keyboard("{Escape}");
    await waitFor(() => expect(screen.queryByRole("menu")).toBeNull());
    await user.hover(rowOf(list, "onboarding"));
    await user.keyboard("e");
    expect(screen.queryByRole("textbox", { name: "Edit message" })).toBeNull();
    await user.click(mainBox());
    await user.keyboard("{ArrowUp}");
    expect(screen.queryByRole("textbox", { name: "Edit message" })).toBeNull();
    // Cancelled, the message offers Edit again.
    zeke.pushMessages(messagesView());
    await user.keyboard("{ArrowUp}");
    expect(await screen.findByRole("textbox", { name: "Edit message" })).toBeTruthy();
  });

  it("says each reason in its own words", async () => {
    renderDeletes({ messages: messagesView({ deletes: [deleting(mine.id, "not-allowed")] }) });
    expect(rowOf(await mainList(), "onboarding").textContent).toContain(
      "Not deleted. You can no longer delete this message.",
    );
  });
});

describe("A deleted message that keeps its replies", () => {
  it("says so in its place, with no name, keeping the line that opens its thread", async () => {
    const zeke = renderDeletes({
      messages: messagesView({ messages: [fromGrace, tombstone, mine] }),
    });
    const list = await mainList();
    const row = rowOf(list, "This message was deleted.");
    expect(row.textContent).not.toContain("Deleted account");
    expect(within(row).queryByRole("time")).toBeNull();
    const user = userEvent.setup();
    await user.click(within(row).getByRole("button", { name: /2 replies/ }));
    expect(callsNamed(zeke, "openThread")).toEqual([[...at, tombstone.id]]);
    // Nothing else: no bar, no key.
    await user.hover(row);
    expect(within(row).queryByRole("toolbar")).toBeNull();
    expect(within(row).queryByRole("button", { name: "Message actions" })).toBeNull();
    await user.keyboard("{Backspace}");
    await user.keyboard("e");
    expect(screen.queryByRole("alertdialog")).toBeNull();
    expect(screen.queryByRole("textbox", { name: "Edit message" })).toBeNull();
    // The message after it starts a group of its own, its author named.
    expect(rowOf(list, "onboarding").textContent).toContain("Ada Lovelace");
  });

  it("shows the same in the thread panel, whose replies and text box still work", async () => {
    const reply = message(11, "Fixed it", {
      reply: {
        parentMessageId: tombstone.id,
        parentSequence: tombstone.sequence,
        parentExcerpt: "",
        parentExcerptCut: false,
        alsoInChannel: false,
      },
    });
    renderDeletes({
      messages: messagesView({
        messages: [fromGrace, tombstone],
        thread: {
          parentMessageId: tombstone.id,
          parent: tombstone,
          replies: [reply],
          status: "loaded",
          hasOlder: false,
          olderStatus: "idle",
          unsent: [],
          newAfterSequence: null,
          following: false,
        },
      }),
    });
    const shown = await panel();
    const items = within(shown).getAllByRole("listitem");
    expect(items[0]?.textContent).toBe("This message was deleted.");
    expect(within(shown).getByText("Fixed it")).toBeTruthy();
    expect(within(shown).getByRole("textbox", { name: "Reply in thread" })).toBeTruthy();
  });
});

describe("A thread whose parent is deleted with no reply left", () => {
  it("says so in the panel, with Close thread", async () => {
    const zeke = renderDeletes({
      messages: messagesView({
        thread: {
          parentMessageId: "m-9",
          parent: null,
          replies: [],
          status: "deleted",
          hasOlder: false,
          olderStatus: "idle",
          unsent: [],
          newAfterSequence: null,
          following: false,
        },
      }),
    });
    const shown = await panel();
    expect(shown.textContent).toContain("This message was deleted.");
    expect(shown.textContent).not.toContain("Loading the thread");
    expect(within(shown).queryByRole("textbox")).toBeNull();
    const user = userEvent.setup();
    // The header's X and the line's own button are both Close thread.
    const closes = within(shown).getAllByRole("button", { name: "Close thread" });
    expect(closes).toHaveLength(2);
    await user.click(closes[1]!);
    await waitFor(() => expect(callsNamed(zeke, "closeThread")).toHaveLength(1));
  });
});

/** The open thread of Grace's message, loaded with no reply, or deleted. */
const threadOfGrace = (status: "loaded" | "deleted") => ({
  parentMessageId: fromGrace.id,
  parent: status === "loaded" ? fromGrace : null,
  replies: [],
  status,
  hasOlder: false,
  olderStatus: "idle" as const,
  unsent: [],
  newAfterSequence: null,
  following: false,
});

describe("The focus after a delete with no text box", () => {
  it("goes to the list of a channel the person only reads", async () => {
    const lounge: ChannelEncoded = {
      ...general,
      id: "c-lounge",
      name: "lounge",
      isGeneral: false,
      isInChannel: false,
    };
    const zeke = renderDeletes({
      channels: {
        ...channels,
        workspace: {
          ...channels.workspace!,
          selectedChannelId: lounge.id,
          viewedChannel: lounge,
        },
      },
      messages: {
        ...messagesView({ messages: [fromGrace, moderated] }),
        channel: {
          ...messagesView({ messages: [fromGrace, moderated] }).channel!,
          channelId: lounge.id,
        },
      },
    });
    const list = await screen.findByRole("region", { name: "Messages in #lounge" });
    expect(screen.queryByRole("textbox")).toBeNull();
    const user = userEvent.setup();
    const dialog = await deleteFromMenu(user, rowOf(list, "Staging"));
    await user.click(within(dialog).getByRole("button", { name: "Delete" }));
    await waitFor(() => expect(screen.queryByRole("alertdialog")).toBeNull());
    expect(callsNamed(zeke, "deleteMessage")).toEqual([
      [adaAccount.id, engineId, lounge.id, moderated.id],
    ]);
    await waitFor(() => expect(document.activeElement).toBe(list));
  });

  it("goes to Close thread when deleting a thread's parent with no reply turns the panel deleted", async () => {
    const zeke = renderDeletes({ messages: messagesView({ thread: threadOfGrace("loaded") }) });
    const shown = await panel();
    const user = userEvent.setup();
    const dialog = await deleteFromMenu(user, rowOf(shown, "Shall we ship it?"));
    await user.click(within(dialog).getByRole("button", { name: "Delete" }));
    await waitFor(() => expect(screen.queryByRole("alertdialog")).toBeNull());
    const box = within(shown).getByRole("textbox", { name: "Reply in thread" });
    await waitFor(() => expect(document.activeElement).toBe(box));
    // The server answers: the parent is gone, and the panel says so.
    zeke.pushMessages(
      messagesView({ messages: [mine, moderated], thread: threadOfGrace("deleted") }),
    );
    await waitFor(() => expect(shown.textContent).toContain("This message was deleted."));
    const closes = within(shown).getAllByRole("button", { name: "Close thread" });
    await waitFor(() => expect(document.activeElement).toBe(closes[1]));
  });
});

describe("Saving an edit empty", () => {
  it("asks to delete, Cancel back to the box with the focus, Delete deletes and closes it", async () => {
    const zeke = renderDeletes();
    const list = await mainList();
    const user = userEvent.setup();
    await user.hover(rowOf(list, "onboarding"));
    await user.keyboard("e");
    const row = rowOf(list, "onboarding");
    const box = within(row).getByRole<HTMLTextAreaElement>("textbox", { name: "Edit message" });
    expect(row.textContent).toContain(
      "Esc to cancel · Enter to save · Saving it empty asks to delete it",
    );
    await user.clear(box);
    const save = within(row).getByRole("button", { name: "Save" });
    expect(save.hasAttribute("disabled")).toBe(false);
    await user.keyboard("{Enter}");
    let dialog = await screen.findByRole("alertdialog");
    expect(within(dialog).getByRole("heading", { name: "Delete this message?" })).toBeTruthy();
    await user.click(within(dialog).getByRole("button", { name: "Cancel" }));
    await waitFor(() => expect(screen.queryByRole("alertdialog")).toBeNull());
    // The box stayed open behind it, empty, and has the focus back.
    await waitFor(() => expect(document.activeElement).toBe(box));
    expect(box.value).toBe("");
    expect(callsNamed(zeke, "editMessage")).toEqual([]);
    // Save, this time, and Delete.
    await user.click(save);
    dialog = await screen.findByRole("alertdialog");
    await user.click(within(dialog).getByRole("button", { name: "Delete" }));
    await waitFor(() => expect(screen.queryByRole("alertdialog")).toBeNull());
    expect(callsNamed(zeke, "deleteMessage")).toEqual([[...at, mine.id]]);
    expect(callsNamed(zeke, "editMessage")).toEqual([]);
    await waitFor(() => expect(screen.queryByRole("textbox", { name: "Edit message" })).toBeNull());
    // The focus goes to the message box, never to another row.
    await waitFor(() => expect(document.activeElement).toBe(mainBox()));
  });

  it("saves the empty text of a message with files, which keeps them, with no delete asked", async () => {
    const withFile = {
      ...mine,
      files: [
        {
          id: "file-1",
          name: "plan.pdf",
          size: 2_400_077,
          kind: null,
          width: null,
          height: null,
          hasPreview: false,
        },
      ],
    };
    const zeke = renderDeletes({
      messages: messagesView({ messages: [fromGrace, withFile, moderated] }),
    });
    const list = await mainList();
    const user = userEvent.setup();
    await user.hover(rowOf(list, "onboarding"));
    await user.keyboard("e");
    const row = rowOf(list, "onboarding");
    const box = within(row).getByRole<HTMLTextAreaElement>("textbox", { name: "Edit message" });
    expect(row.textContent).toContain("Esc to cancel · Enter to save");
    expect(row.textContent).not.toContain("Saving it empty asks to delete it");
    await user.clear(box);
    await user.keyboard("{Enter}");
    await waitFor(() => expect(callsNamed(zeke, "editMessage")).toEqual([[...at, mine.id, ""]]));
    expect(screen.queryByRole("alertdialog")).toBeNull();
    expect(callsNamed(zeke, "deleteMessage")).toEqual([]);
  });

  it("saves the empty text of a copy whose files were not carried over", async () => {
    const copy = { ...mine, filesNotCopied: 2 };
    const zeke = renderDeletes({
      messages: messagesView({ messages: [fromGrace, copy, moderated] }),
    });
    const list = await mainList();
    const user = userEvent.setup();
    await user.hover(rowOf(list, "onboarding"));
    await user.keyboard("e");
    const row = rowOf(list, "onboarding");
    const box = within(row).getByRole<HTMLTextAreaElement>("textbox", { name: "Edit message" });
    expect(row.textContent).not.toContain("Saving it empty asks to delete it");
    await user.clear(box);
    await user.keyboard("{Enter}");
    await waitFor(() => expect(callsNamed(zeke, "editMessage")).toEqual([[...at, mine.id, ""]]));
    expect(screen.queryByRole("alertdialog")).toBeNull();
  });

  it("leaves the thread panel open on Escape in its confirmation", async () => {
    const reply = message(
      11,
      "My reply",
      {
        reply: {
          parentMessageId: fromGrace.id,
          parentSequence: fromGrace.sequence,
          parentExcerpt: fromGrace.text,
          parentExcerptCut: false,
          alsoInChannel: false,
        },
      },
      ada,
    );
    const zeke = renderDeletes({
      messages: messagesView({
        messages: [{ ...fromGrace, thread }, mine],
        thread: {
          parentMessageId: fromGrace.id,
          parent: { ...fromGrace, thread },
          replies: [reply],
          status: "loaded",
          hasOlder: false,
          olderStatus: "idle",
          unsent: [],
          newAfterSequence: null,
          following: false,
        },
      }),
    });
    const shown = await panel();
    const user = userEvent.setup();
    await deleteFromMenu(user, rowOf(shown, "My reply"));
    await user.keyboard("{Escape}");
    await waitFor(() => expect(screen.queryByRole("alertdialog")).toBeNull());
    expect(screen.getByRole("complementary", { name: "Thread" })).toBeTruthy();
    expect(callsNamed(zeke, "closeThread")).toEqual([]);
    // Deleted, the reply's focus goes to the panel's reply box.
    const dialog = await deleteFromMenu(user, rowOf(shown, "My reply"));
    await user.click(within(dialog).getByRole("button", { name: "Delete" }));
    await waitFor(() => expect(screen.queryByRole("alertdialog")).toBeNull());
    await waitFor(() =>
      expect(document.activeElement).toBe(
        within(shown).getByRole("textbox", { name: "Reply in thread" }),
      ),
    );
  });
});

describe("Changes from elsewhere while the confirmation is open", () => {
  it("closes it when the message is deleted elsewhere, the focus back on the page", async () => {
    const zeke = renderDeletes();
    const list = await mainList();
    const user = userEvent.setup();
    await deleteFromMenu(user, rowOf(list, "Staging"));
    // Grace deleted it herself meanwhile.
    act(() =>
      zeke.pushMessages(messagesView({ messages: [fromGrace, mine], droppedIds: [moderated.id] })),
    );
    await waitFor(() => expect(screen.queryByRole("alertdialog")).toBeNull());
    expect(callsNamed(zeke, "deleteMessage")).toEqual([]);
    await waitFor(() => expect(document.activeElement).toBe(mainBox()));
  });

  it("stays closed when its message, no longer the person's to delete, becomes theirs again", async () => {
    const zeke = renderDeletes();
    const list = await mainList();
    const user = userEvent.setup();
    await deleteFromMenu(user, rowOf(list, "Staging"));
    // Ada is no longer an admin: Grace's message is not hers to delete.
    act(() => zeke.pushMessages(messagesView({ moderates: false })));
    await waitFor(() => expect(screen.queryByRole("alertdialog")).toBeNull());
    // An admin again: nothing opens by itself.
    act(() => zeke.pushMessages(messagesView({ moderates: true })));
    await act(async () => {
      await Promise.resolve();
    });
    expect(screen.queryByRole("alertdialog")).toBeNull();
    // Nor when it was deleted and a view shows its row again.
    await deleteFromMenu(user, rowOf(list, "Staging"));
    act(() =>
      zeke.pushMessages(messagesView({ messages: [fromGrace, mine], droppedIds: [moderated.id] })),
    );
    await waitFor(() => expect(screen.queryByRole("alertdialog")).toBeNull());
    act(() => zeke.pushMessages(messagesView()));
    await act(async () => {
      await Promise.resolve();
    });
    expect(screen.queryByRole("alertdialog")).toBeNull();
    expect(callsNamed(zeke, "deleteMessage")).toEqual([]);
  });

  it("only hides while its row is missing for a moment, not deleted, and comes back with it", async () => {
    const zeke = renderDeletes();
    const list = await mainList();
    const user = userEvent.setup();
    await deleteFromMenu(user, rowOf(list, "Staging"));
    // A fresh page replaced the run: the row is not in it for a moment.
    act(() => zeke.pushMessages(messagesView({ messages: [fromGrace, mine] })));
    await waitFor(() => expect(screen.queryByRole("alertdialog")).toBeNull());
    act(() => zeke.pushMessages(messagesView()));
    const dialog = await screen.findByRole("alertdialog");
    expect(dialog.textContent).toContain("Staging password");
    // Closed by the person, it never comes back by itself.
    await user.click(within(dialog).getByRole("button", { name: "Cancel" }));
    await waitFor(() => expect(screen.queryByRole("alertdialog")).toBeNull());
    act(() => zeke.pushMessages(messagesView({ messages: [fromGrace, mine] })));
    act(() => zeke.pushMessages(messagesView()));
    await act(async () => {
      await Promise.resolve();
    });
    expect(screen.queryByRole("alertdialog")).toBeNull();
    expect(callsNamed(zeke, "deleteMessage")).toEqual([]);
  });

  it("shows the text as edited elsewhere, so nobody confirms text they have not seen", async () => {
    const zeke = renderDeletes();
    const list = await mainList();
    const user = userEvent.setup();
    const dialog = await deleteFromMenu(user, rowOf(list, "Staging"));
    const edited = { ...moderated, text: "Something else entirely", editedAt: now.toISOString() };
    act(() => zeke.pushMessages(messagesView({ messages: [fromGrace, mine, edited] })));
    await waitFor(() => expect(dialog.textContent).toContain("Something else entirely"));
    expect(dialog.textContent).not.toContain("Staging password");
  });

  it("says so, staying open, when the main process does not take the delete", async () => {
    const zeke = renderDeletes({
      // An answer with no delete of it, the message still there.
      answerMessages: { deleteMessage: messagesView() },
    });
    const list = await mainList();
    const user = userEvent.setup();
    const dialog = await deleteFromMenu(user, rowOf(list, "Staging"));
    await user.click(within(dialog).getByRole("button", { name: "Delete" }));
    expect(await within(dialog).findByRole("alert")).toBeTruthy();
    expect(dialog.textContent).toContain("Zeke could not delete it. Try again.");
    expect(screen.getByRole("alertdialog")).toBe(dialog);
    expect(callsNamed(zeke, "deleteMessage")).toEqual([[...at, moderated.id]]);
  });

  it("shows a link in the quote as plain text, which nothing can focus", async () => {
    renderDeletes({
      messages: messagesView({
        messages: [fromGrace, { ...mine, text: "See [the plan](https://example.com/plan)" }],
      }),
    });
    const list = await mainList();
    const user = userEvent.setup();
    const dialog = await deleteFromMenu(user, rowOf(list, "See the plan"));
    expect(dialog.textContent).toContain("See the plan");
    expect(within(dialog).queryByRole("link")).toBeNull();
    expect(dialog.querySelector("a")).toBeNull();
  });
});

describe("An edit box and deleting", () => {
  it("takes no delete shortcut on the row being edited, even from a button inside the box", async () => {
    renderDeletes();
    const list = await mainList();
    const user = userEvent.setup();
    await user.hover(rowOf(list, "onboarding"));
    await user.keyboard("e");
    const row = rowOf(list, "onboarding");
    within(row).getByRole("button", { name: "Save" }).focus();
    await user.keyboard("{Backspace}");
    await user.keyboard("{Delete}");
    expect(screen.queryByRole("alertdialog")).toBeNull();
  });

  it("closes when its message is deleted elsewhere", async () => {
    const zeke = renderDeletes();
    const list = await mainList();
    const user = userEvent.setup();
    await user.hover(rowOf(list, "onboarding"));
    await user.keyboard("e");
    expect(within(list).getByRole("textbox", { name: "Edit message" })).toBeTruthy();
    // Deleted on Ada's other computer.
    act(() =>
      zeke.pushMessages(messagesView({ messages: [fromGrace, moderated], droppedIds: [mine.id] })),
    );
    await waitFor(() => expect(screen.queryByRole("textbox", { name: "Edit message" })).toBeNull());
    // Its row is gone: the focus goes to the message box, never the page,
    // so a Backspace meant for the text asks to delete nothing.
    await waitFor(() => expect(document.activeElement).toBe(mainBox()));
    await user.hover(rowOf(list, "Staging"));
    await user.keyboard("{Backspace}");
    expect(screen.queryByRole("alertdialog")).toBeNull();
  });

  it("closes when a delete of its message is under way", async () => {
    const zeke = renderDeletes();
    const list = await mainList();
    const user = userEvent.setup();
    await user.hover(rowOf(list, "onboarding"));
    await user.keyboard("e");
    expect(within(list).getByRole("textbox", { name: "Edit message" })).toBeTruthy();
    act(() => zeke.pushMessages(messagesView({ deletes: [deleting(mine.id)] })));
    await waitFor(() => expect(screen.queryByRole("textbox", { name: "Edit message" })).toBeNull());
  });
});

describe("Backspace and Delete", () => {
  it("do nothing while the focus is on a button outside the list, wherever the pointer rests", async () => {
    renderDeletes();
    const list = await mainList();
    const user = userEvent.setup();
    await user.hover(rowOf(list, "onboarding"));
    const sidebar = screen.getByRole("complementary", { name: "Workspace" });
    within(sidebar).getByRole("button", { name: "New message" }).focus();
    await user.keyboard("{Backspace}");
    await user.keyboard("{Delete}");
    expect(screen.queryByRole("alertdialog")).toBeNull();
    // With the focus nowhere, the row under the pointer is the one.
    const focused = document.activeElement;
    if (focused instanceof HTMLElement) focused.blur();
    await user.keyboard("{Delete}");
    expect(await screen.findByRole("alertdialog")).toBeTruthy();
  });
});

type EditEncoded = ChannelMessages["edits"][number];
const failedEdit: EditEncoded = {
  messageId: mine.id,
  text: "The plan, edited",
  status: "failed",
  problem: "offline",
};

describe("The focus after Try again and Cancel on a line that says why", () => {
  it("announces a failed delete, and goes to the message box after Try again (the row is on its way out)", async () => {
    const zeke = renderDeletes({
      messages: messagesView({ deletes: [deleting(mine.id)] }),
      answerMessages: { retryMessageDelete: messagesView({ deletes: [deleting(mine.id)] }) },
    });
    const list = await mainList();
    const row = rowOf(list, "onboarding");
    // It fails while the list is shown: announced.
    act(() => zeke.pushMessages(messagesView({ deletes: [deleting(mine.id, "offline")] })));
    expect(within(row).getByRole("alert").textContent).toBe("Not deleted. You are offline.");
    const user = userEvent.setup();
    await user.click(within(row).getByRole("button", { name: "Try again" }));
    await waitFor(() =>
      expect(within(row).queryByRole("button", { name: "Try again" })).toBeNull(),
    );
    await waitFor(() => expect(document.activeElement).toBe(mainBox()));
  });

  it("does not announce the lines already there when the channel opens, but one that comes after", async () => {
    const zeke = renderDeletes({
      messages: messagesView({
        edits: [failedEdit],
        deletes: [deleting(moderated.id, "offline")],
      }),
    });
    const list = await mainList();
    // Both lines are there to read with their rows, and announce nothing.
    expect(rowOf(list, "edited").textContent).toContain("Not saved.");
    expect(rowOf(list, "Staging").textContent).toContain("Not deleted.");
    expect(within(list).queryByRole("alert")).toBeNull();
    // The failed delete is tried again and fails again: that one is announced.
    act(() => zeke.pushMessages(messagesView({ edits: [failedEdit] })));
    act(() =>
      zeke.pushMessages(
        messagesView({ edits: [failedEdit], deletes: [deleting(moderated.id, "offline")] }),
      ),
    );
    expect(within(rowOf(list, "Staging")).getByRole("alert").textContent).toContain("Not deleted.");
    expect(within(rowOf(list, "edited")).queryByRole("alert")).toBeNull();
  });

  it("goes to the row's More after Cancel on a failed delete", async () => {
    renderDeletes({
      messages: messagesView({ deletes: [deleting(mine.id, "offline")] }),
      answerMessages: { cancelMessageDelete: messagesView() },
    });
    const list = await mainList();
    const user = userEvent.setup();
    await user.click(within(rowOf(list, "onboarding")).getByRole("button", { name: "Cancel" }));
    await waitFor(() => expect(document.activeElement?.getAttribute("aria-label")).toBe("More"));
    expect(rowOf(list, "onboarding").contains(document.activeElement)).toBe(true);
  });

  it("announces a failed edit, and goes to the row's More after Try again or Cancel", async () => {
    const zeke = renderDeletes({
      messages: messagesView({ edits: [{ ...failedEdit, status: "saving", problem: null }] }),
    });
    const list = await mainList();
    const row = () => rowOf(list, "edited");
    // It fails while the list is shown: announced.
    act(() => zeke.pushMessages(messagesView({ edits: [failedEdit] })));
    expect(within(row()).getByRole("alert").textContent).toContain("Not saved.");
    const user = userEvent.setup();
    await user.click(within(row()).getByRole("button", { name: "Try again" }));
    act(() =>
      zeke.pushMessages(
        messagesView({ edits: [{ ...failedEdit, status: "saving", problem: null }] }),
      ),
    );
    await waitFor(() => expect(document.activeElement?.getAttribute("aria-label")).toBe("More"));
    expect(row().contains(document.activeElement)).toBe(true);
    act(() => zeke.pushMessages(messagesView({ edits: [failedEdit] })));
    await user.click(within(row()).getByRole("button", { name: "Cancel" }));
    act(() => zeke.pushMessages(messagesView()));
    await waitFor(() => expect(document.activeElement?.getAttribute("aria-label")).toBe("More"));
    expect(rowOf(list, "onboarding").contains(document.activeElement)).toBe(true);
  });
});

describe("A thread's parent deleted elsewhere while the person types a reply", () => {
  it("never moves the focus onto Close thread, and keeps what was typed to copy", async () => {
    const zeke = renderDeletes({ messages: messagesView({ thread: threadOfGrace("loaded") }) });
    const shown = await panel();
    const user = userEvent.setup();
    const box = within(shown).getByRole("textbox", { name: "Reply in thread" });
    await user.click(box);
    await user.type(box, "I was about to say");
    act(() =>
      zeke.pushMessages(
        messagesView({ messages: [mine, moderated], thread: threadOfGrace("deleted") }),
      ),
    );
    await waitFor(() => expect(shown.textContent).toContain("This message was deleted."));
    const kept = within(shown).getByRole("region", { name: "Your unsent draft was kept" });
    expect(within(kept).getByText("I was about to say")).toBeTruthy();
    await waitFor(() => expect(document.activeElement).toBe(shown));
    expect(document.activeElement).not.toBe(
      within(kept).getByRole("button", { name: "Copy draft" }),
    );
    // A Space or Enter now presses nothing.
    await user.keyboard(" ");
    await user.keyboard("{Enter}");
    expect(callsNamed(zeke, "closeThread")).toEqual([]);
  });
});
