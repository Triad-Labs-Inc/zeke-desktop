// @vitest-environment jsdom
import { act, cleanup, render, screen, waitFor, within } from "@testing-library/react";
import { userEvent } from "@testing-library/user-event";
import type { ChannelsViewEncoded, MessagesViewEncoded, WorkspacesViewEncoded } from "@zeke/shared";
import { afterEach, describe, expect, it, vi } from "vitest";
import { App } from "../src/renderer/App.tsx";
import { readQuickSwitcherRecents } from "../src/renderer/lib/quickSwitcherRecents.ts";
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
 * Find in the channel (⌘F, Ctrl+F here): the bar under the header, where
 * it looks, the counter starting at the newest match, stepping with the
 * keys and the arrows, the marked rows, the active match held through
 * older pages loading, Close giving the focus back, the handoff to
 * searching the whole workspace, and find belonging to the channel it
 * opened in.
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

function renderGeneral() {
  const zeke = stubZeke({
    view: { ...emptyView, accounts: [adaAccount] },
    workspaces,
    channels,
    messages: messagesView(general.id),
    selectsListedChannels: true,
  });
  render(<App />);
  return zeke;
}

const findBar = () => screen.findByRole("search", { name: "Find in #general" });
const findBox = (bar: HTMLElement) =>
  within(bar).getByRole<HTMLInputElement>("searchbox", { name: "Find in #general" });
const counterOf = (bar: HTMLElement) => within(bar).getByRole("status").textContent;
const markOf = (messageId: string) =>
  document.querySelector<HTMLElement>(`[data-message-id="${messageId}"]`)?.dataset["findMatch"];
const marks = () => generalMessages.map((each) => markOf(each.id) ?? null);
const composer = () =>
  screen.getByRole<HTMLTextAreaElement>("textbox", { name: "Message #general" });

async function openFind(user: ReturnType<typeof userEvent.setup>) {
  await screen.findByRole("region", { name: "Messages in #general" });
  composer().focus();
  await user.keyboard("{Control>}f{/Control}");
  return findBar();
}

describe("Find in the channel", () => {
  it("opens under the channel's header with Ctrl+F, scoped to the channel", async () => {
    renderGeneral();
    const user = userEvent.setup();
    const bar = await openFind(user);

    const header = screen.getByRole("heading", { level: 1, name: "general" }).closest("header");
    expect(header).toBeTruthy();
    expect(header?.nextElementSibling).toBe(bar);
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(bar.querySelector("[data-find-scope]")?.textContent).toBe("in:#general");
    const box = findBox(bar);
    expect(box.placeholder).toBe("Find in #general…");
    expect(document.activeElement).toBe(box);
    expect(counterOf(bar)).toBe("");
    expect(within(bar).getByRole("button", { name: "Newer match" })).toHaveProperty(
      "disabled",
      true,
    );
  });

  it("starts at the newest match and steps older with Enter, newer with Shift+Enter", async () => {
    renderGeneral();
    const user = userEvent.setup();
    const bar = await openFind(user);
    await user.type(findBox(bar), "deploy");

    expect(counterOf(bar)).toBe("3 of 3");
    expect(within(bar).getByRole("status").getAttribute("aria-label")).toBe("Match 3 of 3");
    expect(marks()).toEqual(["match", null, "match", null, "active"]);

    await user.keyboard("{Enter}");
    expect(counterOf(bar)).toBe("2 of 3");
    expect(marks()).toEqual(["match", null, "active", null, "match"]);

    await user.keyboard("{Shift>}{Enter}{/Shift}");
    expect(counterOf(bar)).toBe("3 of 3");
    // Past the newest, it wraps to the oldest.
    await user.keyboard("{Shift>}{Enter}{/Shift}");
    expect(counterOf(bar)).toBe("1 of 3");
    expect(markOf("m-1")).toBe("active");

    await user.click(within(bar).getByRole("button", { name: "Older match" }));
    expect(counterOf(bar)).toBe("3 of 3");
    await user.click(within(bar).getByRole("button", { name: "Newer match" }));
    expect(counterOf(bar)).toBe("1 of 3");
  });

  it("keeps the active match and the scroll while older pages load under it", async () => {
    const scrolled: Array<string | undefined> = [];
    vi.spyOn(Element.prototype, "scrollIntoView").mockImplementation(function (this: Element) {
      scrolled.push(this instanceof HTMLElement ? this.dataset["messageId"] : undefined);
    });
    const zeke = renderGeneral();
    const user = userEvent.setup();
    const bar = await openFind(user);
    await user.type(findBox(bar), "deploy");
    await user.keyboard("{Enter}");
    expect(counterOf(bar)).toBe("2 of 3");
    expect(scrolled.at(-1)).toBe("m-3");
    const scrolls = scrolled.length;

    // Two older pages' worth of matches arrive above, as "Load older" brings them.
    const older = [message(-2, "First deploy plan"), message(-1, "Deploy checklist")];
    const view = messagesView(general.id);
    const shown = view.channel;
    if (shown === null) throw new Error("No channel");
    act(() =>
      zeke.pushMessages({
        ...view,
        channel: { ...shown, messages: [...older, ...generalMessages], hasOlder: true },
      }),
    );

    await waitFor(() => expect(counterOf(bar)).toBe("4 of 5"));
    expect(markOf("m-3")).toBe("active");
    expect(markOf("m--2")).toBe("match");
    expect(scrolled).toHaveLength(scrolls);
  });

  it("says 0 of 0 and turns the arrows off when nothing matches", async () => {
    renderGeneral();
    const user = userEvent.setup();
    const bar = await openFind(user);
    await user.type(findBox(bar), "kubernetes");

    expect(counterOf(bar)).toBe("0 of 0");
    expect(within(bar).getByRole("button", { name: "Older match" })).toHaveProperty(
      "disabled",
      true,
    );
    expect(within(bar).getByRole("button", { name: "Newer match" })).toHaveProperty(
      "disabled",
      true,
    );
    expect(marks()).toEqual([null, null, null, null, null]);
  });

  it("selects the box again on a second Ctrl+F", async () => {
    renderGeneral();
    const user = userEvent.setup();
    const bar = await openFind(user);
    const box = findBox(bar);
    await user.type(box, "deploy");
    composer().focus();

    await user.keyboard("{Control>}f{/Control}");
    expect(document.activeElement).toBe(box);
    expect([box.selectionStart, box.selectionEnd]).toEqual([0, "deploy".length]);
    expect(screen.getAllByRole("search", { name: "Find in #general" })).toHaveLength(1);
  });

  it("closes with Escape or Close, clearing the marks and giving the focus back", async () => {
    renderGeneral();
    const user = userEvent.setup();
    let bar = await openFind(user);
    await user.type(findBox(bar), "deploy");
    await user.keyboard("{Escape}");

    expect(screen.queryByRole("search", { name: "Find in #general" })).toBeNull();
    expect(marks()).toEqual([null, null, null, null, null]);
    expect(document.activeElement).toBe(composer());

    bar = await openFind(user);
    // It opens empty again.
    expect(findBox(bar).value).toBe("");
    await user.click(within(bar).getByRole("button", { name: "Close find" }));
    expect(screen.queryByRole("search", { name: "Find in #general" })).toBeNull();
    expect(document.activeElement).toBe(composer());
  });

  it("hands the words to the workspace's search, in this channel", async () => {
    const zeke = renderGeneral();
    const user = userEvent.setup();
    const bar = await openFind(user);
    await user.type(findBox(bar), "deploy");
    await user.click(within(bar).getByRole("button", { name: "Search the workspace" }));

    const results = await screen.findByRole("main", { name: "Search results" });
    expect(
      within(results).getByRole<HTMLInputElement>("searchbox", {
        name: "Search messages and files",
      }).value,
    ).toBe("deploy");
    expect(within(results).getByRole("button", { name: "Remove in:#general" })).toBeTruthy();
    await waitFor(() =>
      expect(zeke.searchCalls.at(-1)?.options).toMatchObject({
        q: "deploy",
        channelId: general.id,
      }),
    );
    expect(readQuickSwitcherRecents(adaAccount.id, engineId).searches).toEqual([
      "in:#general deploy",
    ]);
  });

  it("belongs to the channel it opened in", async () => {
    const zeke = renderGeneral();
    const user = userEvent.setup();
    const bar = await openFind(user);
    await user.type(findBox(bar), "deploy");

    zeke.pushMessages(messagesView(design.id));
    await user.click(screen.getByRole("button", { name: /^design/ }));
    await screen.findByRole("heading", { level: 1, name: "design" });
    expect(screen.queryByRole("search")).toBeNull();
    expect(document.querySelector("[data-find-match]")).toBeNull();

    // Back in #general, find stays closed and the text box keeps the focus.
    zeke.pushMessages(messagesView(general.id));
    await user.click(screen.getByRole("button", { name: /^general/ }));
    await screen.findByRole("heading", { level: 1, name: "general" });
    composer().focus();
    await waitFor(() => expect(markOf("m-1")).toBeUndefined());
    expect(screen.queryByRole("search")).toBeNull();
    expect(document.activeElement).toBe(composer());

    // It opens afresh, empty.
    const reopened = await openFind(user);
    expect(findBox(reopened).value).toBe("");
  });
});
