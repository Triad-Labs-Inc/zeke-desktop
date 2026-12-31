// @vitest-environment jsdom
import { act, cleanup, render, screen, waitFor, within } from "@testing-library/react";
import { userEvent } from "@testing-library/user-event";
import type {
  ChannelsViewEncoded,
  MembersViewEncoded,
  UnreadViewEncoded,
  WorkspacesViewEncoded,
} from "@zeke/shared";
import { useRef, useState } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { App } from "../src/renderer/App.tsx";
import { QuickSwitcherModal } from "../src/renderer/components/quick-switcher-modal.tsx";
import { readQuickSwitcherRecents } from "../src/renderer/lib/quickSwitcherRecents.ts";
import {
  adaAccount,
  emptyChannels,
  emptyMembers,
  emptyUnread,
  emptyView,
  emptyWorkspaces,
  installDialogShims,
  stubZeke,
} from "./fakeZeke.tsx";
import { done, fakeAgent, fakeAgentList } from "./fakeConnectedAgents.ts";

/*
 * The quick switcher: how it opens (⌘K, the title bar's Search), its
 * Recent and Recent searches, typing that narrows without the network,
 * its filter hints, its keys, and the handoff to searching the workspace.
 */

installDialogShims();

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  localStorage.clear();
});

const engineId = "w-engine";
const dialogName = "Search Analytical Engine";

type WorkspaceChannels = NonNullable<ChannelsViewEncoded["workspace"]>;
type ChannelEncoded = WorkspaceChannels["channels"][number];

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

const dmOf = (id: string, userId: string, name: string): ChannelEncoded => ({
  ...channel(id, "", { visibility: "private" }),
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
const ideas = channel("c-ideas", "ideas");
const secrets = channel("c-secrets", "secrets", { visibility: "private" });
const withGrace: ChannelEncoded = {
  ...channel("d-grace", "", { visibility: "private" }),
  memberCount: 2,
  conversation: {
    people: [
      { userId: adaAccount.id, name: "Ada Lovelace", isYou: true, isInWorkspace: true },
      { userId: "u-grace", name: "Grace Hopper", isYou: false, isInWorkspace: true },
    ],
    isNotes: false,
    lastEntryAt: null,
  },
};
const allChannels = [general, design, ideas, secrets, withGrace];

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

const channels: ChannelsViewEncoded = {
  ...emptyChannels,
  workspace: {
    accountId: adaAccount.id,
    workspaceId: engineId,
    status: "loaded",
    channels: allChannels,
    selectedChannelId: general.id,
    viewedChannel: null,
    people: null,
    browse: null,
    candidates: {
      status: "loaded",
      people: [
        { userId: "u-grace", name: "Grace Hopper", email: "grace@example.com", role: "member" },
        { userId: "u-alan", name: "Alan Turing", email: "alan@example.com", role: "member" },
      ],
    },
  },
};

const memberOf = (userId: string, name: string) => ({
  userId,
  name,
  email: `${userId}@example.com`,
  image: null,
  role: "member" as const,
  accessEndsAt: null,
  joinedAt: "2026-01-01T00:00:00.000Z",
  accessEnded: false,
  isYou: userId === adaAccount.id,
});

const members: MembersViewEncoded = {
  ...emptyMembers,
  workspace: {
    accountId: adaAccount.id,
    workspaceId: engineId,
    status: "loaded",
    members: [
      memberOf(adaAccount.id, "Ada Lovelace"),
      memberOf("u-grace", "Grace Hopper"),
      memberOf("u-alan", "Alan Turing"),
    ],
    invites: null,
    createdInvite: null,
  },
};

const unread: UnreadViewEncoded = {
  ...emptyUnread,
  workspaces: [
    {
      accountId: adaAccount.id,
      workspaceId: engineId,
      channels: [
        { channelId: design.id, unreadCount: 5, mentionCount: 3 },
        { channelId: ideas.id, unreadCount: 4, mentionCount: 0 },
        { channelId: withGrace.id, unreadCount: 1, mentionCount: 1 },
      ],
      notifySettings: [],
    },
  ],
};

const rememberVisits = (channelIds: ReadonlyArray<string>) =>
  localStorage.setItem(
    `zeke.quickSwitcher.${adaAccount.id}.${engineId}`,
    JSON.stringify({ channelIds, searches: [] }),
  );

function renderEngine(options: Parameters<typeof stubZeke>[0] = {}) {
  const zeke = stubZeke({
    view: { ...emptyView, accounts: [adaAccount] },
    workspaces,
    channels,
    members,
    unread,
    selectsListedChannels: true,
    ...options,
  });
  render(<App />);
  return zeke;
}

const findDialog = () => screen.findByRole("dialog", { name: dialogName });
const searchBox = (dialog: HTMLElement) =>
  within(dialog).getByRole<HTMLInputElement>("combobox", { name: "Jump to a channel or person" });
const group = (dialog: HTMLElement, name: string) => within(dialog).getByRole("group", { name });
/** The rows' visible words: no icon, initial, count pill or key hint, nor what only screen readers hear. */
const optionNames = (element: HTMLElement) =>
  within(element)
    .queryAllByRole("option")
    .map((option) => {
      const words = option.cloneNode(true);
      if (!(words instanceof HTMLElement)) {
        return null;
      }
      for (const hidden of words.querySelectorAll('[aria-hidden="true"], .sr-only, [data-keys]')) {
        hidden.remove();
      }
      return words.textContent;
    });
const waitClosed = () =>
  waitFor(() => expect(screen.queryByRole("dialog", { name: dialogName })).toBeNull());

describe("The quick switcher in the window", () => {
  it("opens at 580 pixels from Ctrl+K and the title bar's Search", async () => {
    renderEngine();
    const user = userEvent.setup();
    await screen.findByRole("button", { name: dialogName });

    await user.keyboard("{Control>}k{/Control}");
    let dialog = await findDialog();
    expect(dialog.className).toContain("sm:max-w-[580px]");
    await waitFor(() => expect(document.activeElement).toBe(searchBox(dialog)));
    await user.keyboard("{Escape}");
    await waitClosed();

    // The key it had before does nothing.
    await user.keyboard("{Control>}t{/Control}");
    expect(screen.queryByRole("dialog", { name: dialogName })).toBeNull();

    await user.click(screen.getByRole("button", { name: dialogName }));
    dialog = await findDialog();
    expect(dialog.className).toContain("sm:max-w-[580px]");
  });

  it("shows Recent with canonical badge counts (mentions on channels, unreads on DMs), and no agents", async () => {
    rememberVisits([withGrace.id, design.id, ideas.id, "c-gone", general.id]);
    renderEngine();
    const user = userEvent.setup();
    await user.click(await screen.findByRole("button", { name: dialogName }));
    const dialog = await findDialog();

    const recent = group(dialog, "Recent");
    // The channel on screen (general) is left out; a channel gone is too.
    expect(within(recent).getAllByRole("option")).toHaveLength(3);
    expect(
      within(recent).getByRole("option", { name: /^Grace Hopper.*1 unread message$/ }),
    ).toBeTruthy();
    expect(
      within(recent).getByRole("option", { name: /^design.*3 unread mentions$/ }),
    ).toBeTruthy();
    // Unmuted channel with unread messages but zero mentions shows no count pill (matches sidebar).
    expect(within(recent).getByRole("option", { name: "ideas" })).toBeTruthy();
    expect(within(dialog).queryByText(/agent/i)).toBeNull();
  });

  it("narrows channels, direct messages and people as you type, without the network", async () => {
    const fetchSpy = vi.fn<typeof fetch>();
    vi.stubGlobal("fetch", fetchSpy);
    const zeke = renderEngine();
    const user = userEvent.setup();
    await user.click(await screen.findByRole("button", { name: dialogName }));
    const dialog = await findDialog();
    const callsBefore = zeke.channelCalls.length;

    await user.type(searchBox(dialog), "s");
    // A name's start first; then the unread design before ideas.
    expect(optionNames(group(dialog, "Channels"))).toEqual(["secrets", "design", "ideas"]);
    await user.clear(searchBox(dialog));
    await user.type(searchBox(dialog), "@a");
    // Grace has a one-to-one, which finds her; Alan has none yet.
    expect(within(dialog).queryByRole("group", { name: "Channels" })).toBeNull();
    expect(
      within(group(dialog, "Direct messages")).getByRole("option", { name: /Grace Hopper/ }),
    ).toBeTruthy();
    expect(
      within(group(dialog, "People")).getByRole("option", { name: "Alan Turing" }),
    ).toBeTruthy();

    expect(zeke.channelCalls.length).toBe(callsBefore);
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(within(dialog).queryByText(/agent/i)).toBeNull();
  });

  it("starts a one-to-one with someone chosen, and opens a channel chosen with the arrows", async () => {
    const zeke = renderEngine();
    const user = userEvent.setup();
    await user.click(await screen.findByRole("button", { name: dialogName }));
    let dialog = await findDialog();
    await user.type(searchBox(dialog), "alan{Enter}");
    await waitClosed();
    await waitFor(() =>
      expect(
        zeke.channelCalls.find((call) => call.name === "startConversation")?.arguments,
      ).toEqual([adaAccount.id, engineId, ["u-alan"]]),
    );

    await user.click(screen.getByRole("button", { name: dialogName }));
    dialog = await findDialog();
    await user.type(searchBox(dialog), "d");
    expect(optionNames(group(dialog, "Channels"))).toEqual(["design", "ideas"]);
    await user.keyboard("{ArrowDown}{ArrowUp}{Enter}");
    await waitClosed();
    await waitFor(() =>
      expect(
        zeke.channelCalls.filter((call) => call.name === "selectChannel").at(-1)?.arguments[2],
      ).toBe(design.id),
    );
  });

  it("closes with Escape and gives the focus back where it was", async () => {
    renderEngine();
    const user = userEvent.setup();
    const ideasButton = await screen.findByRole("button", { name: /^ideas/ });
    ideasButton.focus();
    await user.keyboard("{Control>}k{/Control}");
    const dialog = await findDialog();
    await user.type(searchBox(dialog), "des");
    await user.keyboard("{Escape}");
    await waitClosed();
    await waitFor(() => expect(document.activeElement).toBe(ideasButton));

    // From a message box too, where it adds no link: that is Ctrl+Shift+K.
    const messageBox = screen.getByRole("textbox", { name: "Message #general" });
    await user.click(messageBox);
    await user.keyboard("{Control>}k{/Control}");
    await findDialog();
    expect(screen.queryByRole("dialog", { name: "Add a link" })).toBeNull();
    await user.keyboard("{Escape}");
    await waitClosed();
    await waitFor(() => expect(document.activeElement).toBe(messageBox));
    await user.keyboard("{Control>}{Shift>}k{/Shift}{/Control}");
    expect(await screen.findByRole("dialog", { name: "Add a link" })).toBeTruthy();
    expect(screen.queryByRole("dialog", { name: dialogName })).toBeNull();
  });

  it("offers only people in conversation candidates, never unshared workspace members", async () => {
    // The workspace also has a member who is NOT in conversation candidates (e.g. for a guest).
    const zeke = stubZeke({
      view: { ...emptyView, accounts: [adaAccount] },
      workspaces,
      channels: {
        ...channels,
        workspace: {
          ...channels.workspace!,
          candidates: {
            status: "loaded",
            people: [
              {
                userId: "u-grace",
                name: "Grace Hopper",
                email: "grace@example.com",
                role: "member",
              },
            ],
          },
        },
      },
      members,
      unread,
      selectsListedChannels: true,
    });
    render(<App />);
    const user = userEvent.setup();
    await user.click(await screen.findByRole("button", { name: dialogName }));
    const dialog = await findDialog();
    await user.type(searchBox(dialog), "alan");
    expect(within(dialog).queryByRole("option", { name: "Alan Turing" })).toBeNull();
    expect(zeke.channelCalls.filter((call) => call.name === "startConversation")).toHaveLength(0);
  });

  it("loads conversation candidates at most once per open even when they stay null", async () => {
    const zeke = stubZeke({
      view: { ...emptyView, accounts: [adaAccount] },
      workspaces,
      channels: {
        ...channels,
        workspace: {
          ...channels.workspace!,
          candidates: null,
        },
      },
      members,
      unread,
      selectsListedChannels: true,
    });
    render(<App />);
    const user = userEvent.setup();
    await user.click(await screen.findByRole("button", { name: dialogName }));
    const dialog = await findDialog();
    await user.type(searchBox(dialog), "ala");
    await waitFor(() =>
      expect(
        zeke.channelCalls.filter((call) => call.name === "loadConversationCandidates"),
      ).toHaveLength(1),
    );
  });

  it("retries loading conversation candidates on reopen after a failed load", async () => {
    const zeke = stubZeke({
      view: { ...emptyView, accounts: [adaAccount] },
      workspaces,
      channels: {
        ...channels,
        workspace: {
          ...channels.workspace!,
          candidates: { status: "unreachable", people: [] },
        },
      },
      members,
      unread,
      selectsListedChannels: true,
    });
    render(<App />);
    const user = userEvent.setup();
    await user.click(await screen.findByRole("button", { name: dialogName }));
    await findDialog();
    await waitFor(() =>
      expect(
        zeke.channelCalls.filter((call) => call.name === "loadConversationCandidates"),
      ).toHaveLength(1),
    );
    await user.keyboard("{Escape}");
    await waitClosed();
    await user.click(screen.getByRole("button", { name: dialogName }));
    await findDialog();
    await waitFor(() =>
      expect(
        zeke.channelCalls.filter((call) => call.name === "loadConversationCandidates"),
      ).toHaveLength(2),
    );
  });

  it("keeps the switcher pending while starting a DM and never overrides navigation if dismissed early", async () => {
    let resolveStart!: (view: ChannelsViewEncoded) => void;
    const zeke = stubZeke({
      view: { ...emptyView, accounts: [adaAccount] },
      workspaces,
      channels,
      members,
      unread,
      selectsListedChannels: true,
    });
    const dmChannel: ChannelEncoded = {
      ...channel("d-alan", "", { visibility: "private" }),
      memberCount: 2,
      conversation: {
        people: [
          { userId: adaAccount.id, name: "Ada Lovelace", isYou: true, isInWorkspace: true },
          { userId: "u-alan", name: "Alan Turing", isYou: false, isInWorkspace: true },
        ],
        isNotes: false,
        lastEntryAt: null,
      },
    };
    const startMock = vi.fn<typeof window.zeke.startConversation>(
      () =>
        new Promise<ChannelsViewEncoded>((resolve) => {
          resolveStart = resolve;
        }),
    );
    window.zeke.startConversation = startMock;
    render(<App />);
    const user = userEvent.setup();
    await user.click(await screen.findByRole("button", { name: dialogName }));
    const dialog = await findDialog();
    await user.type(searchBox(dialog), "alan{Enter}");

    // Switcher stays open while pending and ignores duplicate Enter.
    expect(screen.queryByRole("dialog", { name: dialogName })).not.toBeNull();
    await user.keyboard("{Enter}");
    expect(startMock).toHaveBeenCalledTimes(1);

    // User cancels with Escape and navigates to #design before the DM finishes starting.
    await user.keyboard("{Escape}");
    await waitClosed();
    await user.click(await screen.findByRole("button", { name: /^design/ }));
    await waitFor(() =>
      expect(
        zeke.channelCalls.filter((call) => call.name === "selectChannel").at(-1)?.arguments[2],
      ).toBe(design.id),
    );

    // Late DM push + response arrive (matching main process `openConversation`):
    // #design must be restored, not overridden by d-alan.
    const lateAlanView: ChannelsViewEncoded = {
      ...channels,
      workspace: {
        ...channels.workspace!,
        channels: [...allChannels, dmChannel],
        selectedChannelId: dmChannel.id,
      },
    };
    await act(async () => {
      zeke.pushChannels(lateAlanView);
      resolveStart(lateAlanView);
    });
    await waitFor(() =>
      expect(
        zeke.channelCalls.filter((call) => call.name === "selectChannel").at(-1)?.arguments[2],
      ).toBe(design.id),
    );
    expect(
      zeke.channelCalls.filter(
        (call) => call.name === "selectChannel" && call.arguments[2] === design.id,
      ).length,
    ).toBeGreaterThanOrEqual(2);
  });

  it("never lets a cancelled DM push+response override a newer DM choice regardless of completion order", async () => {
    const pendingResolvers = new Map<string, (view: ChannelsViewEncoded) => void>();
    const withTwoCandidates: ChannelsViewEncoded = {
      ...channels,
      workspace: {
        ...channels.workspace!,
        candidates: {
          status: "loaded",
          people: [
            { userId: "u-alan", name: "Alan Turing", email: "alan@example.com", role: "member" },
            { userId: "u-bob", name: "Bob Ross", email: "bob@example.com", role: "member" },
          ],
        },
      },
    };
    const zeke = stubZeke({
      view: { ...emptyView, accounts: [adaAccount] },
      workspaces,
      channels: withTwoCandidates,
      members,
      unread,
      selectsListedChannels: true,
    });
    const alanDm = dmOf("d-alan", "u-alan", "Alan Turing");
    const bobDm = dmOf("d-bob", "u-bob", "Bob Ross");
    window.zeke.startConversation = vi.fn<typeof window.zeke.startConversation>(
      (_accountId, _workspaceId, userIds) =>
        new Promise<ChannelsViewEncoded>((resolve) => {
          pendingResolvers.set(userIds[0]!, resolve);
        }),
    );

    render(<App />);
    const user = userEvent.setup();
    // Pick Alan, cancel with Escape, then reopen and pick Bob.
    await user.click(await screen.findByRole("button", { name: dialogName }));
    await user.type(searchBox(await findDialog()), "alan{Enter}");
    await user.keyboard("{Escape}");
    await waitClosed();

    await user.click(screen.getByRole("button", { name: dialogName }));
    await user.type(searchBox(await findDialog()), "bob{Enter}");

    // Cancelled Alan pushes AND resolves FIRST while Bob is still pending: must NOT hijack Bob.
    const alanView: ChannelsViewEncoded = {
      ...withTwoCandidates,
      workspace: {
        ...withTwoCandidates.workspace!,
        channels: [...allChannels, alanDm],
        selectedChannelId: alanDm.id,
      },
    };
    await act(async () => {
      zeke.pushChannels(alanView);
      pendingResolvers.get("u-alan")?.(alanView);
    });
    expect(screen.queryByRole("dialog", { name: dialogName })).not.toBeNull();

    // Now Bob pushes AND finishes: switcher closes and lands on Bob's DM.
    const bobView: ChannelsViewEncoded = {
      ...withTwoCandidates,
      workspace: {
        ...withTwoCandidates.workspace!,
        channels: [...allChannels, alanDm, bobDm],
        selectedChannelId: bobDm.id,
      },
    };
    await act(async () => {
      zeke.pushChannels(bobView);
      pendingResolvers.get("u-bob")?.(bobView);
    });
    await waitClosed();
    await waitFor(() =>
      expect(screen.getByRole("heading", { level: 1, name: "Bob Ross" })).toBeTruthy(),
    );
    expect(zeke.channelCalls.filter((call) => call.name === "selectChannel")).toHaveLength(0);
  });

  it("does not let a pending DM override a newer notification navigation", async () => {
    let resolveStart!: (view: ChannelsViewEncoded) => void;
    const zeke = stubZeke({
      view: { ...emptyView, accounts: [adaAccount] },
      workspaces,
      channels,
      members,
      unread,
      selectsListedChannels: true,
    });
    const alanDm = dmOf("d-alan", "u-alan", "Alan Turing");
    window.zeke.startConversation = vi.fn<typeof window.zeke.startConversation>(
      () =>
        new Promise<ChannelsViewEncoded>((resolve) => {
          resolveStart = resolve;
        }),
    );

    render(<App />);
    const user = userEvent.setup();
    await user.click(await screen.findByRole("button", { name: dialogName }));
    await user.type(searchBox(await findDialog()), "alan{Enter}");

    // While Alan's DM is pending, an external navigation (e.g. clicking a notification) opens #ideas.
    await act(async () => {
      zeke.pushChannels({
        ...channels,
        workspace: { ...channels.workspace!, selectedChannelId: ideas.id },
      });
    });

    // Late Alan push + response arrive: switcher closes and restores #ideas instead of Alan's DM.
    const alanView: ChannelsViewEncoded = {
      ...channels,
      workspace: {
        ...channels.workspace!,
        channels: [...allChannels, alanDm],
        selectedChannelId: alanDm.id,
      },
    };
    await act(async () => {
      zeke.pushChannels(alanView);
      resolveStart(alanView);
    });
    await waitClosed();
    await waitFor(() =>
      expect(
        zeke.channelCalls.filter((call) => call.name === "selectChannel").at(-1)?.arguments[2],
      ).toBe(ideas.id),
    );
  });

  it("opens a new DM cleanly when started from the DMs directory after visiting a channel", async () => {
    const zeke = stubZeke({
      view: { ...emptyView, accounts: [adaAccount] },
      workspaces,
      channels,
      members,
      unread,
      selectsListedChannels: true,
    });
    const alanDm = dmOf("d-alan", "u-alan", "Alan Turing");
    const alanView: ChannelsViewEncoded = {
      ...channels,
      workspace: {
        ...channels.workspace!,
        channels: [...allChannels, alanDm],
        selectedChannelId: alanDm.id,
      },
    };
    window.zeke.startConversation = vi.fn<typeof window.zeke.startConversation>(async () => {
      zeke.pushChannels(alanView);
      return alanView;
    });

    render(<App />);
    const user = userEvent.setup();
    // Visit #design first, then move to DMs directory (location.channelId === null).
    await user.click(await screen.findByRole("button", { name: /^design/ }));
    await user.click(screen.getByRole("button", { name: "DMs" }));

    // Open switcher from DMs directory and start a DM with Alan.
    await user.click(screen.getByRole("button", { name: dialogName }));
    await user.type(searchBox(await findDialog()), "alan{Enter}");
    await waitClosed();

    await waitFor(() =>
      expect(screen.getByRole("heading", { level: 1, name: "Alan Turing" })).toBeTruthy(),
    );
    // Must not mistake the earlier #design visit for an external navigation.
    expect(
      zeke.channelCalls.filter(
        (call) => call.name === "selectChannel" && call.arguments[2] === design.id,
      ),
    ).toHaveLength(1);
  });

  it("opens the search results in the main column with Ctrl+Enter, and Escape goes back", async () => {
    const zeke = renderEngine();
    const user = userEvent.setup();
    await user.click(await screen.findByRole("button", { name: dialogName }));
    const dialog = await findDialog();
    await user.type(searchBox(dialog), "deploy has:file");
    await user.keyboard("{Control>}{Enter}{/Control}");
    await waitClosed();

    const results = await screen.findByRole("main", { name: "Search results" });
    // The rail and the sidebar stay beside it.
    expect(screen.getByRole("button", { name: /^design/ })).toBeTruthy();
    const box = within(results).getByRole<HTMLInputElement>("searchbox", {
      name: "Search messages and files",
    });
    expect(box.value).toBe("deploy");
    expect(within(results).getByRole("button", { name: "Remove has:file" })).toBeTruthy();
    expect(
      within(results)
        .getAllByRole("tab")
        .map((tab) => tab.textContent),
    ).toEqual(["Messages", "Docs", "Files", "Channels", "People"]);
    await waitFor(() =>
      expect(zeke.searchCalls.at(-1)?.options).toEqual({
        q: "deploy",
        tab: "messages",
        hasFile: true,
        sort: "newest",
      }),
    );
    expect(zeke.searchCalls.at(-1)?.workspaceId).toBe(engineId);
    expect(readQuickSwitcherRecents(adaAccount.id, engineId).searches).toEqual(["deploy has:file"]);

    box.focus();
    await user.keyboard("{Escape}");
    await waitFor(() => expect(screen.queryByRole("main", { name: "Search results" })).toBeNull());
    expect(screen.getByRole("heading", { level: 1, name: "general" })).toBeTruthy();
  });
});

const withConnectedAgents = {
  connectedAgents: { listConnectedAgents: () => done(fakeAgentList([fakeAgent()])) },
};
const engineAs = (role: "owner" | "member" | "guest"): WorkspacesViewEncoded => ({
  ...workspaces,
  accounts: [
    {
      accountId: adaAccount.id,
      status: "loaded",
      workspaces: [{ id: engineId, name: "Analytical Engine", role }],
    },
  ],
});

const titleHasFocus = (name: string) =>
  waitFor(() =>
    expect(document.activeElement).toBe(screen.getByRole("heading", { level: 1, name })),
  );

const openSwitcher = async (options: Parameters<typeof stubZeke>[0]) => {
  const zeke = renderEngine(options);
  await screen.findByRole("button", { name: dialogName });
  await waitFor(() =>
    expect(zeke.connectedAgentCalls.map((call) => call.name)).toContain("listConnectedAgents"),
  );
  const user = userEvent.setup();
  await user.keyboard("{Control>}k{/Control}");
  const dialog = await findDialog();
  const box = searchBox(dialog);
  await waitFor(() => expect(document.activeElement).toBe(box));
  const typed = async (text: string) => {
    await user.clear(box);
    await user.type(box, text);
    const settings = within(dialog).queryByRole("group", { name: "Settings" });
    return settings === null ? [] : optionNames(settings);
  };
  return { user, dialog, typed };
};

describe("The quick switcher's pages of Settings", () => {
  it("finds Connected agents by its name and by the agents' names, and opens it", async () => {
    const { user, dialog, typed } = await openSwitcher(withConnectedAgents);
    for (const text of ["connected", "agents", "mcp", "claude code", "ChatGPT"]) {
      expect([text, ...(await typed(text))]).toEqual([text, "Connected agents"]);
    }
    await user.click(within(dialog).getByRole("option", { name: "Connected agents" }));
    await waitClosed();
    await titleHasFocus("Connected agents");
  });

  it("gives the page's title the focus, and closing Settings gives it back to where it was", async () => {
    renderEngine(withConnectedAgents);
    const user = userEvent.setup();
    const search = await screen.findByRole("button", { name: dialogName });
    const inbox = screen.getByRole("button", { name: /^Inbox/ });
    for (const [opener, open] of [
      [search, () => user.click(search)],
      [
        inbox,
        async () => {
          inbox.focus();
          await user.keyboard("{Control>}k{/Control}");
        },
      ],
    ] as const) {
      await open();
      await user.type(searchBox(await findDialog()), "appearance{Enter}");
      await waitClosed();
      await titleHasFocus("Appearance");
      // From one page to another, by the switcher too.
      await user.keyboard("{Control>}k{/Control}");
      await user.type(searchBox(await findDialog()), "notifications{Enter}");
      await waitClosed();
      await titleHasFocus("Notifications");
      // Changing one's mind leaves the focus where it was.
      await user.keyboard("{Control>}k{/Control}");
      await findDialog();
      await user.keyboard("{Escape}");
      await waitClosed();
      await titleHasFocus("Notifications");
      await user.keyboard("{Escape}");
      await waitFor(() => expect(document.activeElement).toBe(opener));
    }
  });

  it("moves an open Settings to the page chosen", async () => {
    const { user, dialog, typed } = await openSwitcher(withConnectedAgents);
    await typed("appearance");
    await user.click(within(dialog).getByRole("option", { name: "Appearance" }));
    expect(await screen.findByRole("main", { name: "Appearance" })).toBeTruthy();
    await waitClosed();
    await user.keyboard("{Control>}k{/Control}");
    const again = await findDialog();
    await user.type(searchBox(again), "mcp");
    await user.click(await within(again).findByRole("option", { name: "Connected agents" }));
    expect(await screen.findByRole("main", { name: "Connected agents" })).toBeTruthy();
  });

  it("lists every page for “settings”, and none for a person, a channel or a letter inside a word", async () => {
    const { typed } = await openSwitcher(withConnectedAgents);
    expect(await typed("settings")).toEqual([
      "General",
      "Appearance",
      "Notifications",
      "Accounts",
      "Connected agents",
      "Studio",
      "Updates",
      "Workspace",
      "Members",
      "Slack",
      "Messages",
      "Emoji",
      "Docs",
    ]);
    // A word no row shows finds them from its third letter; a label from its first.
    expect(await typed("set")).toHaveLength(13);
    expect(await typed("mc")).toEqual([]);
    expect(await typed("se")).toEqual([]);
    for (const text of ["@members", "#general", "ppearance", "from:members"]) {
      expect([text, ...(await typed(text))]).toEqual([text]);
    }
  });

  it("comes after the channels, and is not there while nothing is typed", async () => {
    const { dialog, typed } = await openSwitcher({});
    expect(within(dialog).queryByRole("group", { name: "Settings" })).toBeNull();
    // The channel #general, then the page General.
    expect(await typed("general")).toEqual(["General"]);
    expect(optionNames(dialog).slice(0, 2)).toEqual(["general", "General"]);
  });

  it("lists a member the pages their Settings lists", async () => {
    const { typed } = await openSwitcher({ workspaces: engineAs("member") });
    const pages = await typed("settings");
    expect(pages).toContain("Emoji");
    for (const page of ["Workspace", "Messages", "Docs"]) {
      expect(pages).not.toContain(page);
    }
  });

  it("leaves out what Settings does not list: a guest's pages, and connected agents turned off", async () => {
    const { typed } = await openSwitcher({ workspaces: engineAs("guest") });
    expect(await typed("settings")).toEqual([
      "General",
      "Appearance",
      "Notifications",
      "Accounts",
      "Studio",
      "Updates",
      "Members",
      "Slack",
    ]);
    expect(await typed("mcp")).toEqual([]);
  });
});

/** The switcher on its own, with a button that opens it, and what each choice asked for. */
function Harness({
  onSearch,
  onOpen,
}: {
  onSearch: (query: string) => void;
  onOpen: (channelId: string) => void;
}) {
  const [state, setState] = useState({ open: false, opening: 0 });
  const returnFocus = useRef<HTMLElement | null>(null);
  const close = () => setState((previous) => ({ ...previous, open: false }));
  return (
    <>
      <button
        type="button"
        onClick={(event) => {
          returnFocus.current = event.currentTarget;
          setState((previous) => ({ open: true, opening: previous.opening + 1 }));
        }}
      >
        Open switcher
      </button>
      <QuickSwitcherModal
        open={state.open}
        opening={state.opening}
        onOpenChange={(open) => (open ? undefined : close())}
        returnFocus={() => returnFocus.current}
        workspaceName="Analytical Engine"
        accountId={adaAccount.id}
        workspaceId={engineId}
        channels={allChannels}
        people={[]}
        currentChannelId={general.id}
        badgeOf={() => 0}
        onOpenChannel={(channelId) => {
          close();
          onOpen(channelId);
        }}
        onMessagePerson={close}
        onSearchWorkspace={(query) => {
          close();
          onSearch(query);
        }}
        docs={[]}
        currentDocId={null}
        onOpenDoc={close}
        settingsSections={[]}
        onOpenSettings={close}
      />
    </>
  );
}

async function openHarness() {
  const onSearch = vi.fn<(query: string) => void>();
  const onOpen = vi.fn<(channelId: string) => void>();
  render(<Harness onSearch={onSearch} onOpen={onOpen} />);
  const user = userEvent.setup();
  const opener = screen.getByRole("button", { name: "Open switcher" });
  await user.click(opener);
  const dialog = await findDialog();
  const box = searchBox(dialog);
  await waitFor(() => expect(document.activeElement).toBe(box));
  return { user, dialog, box, opener, onSearch, onOpen };
}

describe("The quick switcher's workspace search", () => {
  it("shows the filter hints, which put their operator in the box and keep the focus there", async () => {
    const { user, dialog, box } = await openHarness();
    const filters = group(dialog, "Search filters");
    expect(
      within(filters)
        .getAllByRole("button")
        .map((button) => button.textContent),
    ).toEqual(["in:#channel", "from:@person", "has:file", "has:link"]);

    await user.type(box, "deploy");
    await user.click(within(filters).getByRole("button", { name: "has:file" }));
    expect(box.value).toBe("deploy has:file ");
    expect(document.activeElement).toBe(box);
    await user.click(within(filters).getByRole("button", { name: "has:file" }));
    expect(box.value).toBe("deploy has:file ");
    await user.click(within(filters).getByRole("button", { name: "in:#channel" }));
    expect(box.value).toBe("deploy has:file in:#");
    expect(document.activeElement).toBe(box);

    // From the keyboard too.
    await user.click(within(dialog).getByRole("button", { name: "Clear" }));
    expect(box.value).toBe("");
    expect(document.activeElement).toBe(box);
    within(filters).getByRole("button", { name: "from:@person" }).focus();
    await user.keyboard("{Enter}");
    expect(box.value).toBe("from:@");
    expect(document.activeElement).toBe(box);
  });

  it("searches with Ctrl+Enter, operators alone included, and remembers the search", async () => {
    const { user, box, onSearch, opener } = await openHarness();
    await user.type(box, "has:file");
    await user.keyboard("{Control>}{Enter}{/Control}");
    expect(onSearch).toHaveBeenCalledWith("has:file");
    await waitClosed();
    await waitFor(() => expect(document.activeElement).toBe(opener));
    expect(readQuickSwitcherRecents(adaAccount.id, engineId).searches).toEqual(["has:file"]);
  });

  it("puts Search all messages & files last, reached with the arrows and run with Enter", async () => {
    const { user, dialog, box, onSearch, onOpen } = await openHarness();
    await user.type(box, "ide");
    expect(optionNames(dialog)).toEqual(["ideas", "Search all messages & files for “ide”"]);
    await user.keyboard("{ArrowDown}{Enter}");
    expect(onSearch).toHaveBeenCalledWith("ide");
    expect(onOpen).not.toHaveBeenCalled();
  });

  it("lists recent searches while empty, runs one again, and forgets one with Delete", async () => {
    localStorage.setItem(
      `zeke.quickSwitcher.${adaAccount.id}.${engineId}`,
      JSON.stringify({ channelIds: [design.id], searches: ["deploy", "has:link"] }),
    );
    const { user, dialog, onSearch } = await openHarness();
    expect(optionNames(group(dialog, "Recent"))).toEqual(["design"]);
    expect(optionNames(group(dialog, "Recent searches"))).toEqual(["deploy", "has:link"]);

    // design, then deploy: Delete forgets it.
    await user.keyboard("{ArrowDown}{Delete}");
    expect(optionNames(group(dialog, "Recent searches"))).toEqual(["has:link"]);
    expect(readQuickSwitcherRecents(adaAccount.id, engineId).searches).toEqual(["has:link"]);

    await user.click(
      within(group(dialog, "Recent searches")).getByRole("option", { name: "has:link" }),
    );
    expect(onSearch).toHaveBeenCalledWith("has:link");
  });

  it("forgets a recent search from its ×, without running it", async () => {
    localStorage.setItem(
      `zeke.quickSwitcher.${adaAccount.id}.${engineId}`,
      JSON.stringify({ channelIds: [], searches: ["deploy"] }),
    );
    const { user, dialog, onSearch } = await openHarness();
    const row = within(group(dialog, "Recent searches")).getByRole("option", { name: "deploy" });
    const forget = row.querySelector("[data-forget]");
    if (forget === null) {
      throw new Error("The recent search has no ×.");
    }
    await act(async () => {
      await user.click(forget);
    });
    expect(within(dialog).queryByRole("group", { name: "Recent searches" })).toBeNull();
    expect(onSearch).not.toHaveBeenCalled();
  });
});
