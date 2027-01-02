// @vitest-environment jsdom
import { readFileSync } from "node:fs";
import path from "node:path";
import { act, cleanup, render, screen, within } from "@testing-library/react";
import { userEvent } from "@testing-library/user-event";
import type { ChannelsViewEncoded, InboxViewEncoded, MessagesViewEncoded } from "@zeke/shared";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { App } from "../src/renderer/App.tsx";
import { OnboardingLayout } from "../src/renderer/components/onboarding-layout.tsx";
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
import { mentionItem } from "./inboxFakes.ts";

/*
 * Guards the desktop window shell against programmatic scrolling when
 * `scrollIntoView` or `.focus()` runs on a bottom-aligned message:
 * - `html, body` and `[data-app-shell]` / `OnboardingLayout` use `overflow: clip`
 *   (not `overflow: hidden`, which still creates a scroll container).
 * - `[data-app-shell]` and scrolling `<nav>` / message-list containers are
 *   positioned (`relative`) so `.sr-only` spans (`position: absolute`) cannot
 *   escape them and inflate an outer ancestor's scrollHeight.
 */

vi.mock("../src/renderer/lib/pressInPlace.ts", () => ({ usePressInPlace: () => undefined }));

installDialogShims();

beforeAll(async () => {
  await loadEmojiNames();
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const engineId = "w-engine";
const grace = { userId: "u-grace", name: "Grace Hopper" };

const general = {
  id: "c-general",
  name: "general",
  visibility: "public",
  isGeneral: true,
  isInChannel: true,
  isCreator: false,
  memberCount: 2,
  conversation: null,
} as const;

const parentMessage = {
  id: "m-1",
  sequence: 1,
  position: 1,
  author: grace,
  isOwn: false,
  text: "Check the bottom message.",
  sentAt: "2026-12-07T11:00:00.000Z",
  event: null,
  thread: {
    replyCount: 1,
    lastReplyAt: "2026-12-07T11:05:00.000Z",
    lastReplySequence: 2,
    recentRepliers: [grace],
    following: true,
    lastSeenSequence: 1,
    hasNew: false,
  },
  reply: null,
  mentions: null,
  mentionsReader: false,
  editedAt: null,
  change: 0,
  canEdit: false,
  deleted: false,
  reactions: [],
};

const channelsView: ChannelsViewEncoded = {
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

const messagesView: MessagesViewEncoded = {
  ...emptyMessages,
  channel: {
    accountId: adaAccount.id,
    workspaceId: engineId,
    channelId: general.id,
    status: "loaded",
    messages: [parentMessage],
    hasOlder: false,
    olderStatus: "idle",
    unsent: [],
    unsentReplies: [],
    thread: {
      parentMessageId: parentMessage.id,
      parent: parentMessage,
      replies: [],
      status: "loaded",
      hasOlder: false,
      olderStatus: "idle",
      unsent: [],
      newAfterSequence: null,
      following: true,
    },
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

const inboxView: InboxViewEncoded = {
  _tag: "InboxView",
  workspace: {
    accountId: adaAccount.id,
    workspaceId: engineId,
    filter: "all",
    unreadsOnly: false,
    items: [mentionItem(parentMessage.id, general.id)],
    unreadCount: 1,
    hasMore: false,
    loadingMore: false,
    status: "loaded",
    error: null,
    markingAllRead: false,
  },
};

function renderWorkspaceApp() {
  const zeke = stubZeke({
    view: { ...emptyView, accounts: [adaAccount] },
    workspaces: {
      ...emptyWorkspaces,
      accounts: [
        {
          accountId: adaAccount.id,
          status: "loaded",
          workspaces: [{ id: engineId, name: "Analytical Engine", role: "member" }],
        },
      ],
      selected: { accountId: adaAccount.id, workspaceId: engineId },
    },
    channels: channelsView,
    messages: messagesView,
    inbox: inboxView,
  });
  return { ...render(<App />), zeke };
}

describe("desktop shell scroll prevention", () => {
  it("clips html and body in styles.css so the document viewport cannot scroll", () => {
    const css = readFileSync(
      path.resolve(import.meta.dirname, "../src/renderer/styles.css"),
      "utf8",
    );
    expect(css).toMatch(/html,\s*body\s*\{[^}]*overflow:\s*clip;/);
  });

  it("uses overflow-clip and relative containment on AppShell and its scrollers", async () => {
    const user = userEvent.setup();
    const { container, zeke } = renderWorkspaceApp();

    const places = await screen.findByRole("navigation", { name: "Places" });
    const shell = container.querySelector<HTMLElement>("[data-app-shell]");
    expect(shell).not.toBeNull();
    expect(shell?.classList.contains("overflow-clip")).toBe(true);
    expect(shell?.classList.contains("overflow-hidden")).toBe(false);
    expect(shell?.classList.contains("relative")).toBe(true);

    // Home sidebar scroller
    const homeNav = await screen.findByRole("navigation", { name: "Workspace pages" });
    expect(homeNav.classList.contains("relative")).toBe(true);

    // Message list and thread panel scrollers
    const listScrollers = container.querySelectorAll<HTMLElement>("[data-list-scroller]");
    expect(listScrollers.length).toBe(2);
    for (const scroller of listScrollers) {
      expect(scroller.classList.contains("relative")).toBe(true);
    }

    // Inbox directory scroller
    await user.click(within(places).getByRole("button", { name: /^Inbox/ }));
    const inboxNav = await screen.findByRole("navigation", { name: "Inbox" });
    expect(inboxNav.classList.contains("relative")).toBe(true);

    // DMs directory scroller
    await user.click(within(places).getByRole("button", { name: /^DMs/ }));
    const dmsNav = await screen.findByRole("navigation", { name: "Direct messages" });
    expect(dmsNav.classList.contains("relative")).toBe(true);

    // Docs / Spaces sidebar scroller
    await user.click(within(places).getByRole("button", { name: /^Spaces/ }));
    const docsNav = await screen.findByRole("navigation", { name: "Spaces" });
    expect(docsNav.classList.contains("relative")).toBe(true);

    // Settings sidebar scroller
    act(() => zeke.pushOpenSettings("general"));
    const settingsNav = await screen.findByRole("navigation", { name: "Settings sections" });
    expect(settingsNav.classList.contains("relative")).toBe(true);
  });

  it("clips OnboardingLayout without making it a scroll container", () => {
    const { container } = render(
      <OnboardingLayout>
        <p>Welcome</p>
      </OnboardingLayout>,
    );
    const frame = container.firstElementChild;
    expect(frame?.classList.contains("overflow-clip")).toBe(true);
    expect(frame?.classList.contains("relative")).toBe(true);
  });
});
