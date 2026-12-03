// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { userEvent } from "@testing-library/user-event";
import { button as buttonPrimitive } from "@ui-sdk/core/button";
import { mount } from "@ui-sdk/core/testing";
import type {
  ChannelsViewEncoded,
  LiveViewEncoded,
  MembersViewEncoded,
  MessagesViewEncoded,
  UnreadViewEncoded,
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

/**
 * Mentions in the window: the picker in the text box (typing "@" or the
 * "@" button, the keyboard, the filter, Escape, an input method, who is
 * not in the channel, no broadcasts in a direct message), what is sent,
 * how a mention shows, the warning before `@channel` or `@here`, and the
 * sidebar's count of mentions.
 */

installDialogShims();

/**
 * Types and presses keys in the focused element as a person would. UI SDK
 * opens the picker only for input a person made (`isTrusted`), which
 * jsdom's and user-event's events are not; its testing helpers send events
 * it trusts, through a throwaway mount.
 */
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

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const engineId = "w-engine";
const ada = { userId: adaAccount.id, name: "Ada Lovelace" };
const grace = { userId: "u-grace", name: "Grace Hopper" };
const linus = { userId: "u-linus", name: "Linus Torvalds" };
const mary = { userId: "u-mary", name: "Mary Shelley" };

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
const crowd = channel("c-crowd", "crowd", { memberCount: 8 });
const withGrace = channel("c-dm", "", {
  visibility: "private",
  memberCount: 2,
  conversation: {
    people: [
      { ...ada, isYou: true, isInWorkspace: true },
      { ...grace, isYou: false, isInWorkspace: true },
    ],
    isNotes: false,
    lastEntryAt: null,
  },
});

const person = (who: { userId: string; name: string }) => ({
  ...who,
  email: `${who.userId}@example.invalid`,
  image: null,
  role: "member" as const,
  isYou: who.userId === ada.userId,
});

/** The channels view on `selected`, with Ada, Grace and Linus in it. */
const channelsView = (selected: ChannelEncoded = general): ChannelsViewEncoded => ({
  ...emptyChannels,
  workspace: {
    accountId: adaAccount.id,
    workspaceId: engineId,
    status: "loaded",
    channels: [general, crowd, withGrace],
    selectedChannelId: selected.id,
    viewedChannel: null,
    people: {
      channelId: selected.id,
      status: "loaded",
      people: [person(ada), person(grace), person(linus)],
    },
    browse: null,
    candidates: null,
  },
});

const member = (who: { userId: string; name: string }) => ({
  ...person(who),
  accessEndsAt: null,
  joinedAt: "2026-11-01T00:00:00.000Z",
  accessEnded: false,
});

/** Everyone in the workspace: Mary is not in the channels. */
const membersView: MembersViewEncoded = {
  ...emptyMembers,
  workspace: {
    accountId: adaAccount.id,
    workspaceId: engineId,
    status: "loaded",
    members: [member(ada), member(grace), member(linus), member(mary)],
    invites: null,
    createdInvite: null,
  },
};

const liveView: LiveViewEncoded = {
  ...emptyLive,
  workspace: {
    accountId: adaAccount.id,
    workspaceId: engineId,
    connection: "connected",
    presence: [{ userId: grace.userId, presence: "online" }],
    othersOffline: true,
    typing: null,
  },
};

const message = (
  sequence: number,
  text: string,
  mentions: MessageEncoded["mentions"] = null,
): MessageEncoded => ({
  id: `m-${sequence}`,
  sequence,
  position: sequence,
  author: grace,
  isOwn: false,
  text,
  sentAt: "2026-11-25T11:00:00.000Z",
  event: null,
  thread: null,
  reply: null,
  mentions,
  mentionsReader: false,
  editedAt: null,
  change: 0,
  canEdit: false,
  deleted: false,
  reactions: [],
});

const messagesView = (
  forChannel: ChannelEncoded = general,
  extra: Partial<ChannelMessages> = {},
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
});

const show = (
  selected: ChannelEncoded = general,
  extra: { messages?: MessagesViewEncoded; unread?: UnreadViewEncoded } = {},
) =>
  stubZeke({
    view: { ...emptyView, accounts: [adaAccount] },
    workspaces: workspacesAs(),
    channels: channelsView(selected),
    members: membersView,
    live: liveView,
    messages: extra.messages ?? messagesView(selected),
    ...(extra.unread === undefined ? {} : { unread: extra.unread }),
  });

const textBox = (name: string) =>
  screen.findByRole<HTMLTextAreaElement>("textbox", { name: `Message ${name}` });

const picker = () => screen.findByRole("listbox");

const optionNames = (list: HTMLElement) =>
  within(list)
    .getAllByRole("option")
    .map((option) => option.textContent);

const sentTexts = (zeke: ReturnType<typeof stubZeke>) =>
  zeke.messageCalls.filter((call) => call.name === "sendMessage").map((call) => call.arguments[3]);

describe("The mention picker", () => {
  it("opens on @, lists the channel's people first and the others after, and filters as one types", async () => {
    show();
    render(<App />);
    const box = await textBox("#general");
    await like.type(box, "@");
    const list = await picker();
    expect(optionNames(list)).toEqual([
      "GGrace Hopper, online",
      "LLinus Torvalds, offline",
      "MMary Shelley, offlineNot in this channel",
      "@channelEveryone in # general",
      "@hereEveryone online in # general",
    ]);
    await like.type(box, "li");
    await waitFor(() => expect(optionNames(list)).toEqual(["LLinus Torvalds, offline"]));
  });

  it("picks with Enter or Tab, moves with the arrows, and sends the picked names as mentions", async () => {
    const zeke = show();
    render(<App />);
    const box = await textBox("#general");
    await like.type(box, "Hi @");
    await picker();
    await like.keys(box, "ArrowDown", "Enter");
    await waitFor(() => expect(box.value).toBe("Hi @Linus Torvalds "));
    // Enter picked; nothing was sent.
    expect(sentTexts(zeke)).toEqual([]);
    await like.type(box, "and @gr");
    await picker();
    await like.keys(box, "Tab");
    await waitFor(() => expect(box.value).toBe("Hi @Linus Torvalds and @Grace Hopper "));
    // A name typed by hand stays plain text; @here typed in a channel is a mention.
    await like.type(box, "not @Mary Shelley, @here");
    await like.keys(box, "Escape", "Enter");
    await waitFor(() =>
      expect(sentTexts(zeke)).toEqual([
        `Hi <@${linus.userId}> and <@${grace.userId}> not @Mary Shelley, <!here>`,
      ]),
    );
  });

  it("closes on Escape and keeps the text, then Enter sends", async () => {
    const zeke = show();
    render(<App />);
    const box = await textBox("#general");
    await like.type(box, "Ping @gr");
    await picker();
    await like.keys(box, "Escape");
    await waitFor(() => expect(screen.queryByRole("listbox")).toBeNull());
    expect(box.value).toBe("Ping @gr");
    await like.keys(box, "Enter");
    await waitFor(() => expect(sentTexts(zeke)).toEqual(["Ping @gr"]));
  });

  it("does not pick or send with Enter while an input method composes", async () => {
    const zeke = show();
    render(<App />);
    const box = await textBox("#general");
    await like.type(box, "@gr");
    await picker();
    fireEvent.compositionStart(box);
    fireEvent.keyDown(box, { key: "Enter", keyCode: 229, isComposing: true });
    fireEvent.compositionEnd(box);
    expect(box.value).toBe("@gr");
    expect(sentTexts(zeke)).toEqual([]);
  });

  it("opens from the @ button, and offers no @channel or @here in a direct message", async () => {
    const zeke = show(withGrace, { messages: messagesView(withGrace) });
    render(<App />);
    const box = await textBox("Grace Hopper");
    await userEvent.click(screen.getByRole("button", { name: "Mention someone" }));
    const list = await picker();
    expect(box.value).toBe("@");
    expect(optionNames(list)).toEqual([
      "GGrace Hopper, online",
      "LLinus Torvalds, offlineNot in this channel",
      "MMary Shelley, offlineNot in this channel",
    ]);
    // @channel typed in a conversation stays words.
    await like.keys(box, "Escape");
    await like.type(box, "channel");
    await like.keys(box, "Enter");
    await waitFor(() => expect(sentTexts(zeke)).toEqual(["@channel"]));
  });
});

describe("What the text box sends", () => {
  it("sends a picked name holding token text as the person's token alone", async () => {
    const eve = { userId: "u-eve", name: "Eve <!channel>" };
    const zeke = stubZeke({
      view: { ...emptyView, accounts: [adaAccount] },
      workspaces: workspacesAs(),
      channels: channelsView(),
      members: {
        ...membersView,
        workspace: {
          ...membersView.workspace!,
          members: [...membersView.workspace!.members, member(eve)],
        },
      },
      live: liveView,
      messages: messagesView(),
    });
    render(<App />);
    const box = await textBox("#general");
    await like.type(box, "@ev");
    await picker();
    await like.keys(box, "Enter");
    await waitFor(() => expect(box.value).toBe("@Eve \\<!channel> "));
    await like.keys(box, "Enter");
    await waitFor(() => expect(sentTexts(zeke)).toEqual([`<@${eve.userId}> `]));
  });

  it("sends two people of the same name each as their own, in the order written", async () => {
    const sam1 = { userId: "u-sam1", name: "Sam" };
    const sam2 = { userId: "u-sam2", name: "Sam" };
    const zeke = stubZeke({
      view: { ...emptyView, accounts: [adaAccount] },
      workspaces: workspacesAs(),
      channels: channelsView(),
      members: {
        ...membersView,
        workspace: {
          ...membersView.workspace!,
          members: [...membersView.workspace!.members, member(sam1), member(sam2)],
        },
      },
      live: liveView,
      messages: messagesView(),
    });
    render(<App />);
    const box = await textBox("#general");
    // The second Sam first, then the first.
    await like.type(box, "@Sam");
    expect(optionNames(await picker())).toEqual([
      "SSam, offlineNot in this channel",
      "SSam, offlineNot in this channel",
    ]);
    await like.keys(box, "ArrowDown", "Enter");
    await waitFor(() => expect(box.value).toBe("@Sam "));
    await like.type(box, "and @Sam");
    await picker();
    await like.keys(box, "Enter");
    await waitFor(() => expect(box.value).toBe("@Sam and @Sam "));
    await like.keys(box, "Enter");
    await waitFor(() => expect(sentTexts(zeke)).toEqual(["<@u-sam2> and <@u-sam1> "]));
  });

  it("keeps each of two people of the same name after a backslash typed before one and taken away", async () => {
    const sam1 = { userId: "u-sam1", name: "Sam" };
    const sam2 = { userId: "u-sam2", name: "Sam" };
    const zeke = stubZeke({
      view: { ...emptyView, accounts: [adaAccount] },
      workspaces: workspacesAs(),
      channels: channelsView(),
      members: {
        ...membersView,
        workspace: {
          ...membersView.workspace!,
          members: [...membersView.workspace!.members, member(sam1), member(sam2)],
        },
      },
      live: liveView,
      messages: messagesView(),
    });
    render(<App />);
    const box = await textBox("#general");
    await like.type(box, "@Sam");
    await picker();
    await like.keys(box, "Enter");
    await waitFor(() => expect(box.value).toBe("@Sam "));
    await like.type(box, "hi @Sam");
    await picker();
    await like.keys(box, "ArrowDown", "Enter");
    await waitFor(() => expect(box.value).toBe("@Sam hi @Sam "));
    // A backslash before the first Sam, then Backspace.
    const user = userEvent.setup();
    box.setSelectionRange(0, 0);
    await user.keyboard("\\");
    await waitFor(() => expect(box.value).toBe("\\@Sam hi @Sam "));
    await user.keyboard("{Backspace}");
    await waitFor(() => expect(box.value).toBe("@Sam hi @Sam "));
    await like.keys(box, "Enter");
    await waitFor(() => expect(sentTexts(zeke)).toEqual(["<@u-sam1> hi <@u-sam2> "]));
  });

  it("sends two people of the same name each as their own after the name written in code", async () => {
    const sam1 = { userId: "u-sam1", name: "Sam" };
    const sam2 = { userId: "u-sam2", name: "Sam" };
    const zeke = stubZeke({
      view: { ...emptyView, accounts: [adaAccount] },
      workspaces: workspacesAs(),
      channels: channelsView(),
      members: {
        ...membersView,
        workspace: {
          ...membersView.workspace!,
          members: [...membersView.workspace!.members, member(sam1), member(sam2)],
        },
      },
      live: liveView,
      messages: messagesView(),
    });
    render(<App />);
    const box = await textBox("#general");
    // The name typed by hand in code, then the first Sam, then the second.
    await like.type(box, "`@Sam` @Sam");
    await picker();
    await like.keys(box, "Enter");
    await waitFor(() => expect(box.value).toBe("`@Sam` @Sam "));
    await like.type(box, "@Sam");
    await picker();
    await like.keys(box, "ArrowDown", "Enter");
    await waitFor(() => expect(box.value).toBe("`@Sam` @Sam @Sam "));
    await like.keys(box, "Enter");
    await waitFor(() => expect(sentTexts(zeke)).toEqual(["`@Sam` <@u-sam1> <@u-sam2> "]));
  });

  it("does not send more than 50 people, and says why", async () => {
    const zeke = show();
    render(<App />);
    const box = await textBox("#general");
    const many = Array.from({ length: 51 }, (_, index) => `<@u-${index}>`).join(" ");
    await userEvent.click(box);
    await userEvent.paste(many);
    expect(await screen.findByText("A message can mention at most 50 people.")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Send" }).hasAttribute("data-disabled")).toBe(true);
    await like.keys(box, "Enter");
    expect(sentTexts(zeke)).toEqual([]);
  });
});

describe("Sending @channel or @here", () => {
  it("asks first in a channel of six people or more, and Edit message keeps the text", async () => {
    const zeke = show(crowd, { messages: messagesView(crowd) });
    render(<App />);
    const box = await textBox("#crowd");
    await like.type(box, "Release at noon @channel");
    await like.keys(box, "Escape", "Enter");
    const dialog = await screen.findByRole("alertdialog");
    expect(
      within(dialog).getByRole("heading", { name: "Notify all 8 people in # crowd?" }),
    ).toBeTruthy();
    expect(dialog.textContent).toContain(
      "@channel sends a notification to everyone in the channel, whatever their usual setting.",
    );
    await userEvent.click(within(dialog).getByRole("button", { name: "Edit message" }));
    await waitFor(() => expect(screen.queryByRole("alertdialog")).toBeNull());
    expect(box.value).toBe("Release at noon @channel");
    expect(sentTexts(zeke)).toEqual([]);
    await like.keys(box, "Enter");
    await userEvent.click(
      within(await screen.findByRole("alertdialog")).getByRole("button", { name: "Send anyway" }),
    );
    await waitFor(() => expect(sentTexts(zeke)).toEqual(["Release at noon <!channel>"]));
  });

  it("words the question for the people online for @here", async () => {
    show(crowd, { messages: messagesView(crowd) });
    render(<App />);
    const box = await textBox("#crowd");
    await like.type(box, "Lunch @here");
    await like.keys(box, "Escape", "Enter");
    const dialog = await screen.findByRole("alertdialog");
    expect(
      within(dialog).getByRole("heading", { name: "Notify everyone online in # crowd?" }),
    ).toBeTruthy();
    expect(dialog.textContent).toContain("@here sends a notification to everyone online");
  });

  it("does not ask in a small channel", async () => {
    const zeke = show();
    render(<App />);
    const box = await textBox("#general");
    await like.type(box, "@here");
    await like.keys(box, "Escape", "Enter");
    await waitFor(() => expect(sentTexts(zeke)).toEqual(["<!here>"]));
    expect(screen.queryByRole("alertdialog")).toBeNull();
  });
});

describe("A mention in a message", () => {
  it("shows the current name, @unknown for someone not named, and the broadcasts by what counted", async () => {
    show(general, {
      messages: messagesView(general, {
        messages: [
          message(1, `Hi <@${ada.userId}> and <@${linus.userId}> and <@u-gone> <!here>`, {
            people: [ada, { ...linus, name: "Linus T." }],
            channel: false,
            here: true,
          }),
          message(2, "In code `<@u-linus>` stays as typed"),
        ],
      }),
    });
    render(<App />);
    const list = await screen.findByRole("region", { name: "Messages in #general" });
    const [first, second] = within(list).getAllByRole("listitem");
    expect(first?.textContent).toContain("Hi @Ada Lovelace and @Linus T. and @unknown @here");
    const mentions = [...(first?.querySelectorAll("[data-mention]") ?? [])].map((element) => [
      element.textContent,
      element.getAttribute("data-mention"),
    ]);
    // Ada's own mention is the solid chip; the others, and @here, which
    // did not count as a mention of Ada, the tinted one.
    expect(mentions).toEqual([
      ["@Ada Lovelace", "you"],
      ["@Linus T.", "other"],
      ["@unknown", "other"],
      ["@here", "other"],
    ]);
    expect(second?.textContent).toContain("<@u-linus>");
    // Only a message that counts as a mention of Ada has the band.
    expect(first?.hasAttribute("data-mentions-reader")).toBe(false);
  });

  it("draws someone only in Slack as the neutral chip with the Slack mark, and a person with no `slack` as any other", async () => {
    const jonah = "0a1b2c3d-4e5f-4a6b-8c7d-9e0f1a2b3c4d";
    show(general, {
      messages: messagesView(general, {
        messages: [
          message(1, `Looping in <@${jonah}> and <@${linus.userId}>`, {
            people: [linus, { userId: jonah, name: "Jonah Park", slack: true }],
            channel: false,
            here: false,
          }),
          // As a server from before `slack` answers: a person like any other.
          message(2, `And <@${jonah}>`, {
            people: [{ userId: jonah, name: "Jonah Park" }],
            channel: false,
            here: false,
          }),
        ],
      }),
    });
    render(<App />);
    const list = await screen.findByRole("region", { name: "Messages in #general" });
    const [first, second] = within(list).getAllByRole("listitem");
    // A screen reader hears that Jonah is in Slack; the mark says it to the eye.
    expect(first?.textContent).toContain("Looping in @Jonah Park (in Slack) and @Linus Torvalds");
    const chips = [...(first?.querySelectorAll("[data-mention]") ?? [])];
    expect(
      chips.map((element) => [element.textContent, element.getAttribute("data-mention")]),
    ).toEqual([
      ["@Jonah Park (in Slack)", "slack"],
      [`@${linus.name}`, "other"],
    ]);
    expect(chips[0]?.querySelector("svg")).not.toBeNull();
    expect(chips[1]?.querySelector("svg")).toBeNull();
    expect(second?.querySelector("[data-mention]")?.getAttribute("data-mention")).toBe("other");
    expect(first?.hasAttribute("data-mentions-reader")).toBe(false);
  });

  it("draws @channel that reached the reader as the solid chip, with the band on its row", async () => {
    show(general, {
      messages: messagesView(general, {
        messages: [
          {
            ...message(1, "Release at noon <!channel>", {
              people: [],
              channel: true,
              here: false,
            }),
            mentionsReader: true,
          },
          message(2, "Nothing for Ada"),
        ],
      }),
    });
    render(<App />);
    const list = await screen.findByRole("region", { name: "Messages in #general" });
    const [first, second] = within(list).getAllByRole("listitem");
    expect(first?.querySelector("[data-mention]")?.getAttribute("data-mention")).toBe("you");
    expect(first?.getAttribute("data-mentions-reader")).toBe("true");
    expect(second?.hasAttribute("data-mentions-reader")).toBe(false);
  });
});

/** The chips the message box draws behind its text, with their looks. */
const boxChips = () =>
  [...document.querySelectorAll("[data-composer-chips] [data-chip]")].map((chip) => [
    chip.textContent,
    chip.getAttribute("data-chip"),
  ]);

/** A clipboard as a copy event fills it and a paste event reads it. */
const fakeClipboard = (start: Record<string, string> = {}) => {
  const data = new Map(Object.entries(start));
  return {
    data,
    clipboardData: {
      setData: (type: string, value: string) => data.set(type, value),
      getData: (type: string) => data.get(type) ?? "",
      get types() {
        return [...data.keys()];
      },
      files: [] as File[],
      items: [] as DataTransferItem[],
    },
  };
};

/** The box with Grace picked after "Hi ": "Hi @Grace Hopper ". */
const withGracePicked = async () => {
  const zeke = show();
  render(<App />);
  const box = await textBox("#general");
  await like.type(box, "Hi @gr");
  await picker();
  await like.keys(box, "Enter");
  await waitFor(() => expect(box.value).toBe("Hi @Grace Hopper "));
  return { zeke, box };
};

describe("Mention chips in the text box", () => {
  it("makes a picked name one chip, which a name typed by hand is not", async () => {
    const { box } = await withGracePicked();
    expect(boxChips()).toEqual([["@Grace Hopper", "other"]]);
    // The text area's own text gives way to the layer's.
    expect(box.className).toContain("text-transparent");
    await like.type(box, "and @Mary Shelley");
    expect(boxChips()).toEqual([["@Grace Hopper", "other"]]);
  });

  it("selects the chip on the first Backspace after it and deletes it whole on the second", async () => {
    const { zeke, box } = await withGracePicked();
    const user = userEvent.setup();
    box.setSelectionRange(box.value.length, box.value.length);
    // The space after the chip goes as any character.
    await user.keyboard("{Backspace}");
    expect(box.value).toBe("Hi @Grace Hopper");
    await user.keyboard("{Backspace}");
    expect(box.value).toBe("Hi @Grace Hopper");
    expect([box.selectionStart, box.selectionEnd]).toEqual([3, 16]);
    await waitFor(() => expect(boxChips()).toEqual([["@Grace Hopper", "selected"]]));
    expect(box.hasAttribute("data-chip-selected")).toBe(true);
    await user.keyboard("{Backspace}");
    expect(box.value).toBe("Hi ");
    expect(boxChips()).toEqual([]);
    await like.type(box, "there");
    await like.keys(box, "Enter");
    await waitFor(() => expect(sentTexts(zeke)).toEqual(["Hi there"]));
  });

  it("steps over the chip with the arrows, extends over it whole with Shift, and Delete before it selects it", async () => {
    const { box } = await withGracePicked();
    box.setSelectionRange(16, 16);
    fireEvent.keyDown(box, { key: "ArrowLeft" });
    expect([box.selectionStart, box.selectionEnd]).toEqual([3, 3]);
    fireEvent.keyDown(box, { key: "ArrowRight" });
    expect([box.selectionStart, box.selectionEnd]).toEqual([16, 16]);
    fireEvent.keyDown(box, { key: "ArrowLeft", shiftKey: true });
    expect([box.selectionStart, box.selectionEnd, box.selectionDirection]).toEqual([
      3,
      16,
      "backward",
    ]);
    box.setSelectionRange(3, 3);
    fireEvent.keyDown(box, { key: "Delete" });
    expect([box.selectionStart, box.selectionEnd]).toEqual([3, 16]);
    // A caret put inside the chip goes to its nearer edge.
    act(() => {
      box.setSelectionRange(6, 6);
      fireEvent.select(box);
    });
    await waitFor(() => expect([box.selectionStart, box.selectionEnd]).toEqual([3, 3]));
    // With a modifier, the text area has the key: a word at a time.
    box.setSelectionRange(16, 16);
    expect(fireEvent.keyDown(box, { key: "ArrowLeft", altKey: true })).toBe(true);
    expect([box.selectionStart, box.selectionEnd]).toEqual([16, 16]);
  });

  it("copies the chip with its person, and a paste into the box keeps it a mention", async () => {
    const { zeke, box } = await withGracePicked();
    box.setSelectionRange(0, 16);
    const copied = fakeClipboard();
    expect(fireEvent.copy(box, { clipboardData: copied.clipboardData })).toBe(false);
    expect(copied.data.get("text/plain")).toBe("Hi @Grace Hopper");
    expect(copied.data.has("application/x-zeke-mentions")).toBe(true);
    box.setSelectionRange(box.value.length, box.value.length);
    fireEvent.paste(box, {
      clipboardData: fakeClipboard(Object.fromEntries(copied.data)).clipboardData,
    });
    await waitFor(() => expect(box.value).toBe("Hi @Grace Hopper Hi @Grace Hopper"));
    expect(boxChips()).toEqual([
      ["@Grace Hopper", "other"],
      ["@Grace Hopper", "other"],
    ]);
    await like.keys(box, "Enter");
    await waitFor(() =>
      expect(sentTexts(zeke)).toEqual([`Hi <@${grace.userId}> Hi <@${grace.userId}>`]),
    );
  });

  it("cuts the chip with its person, and pasting it back keeps it a mention", async () => {
    const { zeke, box } = await withGracePicked();
    box.setSelectionRange(3, 16);
    const cut = fakeClipboard();
    fireEvent.cut(box, { clipboardData: cut.clipboardData });
    await waitFor(() => expect(box.value).toBe("Hi  "));
    expect(boxChips()).toEqual([]);
    box.setSelectionRange(4, 4);
    fireEvent.paste(box, {
      clipboardData: fakeClipboard(Object.fromEntries(cut.data)).clipboardData,
    });
    await waitFor(() => expect(box.value).toBe("Hi  @Grace Hopper"));
    expect(boxChips()).toEqual([["@Grace Hopper", "other"]]);
    await like.keys(box, "Enter");
    await waitFor(() => expect(sentTexts(zeke)).toEqual([`Hi  <@${grace.userId}>`]));
  });

  it("brings a deleted chip back with its person on undo, and takes it away again on redo", async () => {
    const { zeke, box } = await withGracePicked();
    const user = userEvent.setup();
    box.setSelectionRange(box.value.length, box.value.length);
    await user.keyboard("{Backspace}{Backspace}{Backspace}");
    expect(box.value).toBe("Hi ");
    expect(boxChips()).toEqual([]);
    // The text area's own undo and redo (Cmd+Z, Shift+Cmd+Z), as Chromium reports them.
    fireEvent.input(box, { target: { value: "Hi @Grace Hopper" }, inputType: "historyUndo" });
    await waitFor(() => expect(boxChips()).toEqual([["@Grace Hopper", "other"]]));
    fireEvent.input(box, { target: { value: "Hi " }, inputType: "historyRedo" });
    await waitFor(() => expect(boxChips()).toEqual([]));
    fireEvent.input(box, { target: { value: "Hi @Grace Hopper" }, inputType: "historyUndo" });
    await waitFor(() => expect(boxChips()).toEqual([["@Grace Hopper", "other"]]));
    box.setSelectionRange(box.value.length, box.value.length);
    await like.keys(box, "Enter");
    await waitFor(() => expect(sentTexts(zeke)).toEqual([`Hi <@${grace.userId}>`]));
  });

  it("brings a cut chip back with its person on undo", async () => {
    const { zeke, box } = await withGracePicked();
    box.setSelectionRange(3, 16);
    fireEvent.cut(box, { clipboardData: fakeClipboard().clipboardData });
    await waitFor(() => expect(box.value).toBe("Hi  "));
    fireEvent.input(box, { target: { value: "Hi @Grace Hopper " }, inputType: "historyUndo" });
    await waitFor(() => expect(boxChips()).toEqual([["@Grace Hopper", "other"]]));
    fireEvent.input(box, { target: { value: "Hi  " }, inputType: "historyRedo" });
    await waitFor(() => expect(boxChips()).toEqual([]));
    fireEvent.input(box, { target: { value: "Hi @Grace Hopper " }, inputType: "historyUndo" });
    await waitFor(() => expect(boxChips()).toEqual([["@Grace Hopper", "other"]]));
    box.setSelectionRange(box.value.length, box.value.length);
    await like.keys(box, "Enter");
    await waitFor(() => expect(sentTexts(zeke)).toEqual([`Hi <@${grace.userId}> `]));
  });

  it("keeps a name typed back by hand as words after a chip was deleted", async () => {
    const { zeke, box } = await withGracePicked();
    box.setSelectionRange(3, 16);
    fireEvent.cut(box, { clipboardData: fakeClipboard().clipboardData });
    await waitFor(() => expect(box.value).toBe("Hi  "));
    fireEvent.input(box, { target: { value: "Hi @Grace Hopper " }, inputType: "insertText" });
    await waitFor(() => expect(box.value).toBe("Hi @Grace Hopper "));
    expect(boxChips()).toEqual([]);
    box.setSelectionRange(box.value.length, box.value.length);
    await like.keys(box, "Enter");
    await waitFor(() => expect(sentTexts(zeke)).toEqual(["Hi @Grace Hopper "]));
  });

  it("pastes plain words for a copy from elsewhere", async () => {
    const zeke = show();
    render(<App />);
    const box = await textBox("#general");
    fireEvent.paste(box, {
      clipboardData: fakeClipboard({
        "text/plain": "@Grace Hopper",
        "application/x-zeke-mentions": "not what a box writes",
      }).clipboardData,
    });
    // Left to the text area, which jsdom does not paste into.
    expect(box.value).toBe("");
    // A chip of someone the box does not offer, here Ada herself: words too.
    fireEvent.paste(box, {
      clipboardData: fakeClipboard({
        "text/plain": "@Ada Lovelace",
        "application/x-zeke-mentions": JSON.stringify({
          text: "@Ada Lovelace",
          chips: [{ start: 0, end: 13, userId: ada.userId }],
        }),
      }).clipboardData,
    });
    expect(box.value).toBe("");
    expect(boxChips()).toEqual([]);
    expect(sentTexts(zeke)).toEqual([]);
  });

  it("keeps each chip its person when text is written between and around them", async () => {
    const zeke = show();
    render(<App />);
    const box = await textBox("#general");
    await like.type(box, "@gr");
    await picker();
    await like.keys(box, "Enter");
    await like.type(box, "and @li");
    await picker();
    await like.keys(box, "Enter");
    await waitFor(() => expect(box.value).toBe("@Grace Hopper and @Linus Torvalds "));
    const user = userEvent.setup();
    box.setSelectionRange(0, 0);
    await user.keyboard("So ");
    expect(boxChips()).toEqual([
      ["@Grace Hopper", "other"],
      ["@Linus Torvalds", "other"],
    ]);
    box.setSelectionRange(box.value.length, box.value.length);
    await like.keys(box, "Enter");
    await waitFor(() =>
      expect(sentTexts(zeke)).toEqual([`So <@${grace.userId}> and <@${linus.userId}> `]),
    );
  });
});

describe("The sidebar", () => {
  it("counts a channel's unread mentions with the badge, and keeps its name semibold", async () => {
    show(general, {
      unread: {
        _tag: "UnreadView",
        workspaces: [
          {
            accountId: adaAccount.id,
            workspaceId: engineId,
            channels: [{ channelId: crowd.id, unreadCount: 0, mentionCount: 2 }],
            notifySettings: [],
          },
        ],
        newLine: null,
      },
    });
    render(<App />);
    const button = await screen.findByRole("button", { name: /crowd/ });
    await waitFor(() => expect(button.textContent).toContain("2"));
    expect(button.textContent).toContain(", 2 mentions");
    expect(button.textContent).toContain(", unread");
    act(() => undefined);
  });
});
