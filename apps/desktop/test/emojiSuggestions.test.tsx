// @vitest-environment jsdom
import { act, cleanup, render, screen, waitFor, within } from "@testing-library/react";
import { button as buttonPrimitive } from "@ui-sdk/core/button";
import { mount } from "@ui-sdk/core/testing";
import type {
  ChannelsViewEncoded,
  CustomEmojiViewEncoded,
  MessagesViewEncoded,
  WorkspacesViewEncoded,
} from "@zeke/shared";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { App } from "../src/renderer/App.tsx";
import {
  emojiChoicesOf,
  emojiQueryInCode,
  emojiSuggestionsFor,
} from "../src/renderer/lib/emojiSuggestions.ts";
import { customEmojiSetOf } from "../src/renderer/lib/customEmoji.ts";
import { loadEmojiNames } from "../src/renderer/lib/emojiNames.ts";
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
 * Typing `:` and two letters in a message box (`lib/emojiSuggestions.ts`):
 * the workspace's custom emoji first, then standard ones, picked with
 * Enter or Tab, closed with Escape, never after a word character, in code
 * or for one letter, beside the mention picker in the same box.
 */

installDialogShims();

let names: ReadonlyMap<string, string>;
beforeAll(async () => {
  names = await loadEmojiNames();
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

/**
 * Types and presses keys in the focused element as a person would. UI SDK
 * opens a trigger menu only for input a person made (`isTrusted`); its
 * testing helpers send events it trusts, through a throwaway mount.
 */
const like = {
  type: async (box: HTMLElement, text: string) => {
    const typer = mount(buttonPrimitive, {}, "<root></root>");
    box.focus();
    await act(() => typer.type(text));
    typer.unmount();
  },
  keys: async (box: HTMLElement, ...keyNames: Array<string>) => {
    const typer = mount(buttonPrimitive, {}, "<root></root>");
    box.focus();
    await act(() => typer.keys(...keyNames));
    typer.unmount();
  },
};

const now = new Date("2026-11-25T12:00:00.000Z");
const engineId = "00000000-0000-4000-8000-000000000001";
const stoneId = "00000000-0000-4000-9000-000000000001";
const partyId = "00000000-0000-4000-9000-000000000002";
const grace = { userId: "u-grace", name: "Grace Hopper" };

type WorkspaceChannels = NonNullable<ChannelsViewEncoded["workspace"]>;
type ChannelEncoded = WorkspaceChannels["channels"][number];
type ChannelMessages = NonNullable<MessagesViewEncoded["channel"]>;
type MessageEncoded = ChannelMessages["messages"][number];
type WorkspaceEmoji = NonNullable<CustomEmojiViewEncoded["workspace"]>;
type EmojiEncoded = WorkspaceEmoji["emoji"][number];

const workspaces = (role: "owner" | "member" | "guest" = "member"): WorkspacesViewEncoded => ({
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
): MessageEncoded => ({
  id: `m-${sequence}`,
  sequence,
  position: sequence,
  author: grace,
  isOwn: false,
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

const messagesView = (messages: ReadonlyArray<MessageEncoded>): MessagesViewEncoded => ({
  ...emptyMessages,
  channel: {
    accountId: adaAccount.id,
    workspaceId: engineId,
    channelId: general.id,
    status: "loaded",
    messages: [...messages],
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

const stone: EmojiEncoded = {
  id: stoneId,
  name: "stone",
  aliases: ["pebble"],
  animated: false,
  width: 64,
  height: 64,
  source: "slack",
  addedBy: null,
  addedAt: "2026-11-24T10:00:00.000Z",
  canRemove: false,
};

const party: EmojiEncoded = {
  ...stone,
  id: partyId,
  name: "party-time",
  aliases: [],
  animated: true,
  source: "zeke",
  addedBy: { userId: adaAccount.id, name: "Ada Lovelace" },
  canRemove: true,
};

const emojiView = (
  extra: Partial<WorkspaceEmoji> = {},
  emoji: ReadonlyArray<EmojiEncoded> = [party, stone],
): CustomEmojiViewEncoded => ({
  _tag: "CustomEmojiView",
  workspace: {
    accountId: adaAccount.id,
    workspaceId: engineId,
    status: "loaded",
    emoji: [...emoji],
    limit: 2000,
    canAdd: true,
    canImport: false,
    slackImport: null,
    adding: false,
    addFailure: null,
    removing: [],
    removeFailure: null,
    startingImport: false,
    importFailure: null,
    ...extra,
  },
  notice: null,
});

const shipit: EmojiEncoded = {
  ...stone,
  id: "00000000-0000-4000-9000-000000000003",
  name: "shipit",
  aliases: ["ship_it"],
};

function renderApp(messages: ReadonlyArray<MessageEncoded> = []) {
  const zeke = stubZeke({
    view: { ...emptyView, accounts: [adaAccount] },
    workspaces: workspaces(),
    channels,
    messages: messagesView(messages),
    customEmoji: emojiView({}, [party, stone, shipit]),
  });
  render(<App />);
  return zeke;
}

const textBox = () =>
  screen.findByRole<HTMLTextAreaElement>("textbox", { name: "Message #general" });
const optionNames = (list: HTMLElement) =>
  within(list)
    .getAllByRole("option")
    .map((option) => option.textContent);
const sentTexts = (zeke: ReturnType<typeof stubZeke>) =>
  zeke.messageCalls.filter((call) => call.name === "sendMessage").map((call) => call.arguments[3]);

describe("Emoji in the message box after a colon", () => {
  it("offers the workspace's emoji first, then standard ones, and Enter puts the emoji in", async () => {
    const zeke = renderApp();
    const box = await textBox();
    await like.type(box, "Ship it :shi");
    const list = await screen.findByRole("listbox");
    const shown = optionNames(list);
    // The custom one first, by its name (its alias is the same emoji), then the standard ones.
    expect(shown[0]).toBe(":shipit:");
    expect(shown).not.toContain(":ship_it:");
    expect(shown).toContain(`${names.has("🚢") ? "🚢" : ""}:ship:`);
    expect(within(list).getAllByRole("option")[0]?.querySelector("img")?.getAttribute("alt")).toBe(
      ":shipit:",
    );
    await like.keys(box, "Enter");
    await waitFor(() => expect(box.value).toBe("Ship it :shipit: "));
    // Enter picked; nothing was sent, and the list closed.
    expect(sentTexts(zeke)).toEqual([]);
    await waitFor(() => expect(screen.queryByRole("listbox")).toBeNull());
    await like.keys(box, "Enter");
    await waitFor(() => expect(sentTexts(zeke)).toEqual(["Ship it :shipit: "]));
  });

  it("offers :-1: for :-1, a name that is not a word", async () => {
    renderApp();
    const box = await textBox();
    await like.type(box, "Hm :-1");
    expect(box.value).toBe("Hm :-1");
    expect(optionNames(await screen.findByRole("listbox"))[0]).toBe("👎:-1:");
    await like.keys(box, "Enter");
    await waitFor(() => expect(box.value).toBe("Hm 👎 "));
  });

  it("puts a standard emoji in as its character, with Tab", async () => {
    renderApp();
    const box = await textBox();
    await like.type(box, ":shir");
    const list = await screen.findByRole("listbox");
    expect(optionNames(list)[0]).toBe("👕:shirt:");
    await like.keys(box, "Tab");
    await waitFor(() => expect(box.value).toBe("👕 "));
  });

  it("moves with the arrows, and writes an alias as found", async () => {
    renderApp();
    const box = await textBox();
    await like.type(box, ":shi");
    const second = optionNames(await screen.findByRole("listbox"))[1] ?? "";
    await like.keys(box, "ArrowDown", "Enter");
    await waitFor(() => expect(box.value).toBe(`${second.slice(0, second.indexOf(":"))} `));
    await like.type(box, ":pebb");
    await screen.findByRole("listbox");
    await like.keys(box, "Enter");
    await waitFor(() => expect(box.value).toMatch(/ :pebble: $/));
  });

  // One test per text: each send renders and types through UI SDK's
  // trusted events, slow on CI's two CPUs, so a loop of them outran one
  // test's 15 seconds there and its leftover work failed the next tests.
  it.each([
    ":s",
    "at 10:30",
    "re:fix",
    "`:shi",
    "`a :shi",
    ":-P",
    ":-D",
    ":-O",
    ":-S",
    ":-B",
    ":-X",
  ])(
    "offers nothing for %j (one letter, after a word character, in code, an emoticon), so Enter sends",
    async (typed) => {
      const zeke = renderApp();
      const box = await textBox();
      await like.type(box, typed);
      expect(screen.queryByRole("listbox")).toBeNull();
      await like.keys(box, "Enter");
      await waitFor(() => expect(sentTexts(zeke).at(-1)).toBe(typed));
      await waitFor(() => expect(box.value).toBe(""));
    },
  );

  it("offers nothing in a code block never closed", async () => {
    renderApp();
    const box = await textBox();
    // Enter is a new line there.
    await like.type(box, "```\n:shi");
    expect(box.value).toBe("```\n:shi");
    expect(screen.queryByRole("listbox")).toBeNull();
  });

  it("closes on Escape and keeps the text, and sits beside the mention picker", async () => {
    renderApp();
    const box = await textBox();
    await like.type(box, ":sto");
    await screen.findByRole("listbox");
    await like.keys(box, "Escape");
    await waitFor(() => expect(screen.queryByRole("listbox")).toBeNull());
    expect(box.value).toBe(":sto");
    await like.type(box, " @");
    const mentions = await screen.findByRole("listbox");
    expect(optionNames(mentions).some((name) => name?.includes(":"))).toBe(false);
  });

  it("works in an edit box, where Enter picks and does not save while the list is open", async () => {
    const zeke = renderApp([
      message(1, "Shipped", {
        author: { userId: adaAccount.id, name: "Ada Lovelace" },
        isOwn: true,
        canEdit: true,
      }),
    ]);
    const box = await textBox();
    // Up arrow in the empty box edits the person's last message.
    await like.keys(box, "ArrowUp");
    const editBox = await screen.findByRole<HTMLTextAreaElement>("textbox", {
      name: "Edit message",
    });
    await like.type(editBox, " :sto");
    await screen.findByRole("listbox");
    await like.keys(editBox, "Enter");
    await waitFor(() => expect(editBox.value).toBe("Shipped :stone: "));
    expect(zeke.messageCalls.some((call) => call.name === "editMessage")).toBe(false);
  });
});

describe("Choosing the emoji a query offers", () => {
  it("ranks a name that starts with the query first, custom first, at most eight", () => {
    const choices = emojiChoicesOf(customEmojiSetOf(emojiView({}, [party, stone, shipit])), names);
    expect([...emojiSuggestionsFor(choices, "s")]).toEqual([]);
    const shown = [...emojiSuggestionsFor(choices, "sh")];
    expect(shown[0]).toBe("c:shipit");
    expect(shown).toHaveLength(8);
    // Found by the standard emoji's name too ("Party popper").
    expect(emojiSuggestionsFor(choices, "popper").has("s:tada")).toBe(true);
    expect([...emojiSuggestionsFor(choices, "rty-t")]).toEqual(["c:party-time"]);
    // A query that does not start with a letter or digit matches only names that start with it.
    expect([...emojiSuggestionsFor(choices, "+1")]).toEqual(["s:+1"]);
    expect([...emojiSuggestionsFor(choices, "-1")]).toEqual(["s:-1"]);
    for (const emoticon of ["-p", "-d", "-o", "-s", "-b", "-x", "-P"]) {
      expect([...emojiSuggestionsFor(choices, emoticon)]).toEqual([]);
    }
  });

  it("knows a colon inside code", () => {
    expect(emojiQueryInCode("`:sh", 1)).toBe(true);
    expect(emojiQueryInCode("`a` :sh", 4)).toBe(false);
    expect(emojiQueryInCode("```\n:sh", 4)).toBe(true);
    expect(emojiQueryInCode("\\`:sh", 2)).toBe(false);
  });
});
