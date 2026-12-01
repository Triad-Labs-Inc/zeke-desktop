// @vitest-environment jsdom
import { act, cleanup, render, screen, within } from "@testing-library/react";
import { userEvent } from "@testing-library/user-event";
import type {
  ChannelsViewEncoded,
  MessagesViewEncoded,
  SlackViewEncoded,
  WorkspacesViewEncoded,
} from "@zeke/shared";
import { slackMessageRefusal } from "@zeke/shared/workspacePermissions";
import { afterEach, describe, expect, it, vi } from "vitest";
import { App } from "../src/renderer/App.tsx";
import { slackLockedReason } from "../src/renderer/components/slack-connect-bar.tsx";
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
 * Writing in a channel synced with Slack, in the window: the locked message
 * box (K3, "The message box, before you connect your own Slack") until the
 * person connects their own Slack, and "Not sent to Slack" with Try again
 * under what did not reach Slack. Names invented.
 */

installDialogShims();

afterEach(() => {
  cleanup();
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

const channels: ChannelsViewEncoded = {
  ...emptyChannels,
  workspace: {
    accountId: adaAccount.id,
    workspaceId: engineId,
    status: "loaded",
    channels: [
      {
        id: "c-general",
        name: "general",
        visibility: "public",
        isGeneral: true,
        isInChannel: true,
        isCreator: false,
        memberCount: 3,
        conversation: null,
        slack: { channelName: "general", history: null },
      },
    ],
    selectedChannelId: "c-general",
    viewedChannel: null,
    people: null,
    browse: null,
    candidates: null,
  },
};

type ChannelMessages = NonNullable<MessagesViewEncoded["channel"]>;

const messages = (shown: ChannelMessages["messages"]): MessagesViewEncoded => ({
  ...emptyMessages,
  channel: {
    accountId: adaAccount.id,
    workspaceId: engineId,
    channelId: "c-general",
    status: "loaded",
    messages: [...shown],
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

const own = (text: string, slackNotSent: boolean): ChannelMessages["messages"][number] => ({
  id: "m-1",
  sequence: 1,
  author: { userId: adaAccount.id, name: "Ada Lovelace" },
  isOwn: true,
  text,
  sentAt: "2026-11-25T10:00:00.000Z",
  event: null,
  thread: null,
  reply: null,
  mentions: null,
  mentionsReader: false,
  editedAt: null,
  change: 1,
  canEdit: true,
  deleted: false,
  reactions: [],
  ...(slackNotSent ? { slackNotSent: true as const } : {}),
});

/** The workspace's Slack connection, with the person's own account `account`. */
const slack = (account: "connected" | null): SlackViewEncoded => ({
  _tag: "SlackView",
  workspace: {
    accountId: adaAccount.id,
    workspaceId: engineId,
    status: "loaded",
    connection: {
      available: true,
      workspace: {
        teamName: "Example Team",
        status: "connected",
        connectedByName: "Grace",
        connectedAt: "2026-11-20T10:00:00.000Z",
        disconnectedBy: null,
      },
      account:
        account === null
          ? null
          : { status: "connected", revokedReason: null, connectedAt: "2026-11-20T10:00:00.000Z" },
    },
    connecting: "idle",
    canRetryFinish: false,
    connectingPurpose: "own",
    disconnecting: false,
    disconnectingAccount: false,
    refreshing: false,
    refreshFailure: null,
    disconnectAccountFailure: null,
    people: null,
    channels: null,
  },
  notice: null,
});

describe("the message box of a channel synced with Slack", () => {
  it("is the locked one until the person connects their own Slack, then the usual box is back", async () => {
    const user = userEvent.setup();
    const zeke = stubZeke({
      view: { ...emptyView, accounts: [adaAccount] },
      workspaces,
      channels,
      messages: messages([own("Hello", false)]),
      slack: slack(null),
    });
    render(<App />);
    expect(await screen.findByText(slackLockedReason)).toBeTruthy();
    expect(
      screen.getByText("You can read everything here. What you write is posted to Slack as you."),
    ).toBeTruthy();
    expect(screen.queryByRole("textbox", { name: "Message #general" })).toBeNull();
    // Reacting, editing and deleting are off too, with the same reason.
    const list = screen.getByRole("region", { name: "Messages in #general" });
    expect(
      list.closest("[data-reacting-blocked]") ?? list.querySelector("[data-reacting-blocked]"),
    ).not.toBeNull();
    await user.click(screen.getByRole("button", { name: "Connect Slack" }));
    expect(zeke.slackCalls.map((call) => call.name)).toContain("connectOwnSlack");
    act(() => zeke.pushSlack(slack("connected")));
    expect(await screen.findByRole("textbox", { name: "Message #general" })).toBeTruthy();
    expect(screen.queryByText(slackLockedReason)).toBeNull();
  });

  it("is the usual box while the Slack view has not answered: the server decides", async () => {
    stubZeke({
      view: { ...emptyView, accounts: [adaAccount] },
      workspaces,
      channels,
      messages: messages([]),
    });
    render(<App />);
    expect(await screen.findByRole("textbox", { name: "Message #general" })).toBeTruthy();
    expect(screen.queryByText(slackLockedReason)).toBeNull();
  });
});

describe("what did not reach Slack", () => {
  it("says so quietly under the person's message, and Try again asks the main process", async () => {
    const user = userEvent.setup();
    const zeke = stubZeke({
      view: { ...emptyView, accounts: [adaAccount] },
      workspaces,
      channels,
      messages: messages([own("Renewal signed", true)]),
      slack: slack("connected"),
    });
    render(<App />);
    const list = await screen.findByRole("region", { name: "Messages in #general" });
    const row = within(list).getAllByRole("listitem")[0]!;
    expect(within(row).getByText("Not sent to Slack.")).toBeTruthy();
    await user.click(within(row).getByRole("button", { name: "Try again" }));
    expect(zeke.messageCalls.filter((call) => call.name === "retrySlackSync")).toEqual([
      {
        name: "retrySlackSync",
        arguments: [adaAccount.id, engineId, "c-general", "m-1"],
      },
    ]);
  });
});

/** The channels view with general's Slack side not synced any more (archived in Slack, say). */
const notSyncedChannels: ChannelsViewEncoded = {
  ...channels,
  workspace: {
    ...channels.workspace!,
    channels: channels.workspace!.channels.map((channel) => ({
      ...channel,
      slack: { channelName: "general", history: null, synced: false },
    })),
  },
};

describe("a channel whose Slack side is not synced any more", () => {
  it("keeps the usual box, and the own author's message from Slack says to change it in Slack", async () => {
    const user = userEvent.setup();
    stubZeke({
      view: { ...emptyView, accounts: [adaAccount] },
      workspaces,
      channels: notSyncedChannels,
      // The main process turned `canEdit` off for it (`withSlackEditsOff`).
      messages: messages([{ ...own("Written in Slack", false), fromSlack: true, canEdit: false }]),
      slack: slack(null),
    });
    render(<App />);
    expect(await screen.findByRole("textbox", { name: "Message #general" })).toBeTruthy();
    expect(screen.queryByText(slackLockedReason)).toBeNull();
    const list = screen.getByRole("region", { name: "Messages in #general" });
    const row = within(list).getAllByRole("listitem")[0]!;
    await user.hover(row);
    const bar = within(row).getByRole("toolbar", { name: "Message actions" });
    await user.click(within(bar).getByRole("button", { name: "More" }));
    const menu = await screen.findByRole("menu");
    const items = within(menu).getAllByRole("menuitem");
    expect(items.map((item) => item.textContent)).toEqual([
      `Edit message, ${slackMessageRefusal}`,
      "Copy text",
      `Delete message…, ${slackMessageRefusal}`,
    ]);
    expect(items.map((item) => item.getAttribute("aria-disabled"))).toEqual(["true", null, "true"]);
  });

  it("caps the box at Slack's 4,000 characters only while synced", async () => {
    const user = userEvent.setup();
    stubZeke({
      view: { ...emptyView, accounts: [adaAccount] },
      workspaces,
      channels,
      messages: messages([]),
      slack: slack("connected"),
    });
    render(<App />);
    const box = await screen.findByRole("textbox", { name: "Message #general" });
    await user.click(box);
    await user.paste("a".repeat(4001));
    expect(screen.getByRole("alert").textContent).toBe("This message is 1 character too long.");
  });
});

describe("deletes Slack did not take", () => {
  it("are listed above the box, Not deleted in Slack, each with Try again", async () => {
    const user = userEvent.setup();
    const shown = messages([]);
    const zeke = stubZeke({
      view: { ...emptyView, accounts: [adaAccount] },
      workspaces,
      channels,
      messages: {
        ...shown,
        channel: {
          ...shown.channel!,
          slackNotDeleted: [{ messageId: "m-gone", sentAt: "2026-11-25T10:00:00.000Z" }],
        },
      },
      slack: slack("connected"),
    });
    render(<App />);
    const list = await screen.findByRole("region", { name: "Not deleted in Slack" });
    expect(list.textContent).toContain("A message you deleted");
    await user.click(within(list).getByRole("button", { name: "Try again" }));
    expect(zeke.messageCalls.filter((call) => call.name === "retrySlackSync")).toEqual([
      { name: "retrySlackSync", arguments: [adaAccount.id, engineId, "c-general", "m-gone"] },
    ]);
  });
});
