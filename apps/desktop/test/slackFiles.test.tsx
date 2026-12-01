// @vitest-environment jsdom
import { cleanup, render, screen, within } from "@testing-library/react";
import { userEvent } from "@testing-library/user-event";
import type { ChannelsViewEncoded, MessagesViewEncoded, WorkspacesViewEncoded } from "@zeke/shared";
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

/**
 * Files from and to Slack, in the window: a message from Slack draws its
 * Slack files not among its own as cards after them, "Open in Slack" on
 * one left in Slack names the message and the file's position, one on its
 * way offers nothing, and "Not sent to Slack" says when Slack refused a
 * file. Names invented.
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

const fromSlack = (
  slackFiles: NonNullable<ChannelMessages["messages"][number]["slackFiles"]>,
  text = "",
): ChannelMessages["messages"][number] => ({
  ...own(text, false),
  id: "m-2",
  sequence: 2,
  author: { userId: "u-grace", name: "Grace Hopper" },
  isOwn: false,
  canEdit: false,
  fromSlack: true,
  slackFiles,
});

const showing = (shown: ChannelMessages["messages"]) =>
  stubZeke({
    view: { ...emptyView, accounts: [adaAccount] },
    workspaces,
    channels,
    messages: messages(shown),
  });

describe("files from Slack", () => {
  it("draws each as a card with its size and where it is, and Open in Slack names the message and its position", async () => {
    const user = userEvent.setup();
    const zeke = showing([
      fromSlack([
        { position: 0, name: "photo.png", size: 1_200_000, state: "copying", link: null },
        {
          position: 2,
          name: "plan.key",
          size: 300_000_000,
          state: "in-slack",
          link: "https://acme.slack.com/files/U1/F1/x",
        },
        { position: 3, name: "Roadmap", size: null, state: "in-slack", link: null },
      ]),
    ]);
    render(<App />);
    const list = await screen.findByRole("region", { name: "Messages in #general" });
    const cards = within(list).getByRole("list", { name: "Files in Slack" });
    const items = within(cards).getAllByRole("listitem");
    expect(items.map((item) => item.textContent)).toEqual([
      "photo.png1.2 MB · Copying from Slack…",
      "plan.key300 MB · In Slack",
      "RoadmapIn Slack",
    ]);
    // Only the file left in Slack with an address offers the button; one on its way offers nothing.
    expect(within(items[0]!).queryByRole("button")).toBeNull();
    expect(within(items[2]!).queryByRole("button")).toBeNull();
    await user.click(within(items[1]!).getByRole("button", { name: "Open plan.key in Slack" }));
    expect(zeke.messageCalls.filter((call) => call.name === "openSlackFile")).toEqual([
      { name: "openSlackFile", arguments: [adaAccount.id, engineId, "c-general", "m-2", 2] },
    ]);
  });

  it("draws a message of Slack files alone with no empty line of text", async () => {
    showing([
      fromSlack([
        {
          position: 0,
          name: "deck.pdf",
          size: 2048,
          state: "in-slack",
          link: "https://acme.slack.com/files/U1/F1/x",
        },
      ]),
    ]);
    render(<App />);
    const list = await screen.findByRole("region", { name: "Messages in #general" });
    const row = within(list).getAllByRole("listitem")[0]!;
    expect(within(row).getByRole("button", { name: "Open deck.pdf in Slack" })).toBeTruthy();
    // No empty line of text, and its height counts the card: a group's
    // start with no line of text (64 less 22), the gap of 6 and the card's 56.
    expect(row.querySelector(".wrap-anywhere")).toBeNull();
    expect(row.style.containIntrinsicSize).toBe(`auto ${102 - 22 + 6 + 56}px`);
  });
});

describe("what did not reach Slack because of a file", () => {
  it("says Slack refused one of its files, with Try again", async () => {
    showing([{ ...own("The contract", true), slackNotSentReason: "file-refused" }]);
    render(<App />);
    const list = await screen.findByRole("region", { name: "Messages in #general" });
    const row = within(list).getAllByRole("listitem")[0]!;
    expect(row.textContent).toContain("Not sent to Slack. Slack refused one of its files.");
    expect(within(row).getByRole("button", { name: "Try again" })).toBeTruthy();
  });
});
