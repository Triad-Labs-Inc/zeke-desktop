// @vitest-environment jsdom
import { cleanup, render, screen, within } from "@testing-library/react";
import { userEvent } from "@testing-library/user-event";
import type {
  ChannelsViewEncoded,
  MessagesViewEncoded,
  SlackHistory,
  WorkspacesViewEncoded,
} from "@zeke/shared";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { App } from "../src/renderer/App.tsx";
import { historyLineDay } from "../src/renderer/components/slack-history.tsx";
import { layoutMessages } from "../src/renderer/lib/messageGroups.ts";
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
 * "History from Slack" in the window: the line above the oldest message
 * the Slack history copy wrote, only once nothing older is left to load,
 * and its panel while copying and once done. Names invented.
 */

installDialogShims();
vi.stubEnv("TZ", "UTC");
const now = new Date("2026-11-25T12:00:00.000Z");

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(now);
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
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

type WorkspaceChannels = NonNullable<ChannelsViewEncoded["workspace"]>;
type ChannelMessages = NonNullable<MessagesViewEncoded["channel"]>;
type MessageEncoded = ChannelMessages["messages"][number];

const channelsWith = (history: SlackHistory | null): ChannelsViewEncoded => {
  const general: WorkspaceChannels["channels"][number] = {
    id: "c-general",
    name: "general",
    visibility: "public",
    isGeneral: true,
    isInChannel: true,
    isCreator: false,
    memberCount: 3,
    conversation: null,
    slack: { channelName: "general", history },
  };
  return {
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
};

const written = (
  sequence: number,
  sentAt: string,
  text: string,
  slackHistory: boolean,
): MessageEncoded => ({
  id: `m-${sequence}`,
  sequence,
  author: { userId: "u-grace", name: "Grace Hopper" },
  isOwn: false,
  text,
  sentAt,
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
  ...(slackHistory ? { slackHistory: true } : {}),
});

const messages = [
  written(1, "2026-06-01T09:00:00.000Z", "Before the link", false),
  written(5, "2026-06-05T09:00:00.000Z", "Oldest from Slack", true),
  written(6, "2026-06-06T09:00:00.000Z", "Another from Slack", true),
  written(9, "2026-11-25T10:00:00.000Z", "Live", false),
];

const messagesView = (
  shown: ReadonlyArray<MessageEncoded>,
  hasOlder: boolean,
): MessagesViewEncoded => ({
  ...emptyMessages,
  channel: {
    accountId: adaAccount.id,
    workspaceId: engineId,
    channelId: "c-general",
    status: "loaded",
    messages: [...shown],
    hasOlder,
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

const show = async (
  history: SlackHistory | null,
  shown: ReadonlyArray<MessageEncoded> = messages,
  hasOlder = false,
) => {
  stubZeke({
    view: { ...emptyView, accounts: [adaAccount] },
    workspaces,
    channels: channelsWith(history),
    messages: messagesView(shown, hasOlder),
  });
  render(<App />);
  return screen.findByRole("region", { name: "Messages in #general" });
};

describe("where the copied Slack history starts", () => {
  it("lays the line above the oldest copied message, once nothing older can load above it", () => {
    const placed = (shown: ReadonlyArray<MessageEncoded>, olderToLoad: boolean) =>
      layoutMessages(shown, { now, olderToLoad, slackHistoryLine: true })
        .filter((entry) => entry.startsSlackHistory)
        .map((entry) => entry.message.sequence);
    expect(placed(messages, true)).toEqual([5]);
    // First in the list: only once no older page is left.
    expect(placed(messages.slice(1), true)).toEqual([]);
    expect(placed(messages.slice(1), false)).toEqual([5]);
    expect(
      layoutMessages(messages, { now, slackHistoryLine: true }).find(
        (entry) => entry.message.sequence === 5,
      )?.startsGroup,
    ).toBe(true);
    expect(historyLineDay("2026-06-05T09:00:00.000Z", now)).toBe("5 June");
    expect(historyLineDay("2025-12-05T09:00:00.000Z", now)).toBe("5 December 2025");
  });

  it("shows the line and, while copying, the panel with its progress", async () => {
    const user = userEvent.setup();
    const list = await show({ state: "copying", percent: 62, since: "2026-06-05T09:00:00.000Z" });
    const items = within(list).getAllByRole("listitem");
    const line = items.findIndex((item) => item.hasAttribute("data-slack-history-line"));
    expect(items[line + 1]?.textContent).toContain("Oldest from Slack");
    expect(items[line - 1]?.textContent).toContain("Before the link");
    await user.click(within(list).getByRole("button", { name: "History from Slack, from 5 June" }));
    const panel = await screen.findByRole("dialog", { name: /History from Slack/ });
    expect(panel.textContent).toContain("Synced with Slack # general");
    expect(panel.textContent).toContain(
      "New messages arrive live. Older history is copied in the background.",
    );
    expect(panel.textContent).toContain("Copying history · 62%");
    expect(
      within(panel)
        .getByRole("progressbar", { name: "History copied so far" })
        .getAttribute("aria-valuenow"),
    ).toBe("62");
  });

  it("says History copied with no bar once done", async () => {
    const user = userEvent.setup();
    const list = await show({ state: "done", percent: 100, since: "2026-06-05T09:00:00.000Z" });
    await user.click(within(list).getByRole("button", { name: "History from Slack, from 5 June" }));
    const panel = await screen.findByRole("dialog", { name: /History from Slack/ });
    expect(panel.textContent).toContain("History copied");
    expect(within(panel).queryByRole("progressbar")).toBeNull();
  });

  it("draws no History from Slack line in a thread of copied messages", async () => {
    const parent = written(5, "2026-06-05T09:00:00.000Z", "Oldest from Slack", true);
    const replies = [
      written(7, "2026-06-05T10:00:00.000Z", "A copied reply", true),
      written(8, "2026-06-05T11:00:00.000Z", "Another copied reply", true),
    ];
    const view = messagesView(messages, false);
    stubZeke({
      view: { ...emptyView, accounts: [adaAccount] },
      workspaces,
      channels: channelsWith({ state: "done", percent: 100, since: null }),
      messages:
        view.channel === null
          ? view
          : {
              ...view,
              channel: {
                ...view.channel,
                thread: {
                  parentMessageId: parent.id,
                  parent,
                  replies,
                  status: "loaded",
                  hasOlder: false,
                  olderStatus: "idle",
                  unsent: [],
                },
              },
            },
    });
    render(<App />);
    const list = await screen.findByRole("region", { name: "Messages in #general" });
    const panel = await screen.findByRole("complementary", { name: /^Thread/ });
    expect(await within(panel).findByText("Another copied reply")).toBeTruthy();
    // The main list's line only: the panel's parent and replies carry none.
    expect(within(panel).queryByRole("button", { name: /History from Slack/ })).toBeNull();
    expect(panel.querySelector("[data-slack-history-line]")).toBeNull();
    expect(within(list).getAllByRole("button", { name: /History from Slack/ })).toHaveLength(1);
  });

  it.each([
    ["now-private", "History stopped copying: this channel became private in Slack."],
    ["unlinked", "History stopped copying when the channel was unlinked. Link it again to go on."],
    ["slack-channel-closed", "History stopped copying: the channel was deleted in Slack."],
    [
      "no-room",
      "History could not be copied: this channel has been linked and unlinked too many times.",
    ],
    [
      "bad-data",
      "History stopped copying: Slack sent something Zeke could not store. Link the Slack channel to a new channel to copy its history.",
    ],
  ] as const)("says why a copy stopped (%s), never History copied", async (failure, sentence) => {
    const user = userEvent.setup();
    const list = await show({ state: "failed", percent: 0, since: null, failure });
    await user.click(within(list).getByRole("button", { name: "History from Slack, from 5 June" }));
    const panel = await screen.findByRole("dialog", { name: /History from Slack/ });
    expect(panel.textContent).toContain(sentence);
    expect(panel.textContent).not.toContain("History copied");
  });

  it("says a copy that waits for Slack is paused and goes on by itself", async () => {
    const user = userEvent.setup();
    const list = await show({
      state: "copying",
      percent: 40,
      since: "2026-06-05T09:00:00.000Z",
      waiting: "rate-limited",
    });
    await user.click(within(list).getByRole("button", { name: "History from Slack, from 5 June" }));
    const panel = await screen.findByRole("dialog", { name: /History from Slack/ });
    expect(panel.textContent).toContain("Copying history · 40%");
    expect(panel.textContent).toContain("Paused, waiting for Slack. It continues by itself.");
  });

  it.each([
    ["no-reader", "Paused: nobody connected can read this channel in Slack."],
    ["archived", "Paused: the channel is archived in Slack. It continues if it is unarchived."],
    ["starting", "Starting: waiting to read the channel's newest message in Slack."],
  ] as const)("says why a copy is not moving (%s)", async (waiting, sentence) => {
    const user = userEvent.setup();
    const list = await show({ state: "copying", percent: 0, since: null, waiting });
    await user.click(within(list).getByRole("button", { name: "History from Slack, from 5 June" }));
    const panel = await screen.findByRole("dialog", { name: /History from Slack/ });
    expect(panel.textContent).toContain(sentence);
  });

  it("keeps the line while copying when no link remains, and says nothing of the copy", async () => {
    const user = userEvent.setup();
    stubZeke({
      view: { ...emptyView, accounts: [adaAccount] },
      workspaces,
      channels: (() => {
        const view = channelsWith({ state: "copying", percent: 30, since: null });
        return view.workspace === null
          ? view
          : {
              ...view,
              workspace: {
                ...view.workspace,
                channels: view.workspace.channels.map((channel) => ({ ...channel, slack: null })),
              },
            };
      })(),
      messages: messagesView(messages, false),
    });
    render(<App />);
    const list = await screen.findByRole("region", { name: "Messages in #general" });
    await user.click(within(list).getByRole("button", { name: "History from Slack, from 5 June" }));
    const panel = await screen.findByRole("dialog", { name: /History from Slack/ });
    expect(panel.textContent).toContain("Copied from Slack");
    expect(within(panel).queryByRole("progressbar")).toBeNull();
  });

  it("says nothing of the copy once the channel is no longer linked", async () => {
    const user = userEvent.setup();
    stubZeke({
      view: { ...emptyView, accounts: [adaAccount] },
      workspaces,
      channels: (() => {
        const view = channelsWith(null);
        return view.workspace === null
          ? view
          : {
              ...view,
              workspace: {
                ...view.workspace,
                channels: view.workspace.channels.map((channel) => ({ ...channel, slack: null })),
              },
            };
      })(),
      messages: messagesView(messages, false),
    });
    render(<App />);
    const list = await screen.findByRole("region", { name: "Messages in #general" });
    await user.click(within(list).getByRole("button", { name: "History from Slack, from 5 June" }));
    const panel = await screen.findByRole("dialog", { name: /History from Slack/ });
    expect(panel.textContent).toContain("Copied from Slack");
    expect(panel.textContent).not.toContain("History copied");
  });

  it("waits while older messages may still load above the copied ones", async () => {
    const list = await show(
      { state: "copying", percent: 10, since: null },
      messages.slice(1),
      true,
    );
    expect(within(list).queryByRole("button", { name: /History from Slack/ })).toBeNull();
  });
});
