// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { userEvent } from "@testing-library/user-event";
import type {
  ChannelsViewEncoded,
  CustomEmojiViewEncoded,
  MessagesViewEncoded,
  WorkspacesViewEncoded,
} from "@zeke/shared";
import { customEmojiPictureUrl } from "@zeke/shared/customEmojiPictures";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { App } from "../src/renderer/App.tsx";
import { stillCanvasSide } from "../src/renderer/components/custom-emoji.tsx";
import { emojiTextPieces, unknownCustomEmojiTip } from "../src/renderer/lib/customEmoji.ts";
import { loadEmojiData, withCustomEmoji } from "../src/renderer/lib/emojiData.ts";
import { loadEmojiNames } from "../src/renderer/lib/emojiNames.ts";
import {
  importPercent,
  importResultLines,
  importStatusWords,
  matchesEmojiSearch,
  suggestedEmojiName,
} from "../src/renderer/lib/emojiSettings.ts";
import { pngOf, svgBytes } from "./emojiImages.ts";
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
 * Custom emoji in the window: a `:name:` in a message's text and as a
 * reaction (the image, the quiet chip of a name the workspace lacks, or
 * the name as typed before the list is known), the picker's section of
 * the workspace's own, and Settings › Emoji. The fake main process
 * records the calls; a test gives the view the real one would answer.
 */

installDialogShims();

beforeAll(async () => {
  await loadEmojiNames();
});

vi.stubEnv("TZ", "UTC");
const now = new Date("2026-11-25T12:00:00.000Z");

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(now);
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

const stoneUrl = customEmojiPictureUrl({
  accountId: adaAccount.id,
  workspaceId: engineId,
  emojiId: stoneId,
});

function renderApp(options: Partial<Parameters<typeof stubZeke>[0]> = {}) {
  const zeke = stubZeke({
    view: { ...emptyView, accounts: [adaAccount] },
    workspaces: workspaces(),
    channels,
    messages: messagesView([]),
    customEmoji: emojiView(),
    ...options,
  });
  render(<App />);
  return zeke;
}

const mainList = () => screen.findByRole("region", { name: "Messages in #general" });
const rowOf = (list: HTMLElement, text: string) =>
  within(list)
    .getAllByRole("listitem")
    .find((item) => item.textContent?.includes(text))!;

describe("Where a message's text writes a custom emoji", () => {
  it("cuts `:name:` out of text, never touching a letter or digit, never a standard emoji's", () => {
    expect(emojiTextPieces("Shipped :stone: today")).toEqual([
      "Shipped ",
      { name: "stone" },
      " today",
    ]);
    expect(emojiTextPieces(":foo::bar:")).toEqual([{ name: "foo" }, { name: "bar" }]);
    expect(emojiTextPieces("at 10:30:45")).toEqual(["at 10:30:45"]);
    expect(emojiTextPieces("re:fix: it")).toEqual(["re:fix: it"]);
    expect(emojiTextPieces("so :smile: and :Upper:")).toEqual(["so :smile: and :Upper:"]);
    expect(emojiTextPieces("no colons")).toEqual(["no colons"]);
    // A `:a:` refused (it touches the next name) gives its closing colon to the next one.
    expect(emojiTextPieces(":ship-:fern:")).toEqual([":ship-", { name: "fern" }]);
    expect(emojiTextPieces("go :smile_:stone: now")).toEqual([
      "go :smile_",
      { name: "stone" },
      " now",
    ]);
  });
});

describe("Custom emoji in a message", () => {
  it("draws a known one's image at the text's height, a missing one as a quiet chip, and none in code", async () => {
    renderApp({
      messages: messagesView([message(1, "Shipped :stone: and :ghosty: but `:stone:` stays")]),
    });
    const row = rowOf(await mainList(), "Shipped");
    const image = within(row).getByRole("img", { name: ":stone:" });
    expect(image.getAttribute("src")).toBe(stoneUrl);
    const chip = row.querySelector("[data-custom-emoji-unknown]");
    expect(chip?.textContent).toBe(":ghosty:");
    expect(chip?.getAttribute("title")).toBe(unknownCustomEmojiTip);
    expect(row.querySelector("code")?.textContent).toBe(":stone:");
    expect(within(row).getAllByRole("img", { name: ":stone:" })).toHaveLength(1);
  });

  it("never draws one inside a link's text", async () => {
    renderApp({ messages: messagesView([message(1, "See https://example.com/:stone:/x now")]) });
    const row = rowOf(await mainList(), "See");
    const link = within(row).getByRole("link");
    expect(link.textContent).toBe("https://example.com/:stone:/x");
    expect(within(row).queryByRole("img", { name: ":stone:" })).toBeNull();
  });

  it("shows the name when a still one's image does not load", async () => {
    vi.stubGlobal("matchMedia", (query: string) => ({
      matches: query.includes("reduce"),
      addEventListener: () => {},
      removeEventListener: () => {},
    }));
    // An image that fails as soon as it is asked for.
    vi.stubGlobal(
      "Image",
      class extends EventTarget {
        naturalWidth = 0;
        naturalHeight = 0;
        set src(_address: string) {
          queueMicrotask(() => this.dispatchEvent(new Event("error")));
        }
      },
    );
    renderApp({ messages: messagesView([message(1, "Yay :party-time:")]) });
    const row = rowOf(await mainList(), "Yay");
    await waitFor(() =>
      expect(row.querySelector("[data-custom-emoji-unknown]")?.textContent).toBe(":party-time:"),
    );
  });

  it("shows a name as typed until the list is known, then draws it", async () => {
    const zeke = renderApp({
      messages: messagesView([message(1, "Look :stone: here")]),
      customEmoji: emojiView({ status: "loading" }, []),
    });
    const row = rowOf(await mainList(), "Look");
    expect(row.textContent).toContain("Look :stone: here");
    expect(row.querySelector("[data-custom-emoji-unknown]")).toBeNull();
    act(() => zeke.pushCustomEmoji(emojiView()));
    await waitFor(() => expect(within(row).getByRole("img", { name: ":stone:" })).toBeTruthy());
  });

  it("keeps an animated one still while the system reduces motion", async () => {
    vi.stubGlobal("matchMedia", (query: string) => ({
      matches: query.includes("reduce"),
      addEventListener: () => {},
      removeEventListener: () => {},
    }));
    renderApp({ messages: messagesView([message(1, "Yay :party-time:")]) });
    const row = rowOf(await mainList(), "Yay");
    const still = row.querySelector("[data-custom-emoji='party-time']");
    expect(still?.tagName).toBe("CANVAS");
    expect(still?.hasAttribute("data-still")).toBe(true);
  });

  it("draws a still at its box's size in device pixels, and releases it on unmount", async () => {
    expect(stillCanvasSide(22, 2, 512)).toBe(44);
    expect(stillCanvasSide(22, 1.5, 512)).toBe(33);
    // Never past the image's own detail.
    expect(stillCanvasSide(200, 2, 64)).toBe(64);
    expect(stillCanvasSide(22, 0, 512)).toBe(22);

    vi.stubGlobal("matchMedia", (query: string) => ({
      matches: query.includes("reduce"),
      addEventListener: () => {},
      removeEventListener: () => {},
    }));
    vi.stubGlobal("devicePixelRatio", 2);
    vi.stubGlobal(
      "Image",
      class extends EventTarget {
        naturalWidth = 512;
        naturalHeight = 256;
        set src(address: string) {
          if (address !== "") queueMicrotask(() => this.dispatchEvent(new Event("load")));
        }
      },
    );
    vi.spyOn(HTMLElement.prototype, "clientWidth", "get").mockReturnValue(22);
    vi.spyOn(HTMLElement.prototype, "clientHeight", "get").mockReturnValue(22);
    const drawImage = vi.fn<(...values: Array<unknown>) => void>();
    const context: Pick<CanvasRenderingContext2D, "drawImage"> = { drawImage };
    vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockImplementation(
      // jsdom has no canvas: only what the still draws with.
      // oxlint-disable-next-line typescript/no-unsafe-type-assertion
      () => context as CanvasRenderingContext2D,
    );
    renderApp({ messages: messagesView([message(1, "Yay :party-time:")]) });
    const row = rowOf(await mainList(), "Yay");
    const still = row.querySelector<HTMLCanvasElement>("canvas[data-custom-emoji='party-time']");
    await waitFor(() => expect(drawImage).toHaveBeenCalled());
    expect(still?.width).toBe(44);
    expect(still?.height).toBe(44);
    // The picture fitted in the square: 44 by 22, centred.
    expect(drawImage.mock.calls[0]?.slice(1)).toEqual([0, 11, 44, 22]);
    cleanup();
    expect(still?.width).toBe(0);
    expect(still?.height).toBe(0);
  });

  it("lets an animated one move otherwise", async () => {
    renderApp({ messages: messagesView([message(1, "Yay :party-time:")]) });
    const row = rowOf(await mainList(), "Yay");
    expect(row.querySelector("[data-custom-emoji='party-time']")?.tagName).toBe("IMG");
  });
});

describe("Custom reactions", () => {
  const reacted = message(1, "Release is out", {
    reactions: [
      {
        emoji: ":stone:",
        count: 2,
        reacted: false,
        people: [grace, { userId: "u-x", name: "Xu" }],
      },
      { emoji: ":ghosty:", count: 1, reacted: false, people: [grace] },
    ],
  });

  it("show a known one's image and a missing one's name, and press as any pill", async () => {
    const zeke = renderApp({ messages: messagesView([reacted]) });
    const row = rowOf(await mainList(), "Release");
    const pills = within(row).getByRole("toolbar", { name: "Reactions" });
    const stonePill = within(pills).getByRole("button", { name: ":stone:, 2 reactions" });
    expect(stonePill.querySelector("img")?.getAttribute("src")).toBe(stoneUrl);
    const ghostPill = within(pills).getByRole("button", { name: ":ghosty:, 1 reaction" });
    expect(ghostPill.querySelector("[data-custom-emoji-unknown]")?.textContent).toBe(":ghosty:");
    const user = userEvent.setup();
    await user.click(stonePill);
    expect(
      zeke.messageCalls.filter((call) => call.name === "setReaction").map((call) => call.arguments),
    ).toEqual([[adaAccount.id, engineId, general.id, "m-1", ":stone:", true]]);
  });

  it("add the emoji's name under the people in the tooltip, and say when the workspace has none", async () => {
    renderApp({ messages: messagesView([reacted]) });
    const row = rowOf(await mainList(), "Release");
    const user = userEvent.setup();
    await user.hover(within(row).getByRole("button", { name: /^:stone:/ }));
    const tooltip = await screen.findByRole("tooltip");
    await waitFor(() => expect(tooltip.textContent).toBe("Grace Hopper and Xu:stone:"));
    await user.hover(within(row).getByRole("button", { name: /^:ghosty:/ }));
    await waitFor(() =>
      expect(screen.getByRole("tooltip").textContent).toBe(
        `:ghosty:Grace Hopper${unknownCustomEmojiTip}`,
      ),
    );
  });
});

describe("The picker's section of the workspace's own", () => {
  it("comes first, named after the workspace, searchable by every name", async () => {
    const data = await loadEmojiData();
    const withOwn = withCustomEmoji(data, {
      label: "Analytical Engine",
      emoji: [{ name: "stone", aliases: ["pebble"] }],
    });
    expect(withOwn.categories[0]?.label).toBe("Analytical Engine");
    expect(withOwn.emojis[0]).toMatchObject({
      emoji: ":stone:",
      label: ":stone:",
      tags: ["stone", "pebble"],
    });
    expect(withCustomEmoji(data, { label: "x", emoji: [] })).toBe(data);
  });

  it("reacts with a custom emoji found by its alias", async () => {
    const zeke = renderApp({
      messages: messagesView([
        message(1, "Release is out", {
          reactions: [{ emoji: "👍", count: 1, reacted: false, people: [grace] }],
        }),
      ]),
    });
    const row = rowOf(await mainList(), "Release");
    const user = userEvent.setup();
    await user.click(within(row).getByRole("button", { name: "Add reaction" }));
    const dialog = await screen.findByRole("dialog", { name: "Add reaction" });
    const search = within(dialog).getByRole("searchbox", { name: "Search emoji" });
    await user.type(search, "pebble");
    const footer = dialog.querySelector("[data-slot=emoji-picker-footer]");
    await waitFor(() => expect(footer?.textContent).toContain(":stone:"));
    await act(() => new Promise((resolve) => setTimeout(resolve, 150)));
    await user.keyboard("{Enter}");
    expect(
      zeke.messageCalls.filter((call) => call.name === "setReaction").map((call) => call.arguments),
    ).toEqual([[adaAccount.id, engineId, general.id, "m-1", ":stone:", true]]);
  });

  it("puts `:name:` in the message box", async () => {
    renderApp();
    const user = userEvent.setup();
    const box = await screen.findByRole<HTMLTextAreaElement>("textbox", {
      name: /Message #general/,
    });
    await user.click(screen.getAllByRole("button", { name: "Add an emoji" })[0]!);
    const dialog = await screen.findByRole("dialog");
    await user.type(within(dialog).getByRole("searchbox", { name: "Search emoji" }), "stone");
    const footer = dialog.querySelector("[data-slot=emoji-picker-footer]");
    await waitFor(() => expect(footer?.textContent).toContain(":stone:"));
    await act(() => new Promise((resolve) => setTimeout(resolve, 150)));
    await user.keyboard("{Enter}");
    await waitFor(() => expect(box.value).toBe(":stone:"));
  });
});

describe("Settings › Emoji's words", () => {
  it("searches by every name, suggests a name from a file's, and sums up an import", () => {
    expect(matchesEmojiSearch(stone, "PEB")).toBe(true);
    expect(matchesEmojiSearch(stone, ":stone:")).toBe(true);
    expect(matchesEmojiSearch(stone, "rock")).toBe(false);
    expect(suggestedEmojiName("Party Parrot!.gif")).toBe("party-parrot");
    expect(
      importResultLines({
        state: "done",
        total: 5,
        added: 3,
        settled: 5,
        skipped: { clash: 1, name: 0, tooLarge: 1, unsupported: 0, limit: 0, failed: 0 },
        leftOut: [],
        startedAt: "2026-11-24T10:00:00.000Z",
        finishedAt: "2026-11-24T10:01:00.000Z",
      }),
    ).toEqual([
      "3 emoji imported.",
      "1 left out: already named by one of Zeke's own.",
      "1 left out: larger than 256 KB.",
    ]);
  });

  it("sums up an import's pill and how far it is", () => {
    const none = { clash: 0, name: 0, tooLarge: 0, unsupported: 0, limit: 0, failed: 0 };
    expect(importStatusWords({ added: 42, skipped: none })).toBe("42 imported");
    expect(importStatusWords({ added: 1200, skipped: { ...none, clash: 2, failed: 1 } })).toBe(
      "1,200 imported · 3 skipped",
    );
    expect(importPercent({ settled: 0, total: 0 })).toBeNull();
    expect(importPercent({ settled: 1, total: 3 })).toBe(33);
    expect(importPercent({ settled: 5, total: 4 })).toBe(100);
  });
});

const openEmoji = async (zeke: ReturnType<typeof stubZeke>) => {
  act(() => zeke.pushOpenSettings("emoji"));
  return screen.findByRole("heading", { name: "Emoji", level: 1 });
};

const importView = (
  readiness: "not-connected" | "account-needed" | "scope-needed" | "ready",
  run: NonNullable<WorkspaceEmoji["slackImport"]>["run"] = null,
) =>
  emojiView({
    canImport: true,
    slackImport: { _tag: "SlackEmojiImport", canImport: true, readiness, run },
  });

describe("Settings › Emoji", () => {
  it("lists the emoji with their names, aliases and who added them, and says it is shown", async () => {
    const zeke = renderApp();
    await openEmoji(zeke);
    const table = await screen.findByRole("table", { name: "Custom emoji" });
    const rows = within(table).getAllByRole("row").slice(1);
    // The day in the computer's own words.
    const day = new Intl.DateTimeFormat(undefined, { day: "numeric", month: "short" }).format(
      new Date(stone.addedAt),
    );
    expect(rows.map((row) => row.textContent)).toEqual([
      `:party-time:AnimatedUploadedAda Lovelace${day}Remove`,
      `:stone:Also :pebble:Imported from Slack${day}`,
    ]);
    // Framed in a hairline card, its header row on the tint of a strip on a card.
    expect(table.closest("[data-emoji-list]")?.className).toContain("rounded-lg");
    expect(within(table).getAllByRole("columnheader")[0]?.closest("thead")?.className).toContain(
      "bg-card-fill/60",
    );
    // Add emoji is the primary action, its plus for the eye only.
    const add = screen.getByRole("button", { name: "Add emoji" });
    expect(add.getAttribute("data-variant")).toBe("default");
    expect(add.querySelector("svg")?.getAttribute("aria-hidden")).toBe("true");
    expect(zeke.customEmojiCalls).toContainEqual({ name: "showCustomEmojiSettings", shown: true });
    // Still in the list, so hundreds never move at once; loaded once near the screen.
    expect(rows[0]?.querySelector("canvas[data-still]")).toBeTruthy();
    expect(rows[1]?.querySelector("img")?.getAttribute("loading")).toBe("lazy");
    expect(screen.getByText("2 of 2,000")).toBeTruthy();
  });

  it("is not listed for a guest", async () => {
    const zeke = renderApp({ workspaces: workspaces("guest") });
    act(() => zeke.pushOpenSettings("general"));
    await screen.findByRole("heading", { name: "General", level: 1 });
    expect(screen.queryByRole("button", { name: "Emoji" })).toBeNull();
  });

  it("checks an image and a name before adding, then adds it", async () => {
    const zeke = renderApp();
    await openEmoji(zeke);
    // The chooser's own filter is the system's; the bytes decide here.
    const user = userEvent.setup({ applyAccept: false });
    await user.click(screen.getByRole("button", { name: "Add emoji" }));
    const dialog = await screen.findByRole("dialog", { name: "Add emoji" });
    const chooser = dialog.querySelector<HTMLInputElement>("input[type=file]")!;
    const add = within(dialog).getByRole("button", { name: "Add" });
    expect(add.hasAttribute("disabled")).toBe(true);
    await user.upload(chooser, new File([svgBytes.slice()], "drawing.svg"));
    expect(
      await within(dialog).findByText("An emoji's image must be a PNG, JPEG, GIF or WebP."),
    ).toBeTruthy();
    expect(add.hasAttribute("disabled")).toBe(true);
    vi.spyOn(URL, "createObjectURL").mockReturnValue("blob:preview");
    vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => {});
    await user.upload(
      chooser,
      new File([pngOf(32, 32).slice()], "Ship It.png", { type: "image/png" }),
    );
    const name = within(dialog).getByRole<HTMLInputElement>("textbox", { name: "Name" });
    await waitFor(() => expect(name.value).toBe("ship-it"));
    await user.clear(name);
    await user.type(name, "smile");
    expect(
      within(dialog).getByText("That is the name of a standard emoji. Pick another name."),
    ).toBeTruthy();
    expect(add.hasAttribute("disabled")).toBe(true);
    await user.clear(name);
    await user.type(name, "ship-it");
    await user.click(add);
    const call = zeke.customEmojiCalls.find((one) => one.name === "addCustomEmoji");
    expect(call).toMatchObject({
      accountId: adaAccount.id,
      workspaceId: engineId,
      emojiName: "ship-it",
    });
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  });

  it("lets a dropped image into the Add emoji drop box keep dropEffect copy", async () => {
    const zeke = renderApp();
    await openEmoji(zeke);
    const user = userEvent.setup();
    await user.click(screen.getByRole("button", { name: "Add emoji" }));
    const dialog = await screen.findByRole("dialog", { name: "Add emoji" });
    const dropBox = dialog.querySelector<HTMLElement>("[data-emoji-drop]");
    if (dropBox === null) throw new Error("No emoji drop box.");

    const over = {
      dataTransfer: { types: ["Files"], files: [] as ReadonlyArray<File>, dropEffect: "none" },
    };
    expect(fireEvent.dragOver(dropBox, over)).toBe(false);
    expect(over.dataTransfer.dropEffect).toBe("copy");

    vi.spyOn(URL, "createObjectURL").mockReturnValue("blob:dropped-preview");
    vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => {});
    const file = new File([pngOf(32, 32).slice()], "Parrot Drop.png", { type: "image/png" });
    fireEvent.drop(dropBox, {
      dataTransfer: { types: ["Files"], files: [file], dropEffect: "copy" },
    });
    const name = within(dialog).getByRole<HTMLInputElement>("textbox", { name: "Name" });
    await waitFor(() => expect(name.value).toBe("parrot-drop"));
  });

  it("shows the server's refusal in the dialog and stays open", async () => {
    const zeke = renderApp({
      answerCustomEmoji: {
        addCustomEmoji: emojiView({ addFailure: "Another emoji already has this name." }),
      },
    });
    await openEmoji(zeke);
    const user = userEvent.setup();
    vi.spyOn(URL, "createObjectURL").mockReturnValue("blob:preview");
    vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => {});
    await user.click(screen.getByRole("button", { name: "Add emoji" }));
    const dialog = await screen.findByRole("dialog", { name: "Add emoji" });
    await user.upload(
      dialog.querySelector<HTMLInputElement>("input[type=file]")!,
      new File([pngOf(32, 32).slice()], "stone.png", { type: "image/png" }),
    );
    await user.click(within(dialog).getByRole("button", { name: "Add" }));
    expect(await within(dialog).findByText("Another emoji already has this name.")).toBeTruthy();
    expect(screen.getByRole("dialog", { name: "Add emoji" })).toBeTruthy();
  });

  it("removes only what the person may, after asking", async () => {
    const zeke = renderApp();
    await openEmoji(zeke);
    const user = userEvent.setup();
    expect(screen.queryByRole("button", { name: "Remove :stone:" })).toBeNull();
    await user.click(screen.getByRole("button", { name: "Remove :party-time:" }));
    const dialog = await screen.findByRole("alertdialog", { name: "Remove :party-time:?" });
    await user.click(within(dialog).getByRole("button", { name: "Remove" }));
    await waitFor(() =>
      expect(zeke.customEmojiCalls).toContainEqual({
        name: "removeCustomEmoji",
        accountId: adaAccount.id,
        workspaceId: engineId,
        emojiId: partyId,
      }),
    );
  });

  describe("Import from Slack", () => {
    it("asks for Slack first when the workspace is not connected", async () => {
      const zeke = renderApp({ customEmoji: importView("not-connected") });
      await openEmoji(zeke);
      expect(await screen.findByText(/Connect Slack first/)).toBeTruthy();
      expect(screen.getByRole("button", { name: "Open Settings › Slack" })).toBeTruthy();
    });

    it("connects the person's own Slack account again, asking for the emoji", async () => {
      const zeke = renderApp({ customEmoji: importView("scope-needed") });
      await openEmoji(zeke);
      // The Slack app is always called Zeke Sync.
      expect(await screen.findByText(/to let Zeke Sync read/)).toBeTruthy();
      const user = userEvent.setup();
      await user.click(
        await screen.findByRole("button", { name: "Connect your Slack account again" }),
      );
      expect(zeke.slackCalls).toContainEqual({
        name: "connectOwnSlack",
        arguments: [adaAccount.id, engineId, true],
      });
    });

    it("imports, shows the progress, and says what the last one did", async () => {
      const zeke = renderApp({ customEmoji: importView("ready") });
      await openEmoji(zeke);
      const user = userEvent.setup();
      const card = (await screen.findByRole("heading", { name: "Import from Slack" })).closest(
        "section",
      )!;
      // Not started yet: a plain card, no pill.
      expect(card.className).toContain("bg-card");
      expect(card.querySelector("[data-emoji-import-status]")).toBeNull();
      await user.click(within(card).getByRole("button", { name: "Import from Slack" }));
      expect(zeke.customEmojiCalls).toContainEqual({
        name: "importSlackEmoji",
        accountId: adaAccount.id,
        workspaceId: engineId,
      });
      const run = {
        state: "running" as const,
        total: 214,
        added: 100,
        settled: 120,
        skipped: { clash: 0, name: 0, tooLarge: 0, unsupported: 0, limit: 0, failed: 0 },
        leftOut: [],
        startedAt: "2026-11-24T10:00:00.000Z",
        finishedAt: null,
      };
      act(() => zeke.pushCustomEmoji(importView("ready", run)));
      expect(
        await screen.findByText("Importing · 120 of 214. You can leave this page."),
      ).toBeTruthy();
      expect(screen.getByRole("progressbar", { name: "Importing emoji from Slack" })).toBeTruthy();
      // Running: the sidebar tint, how many so far, and how far in per cent.
      expect(card.className).toContain("bg-card-fill/60");
      expect(card.querySelector("[data-emoji-import-status]")?.textContent).toBe("100 imported");
      expect(within(card).getByText("56%")).toBeTruthy();
      act(() =>
        zeke.pushCustomEmoji(
          importView("ready", {
            ...run,
            state: "done",
            added: 213,
            settled: 214,
            skipped: { ...run.skipped, clash: 1 },
            leftOut: [{ name: "fern", reason: "clash" }],
            finishedAt: "2026-11-24T10:01:00.000Z",
          }),
        ),
      );
      expect(await screen.findByText("213 emoji imported.")).toBeTruthy();
      expect(screen.getByText("Import again picks up new ones.")).toBeTruthy();
      expect(screen.getByRole("button", { name: "Import again" })).toBeTruthy();
      expect(card.querySelector("[data-emoji-import-status]")?.textContent).toBe(
        "213 imported · 1 skipped",
      );
      expect(within(card).queryByText("100%")).toBeNull();
      expect(
        within(screen.getByRole("list", { name: "Left out" })).getByRole("listitem").textContent,
      ).toBe(":fern: has the name of one of Zeke's own");
    });
  });
});
