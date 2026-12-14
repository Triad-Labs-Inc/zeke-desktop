// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { userEvent } from "@testing-library/user-event";
import { button as buttonPrimitive } from "@ui-sdk/core/button";
import { mount } from "@ui-sdk/core/testing";
import type {
  ChannelsViewEncoded,
  ComposerChoicesViewEncoded,
  MessagesViewEncoded,
  WorkspacesViewEncoded,
} from "@zeke/shared";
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

/**
 * The message box's formatting row, its shortcuts and link box, "Aa",
 * and the emoji picker, in jsdom; and that mentions and Enter to send
 * still work with the row shown and hidden. jsdom has no
 * `document.execCommand`, so edits go through the box's fallback, and
 * the browser's undo is not seen here.
 */

installDialogShims();

/** Trusted keys and typing, as `mentions.test.tsx` explains. */
const like = {
  type: async (box: HTMLElement, text: string) => {
    const typer = mount(buttonPrimitive, {}, "<root></root>");
    box.focus();
    await act(() => typer.type(text));
    typer.unmount();
  },
  keys: async (target: HTMLElement, ...names: Array<string>) => {
    const typer = mount(buttonPrimitive, {}, "<root></root>");
    target.focus();
    await act(() => typer.keys(...names));
    typer.unmount();
  },
};

beforeEach(() => {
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
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const engineId = "w-engine";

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

const general = {
  id: "c-general",
  name: "general",
  visibility: "public" as const,
  isGeneral: true,
  isInChannel: true,
  isCreator: false,
  memberCount: 2,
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
    people: {
      channelId: general.id,
      status: "loaded",
      people: [
        {
          userId: adaAccount.id,
          name: "Ada Lovelace",
          email: "ada@example.invalid",
          image: null,
          role: "member",
          isYou: true,
        },
        {
          userId: "u-grace",
          name: "Grace Hopper",
          email: "grace@example.invalid",
          image: null,
          role: "member",
          isYou: false,
        },
      ],
    },
    browse: null,
    candidates: null,
  },
};

const messages: MessagesViewEncoded = {
  ...emptyMessages,
  channel: {
    accountId: adaAccount.id,
    workspaceId: engineId,
    channelId: general.id,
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
  },
};

const choices = (extra: Partial<ComposerChoicesViewEncoded> = {}): ComposerChoicesViewEncoded => ({
  _tag: "ComposerChoicesView",
  formattingShown: true,
  recentEmoji: [],
  quickReactions: ["👍", "✅", "🎉"],
  ...extra,
});

const show = (composerChoices = choices()) => {
  const zeke = stubZeke({
    view: { ...emptyView, accounts: [adaAccount] },
    workspaces,
    channels,
    messages,
    composerChoices,
  });
  render(<App />);
  return zeke;
};

const textBox = () =>
  screen.findByRole<HTMLTextAreaElement>("textbox", { name: "Message #general" });

/** Puts `text` in the box with the selection from `start` to `end`. */
async function write(box: HTMLTextAreaElement, text: string, start: number, end = start) {
  await like.type(box, text);
  box.setSelectionRange(start, end);
  fireEvent.select(box);
}

/** Presses Ctrl (jsdom is not a Mac, so `mod` is Control) and the keys, in the box. */
const shortcut = (box: HTMLElement, key: string, extra: { shiftKey?: boolean } = {}) => {
  act(() => {
    fireEvent.keyDown(box, { key, ctrlKey: true, ...extra });
  });
};

const sentTexts = (zeke: ReturnType<typeof stubZeke>) =>
  zeke.messageCalls.filter((call) => call.name === "sendMessage").map((call) => call.arguments[3]);

describe("The formatting row", () => {
  it("has three named groups of named buttons, each with its shortcut, one tab stop and the arrow keys", async () => {
    show();
    await textBox();
    const row = screen.getByRole("toolbar", { name: "Formatting" });
    expect(
      within(row)
        .getAllByRole("group")
        .map((group) => group.getAttribute("aria-label")),
    ).toEqual(["Text style", "Links and lists", "Quotes and code"]);
    const names = within(row)
      .getAllByRole("button")
      .map((button) => button.getAttribute("aria-label"));
    expect(names).toEqual([
      "Bold",
      "Italic",
      "Strikethrough",
      "Link",
      "Numbered list",
      "Bulleted list",
      "Quote",
      "Code",
      "Code block",
    ]);
    const bold = within(row).getByRole("button", { name: "Bold" });
    expect(bold.getAttribute("aria-keyshortcuts")).toBe("Control+B");
    expect(
      within(row)
        .getAllByRole("button")
        .filter((button) => button.tabIndex === 0),
    ).toEqual([bold]);
    await like.keys(bold, "ArrowRight");
    expect(document.activeElement).toBe(within(row).getByRole("button", { name: "Italic" }));
  });

  it("shows its shortcut in a tooltip", async () => {
    show();
    await textBox();
    await userEvent.hover(screen.getByRole("button", { name: "Bold" }));
    const tooltip = await screen.findByRole("tooltip");
    // The keys are wrapped in a left-to-right isolate.
    expect(tooltip.textContent).toBe("Bold \u2066Ctrl+B\u2069");
  });

  it("wraps the selection, and shows the format at the caret as pressed", async () => {
    show();
    const box = await textBox();
    await write(box, "say hi", 4, 6);
    const bold = screen.getByRole("button", { name: "Bold" });
    expect(bold.getAttribute("aria-pressed")).toBe("false");
    await userEvent.click(bold);
    expect(box.value).toBe("say *hi*");
    expect([box.selectionStart, box.selectionEnd]).toEqual([4, 8]);
    expect(document.activeElement).toBe(box);
    box.setSelectionRange(6, 6);
    fireEvent.select(box);
    await waitFor(() => expect(bold.getAttribute("aria-pressed")).toBe("true"));
    await userEvent.click(bold);
    expect(box.value).toBe("say hi");
  });

  it("prefixes lines for lists and quotes", async () => {
    show();
    const box = await textBox();
    await write(box, "one", 0, 3);
    await userEvent.click(screen.getByRole("button", { name: "Numbered list" }));
    expect(box.value).toBe("1. one");
    await userEvent.click(screen.getByRole("button", { name: "Quote" }));
    expect(box.value).toBe("> one");
  });
});

describe("The formatting shortcuts", () => {
  it("act on the box that has the focus, and only there", async () => {
    show();
    const box = await textBox();
    await write(box, "a b c", 0, 1);
    shortcut(box, "b");
    expect(box.value).toBe("*a* b c");
    box.setSelectionRange(4, 5);
    shortcut(box, "i");
    expect(box.value).toBe("*a* _b_ c");
    box.setSelectionRange(8, 9);
    shortcut(box, "x", { shiftKey: true });
    expect(box.value).toBe("*a* _b_ ~c~");
    box.setSelectionRange(0, 0);
    shortcut(box, "c", { shiftKey: true });
    expect(box.value).toBe("``*a* _b_ ~c~");
    // Not with the focus elsewhere.
    box.blur();
    shortcut(document.body, "b");
    expect(box.value).toBe("``*a* _b_ ~c~");
  });

  it("do nothing while an input method composes", async () => {
    show();
    const box = await textBox();
    await write(box, "word", 0, 4);
    act(() => {
      fireEvent.keyDown(box, { key: "b", ctrlKey: true, isComposing: true });
    });
    expect(box.value).toBe("word");
  });
});

describe("The link box", () => {
  it("opens with Ctrl+K and makes the selection a link to the address typed", async () => {
    show();
    const box = await textBox();
    await write(box, "read the docs", 9, 13);
    shortcut(box, "k");
    const dialog = await screen.findByRole("dialog", { name: "Add a link" });
    // The title bar's Ctrl+K (Search) steps aside in the message box.
    expect(screen.queryByRole("dialog", { name: /^Search / })).toBeNull();
    const address = within(dialog).getByRole("textbox", { name: "Link address" });
    await userEvent.type(address, "javascript:alert(1){Enter}");
    expect(await within(dialog).findByRole("alert")).toBeTruthy();
    expect(box.value).toBe("read the docs");
    await userEvent.clear(address);
    await userEvent.type(address, "zeke.so/docs{Enter}");
    await waitFor(() => expect(box.value).toBe("read the [docs](https://zeke.so/docs)"));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(document.activeElement).toBe(box);
  });

  it("opens from the Link button, and edits or removes a link already there", async () => {
    show();
    const box = await textBox();
    await write(box, "[here](https://old.example)", 2);
    await userEvent.click(screen.getByRole("button", { name: "Link" }));
    const dialog = await screen.findByRole("dialog", { name: "Edit link" });
    expect(within(dialog).getByRole<HTMLInputElement>("textbox").value).toBe("https://old.example");
    await userEvent.click(within(dialog).getByRole("button", { name: "Remove link" }));
    await waitFor(() => expect(box.value).toBe("here"));
  });
});

describe('"Aa"', () => {
  it("hides and shows the row on this computer, and the shortcuts work either way", async () => {
    const zeke = show();
    const box = await textBox();
    const aa = screen.getByRole("button", { name: "Show formatting" });
    expect(aa.getAttribute("aria-pressed")).toBe("true");
    await userEvent.click(aa);
    expect(zeke.composerChoiceCalls).toEqual([{ name: "setFormattingShown", shown: false }]);
    await waitFor(() => expect(screen.queryByRole("toolbar", { name: "Formatting" })).toBeNull());
    expect(aa.getAttribute("aria-pressed")).toBe("false");
    await write(box, "hi", 0, 2);
    shortcut(box, "b");
    expect(box.value).toBe("*hi*");
    // A change made in another box, or window, shows here too.
    act(() => zeke.pushComposerChoices(choices({ formattingShown: true })));
    expect(await screen.findByRole("toolbar", { name: "Formatting" })).toBeTruthy();
  });

  it("is folded away by default, and every shortcut still works with it folded", async () => {
    // The main process's default for someone who never pressed "Aa".
    show(choices({ formattingShown: false }));
    const box = await textBox();
    expect(screen.queryByRole("toolbar", { name: "Formatting" })).toBeNull();
    expect(
      screen.getByRole("button", { name: "Show formatting" }).getAttribute("aria-pressed"),
    ).toBe("false");
    await write(box, "a b c", 0, 1);
    shortcut(box, "b");
    expect(box.value).toBe("*a* b c");
    box.setSelectionRange(4, 5);
    shortcut(box, "i");
    expect(box.value).toBe("*a* _b_ c");
    box.setSelectionRange(8, 9);
    shortcut(box, "x", { shiftKey: true });
    expect(box.value).toBe("*a* _b_ ~c~");
    box.setSelectionRange(0, 0);
    shortcut(box, "c", { shiftKey: true });
    expect(box.value).toBe("``*a* _b_ ~c~");
    await userEvent.clear(box);
    await write(box, "read the docs", 9, 13);
    shortcut(box, "k");
    expect(await screen.findByRole("dialog", { name: "Add a link" })).toBeTruthy();
  });

  it("unfolds the row above the text, set apart by a hairline, its pressed buttons filled", async () => {
    show(choices({ formattingShown: false }));
    const box = await textBox();
    await userEvent.click(screen.getByRole("button", { name: "Show formatting" }));
    const row = await screen.findByRole("toolbar", { name: "Formatting" });
    expect(row.compareDocumentPosition(box) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(row.className).toContain("border-b");
    expect(row.className).not.toMatch(/border-l/);
    await write(box, "hi", 0, 2);
    shortcut(box, "b");
    const bold = within(row).getByRole("button", { name: "Bold" });
    await waitFor(() => expect(bold.getAttribute("aria-pressed")).toBe("true"));
    expect(bold.className).toContain("data-pressed:bg-pressed");
  });

  it("starts hidden when the main process remembers it so", async () => {
    show(choices({ formattingShown: false }));
    await textBox();
    await waitFor(() =>
      expect(
        screen.getByRole("button", { name: "Show formatting" }).getAttribute("aria-pressed"),
      ).toBe("false"),
    );
    expect(screen.queryByRole("toolbar", { name: "Formatting" })).toBeNull();
  });
});

describe("Mentions and Enter to send", () => {
  for (const formattingShown of [true, false]) {
    it(`still pick and send with the row ${formattingShown ? "shown" : "hidden"}`, async () => {
      const zeke = show(choices({ formattingShown }));
      const box = await textBox();
      await like.type(box, "Hi @gr");
      await screen.findByRole("listbox");
      await like.keys(box, "Enter");
      await waitFor(() => expect(box.value).toBe("Hi @Grace Hopper "));
      expect(sentTexts(zeke)).toEqual([]);
      await like.type(box, "*now*");
      await like.keys(box, "Enter");
      await waitFor(() => expect(sentTexts(zeke)).toEqual(["Hi <@u-grace> *now*"]));
    });
  }
});

describe("The emoji picker", () => {
  it("searches, inserts the emoji Enter picks at the caret, and remembers it", async () => {
    const zeke = show();
    const box = await textBox();
    await write(box, "hello world", 5);
    await userEvent.click(screen.getByRole("button", { name: "Add an emoji" }));
    const dialog = await screen.findByRole("dialog", { name: "Add an emoji" });
    const search = within(dialog).getByRole("searchbox", { name: "Search emoji" });
    await waitFor(() => expect(document.activeElement).toBe(search));
    // A press inside the picker keeps it open. Search for a single-match emoji
    // that is not the unfiltered list's first entry (😀 Grinning face), so the
    // footer can only match once frimousse's async filter callback has settled.
    await userEvent.type(search, "octopus");
    const footer = dialog.querySelector("[data-slot=emoji-picker-footer]");
    await waitFor(() => expect(footer?.textContent).toMatch(/Octopus/));
    const picked = footer?.firstElementChild?.textContent ?? "";
    expect(picked).toBe("🐙");
    await userEvent.keyboard("{Enter}");
    await waitFor(() => expect(box.value).toBe(`hello${picked} world`));
    expect(zeke.composerChoiceCalls).toEqual([{ name: "rememberEmoji", emoji: picked }]);
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(document.activeElement).toBe(box);
    expect(box.selectionStart).toBe(5 + picked.length);
  });

  it("offers the recently used emoji it knows, and closes with Escape, the focus back in the text", async () => {
    show(choices({ recentEmoji: ["🎉", "👍🏽", "not-an-emoji"] }));
    const box = await textBox();
    await userEvent.click(screen.getByRole("button", { name: "Add an emoji" }));
    const dialog = await screen.findByRole("dialog", { name: "Add an emoji" });
    const recent = await within(dialog).findByRole("group", { name: "Recently used" });
    // Each named by the bundled data, a skin tone by its emoji's name.
    expect(
      within(recent)
        .getAllByRole("button")
        .map((button) => [button.textContent, button.getAttribute("aria-label")]),
    ).toEqual([
      ["🎉", "Party popper"],
      ["👍🏽", "Thumbs up"],
    ]);
    await userEvent.keyboard("{Escape}");
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(document.activeElement).toBe(box);
    expect(box.value).toBe("");
  });
});

describe("Enter and Shift+Enter", () => {
  it("is a new line inside a code block, and Cmd+Enter sends from there", async () => {
    const zeke = show();
    const box = await textBox();
    await write(box, "```\nconst a = 1;", 17);
    const enter = fireEvent.keyDown(box, { key: "Enter" });
    // Not handled: the text area makes its own new line.
    expect(enter).toBe(true);
    expect(sentTexts(zeke)).toEqual([]);
    fireEvent.keyDown(box, { key: "Enter", ctrlKey: true });
    await waitFor(() => expect(sentTexts(zeke)).toEqual(["```\nconst a = 1;"]));
  });

  it("sends from a closed code block's end, as anywhere else", async () => {
    const zeke = show();
    const box = await textBox();
    await write(box, "```\nx\n```", 9);
    fireEvent.keyDown(box, { key: "Enter" });
    await waitFor(() => expect(sentTexts(zeke)).toEqual(["```\nx\n```"]));
  });

  it("continues a list on Shift+Enter, and ends it on an empty item", async () => {
    const zeke = show();
    const box = await textBox();
    await write(box, "1. one", 6);
    fireEvent.keyDown(box, { key: "Enter", shiftKey: true });
    expect(box.value).toBe("1. one\n2. ");
    fireEvent.keyDown(box, { key: "Enter", shiftKey: true });
    expect(box.value).toBe("1. one\n");
    expect(sentTexts(zeke)).toEqual([]);
  });
});

describe("Guards", () => {
  it("changes nothing when a button is pressed while an input method composes", async () => {
    show();
    const box = await textBox();
    await write(box, "word", 0, 4);
    fireEvent.compositionStart(box);
    await userEvent.click(screen.getByRole("button", { name: "Bold" }));
    expect(box.value).toBe("word");
    fireEvent.compositionEnd(box);
    await userEvent.click(screen.getByRole("button", { name: "Bold" }));
    expect(box.value).toBe("*word*");
  });

  it("offers no link inside code, by button or shortcut", async () => {
    show();
    const box = await textBox();
    await write(box, "see `code` here", 7);
    const link = screen.getByRole("button", { name: "Link" });
    await waitFor(() => expect(link.getAttribute("aria-disabled")).toBe("true"));
    shortcut(box, "k");
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("takes away the empty pair Bold put at the caret once the caret leaves it", async () => {
    show();
    const box = await textBox();
    await write(box, "hi ", 3);
    shortcut(box, "b");
    expect(box.value).toBe("hi **");
    box.setSelectionRange(1, 1);
    fireEvent.select(box);
    await waitFor(() => expect(box.value).toBe("hi "));
    expect(box.selectionStart).toBe(1);
  });

  it("keeps the pair once something is typed in it, and pairs typed by hand", async () => {
    show();
    const box = await textBox();
    await write(box, "hi ", 3);
    shortcut(box, "b");
    await like.type(box, "x");
    expect(box.value).toBe("hi *x*");
    box.setSelectionRange(0, 0);
    fireEvent.select(box);
    await like.type(box, " typed ** here");
    box.setSelectionRange(0, 0);
    fireEvent.select(box);
    expect(box.value).toContain("typed ** here");
    expect(box.value).toContain("*x*");
  });

  for (const typed of ["2 ** 10 = 1024", "fill in: __ blank", "~~ x ~~", "first\n**\nlast"]) {
    it(`sends ${JSON.stringify(typed)} exactly as typed`, async () => {
      const zeke = show();
      const box = await textBox();
      fireEvent.input(box, { target: { value: typed } });
      box.setSelectionRange(typed.length, typed.length);
      fireEvent.keyDown(box, { key: "Enter" });
      await waitFor(() => expect(sentTexts(zeke)).toEqual([typed]));
    });
  }
});
