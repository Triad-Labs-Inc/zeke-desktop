// @vitest-environment jsdom
import { act, cleanup, render, screen } from "@testing-library/react";
import { userEvent } from "@testing-library/user-event";
import type {
  ChannelsViewEncoded,
  MessagesViewEncoded,
  SlackViewEncoded,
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
  installDialogShims,
  stubZeke,
} from "./fakeZeke.tsx";

installDialogShims();

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

const engineId = "00000000-0000-4000-8000-000000000001";
const mayaId = "mayaUserId000000000000000000000m";
const dmMayaId = "20000000-0000-4000-8000-000000000001";

const oneAccount = { ...emptyView, accounts: [adaAccount] };

const memberWorkspaces: WorkspacesViewEncoded = {
  ...emptyWorkspaces,
  accounts: [
    {
      accountId: adaAccount.id,
      status: "loaded",
      workspaces: [{ id: engineId, name: "Fernhill", role: "member" }],
    },
  ],
  selected: { accountId: adaAccount.id, workspaceId: engineId },
};

const activeSlack: SlackViewEncoded = {
  _tag: "SlackView",
  workspace: {
    accountId: adaAccount.id,
    workspaceId: engineId,
    status: "loaded",
    connection: {
      available: true,
      workspace: {
        status: "connected",
        teamName: "Fernhill",
        connectedByName: "Ada Lovelace",
        connectedAt: "2026-12-01T10:00:00.000Z",
        disconnectedBy: null,
        dmSync: { allowed: true },
      },
      account: {
        status: "connected",
        revokedReason: null,
        connectedAt: "2026-12-01T10:00:00.000Z",
      },
      dmSync: {
        state: "active",
        revokedReason: null,
        hasScopes: true,
        discovering: false,
        totalConversations: 1,
        syncedConversations: 1,
        removingConversations: 0,
      },
    },
    connecting: "idle",
    canRetryFinish: false,
    connectingPurpose: "own",
    disconnecting: false,
    disconnectingAccount: false,
    refreshing: false,
    refreshFailure: null,
    disconnectAccountFailure: null,
    disconnectAccountRemoveCopies: false,
    autoSync: null,
    switchingAutoSync: false,
    autoSyncSwitchFailure: null,
    switchingDmPolicy: false,
    dmPolicyFailure: null,
    switchingDmSync: false,
    dmSyncFailure: null,
    switchingSharedChannels: false,
    sharedChannelsFailure: null,
    people: null,
    channels: null,
  },
  notice: null,
};

const dmChannelWith = (
  conversation: NonNullable<
    NonNullable<ChannelsViewEncoded["workspace"]>["channels"][number]["conversation"]
  >,
): ChannelsViewEncoded => ({
  ...emptyChannels,
  workspace: {
    accountId: adaAccount.id,
    workspaceId: engineId,
    status: "loaded",
    channels: [
      {
        id: dmMayaId,
        name: "",
        visibility: "private",
        isGeneral: false,
        isInChannel: true,
        isCreator: false,
        memberCount: 2,
        conversation,
      },
    ],
    selectedChannelId: dmMayaId,
    viewedChannel: null,
    people: null,
    browse: null,
    candidates: null,
  },
});

const basePeople = [
  { userId: adaAccount.id, name: "Ada Lovelace", isYou: true, isInWorkspace: true },
  { userId: mayaId, name: "Maya Chen", isYou: false, isInWorkspace: true },
];

const baseSlack = {
  kind: "im" as const,
  external: false,
  broughtInByUserId: adaAccount.id,
  broughtInByName: "Ada Lovelace",
  linkedAt: "2026-12-03T10:00:00.000Z",
};

const emptyDmMessages: MessagesViewEncoded = {
  ...emptyMessages,
  channel: {
    accountId: adaAccount.id,
    workspaceId: engineId,
    channelId: dmMayaId,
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

describe("Per-DM Slack sync stop/resume and inbound-only UI", () => {
  it("shows inbound-only composer hint on one-sided all-Zeke DM and lets the syncer stop syncing from the header popover", async () => {
    const user = userEvent.setup();
    const fake = stubZeke({
      view: oneAccount,
      workspaces: memberWorkspaces,
      channels: dmChannelWith({
        people: basePeople,
        slack: { ...baseSlack, outbound: false, canStop: true },
        isNotes: false,
        lastEntryAt: "2026-12-03T10:00:00.000Z",
      }),
      slack: activeSlack,
      messages: emptyDmMessages,
    });

    render(<App />);
    await screen.findByRole("heading", { level: 1, name: /Maya Chen/ });

    expect(
      screen.getByText(
        /Replies stay in Zeke — Maya doesn't have Slack DM sync on\. Messages from Slack still arrive here\./,
      ),
    ).toBeTruthy();

    await user.click(screen.getByRole("button", { name: "Synced with Slack direct message" }));
    const popover = await screen.findByRole("dialog", { name: "Receiving from Slack" });
    expect(popover.textContent).toContain("Past messages stay in Zeke.");

    await user.click(screen.getByRole("button", { name: "Stop syncing with Slack" }));
    expect(fake.slackCalls.some((c) => c.name === "stopChannelSlackDmSync")).toBe(true);
    expect(fake.channelCalls.some((c) => c.name === "refreshChannels")).toBe(true);
  });

  it("shows muted Slack stopped mark with Resume Slack sync popover on a per-DM stopped conversation", async () => {
    const user = userEvent.setup();
    const fake = stubZeke({
      view: oneAccount,
      workspaces: memberWorkspaces,
      channels: dmChannelWith({
        people: basePeople,
        slackStopped: true,
        isNotes: false,
        lastEntryAt: "2026-12-03T10:00:00.000Z",
      }),
      slack: activeSlack,
      messages: emptyDmMessages,
    });

    render(<App />);
    await screen.findByRole("heading", { level: 1, name: /Maya Chen/ });

    await user.click(
      screen.getByRole("button", { name: "Slack sync stopped for this direct message" }),
    );
    const popover = await screen.findByRole("dialog", { name: "Slack sync stopped" });
    expect(popover.textContent).toContain("Past messages stay in Zeke.");

    await user.click(screen.getByRole("button", { name: "Resume Slack sync" }));
    expect(fake.slackCalls.some((c) => c.name === "resumeChannelSlackDmSync")).toBe(true);
    expect(fake.channelCalls.some((c) => c.name === "refreshChannels")).toBe(true);
  });

  it("shows Resume syncing hint, stopped-for-you header label, and surfaces errors on a shared-stopped DM", async () => {
    const user = userEvent.setup();
    const fake = stubZeke({
      view: oneAccount,
      workspaces: memberWorkspaces,
      channels: dmChannelWith({
        people: basePeople,
        slack: { ...baseSlack, outbound: false },
        slackStopped: true,
        isNotes: false,
        lastEntryAt: "2026-12-03T10:00:00.000Z",
      }),
      slack: activeSlack,
      messages: emptyDmMessages,
      resumeChannelSlackDmSync: async () => ({
        ok: false,
        notice: "Direct message sync is turned off for this workspace by an admin.",
      }),
    });

    render(<App />);
    await screen.findByRole("heading", { level: 1, name: /Maya Chen/ });
    expect(
      screen.getByText(/You stopped Slack sync for this DM\. Replies stay in Zeke\./),
    ).toBeTruthy();

    await user.click(screen.getByRole("button", { name: "Resume syncing" }));
    expect(fake.slackCalls.some((c) => c.name === "resumeChannelSlackDmSync")).toBe(true);
    expect(
      await screen.findByText("Direct message sync is turned off for this workspace by an admin."),
    ).toBeTruthy();

    expect(
      screen.getByRole("button", { name: "Slack sync stopped for you on this direct message" }),
    ).toBeTruthy();
  });

  it("lets the syncer stop syncing from the inline composer hint and clears stale errors on mode change", async () => {
    const user = userEvent.setup();
    const fake = stubZeke({
      view: oneAccount,
      workspaces: memberWorkspaces,
      channels: dmChannelWith({
        people: basePeople,
        slack: { ...baseSlack, outbound: false, canStop: true },
        isNotes: false,
        lastEntryAt: "2026-12-03T10:00:00.000Z",
      }),
      slack: activeSlack,
      messages: emptyDmMessages,
      stopChannelSlackDmSync: async () => ({
        ok: false,
        notice: "Zeke could not reach the server. Try again.",
      }),
    });

    render(<App />);
    await screen.findByRole("heading", { level: 1, name: /Maya Chen/ });

    await user.click(screen.getByRole("button", { name: "Stop syncing" }));
    expect(fake.slackCalls.some((c) => c.name === "stopChannelSlackDmSync")).toBe(true);
    expect(await screen.findByText("Zeke could not reach the server. Try again.")).toBeTruthy();

    // When a live update flips the same conversation to outbound=true, the stale error clears.
    act(() => {
      fake.pushChannels(
        dmChannelWith({
          people: basePeople,
          slack: { ...baseSlack, outbound: true, canStop: true },
          isNotes: false,
          lastEntryAt: "2026-12-03T10:00:00.000Z",
        }),
      );
    });
    expect(screen.queryByText("Zeke could not reach the server. Try again.")).toBeNull();
  });
});
