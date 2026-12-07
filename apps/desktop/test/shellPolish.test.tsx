// @vitest-environment jsdom
import { act, cleanup, render, screen, waitFor, within } from "@testing-library/react";
import { userEvent } from "@testing-library/user-event";
import type {
  ChannelsViewEncoded,
  LiveViewEncoded,
  MessagesViewEncoded,
  UpdatesViewEncoded,
  WorkspacesViewEncoded,
} from "@zeke/shared";
import { afterEach, describe, expect, it, vi } from "vitest";
import { App } from "../src/renderer/App.tsx";
import {
  adaAccount,
  emptyChannels,
  emptyMessages,
  emptyView,
  emptyWorkspaces,
  idleUpdates,
  installDialogShims,
  runningReleaseNotes,
  stubZeke,
} from "./fakeZeke.tsx";

/*
 * J2 polish across the shell: the conversation uses the full width, 24 in
 * from each side; "Reconnecting…" and "Update ready" sit once at the
 * sidebar column's foot in every place; and closing a menu, the quick
 * switcher, Settings or a card that goes leaves the focus on something
 * meaningful, never on the page's body.
 */

installDialogShims();

afterEach(() => {
  cleanup();
  // The sidebar remembers its folds and filter on this computer.
  localStorage.clear();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const oneAccount = { ...emptyView, accounts: [adaAccount] };
const engineId = "w-engine";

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

type WorkspaceChannels = NonNullable<ChannelsViewEncoded["workspace"]>;
type ChannelEncoded = WorkspaceChannels["channels"][number];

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

const conversationWith = (id: string, userId: string, name: string): ChannelEncoded => ({
  id,
  name: "",
  visibility: "private",
  isGeneral: false,
  isInChannel: true,
  isCreator: false,
  memberCount: 2,
  conversation: {
    people: [
      { userId: adaAccount.id, name: "Ada Lovelace", isYou: true, isInWorkspace: true },
      { userId, name, isYou: false, isInWorkspace: true },
    ],
    isNotes: false,
    lastEntryAt: null,
  },
});

const general = channel("c-general", "general");
const design = channel("c-design", "design");
const withGrace = conversationWith("d-grace", "u-grace", "Grace Hopper");
const withAlan = conversationWith("d-alan", "u-alan", "Alan Turing");

const channelsView: ChannelsViewEncoded = {
  ...emptyChannels,
  workspace: {
    accountId: adaAccount.id,
    workspaceId: engineId,
    status: "loaded",
    channels: [general, design, withGrace, withAlan],
    selectedChannelId: general.id,
    viewedChannel: null,
    people: null,
    browse: null,
    candidates: null,
  },
};

type MessageEncoded = NonNullable<MessagesViewEncoded["channel"]>["messages"][number];

const message = (sequence: number, text: string): MessageEncoded => ({
  id: `m-${sequence}`,
  sequence,
  position: sequence,
  author: { userId: "u-grace", name: "Grace Hopper" },
  isOwn: false,
  text,
  sentAt: "2026-11-25T09:00:00.000Z",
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
});

const messagesView: MessagesViewEncoded = {
  ...emptyMessages,
  channel: {
    accountId: adaAccount.id,
    workspaceId: engineId,
    channelId: general.id,
    status: "loaded",
    messages: [message(1, "Hello"), message(2, "A much longer line about the engine")],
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

const live = (connection: "connected" | "reconnecting"): LiveViewEncoded => ({
  _tag: "LiveView",
  workspace: {
    accountId: adaAccount.id,
    workspaceId: engineId,
    connection,
    presence: connection === "connected" ? [] : null,
    othersOffline: false,
    typing: null,
  },
});

const ready: UpdatesViewEncoded = { ...idleUpdates, status: "ready", newVersion: "0.2.0" };

function renderShell(options: Parameters<typeof stubZeke>[0] = {}) {
  const zeke = stubZeke({
    view: oneAccount,
    workspaces,
    channels: channelsView,
    messages: messagesView,
    selectsListedChannels: true,
    ...options,
  });
  render(<App />);
  return zeke;
}

const sidebar = () => screen.getByRole("complementary", { name: "Workspace" });
const placeButton = (name: string) =>
  within(screen.getByRole("navigation", { name: "Places" })).getByRole("button", { name });
const hasClass = (element: Element, name: string) => element.classList.contains(name);

describe("The conversation", () => {
  it("uses the full width, 24 in from each side, from the header to the text box", async () => {
    renderShell();
    const list = await screen.findByRole("region", { name: "Messages in #general" });
    await within(list).findByText("A much longer line about the engine");
    const page = list.closest("main")!;

    // No cramped column anywhere in the stream or the box.
    expect(page.querySelector('[class*="max-w-[720px]"]')).toBeNull();
    expect(page.querySelector('[class*="max-w-2xl"]')).toBeNull();

    // The header, every row and the text box share the same 24-pixel gutter.
    expect(hasClass(within(page).getByRole("banner"), "px-6")).toBe(true);
    const rows = within(list).getAllByRole("listitem");
    expect(rows.length).toBeGreaterThan(0);
    for (const row of rows) {
      expect(hasClass(row, "px-6")).toBe(true);
    }
    const box = within(page).getByRole("textbox", { name: "Message #general" });
    const boxGutter = box.closest(".px-6");
    expect(boxGutter).not.toBeNull();
    expect(boxGutter!.contains(list)).toBe(false);
    // The message's column grows with the window rather than stopping short.
    const body = within(list).getByText("Hello").closest(".flex-1");
    expect(body).not.toBeNull();
    expect(body!.className).not.toMatch(/max-w-/);
  });
});

/**
 * The sidebar column's foot, after checking it holds "Reconnecting…" then
 * "Update ready", each once on the whole page, under the workspace's
 * sidebar rather than inside it.
 */
function footOnce(): HTMLElement {
  const reconnecting = screen.queryAllByText("Reconnecting…");
  const cards = screen.queryAllByRole("heading", { name: "Update ready" });
  expect(reconnecting).toHaveLength(1);
  expect(cards).toHaveLength(1);
  const line = reconnecting[0]!;
  const card = cards[0]!.closest("section")!;
  expect(line.compareDocumentPosition(card) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  // Still mounted, `hidden`, under Settings.
  const workspaceSidebar = document.querySelector('aside[aria-label="Workspace"]')!;
  expect(workspaceSidebar.contains(line)).toBe(false);
  expect(workspaceSidebar.contains(card)).toBe(false);
  expect(workspaceSidebar.parentElement!.contains(line)).toBe(true);
  expect(line.parentElement).toBe(card.parentElement);
  return line.parentElement!;
}

describe("The sidebar's foot", () => {
  it("shows Reconnecting… and Update ready once, in Home, DMs, Inbox, Members and Settings", async () => {
    const zeke = renderShell({ live: live("reconnecting"), updates: ready });
    const user = userEvent.setup();
    await screen.findByRole("region", { name: "Messages in #general" });
    expect(footOnce().childElementCount).toBe(2);

    await user.click(placeButton("DMs"));
    await screen.findByRole("navigation", { name: "Direct messages" });
    expect(footOnce().childElementCount).toBe(2);

    await user.click(placeButton("Inbox"));
    await screen.findByRole("main", { name: "Inbox" });
    expect(footOnce().childElementCount).toBe(2);

    await user.click(placeButton("Home"));
    await user.click(within(sidebar()).getByRole("button", { name: "Members" }));
    await screen.findByRole("heading", { level: 1, name: "Members" });
    expect(footOnce().childElementCount).toBe(2);

    act(() => zeke.pushOpenSettings("general"));
    await screen.findByRole("main", { name: "General" });
    expect(footOnce().childElementCount).toBe(2);
  });

  it("stays put with every Home section folded away", async () => {
    renderShell({ live: live("reconnecting"), updates: ready });
    const user = userEvent.setup();
    await screen.findByRole("region", { name: "Messages in #general" });
    for (const heading of ["Channels", "Direct messages"]) {
      await user.click(within(sidebar()).getByRole("button", { name: new RegExp(`^${heading}`) }));
    }
    expect(within(sidebar()).queryByRole("button", { name: /design$/ })).toBeNull();
    expect(footOnce().childElementCount).toBe(2);
  });

  it("takes no room with nothing to say, and goes as the connection comes back", async () => {
    const zeke = renderShell({ live: live("reconnecting") });
    await screen.findByRole("region", { name: "Messages in #general" });
    const line = screen.getByText("Reconnecting…");
    const foot = line.parentElement!;
    expect(hasClass(foot, "empty:hidden")).toBe(true);
    expect(hasClass(foot, "border-t")).toBe(true);
    act(() => zeke.pushLive(live("connected")));
    expect(screen.queryByText("Reconnecting…")).toBeNull();
    expect(foot.childElementCount).toBe(0);
  });

  it("puts Updated to in Update ready's place, never both", async () => {
    const zeke = renderShell({ releaseNotes: { ...runningReleaseNotes, justUpdated: true } });
    expect(await screen.findByRole("region", { name: "Updated to Zeke 0.1.0" })).toBeTruthy();
    act(() => zeke.pushUpdates(ready));
    expect(await screen.findByRole("heading", { name: "Update ready" })).toBeTruthy();
    expect(screen.queryByRole("region", { name: /^Updated to/ })).toBeNull();
  });
});

describe("The focus", () => {
  it("returns to Search after the quick switcher closes, and to the row after Escape from Ctrl+T", async () => {
    renderShell();
    const user = userEvent.setup();
    const search = await screen.findByRole("button", { name: "Search Analytical Engine" });
    await user.click(search);
    await screen.findByRole("dialog", { name: "Search Analytical Engine" });
    await user.keyboard("{Escape}");
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    await waitFor(() => expect(document.activeElement).toBe(search));

    const row = within(sidebar()).getByRole("button", { name: /design$/ });
    row.focus();
    await user.keyboard("{Control>}t{/Control}");
    await screen.findByRole("dialog", { name: "Search Analytical Engine" });
    await user.keyboard("{Escape}");
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    await waitFor(() => expect(document.activeElement).toBe(row));
  });

  it("returns to each menu's button after the keyboard opens and Escape closes it: Recents, View options and the workspace menu", async () => {
    renderShell();
    const user = userEvent.setup();
    await screen.findByRole("region", { name: "Messages in #general" });
    for (const name of ["Recents", "View options", "Workspace menu"]) {
      const trigger = screen.getByRole("button", { name });
      trigger.focus();
      await user.keyboard("{Enter}");
      await screen.findByRole("menu");
      await user.keyboard("{Escape}");
      await waitFor(() => expect(screen.queryByRole("menu")).toBeNull());
      // A closing menu gives the focus back after it has gone.
      await waitFor(() => expect(document.activeElement).toBe(trigger));
    }
  });

  it("returns to what had it after Settings closes", async () => {
    const zeke = renderShell();
    const user = userEvent.setup();
    await screen.findByRole("region", { name: "Messages in #general" });
    const row = within(sidebar()).getByRole("button", { name: /design$/ });
    row.focus();
    act(() => zeke.pushOpenSettings("general"));
    await screen.findByRole("main", { name: "General" });
    await user.keyboard("{Escape}");
    await waitFor(() => expect(screen.queryByRole("main", { name: "General" })).toBeNull());
    expect(document.activeElement).toBe(row);
  });

  it("goes to View options when the Unreads only chip turns itself off", async () => {
    renderShell();
    const user = userEvent.setup();
    await screen.findByRole("region", { name: "Messages in #general" });
    await user.click(screen.getByRole("button", { name: "View options" }));
    await user.click(await screen.findByRole("menuitemradio", { name: "Unreads only" }));
    await user.keyboard("{Escape}");
    await waitFor(() => expect(screen.queryByRole("menu")).toBeNull());
    const viewOptions = screen.getByRole("button", { name: "View options" });
    await waitFor(() => expect(document.activeElement).toBe(viewOptions));
    const chip = within(sidebar()).getByRole("button", { name: "Turn off Unreads only" });
    await user.click(chip);
    expect(within(sidebar()).queryByRole("button", { name: "Turn off Unreads only" })).toBeNull();
    expect(document.activeElement).toBe(viewOptions);
  });

  it("moves to the next row when a direct message's × hides its own row", async () => {
    const hidden: ChannelsViewEncoded = {
      ...channelsView,
      workspace: { ...channelsView.workspace!, channels: [general, design, withAlan] },
    };
    renderShell({ answerChannels: { hideConversation: hidden } });
    const user = userEvent.setup();
    await screen.findByRole("region", { name: "Messages in #general" });
    const hide = within(sidebar()).getByRole("button", {
      name: "Hide conversation with Grace Hopper",
    });
    hide.focus();
    await user.keyboard("{Enter}");
    await waitFor(() =>
      expect(within(sidebar()).queryByRole("button", { name: /Grace Hopper/ })).toBeNull(),
    );
    expect(document.activeElement).not.toBe(document.body);
    expect(document.activeElement?.textContent).toContain("Alan Turing");
  });

  it("goes to the sidebar when Dismiss takes the Updated to card away", async () => {
    renderShell({
      releaseNotes: { ...runningReleaseNotes, justUpdated: true },
      answerReleaseNotes: { dismissUpdatedNotice: runningReleaseNotes },
    });
    const user = userEvent.setup();
    const card = await screen.findByRole("region", { name: "Updated to Zeke 0.1.0" });
    await user.click(within(card).getByRole("button", { name: "Dismiss" }));
    await waitFor(() => expect(screen.queryByRole("region", { name: /^Updated to/ })).toBeNull());
    expect(document.activeElement).toBe(sidebar());
  });

  it("goes to the Settings sidebar when Dismiss takes the Updated to card away in Settings", async () => {
    const zeke = renderShell({
      releaseNotes: { ...runningReleaseNotes, justUpdated: true },
      answerReleaseNotes: { dismissUpdatedNotice: runningReleaseNotes },
    });
    const user = userEvent.setup();
    await screen.findByRole("region", { name: "Messages in #general" });
    act(() => zeke.pushOpenSettings("general"));
    await screen.findByRole("main", { name: "General" });
    const card = await screen.findByRole("region", { name: "Updated to Zeke 0.1.0" });
    await user.click(within(card).getByRole("button", { name: "Dismiss" }));
    await waitFor(() => expect(screen.queryByRole("region", { name: /^Updated to/ })).toBeNull());
    expect(document.activeElement).toBe(screen.getByRole("complementary", { name: "Settings" }));
  });
});

describe("Agents", () => {
  it("have no section, badge or row anywhere in the shell", async () => {
    renderShell();
    const user = userEvent.setup();
    await screen.findByRole("region", { name: "Messages in #general" });
    expect(screen.queryByText(/\bagents?\b/i)).toBeNull();
    await user.click(placeButton("DMs"));
    await screen.findByRole("navigation", { name: "Direct messages" });
    expect(screen.queryByText(/\bagents?\b/i)).toBeNull();
  });
});

describe("Spellcheck in the message box", () => {
  it("follows Settings › General's switch, and is remembered on this computer", async () => {
    const zeke = renderShell();
    const user = userEvent.setup();
    const box = await screen.findByRole("textbox", { name: "Message #general" });
    // On by default.
    expect(box.getAttribute("spellcheck")).toBe("true");

    act(() => zeke.pushOpenSettings("general"));
    const page = await screen.findByRole("main", { name: "General" });
    const toggle = within(page).getByRole("switch", { name: "Spellcheck in message composer" });
    expect(toggle.getAttribute("aria-checked")).toBe("true");
    await user.click(toggle);
    await waitFor(() => expect(toggle.getAttribute("aria-checked")).toBe("false"));
    // The box stays mounted under Settings, and follows at once.
    expect(box.getAttribute("spellcheck")).toBe("false");
    expect(localStorage.getItem("zeke.composer.spellcheck")).toBe("off");

    cleanup();
    renderShell();
    const again = await screen.findByRole("textbox", { name: "Message #general" });
    expect(again.getAttribute("spellcheck")).toBe("false");
  });
});
