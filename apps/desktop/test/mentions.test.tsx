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
    // Ada's own mention and @here are highlighted.
    expect(mentions).toEqual([
      ["@Ada Lovelace", "highlighted"],
      ["@Linus T.", "plain"],
      ["@unknown", "plain"],
      ["@here", "highlighted"],
    ]);
    expect(second?.textContent).toContain("<@u-linus>");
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
