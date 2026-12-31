// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { userEvent } from "@testing-library/user-event";
import { button as buttonPrimitive } from "@ui-sdk/core/button";
import { mount } from "@ui-sdk/core/testing";
import type {
  ChannelsViewEncoded,
  LiveViewEncoded,
  MessagesViewEncoded,
  WorkspacesViewEncoded,
} from "@zeke/shared";
import { StrictMode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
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

/*
 * Editing a message in the window: "Edit message" in More, the E key, the
 * Up arrow in an empty text box, the edit box in the message's place (its
 * text, its keys, Save and Cancel), what an edit not saved yet shows,
 * Edit turned off without a connection, and "(edited)". The fake main
 * process records the calls; a test pushes the view the real one would.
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

/** Types in the focused element as a person would (see `mentions.test.tsx`). */
const like = {
  type: async (box: HTMLElement, text: string) => {
    const typer = mount(buttonPrimitive, {}, "<root></root>");
    box.focus();
    await act(() => typer.type(text));
    typer.unmount();
  },
  keys: async (box: HTMLElement, ...names: Array<string>) => {
    const typer = mount(buttonPrimitive, {}, "<root></root>");
    box.focus();
    await act(() => typer.keys(...names));
    typer.unmount();
  },
};

const engineId = "w-engine";
const ada = { userId: adaAccount.id, name: "Ada Lovelace" };
const grace = { userId: "u-grace", name: "Grace Hopper" };

type WorkspaceChannels = NonNullable<ChannelsViewEncoded["workspace"]>;
type ChannelEncoded = WorkspaceChannels["channels"][number];
type ChannelMessages = NonNullable<MessagesViewEncoded["channel"]>;
type MessageEncoded = ChannelMessages["messages"][number];
type EditEncoded = ChannelMessages["edits"][number];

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
const mine = message(
  2,
  "Ask <@u-grace> and <@u-gone> now",
  {
    mentions: { people: [grace], channel: false, here: false },
  },
  ada,
);
const lunch = message(3, "Lunch?");

type UnsentEncoded = ChannelMessages["unsent"][number];
/** One of the person's messages the server has not saved, in the main list or (`reply`) a thread. */
const unsent = (
  clientMessageId: string,
  status: UnsentEncoded["status"],
  reply: UnsentEncoded["reply"] = null,
): UnsentEncoded => ({
  clientMessageId,
  text: "On its way",
  status,
  problem: status === "not-sent" ? "Zeke could not send it." : null,
  canDelete: status === "not-sent",
  canTryAgain: status === "not-sent",
  authorName: ada.name,
  reply,
});

const messagesView = (extra: Partial<ChannelMessages> = {}): MessagesViewEncoded => ({
  ...emptyMessages,
  channel: {
    accountId: adaAccount.id,
    workspaceId: engineId,
    channelId: general.id,
    status: "loaded",
    messages: [fromGrace, mine, lunch],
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

function renderEdits(
  options: Partial<Parameters<typeof stubZeke>[0]> = {},
  { strict = false }: { strict?: boolean } = {},
) {
  const zeke = stubZeke({
    view: { ...emptyView, accounts: [adaAccount] },
    workspaces,
    channels,
    messages: messagesView(),
    ...options,
  });
  // The window runs under StrictMode in development, which runs every
  // effect's clean-up once before running it again.
  render(
    strict ? (
      <StrictMode>
        <App />
      </StrictMode>
    ) : (
      <App />
    ),
  );
  return zeke;
}

const at = [adaAccount.id, engineId, general.id];
const mainList = () => screen.findByRole("region", { name: "Messages in #general" });
const mainBox = () =>
  screen.getByRole<HTMLTextAreaElement>("textbox", { name: "Message #general" });
const editBox = (within_: HTMLElement = document.body) =>
  within(within_).getByRole<HTMLTextAreaElement>("textbox", { name: "Edit message" });
const queryEditBox = (within_: HTMLElement = document.body) =>
  within(within_).queryByRole("textbox", { name: "Edit message" });
const rowOf = (list: HTMLElement, text: string) =>
  within(list)
    .getAllByRole("listitem")
    .find((item) => item.textContent?.includes(text))!;
const callsNamed = (zeke: ReturnType<typeof stubZeke>, name: string) =>
  zeke.messageCalls.filter((call) => call.name === name).map((call) => call.arguments);

/** Opens the More menu of `row` and returns the menu. */
async function openMore(user: ReturnType<typeof userEvent.setup>, row: HTMLElement) {
  // The bar mounts on the row under the pointer.
  await user.hover(row);
  await user.click(
    within(within(row).getByRole("toolbar", { name: "Message actions" })).getByRole("button", {
      name: "More",
    }),
  );
  return screen.findByRole("menu");
}

/** Starts editing the message of `row` from its More menu. */
async function editFromMenu(user: ReturnType<typeof userEvent.setup>, row: HTMLElement) {
  const menu = await openMore(user, row);
  await user.click(within(menu).getByRole("menuitem", { name: /Edit message/ }));
  return waitFor(() => editBox(row));
}

/** What the row of the "Lunch" message reads now. */
const lunchRowText = async () => rowOf(await mainList(), "Lunch").textContent;

describe("Edit message in More", () => {
  it("is first in the menu of the person's own messages only, with its key", async () => {
    renderEdits();
    const list = await mainList();
    const user = userEvent.setup();
    const menu = await openMore(user, rowOf(list, "Ask"));
    const items = within(menu).getAllByRole("menuitem");
    expect(items.map((item) => item.textContent?.replace(/[\u2066-\u2069]/g, ""))).toEqual([
      "Edit messageE",
      "Copy link",
      "Copy text",
      "SaveS",
      "Remind me about this",
      "Pin to #generalP",
      "Delete message…Backspace",
    ]);
    expect(items[0]?.getAttribute("aria-keyshortcuts")).toBe("E");
    await user.keyboard("{Escape}");
    await waitFor(() => expect(screen.queryByRole("menu")).toBeNull());
    const other = await openMore(user, rowOf(list, "Shall we ship it?"));
    expect(
      within(other)
        .getAllByRole("menuitem")
        .map((item) => item.textContent),
    ).toEqual([
      "Copy link",
      "Copy text",
      "SaveS",
      "Remind me about this",
      "Pin to #generalP",
      "Mark unreadU",
    ]);
  });

  it("opens the box in the message's place, names for its tokens, focus at the end", async () => {
    renderEdits();
    const list = await mainList();
    const row = rowOf(list, "Ask");
    const user = userEvent.setup();
    const box = await editFromMenu(user, row);
    // A person no longer at hand keeps their token as written, so an
    // unchanged save gives it back.
    expect(box.value).toBe("Ask @Grace Hopper and <@u-gone> now");
    expect(document.activeElement).toBe(box);
    expect(box.selectionStart).toBe(box.value.length);
    // Grace's name is one chip, as in the message box; the token of
    // someone no longer at hand stays words.
    expect(
      [...row.querySelectorAll("[data-composer-chips] [data-chip]")].map(
        (chip) => chip.textContent,
      ),
    ).toEqual(["@Grace Hopper"]);
    expect(row.dataset["editing"]).toBe("true");
    // In place of the bar and the name line, with Cancel and Save, and the hint.
    expect(within(row).queryByRole("toolbar", { name: "Message actions" })).toBeNull();
    expect(within(row).queryByText("Ada Lovelace")).toBeNull();
    // Cancel and Save are 28 high (`h-7`), as the design has them.
    for (const name of ["Cancel", "Save"]) {
      expect(within(row).getByRole("button", { name }).className).toMatch(/(^| )h-7( |$)/);
    }
    expect(within(row).queryByRole("button", { name: "Send" })).toBeNull();
    expect(
      within(row).getByText("Esc to cancel · Enter to save · Saving it empty asks to delete it"),
    ).toBeTruthy();
    // The channel's text box stays as it was.
    expect(mainBox().value).toBe("");
  });

  it("opens a message's mentions as chips, and keeps them as the caret moves", async () => {
    const both = message(
      4,
      "<@" + ada.userId + "> wrap test <@u-grace>",
      { mentions: { people: [ada, grace], channel: false, here: false } },
      ada,
    );
    renderEdits(
      { messages: messagesView({ messages: [fromGrace, mine, lunch, both] }) },
      { strict: true },
    );
    const row = rowOf(await mainList(), "wrap test");
    const user = userEvent.setup();
    const box = await editFromMenu(user, row);
    expect(box.value).toBe("@Ada Lovelace wrap test @Grace Hopper");
    const chips = () =>
      [...row.querySelectorAll("[data-composer-chips] [data-chip]")].map(
        (chip) => chip.textContent,
      );
    expect(chips()).toEqual(["@Ada Lovelace", "@Grace Hopper"]);
    // Moving the caret renders the box again, with no typing: the chips stay.
    await like.keys(box, "ArrowLeft");
    await like.keys(box, "Home");
    expect(chips()).toEqual(["@Ada Lovelace", "@Grace Hopper"]);
  });

  it("is off without a connection, and says why", async () => {
    const zeke = renderEdits({ messages: messagesView({ editAvailability: "offline" }) });
    const list = await mainList();
    const user = userEvent.setup();
    const menu = await openMore(user, rowOf(list, "Ask"));
    const item = within(menu).getByRole("menuitem", {
      name: "Edit message",
      description: "You are offline",
    });
    expect(item.getAttribute("aria-disabled")).toBe("true");
    // The key's hint shows only while the item is on.
    expect(item.getAttribute("aria-keyshortcuts")).toBeNull();
    await user.click(item);
    expect(queryEditBox()).toBeNull();
    await user.keyboard("{Escape}");
    // Nor the Up arrow.
    fireEvent.keyDown(mainBox(), { key: "ArrowUp" });
    expect(queryEditBox()).toBeNull();
    expect(callsNamed(zeke, "editMessage")).toEqual([]);
  });

  it("is off while the live connection reconnects, and while the sign-in is checked", async () => {
    const zeke = renderEdits({ live: liveView("reconnecting") });
    const list = await mainList();
    const user = userEvent.setup();
    let menu = await openMore(user, rowOf(list, "Ask"));
    expect(
      within(menu).getByRole("menuitem", { name: "Edit message", description: "You are offline" }),
    ).toBeTruthy();
    await user.keyboard("{Escape}");
    await waitFor(() => expect(screen.queryByRole("menu")).toBeNull());
    act(() => {
      zeke.pushLive(liveView("connected"));
      zeke.pushMessages(messagesView({ editAvailability: "unconfirmed" }));
    });
    menu = await openMore(user, rowOf(list, "Ask"));
    expect(
      within(menu).getByRole("menuitem", {
        name: "Edit message",
        description: "Checking your sign-in",
      }),
    ).toBeTruthy();
  });
});

describe("Saving and cancelling", () => {
  it("saves nothing when the text is unchanged, and closes", async () => {
    const zeke = renderEdits();
    const row = rowOf(await mainList(), "Ask");
    const user = userEvent.setup();
    await editFromMenu(user, row);
    await user.keyboard("{Enter}");
    expect(queryEditBox()).toBeNull();
    expect(callsNamed(zeke, "editMessage")).toEqual([]);
  });

  it("saves exactly what the box shows, names as tokens, and closes at once", async () => {
    const zeke = renderEdits();
    const row = rowOf(await mainList(), "Ask");
    const user = userEvent.setup();
    const box = await editFromMenu(user, row);
    await user.type(box, "!", { skipClick: true });
    await user.keyboard("{Enter}");
    expect(callsNamed(zeke, "editMessage")).toEqual([
      [...at, mine.id, "Ask <@u-grace> and <@u-gone> now!"],
    ]);
    expect(queryEditBox()).toBeNull();
  });

  it("saves with Save, and cancels with Cancel and Escape", async () => {
    const zeke = renderEdits();
    const row = rowOf(await mainList(), "Ask");
    const user = userEvent.setup();
    let box = await editFromMenu(user, row);
    await user.type(box, " please", { skipClick: true });
    await user.keyboard("{Escape}");
    expect(queryEditBox()).toBeNull();
    box = await editFromMenu(user, rowOf(await mainList(), "Ask"));
    // Cancelled: the box opens on the saved text again.
    expect(box.value).toBe("Ask @Grace Hopper and <@u-gone> now");
    await user.type(box, "?", { skipClick: true });
    await user.click(
      within(rowOf(await mainList(), "Ask")).getByRole("button", { name: "Cancel" }),
    );
    expect(queryEditBox()).toBeNull();
    box = await editFromMenu(user, rowOf(await mainList(), "Ask"));
    await user.type(box, "?", { skipClick: true });
    await user.click(within(rowOf(await mainList(), "Ask")).getByRole("button", { name: "Save" }));
    expect(callsNamed(zeke, "editMessage")).toEqual([
      [...at, mine.id, "Ask <@u-grace> and <@u-gone> now?"],
    ]);
  });

  it("offers the mention picker in the box, and saves a picked person as their token", async () => {
    const member = (who: { userId: string; name: string }) => ({
      ...who,
      email: `${who.userId}@example.invalid`,
      image: null,
      role: "member" as const,
      isYou: who.userId === ada.userId,
      accessEndsAt: null,
      joinedAt: "2026-11-01T00:00:00.000Z",
      accessEnded: false,
    });
    const zeke = renderEdits({
      members: {
        ...emptyMembers,
        workspace: {
          accountId: adaAccount.id,
          workspaceId: engineId,
          status: "loaded",
          members: [member(ada), member(grace)],
          invites: null,
          createdInvite: null,
        },
      },
    });
    const user = userEvent.setup();
    const box = await editFromMenu(user, rowOf(await mainList(), "Ask"));
    await like.type(box, " with @Gra");
    const list = await screen.findByRole("listbox");
    expect(within(list).getAllByRole("option")).toHaveLength(1);
    await like.keys(box, "Enter");
    await waitFor(() =>
      expect(box.value).toBe("Ask @Grace Hopper and <@u-gone> now with @Grace Hopper "),
    );
    // The picker took that Enter: nothing saved yet.
    expect(callsNamed(zeke, "editMessage")).toEqual([]);
    await like.keys(box, "Enter");
    await waitFor(() =>
      expect(callsNamed(zeke, "editMessage")).toEqual([
        [...at, mine.id, "Ask <@u-grace> and <@u-gone> now with <@u-grace> "],
      ]),
    );
  });

  it("gives the focus back after Save to what had it before, else to the row's More", async () => {
    renderEdits();
    const user = userEvent.setup();
    await mainList();
    // Opened by Up arrow from the message box: back there.
    await user.click(mainBox());
    await user.keyboard("{ArrowUp}");
    await user.type(editBox(rowOf(await mainList(), "Ask")), "!", { skipClick: true });
    await user.keyboard("{Enter}");
    await waitFor(() => expect(document.activeElement).toBe(mainBox()));
    // Opened from More, whose menu is gone: the row's More, its bar brought back.
    const own = rowOf(await mainList(), "Ask");
    const box = await editFromMenu(user, own);
    await user.type(box, "?", { skipClick: true });
    await user.unhover(own);
    await user.keyboard("{Enter}");
    await waitFor(() =>
      expect(document.activeElement).toBe(within(own).getByRole("button", { name: "More" })),
    );
  });

  it("draws someone only in Slack as the neutral chip in the box, and saves their token back", async () => {
    const jonah = "0a1b2c3d-4e5f-4a6b-8c7d-9e0f1a2b3c4d";
    const fromSlack = message(
      4,
      `Ask <@${jonah}> and <@u-grace>`,
      {
        mentions: {
          people: [grace, { userId: jonah, name: "Jonah Park", slack: true }],
          channel: false,
          here: false,
        },
      },
      ada,
    );
    const zeke = renderEdits({ messages: messagesView({ messages: [fromGrace, fromSlack] }) });
    const user = userEvent.setup();
    const row = rowOf(await mainList(), "Ask");
    const box = await editFromMenu(user, row);
    expect(box.value).toBe("Ask @Jonah Park and @Grace Hopper");
    expect(
      [...row.querySelectorAll("[data-composer-chips] [data-chip]")].map((chip) => [
        chip.textContent,
        chip.getAttribute("data-chip"),
      ]),
    ).toEqual([
      ["@Jonah Park", "slack"],
      ["@Grace Hopper", "other"],
    ]);
    // The Slack mark stands over the `@`, which keeps its width, transparent.
    const marks = row.querySelectorAll("[data-composer-chips] [data-chip-slack-mark]");
    expect(marks).toHaveLength(1);
    expect(marks[0]?.textContent).toBe("@");
    expect(marks[0]?.querySelector("svg")).not.toBeNull();
    expect(marks[0]?.closest("[data-chip]")?.getAttribute("data-chip")).toBe("slack");
    await user.type(box, "!", { skipClick: true });
    await user.keyboard("{Enter}");
    expect(callsNamed(zeke, "editMessage")).toEqual([
      [...at, fromSlack.id, `Ask <@${jonah}> and <@u-grace>!`],
    ]);
  });

  it("keeps two people of the same name apart, saved unchanged or changed", async () => {
    const sam1 = { userId: "u-sam1", name: "Sam" };
    const sam2 = { userId: "u-sam2", name: "Sam" };
    const twoSams = message(
      4,
      "Hi <@u-sam2> and <@u-sam1>",
      { mentions: { people: [sam1, sam2], channel: false, here: false } },
      ada,
    );
    const zeke = renderEdits({ messages: messagesView({ messages: [fromGrace, twoSams] }) });
    const user = userEvent.setup();
    let box = await editFromMenu(user, rowOf(await mainList(), "Hi"));
    expect(box.value).toBe("Hi @Sam and @Sam");
    await user.keyboard("{Enter}");
    expect(callsNamed(zeke, "editMessage")).toEqual([]);
    box = await editFromMenu(user, rowOf(await mainList(), "Hi"));
    await user.type(box, "!", { skipClick: true });
    await user.keyboard("{Enter}");
    expect(callsNamed(zeke, "editMessage")).toEqual([
      [...at, twoSams.id, "Hi <@u-sam2> and <@u-sam1>!"],
    ]);
  });

  it("keeps two people of the same name apart when the name is also written in code", async () => {
    const sam1 = { userId: "u-sam1", name: "Sam" };
    const sam2 = { userId: "u-sam2", name: "Sam" };
    const twoSams = message(
      4,
      "Hi `@Sam` <@u-sam1> <@u-sam2>",
      { mentions: { people: [sam1, sam2], channel: false, here: false } },
      ada,
    );
    const zeke = renderEdits({ messages: messagesView({ messages: [fromGrace, twoSams] }) });
    const user = userEvent.setup();
    const box = await editFromMenu(user, rowOf(await mainList(), "Hi"));
    expect(box.value).toBe("Hi `@Sam` @Sam @Sam");
    await user.type(box, "!", { skipClick: true });
    await user.keyboard("{Enter}");
    expect(callsNamed(zeke, "editMessage")).toEqual([
      [...at, twoSams.id, "Hi `@Sam` <@u-sam1> <@u-sam2>!"],
    ]);
  });

  it("cancels with Escape from anywhere in the box: Save, Cancel, the formatting row", async () => {
    const zeke = renderEdits();
    const user = userEvent.setup();
    for (const name of ["Save", "Cancel", "Bold", "Show formatting"]) {
      const row = rowOf(await mainList(), "Ask");
      const box = await editFromMenu(user, row);
      await user.type(box, "?", { skipClick: true });
      within(row).getByRole("button", { name }).focus();
      await user.keyboard("{Escape}");
      expect(queryEditBox()).toBeNull();
    }
    expect(callsNamed(zeke, "editMessage")).toEqual([]);
  });

  it("leaves Escape to a popover opened from the box, then cancels", async () => {
    // The emoji picker measures its rows; jsdom lays nothing out.
    vi.stubGlobal(
      "ResizeObserver",
      class {
        observe() {}
        unobserve() {}
        disconnect() {}
      },
    );
    renderEdits();
    const row = rowOf(await mainList(), "Ask");
    const user = userEvent.setup();
    const box = await editFromMenu(user, row);
    await user.click(within(row).getByRole("button", { name: "Add an emoji" }));
    const dialog = await screen.findByRole("dialog", { name: "Add an emoji" });
    await waitFor(() => expect(dialog.contains(document.activeElement)).toBe(true));
    await user.keyboard("{Escape}");
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(editBox(row)).toBe(box);
    await user.click(within(row).getByRole("button", { name: "Link" }));
    await screen.findByRole("dialog", { name: "Add a link" });
    await user.keyboard("{Escape}");
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(editBox(row)).toBe(box);
    box.focus();
    await user.keyboard("{Escape}");
    expect(queryEditBox()).toBeNull();
  });

  it("keeps Enter for a new line inside a code block, where Cmd+Enter saves", async () => {
    const code = message(4, "```\nlet x = 1", {}, ada);
    const zeke = renderEdits({ messages: messagesView({ messages: [fromGrace, code] }) });
    const row = rowOf(await mainList(), "let x");
    const user = userEvent.setup();
    const box = await editFromMenu(user, row);
    await user.keyboard("{Enter}");
    expect(box.value).toBe("```\nlet x = 1\n");
    expect(callsNamed(zeke, "editMessage")).toEqual([]);
    await user.keyboard("{Meta>}{Enter}{/Meta}");
    expect(callsNamed(zeke, "editMessage")).toEqual([[...at, code.id, "```\nlet x = 1\n"]]);
  });

  it("moves to a second message at once, keeping what was typed in the first", async () => {
    renderEdits({
      messages: messagesView({
        messages: [message(5, "First", {}, ada), message(6, "Second", {}, ada)],
      }),
    });
    const list = await mainList();
    const user = userEvent.setup();
    const first = await editFromMenu(user, rowOf(list, "First"));
    await user.type(first, " draft", { skipClick: true });
    await editFromMenu(user, rowOf(list, "Second"));
    expect(queryEditBox(rowOf(list, "First"))).toBeNull();
    await user.keyboard("{Escape}");
    const again = await editFromMenu(user, rowOf(list, "First"));
    expect(again.value).toBe("First draft");
  });

  it("opens a kept draft again with its mentions as chips", async () => {
    renderEdits(
      {
        messages: messagesView({
          messages: [
            message(
              5,
              "First <@u-grace>",
              { mentions: { people: [grace], channel: false, here: false } },
              ada,
            ),
            message(6, "Second", {}, ada),
          ],
        }),
      },
      { strict: true },
    );
    const list = await mainList();
    const user = userEvent.setup();
    const first = await editFromMenu(user, rowOf(list, "First"));
    await user.type(first, " draft", { skipClick: true });
    await editFromMenu(user, rowOf(list, "Second"));
    await user.keyboard("{Escape}");
    const row = rowOf(list, "First");
    const again = await editFromMenu(user, row);
    expect(again.value).toBe("First @Grace Hopper draft");
    await like.keys(again, "ArrowLeft");
    expect(
      [...row.querySelectorAll("[data-composer-chips] [data-chip]")].map(
        (chip) => chip.textContent,
      ),
    ).toEqual(["@Grace Hopper"]);
  });
});

/** The views with general at eight people, where `@channel` asks first, and `messages`. */
const crowded = (messages: ReadonlyArray<MessageEncoded>) => ({
  channels: {
    ...channels,
    workspace: { ...channels.workspace!, channels: [{ ...general, memberCount: 8 }] },
  },
  messages: messagesView({ messages: [fromGrace, ...messages] }),
});

describe("@channel or @here added by an edit", () => {
  it("asks first in the words of saving, and Save anyway saves", async () => {
    const plain = message(4, "Release at noon", {}, ada);
    const zeke = renderEdits(crowded([plain]));
    const row = rowOf(await mainList(), "Release");
    const user = userEvent.setup();
    const box = await editFromMenu(user, row);
    await user.type(box, " @channel", { skipClick: true });
    await user.keyboard("{Enter}");
    const dialog = await screen.findByRole("alertdialog");
    expect(dialog.textContent).toContain(
      "Saving @channel sends a notification to everyone in the channel, whatever their usual setting.",
    );
    expect(within(dialog).queryByRole("button", { name: "Send anyway" })).toBeNull();
    expect(callsNamed(zeke, "editMessage")).toEqual([]);
    await user.click(within(dialog).getByRole("button", { name: "Save anyway" }));
    await waitFor(() =>
      expect(callsNamed(zeke, "editMessage")).toEqual([
        [...at, plain.id, "Release at noon <!channel>"],
      ]),
    );
  });

  it("does not ask when the saved text already counted it", async () => {
    const said = message(
      4,
      "Release at noon <!channel>",
      {
        mentions: { people: [], channel: true, here: false },
      },
      ada,
    );
    const zeke = renderEdits(crowded([said]));
    const row = rowOf(await mainList(), "Release");
    const user = userEvent.setup();
    const box = await editFromMenu(user, row);
    await user.type(box, "!", { skipClick: true });
    await user.keyboard("{Enter}");
    expect(screen.queryByRole("alertdialog")).toBeNull();
    expect(callsNamed(zeke, "editMessage")).toEqual([
      [...at, said.id, "Release at noon <!channel>!"],
    ]);
  });

  it("asks when the saved text had it only inside code, where it never counted", async () => {
    const inCode = message(4, "Type `<!channel>` to", {}, ada);
    const zeke = renderEdits(crowded([inCode]));
    const row = rowOf(await mainList(), "Type");
    const user = userEvent.setup();
    const box = await editFromMenu(user, row);
    await user.type(box, " @channel", { skipClick: true });
    await user.keyboard("{Enter}");
    expect(await screen.findByRole("alertdialog")).toBeTruthy();
    expect(callsNamed(zeke, "editMessage")).toEqual([]);
  });

  it("does not ask for a token that stays inside code, which notifies nobody", async () => {
    const inCode = message(4, "Type `<!channel>` to", {}, ada);
    const zeke = renderEdits(crowded([inCode]));
    const row = rowOf(await mainList(), "Type");
    const user = userEvent.setup();
    const box = await editFromMenu(user, row);
    await user.type(box, " say it", { skipClick: true });
    await user.keyboard("{Enter}");
    await waitFor(() => expect(callsNamed(zeke, "editMessage")).toHaveLength(1));
    expect(screen.queryByRole("alertdialog")).toBeNull();
  });
});

describe("The keys that start an edit", () => {
  it("E edits the person's own message under the pointer, and no one else's", async () => {
    renderEdits();
    const list = await mainList();
    const user = userEvent.setup();
    await user.hover(rowOf(list, "Shall we ship it?"));
    await user.keyboard("e");
    expect(queryEditBox()).toBeNull();
    await user.hover(rowOf(list, "Ask"));
    await user.keyboard("e");
    expect(editBox(rowOf(list, "Ask"))).toBeTruthy();
  });

  it("E edits the row with the focus, and never while typing in a text box", async () => {
    renderEdits();
    const list = await mainList();
    const user = userEvent.setup();
    await user.click(mainBox());
    await user.hover(rowOf(list, "Ask"));
    await user.keyboard("e");
    expect(mainBox().value).toBe("e");
    expect(queryEditBox()).toBeNull();
    within(within(rowOf(list, "Ask")).getByRole("toolbar"))
      .getByRole("button", { name: "More" })
      .focus();
    await user.unhover(rowOf(list, "Ask"));
    await user.keyboard("e");
    expect(editBox(rowOf(list, "Ask"))).toBeTruthy();
  });

  it("Up arrow in the empty text box edits the person's last message", async () => {
    const later = message(4, "Later one", {}, ada);
    renderEdits({ messages: messagesView({ messages: [fromGrace, mine, later, lunch] }) });
    const list = await mainList();
    const user = userEvent.setup();
    await user.click(mainBox());
    await user.type(mainBox(), "x");
    await user.keyboard("{ArrowUp}");
    expect(queryEditBox()).toBeNull();
    await user.clear(mainBox());
    await user.keyboard("{ArrowUp}");
    const box = editBox(rowOf(list, "Later one"));
    expect(document.activeElement).toBe(box);
    // Closing gives the focus back to the text box it came from.
    await user.keyboard("{Escape}");
    await waitFor(() => expect(document.activeElement).toBe(mainBox()));
  });

  it("Up arrow again, with the box already open, gives the open box the focus", async () => {
    renderEdits();
    const list = await mainList();
    const user = userEvent.setup();
    await user.click(mainBox());
    await user.keyboard("{ArrowUp}");
    const box = editBox(rowOf(list, "Ask"));
    await user.type(box, " soon", { skipClick: true });
    await user.click(mainBox());
    await user.keyboard("{ArrowUp}");
    expect(document.activeElement).toBe(box);
    // The same box, with what was typed in it.
    expect(box.value).toBe("Ask @Grace Hopper and <@u-gone> now soon");
    expect(screen.getAllByRole("textbox", { name: "Edit message" })).toHaveLength(1);
  });

  it("Up arrow does nothing while the person's newest message is not saved yet", async () => {
    for (const status of ["waiting", "sending", "not-sent"] as const) {
      const zeke = renderEdits({ messages: messagesView({ unsent: [unsent("q-1", status)] }) });
      await mainList();
      fireEvent.keyDown(mainBox(), { key: "ArrowUp" });
      expect(queryEditBox()).toBeNull();
      // Saved, it no longer stands in the way.
      act(() => zeke.pushMessages(messagesView()));
      fireEvent.keyDown(mainBox(), { key: "ArrowUp" });
      expect(editBox(rowOf(await mainList(), "Ask"))).toBeTruthy();
      cleanup();
    }
  });

  it("Up arrow does nothing while the mention picker is open", async () => {
    renderEdits();
    await mainList();
    await like.type(mainBox(), "@");
    await screen.findByRole("listbox");
    fireEvent.keyDown(mainBox(), { key: "ArrowUp" });
    expect(queryEditBox()).toBeNull();
  });
});

/** An edit of `mine` not saved yet. */
const edit = (status: EditEncoded["status"], problem: EditEncoded["problem"] = null) => ({
  messageId: mine.id,
  text: "Ask <@u-grace> later",
  status,
  problem,
});

const panel = () => screen.findByRole("complementary", { name: "Thread" });

describe("An edit not saved yet", () => {
  it("shows its text while it saves, with a quiet Saving…", async () => {
    renderEdits({ messages: messagesView({ edits: [edit("saving")] }) });
    const row = rowOf(await mainList(), "Ask");
    expect(row.textContent).toContain("Ask @Grace Hopper later");
    expect(within(row).getByText("Saving…")).toBeTruthy();
  });

  it.each(["saving", "failed"] as const)(
    "copies the text it shows with Copy text while %s",
    async (status) => {
      renderEdits({ messages: messagesView({ edits: [edit(status, "offline")] }) });
      const row = rowOf(await mainList(), "Ask");
      const user = userEvent.setup();
      const menu = await openMore(user, row);
      await user.click(within(menu).getByRole("menuitem", { name: "Copy text" }));
      expect(await navigator.clipboard.readText()).toBe("Ask @Grace Hopper later");
    },
  );

  it("says why it failed, with Try again, Cancel, and Edit back into the box", async () => {
    const zeke = renderEdits({ messages: messagesView({ edits: [edit("failed", "offline")] }) });
    const row = rowOf(await mainList(), "Ask");
    expect(row.textContent).toContain("Ask @Grace Hopper later");
    expect(within(row).getByText("Not saved. You are offline.")).toBeTruthy();
    const user = userEvent.setup();
    const tryAgain = within(row).getByRole("button", { name: "Try again" });
    expect(tryAgain.getAttribute("aria-describedby")).toBeTruthy();
    await user.click(tryAgain);
    expect(callsNamed(zeke, "retryMessageEdit")).toEqual([[...at, mine.id]]);
    await user.click(within(row).getByRole("button", { name: "Cancel" }));
    expect(callsNamed(zeke, "cancelMessageEdit")).toEqual([[...at, mine.id]]);
    await user.click(within(row).getByRole("button", { name: "Edit" }));
    // The text not saved, so nothing typed is lost.
    expect(editBox(row).value).toBe("Ask @Grace Hopper later");
  });

  describe("from the render that closes the box", () => {
    const lunchAt = message(4, "Lunch at noon", {}, ada);

    /** Edits `lunchAt` to "Lunch at noon today" while `editMessage` waits for `answer`. */
    async function saveUnanswered() {
      const zeke = renderEdits({ messages: messagesView({ messages: [fromGrace, lunchAt] }) });
      const answer = Promise.withResolvers<MessagesViewEncoded>();
      window.zeke.editMessage = () => answer.promise;
      const user = userEvent.setup();
      const box = await editFromMenu(user, rowOf(await mainList(), "Lunch"));
      await user.type(box, " today", { skipClick: true });
      await user.keyboard("{Enter}");
      return {
        zeke,
        answer: async (view: MessagesViewEncoded) => {
          await act(async () => {
            answer.resolve(view);
            await answer.promise;
          });
        },
      };
    }

    it("shows the new text, never the old, before the main process answers", async () => {
      await saveUnanswered();
      const row = rowOf(await mainList(), "Lunch");
      expect(queryEditBox()).toBeNull();
      expect(row.textContent).toContain("Lunch at noon today");
      expect(within(row).getByText("Saving…")).toBeTruthy();
    });

    const saving = {
      messageId: lunchAt.id,
      text: "Lunch at noon today",
      status: "saving",
      problem: null,
    } as const;

    it("keeps the new text when the view that holds the edit comes after the answer", async () => {
      const { zeke, answer } = await saveUnanswered();
      // As the main process does: a view from before the edit, then the
      // answer (not drawn, since a view came while the call was out), and
      // only then the view that holds the edit.
      act(() => zeke.pushMessages(messagesView({ messages: [fromGrace, lunchAt] })));
      expect(await lunchRowText()).toContain("Lunch at noon today");
      await answer(messagesView({ messages: [fromGrace, lunchAt], edits: [saving] }));
      expect(await lunchRowText()).toContain("Lunch at noon today");
      act(() =>
        zeke.pushMessages(messagesView({ messages: [fromGrace, lunchAt], edits: [saving] })),
      );
      expect(await lunchRowText()).toContain("Lunch at noon today");
      // Once the save has answered, the next view speaks alone: an edit it
      // no longer names is over.
      act(() => zeke.pushMessages(messagesView({ messages: [fromGrace, lunchAt] })));
      expect(await lunchRowText()).not.toContain("today");
    });

    it("opens the box again with what was typed when the main process did not take the save", async () => {
      const { answer } = await saveUnanswered();
      await answer(messagesView({ messages: [fromGrace, lunchAt] }));
      const row = rowOf(await mainList(), "Lunch");
      expect(within(row).queryByText("Saving…")).toBeNull();
      const box = editBox(row);
      expect(box.value).toBe("Lunch at noon today");
      expect(within(row).getByRole("alert").textContent).toBe("Not saved. Try again.");
      // The focus was on the row, where the closing box put it: the box takes it.
      await waitFor(() => expect(document.activeElement).toBe(box));
      // Cancelled, the message is as saved and nothing waits.
      await userEvent.setup().keyboard("{Escape}");
      expect(queryEditBox()).toBeNull();
      expect(rowOf(await mainList(), "Lunch").textContent).not.toContain("today");
      expect(rowOf(await mainList(), "Lunch").textContent).not.toContain("Not saved");
    });

    it("opens the box again without taking the focus from the message box", async () => {
      renderEdits({ messages: messagesView({ messages: [fromGrace, lunchAt] }) });
      const answer = Promise.withResolvers<MessagesViewEncoded>();
      window.zeke.editMessage = () => answer.promise;
      const user = userEvent.setup();
      await mainList();
      await user.click(mainBox());
      await user.keyboard("{ArrowUp}");
      await user.type(editBox(rowOf(await mainList(), "Lunch")), " today", { skipClick: true });
      await user.keyboard("{Enter}");
      // Back in the message box it came from, where the person writes on.
      await waitFor(() => expect(document.activeElement).toBe(mainBox()));
      await user.type(mainBox(), "Next", { skipClick: true });
      await act(async () => {
        answer.resolve(messagesView({ messages: [fromGrace, lunchAt] }));
        await answer.promise;
      });
      expect(editBox(rowOf(await mainList(), "Lunch")).value).toBe("Lunch at noon today");
      expect(document.activeElement).toBe(mainBox());
      expect(mainBox().value).toBe("Next");
    });

    it("opens the box again when the save's call fails", async () => {
      renderEdits({ messages: messagesView({ messages: [fromGrace, lunchAt] }) });
      window.zeke.editMessage = () => Promise.reject(new Error("gone"));
      const user = userEvent.setup();
      const box = await editFromMenu(user, rowOf(await mainList(), "Lunch"));
      await user.type(box, " today", { skipClick: true });
      await user.keyboard("{Enter}");
      const row = rowOf(await mainList(), "Lunch");
      await waitFor(() => expect(editBox(row).value).toBe("Lunch at noon today"));
      expect(within(row).getByRole("alert").textContent).toBe("Not saved. Try again.");
    });

    it("keeps what was typed as the draft when another box was opened meanwhile", async () => {
      const other = message(5, "Other one", {}, ada);
      renderEdits({ messages: messagesView({ messages: [fromGrace, lunchAt, other] }) });
      const answer = Promise.withResolvers<MessagesViewEncoded>();
      window.zeke.editMessage = () => answer.promise;
      const user = userEvent.setup();
      const box = await editFromMenu(user, rowOf(await mainList(), "Lunch"));
      await user.type(box, " today", { skipClick: true });
      await user.keyboard("{Enter}");
      const otherBox = await editFromMenu(user, rowOf(await mainList(), "Other one"));
      await act(async () => {
        answer.resolve(messagesView({ messages: [fromGrace, lunchAt, other] }));
        await answer.promise;
      });
      // The open box stays, with the focus.
      expect(editBox(rowOf(await mainList(), "Other one"))).toBe(otherBox);
      expect(document.activeElement).toBe(otherBox);
      const row = rowOf(await mainList(), "Lunch");
      expect(queryEditBox(row)).toBeNull();
      expect(row.textContent).not.toContain("today");
      expect(within(row).getByRole("alert").textContent).toBe("Edit not saved. Your text is kept.");
      await user.click(within(row).getByRole("button", { name: "Edit" }));
      expect(editBox(row).value).toBe("Lunch at noon today");
      expect(within(row).getByRole("alert").textContent).toBe("Not saved. Try again.");
    });

    it("gives way to the answer: an edit that failed says so", async () => {
      const { answer } = await saveUnanswered();
      await answer(
        messagesView({
          messages: [fromGrace, lunchAt],
          edits: [
            {
              messageId: lunchAt.id,
              text: "Lunch at noon today",
              status: "failed",
              problem: "offline",
            },
          ],
        }),
      );
      const row = rowOf(await mainList(), "Lunch");
      expect(row.textContent).toContain("Lunch at noon today");
      expect(within(row).getByText("Not saved. You are offline.")).toBeTruthy();
      expect(within(row).queryByText("Saving…")).toBeNull();
    });

    it("gives way to a view: a text saved elsewhere meanwhile shows", async () => {
      const { zeke } = await saveUnanswered();
      act(() =>
        zeke.pushMessages(
          messagesView({
            messages: [
              fromGrace,
              { ...lunchAt, text: "Lunch at one", editedAt: now.toISOString() },
            ],
          }),
        ),
      );
      const row = rowOf(await mainList(), "Lunch");
      expect(row.textContent).toContain("Lunch at one");
      expect(row.textContent).not.toContain("today");
      expect(within(row).queryByText("Saving…")).toBeNull();
    });
  });

  it("says each reason in its own words", async () => {
    renderEdits({ messages: messagesView({ edits: [edit("failed", "not-allowed")] }) });
    expect(
      within(rowOf(await mainList(), "Ask")).getByText(
        "Not saved. You can no longer edit this message.",
      ),
    ).toBeTruthy();
  });
});

describe("(edited)", () => {
  it("follows an edited message's text, and says when", async () => {
    const edited = message(4, "Fixed *typo*", { editedAt: "2026-11-25T10:31:00.000Z" });
    renderEdits({ messages: messagesView({ messages: [fromGrace, edited] }) });
    const row = rowOf(await mainList(), "Fixed");
    expect(within(row).getAllByText("(edited)")).toHaveLength(1);
    // Inline, at the end of the text's last line.
    expect(within(row).getByText("(edited)").closest("p")?.textContent).toContain("Fixed typo");
    const user = userEvent.setup();
    await user.hover(within(row).getByText("(edited)"));
    expect(await screen.findByText("Edited today at 10:31")).toBeTruthy();
    expect(rowOf(await mainList(), "Shall we ship it?").textContent).not.toContain("(edited)");
  });

  it("says yesterday once midnight has passed, with nothing else changed", async () => {
    const edited = message(4, "Fixed *typo*", { editedAt: "2026-11-25T10:31:00.000Z" });
    renderEdits({ messages: messagesView({ messages: [fromGrace, edited] }) });
    const row = rowOf(await mainList(), "Fixed");
    const mark = within(row).getByRole("button", { name: "Edited today at 10:31" });
    vi.setSystemTime(new Date("2026-11-26T09:00:00.000Z"));
    const user = userEvent.setup();
    await user.hover(mark);
    expect(await screen.findByText("Edited yesterday at 10:31")).toBeTruthy();
    expect(mark.textContent).toBe("(edited)");
  });

  it("is left out of a selection of the text, as Saving… is, with the space before it", async () => {
    const edited = message(4, "Fixed *typo*", { editedAt: "2026-11-25T10:31:00.000Z" });
    const code = message(5, "```\nlet x = 1\n```", { editedAt: "2026-11-25T10:31:00.000Z" });
    renderEdits({
      messages: messagesView({
        messages: [fromGrace, mine, edited, code],
        edits: [edit("saving")],
      }),
    });
    const list = await mainList();
    // `user-select: none`, which a copy from Chromium skips; after a code
    // block, on a line of its own with no space.
    for (const [row, words, shown] of [
      [rowOf(list, "Fixed"), "(edited)", " (edited)"],
      [rowOf(list, "let x"), "(edited)", "(edited)"],
      [rowOf(list, "Ask"), "Saving…", " Saving…"],
    ] as const) {
      expect(within(row).getByText(words).closest(".select-none")?.textContent).toBe(shown);
    }
  });

  it("is a button the keyboard reaches, named by when, with no warning from UI SDK", async () => {
    const warn = vi.spyOn(console, "warn");
    const error = vi.spyOn(console, "error");
    const edited = message(4, "Fixed *typo*", { editedAt: "2026-11-25T10:31:00.000Z" });
    renderEdits({ messages: messagesView({ messages: [fromGrace, edited] }) });
    const row = rowOf(await mainList(), "Fixed");
    const mark = within(row).getByRole("button", { name: "Edited today at 10:31" });
    expect(mark.textContent).toBe("(edited)");
    // Named by the tooltip, not also described by it: read once.
    expect(mark.getAttribute("aria-describedby")).toBeNull();
    expect(mark.tabIndex).toBe(0);
    mark.focus();
    expect(document.activeElement).toBe(mark);
    // UI SDK checks a trigger's name on a timer.
    await act(() => new Promise((resolve) => setTimeout(resolve, 20)));
    expect(warn).not.toHaveBeenCalled();
    expect(error).not.toHaveBeenCalled();
  });
});

describe("In the thread panel", () => {
  const parent = message(
    2,
    "Plan for today",
    {
      thread: {
        replyCount: 1,
        lastReplyAt: "2026-11-25T11:30:00.000Z",
        lastReplySequence: 10,
        recentRepliers: [ada],
        following: true,
        lastSeenSequence: 10,
        hasNew: false,
      },
      editedAt: "2026-11-25T10:31:00.000Z",
    },
    ada,
  );
  const myReply = message(
    10,
    "On it",
    {
      reply: {
        parentMessageId: parent.id,
        parentSequence: parent.sequence,
        parentExcerpt: parent.text,
        parentExcerptCut: false,
        alsoInChannel: false,
      },
    },
    ada,
  );
  const withThread = messagesView({
    messages: [fromGrace, parent],
    thread: {
      parentMessageId: parent.id,
      parent,
      replies: [myReply],
      status: "loaded",
      hasOlder: false,
      olderStatus: "idle",
      unsent: [],
      newAfterSequence: null,
      following: false,
    },
  });

  it("shows (edited) in both lists, and edits the one message from either", async () => {
    const zeke = renderEdits({ messages: withThread });
    const list = await mainList();
    const shown = await panel();
    expect(within(rowOf(list, "Plan for today")).getByText("(edited)")).toBeTruthy();
    expect(within(rowOf(shown, "Plan for today")).getByText("(edited)")).toBeTruthy();
    const user = userEvent.setup();
    const box = await editFromMenu(user, rowOf(shown, "Plan for today"));
    // Only the panel's row has the box.
    expect(queryEditBox(list)).toBeNull();
    await user.type(box, "!", { skipClick: true });
    await user.keyboard("{Enter}");
    expect(callsNamed(zeke, "editMessage")).toEqual([[...at, parent.id, "Plan for today!"]]);
  });

  it("keeps the box and its text while a page replaces the run, closing only for a delete", async () => {
    const zeke = renderEdits({ messages: withThread });
    const shown = await panel();
    const user = userEvent.setup();
    const box = await editFromMenu(user, rowOf(shown, "On it"));
    await user.type(box, " now", { skipClick: true });
    // A fresh newest page replaced the run: the thread loads its replies
    // again, so the reply is missing for a moment.
    const thread = withThread.channel!.thread!;
    act(() =>
      zeke.pushMessages(
        messagesView({
          messages: [parent],
          thread: { ...thread, replies: [], status: "loading" },
        }),
      ),
    );
    await waitFor(() => expect(queryEditBox()).toBeNull());
    act(() => zeke.pushMessages(withThread));
    const back = await within(rowOf(await panel(), "On it")).findByRole<HTMLTextAreaElement>(
      "textbox",
      { name: "Edit message" },
    );
    expect(back.value).toBe("On it now");
    // Deleted on Ada's other computer: the box closes for good.
    act(() =>
      zeke.pushMessages(
        messagesView({
          messages: [fromGrace, parent],
          thread: { ...thread, replies: [] },
          droppedIds: [myReply.id],
        }),
      ),
    );
    await waitFor(() => expect(queryEditBox()).toBeNull());
    act(() => zeke.pushMessages(withThread));
    await act(async () => {
      await Promise.resolve();
    });
    expect(queryEditBox()).toBeNull();
    expect(callsNamed(zeke, "editMessage")).toEqual([]);
  });

  it("cancels with Escape without closing the panel", async () => {
    const zeke = renderEdits({ messages: withThread });
    const shown = await panel();
    const user = userEvent.setup();
    await editFromMenu(user, rowOf(shown, "On it"));
    await user.keyboard("{Escape}");
    expect(queryEditBox()).toBeNull();
    expect(screen.getByRole("complementary", { name: "Thread" })).toBeTruthy();
    expect(callsNamed(zeke, "closeThread")).toEqual([]);
    // From the box's Save too: the edit first, the panel only after.
    await editFromMenu(user, rowOf(shown, "On it"));
    within(rowOf(shown, "On it")).getByRole("button", { name: "Save" }).focus();
    await user.keyboard("{Escape}");
    expect(queryEditBox()).toBeNull();
    expect(callsNamed(zeke, "closeThread")).toEqual([]);
    await user.keyboard("{Escape}");
    expect(callsNamed(zeke, "closeThread")).toHaveLength(1);
  });

  it("gives the focus back to the reply's More after Escape, never the page's body", async () => {
    renderEdits({ messages: withThread });
    const shown = await panel();
    const user = userEvent.setup();
    await editFromMenu(user, rowOf(shown, "On it"));
    await user.keyboard("{Escape}");
    expect(queryEditBox()).toBeNull();
    await waitFor(() => expect(document.activeElement).not.toBe(document.body));
    expect(document.activeElement?.getAttribute("aria-label")).toBe("More");
    expect(rowOf(shown, "On it").contains(document.activeElement)).toBe(true);
    expect(screen.getByRole("complementary", { name: "Thread" })).toBeTruthy();
  });

  it("leaves Escape in the edit box's emoji picker or link box to them, keeping the panel and the edit", async () => {
    // The emoji picker measures its rows; jsdom lays nothing out.
    vi.stubGlobal(
      "ResizeObserver",
      class {
        observe() {}
        unobserve() {}
        disconnect() {}
      },
    );
    const zeke = renderEdits({ messages: withThread });
    const shown = await panel();
    const user = userEvent.setup();
    const box = await editFromMenu(user, rowOf(shown, "On it"));
    await user.click(within(rowOf(shown, "On it")).getByRole("button", { name: "Add an emoji" }));
    const emoji = await screen.findByRole("dialog", { name: "Add an emoji" });
    act(() => within(emoji).getByRole("searchbox", { name: "Search emoji" }).focus());
    await user.keyboard("{Escape}");
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(editBox(rowOf(shown, "On it"))).toBe(box);
    expect(callsNamed(zeke, "closeThread")).toEqual([]);

    act(() => box.focus());
    fireEvent.keyDown(box, { key: "K", code: "KeyK", ctrlKey: true, shiftKey: true });
    const link = await screen.findByRole("dialog", { name: "Add a link" });
    act(() => within(link).getByRole("textbox", { name: "Link address" }).focus());
    await user.keyboard("{Escape}");
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(editBox(rowOf(shown, "On it"))).toBe(box);
    expect(callsNamed(zeke, "closeThread")).toEqual([]);
    // The edit's own Escape, then the panel's.
    await user.keyboard("{Escape}");
    expect(queryEditBox()).toBeNull();
    expect(callsNamed(zeke, "closeThread")).toEqual([]);
  });

  it("edits the person's last reply with Up arrow in its empty text box", async () => {
    renderEdits({ messages: withThread });
    const shown = await panel();
    const replyBox = within(shown).getByRole("textbox", { name: "Reply in thread" });
    fireEvent.keyDown(replyBox, { key: "ArrowUp" });
    expect(editBox(rowOf(shown, "On it"))).toBeTruthy();
  });

  it("leaves Up arrow alone while the person's newest reply is not saved yet", async () => {
    const waitingReply = unsent("q-2", "waiting", {
      parentMessageId: parent.id,
      parentExcerpt: parent.text,
      parentExcerptCut: false,
      alsoInChannel: false,
    });
    renderEdits({
      messages: messagesView({
        messages: [fromGrace, parent],
        thread: { ...withThread.channel!.thread!, unsent: [waitingReply] },
      }),
    });
    const shown = await panel();
    const replyBox = within(shown).getByRole("textbox", { name: "Reply in thread" });
    fireEvent.keyDown(replyBox, { key: "ArrowUp" });
    expect(queryEditBox()).toBeNull();
    // The main list's box goes by the main list's unsent messages alone.
    fireEvent.keyDown(mainBox(), { key: "ArrowUp" });
    expect(editBox(rowOf(await mainList(), "Plan for today"))).toBeTruthy();
  });
});
