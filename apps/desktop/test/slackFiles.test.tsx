// @vitest-environment jsdom
import { cleanup, render, screen, within } from "@testing-library/react";
import { userEvent } from "@testing-library/user-event";
import type { ChannelsViewEncoded, MessagesViewEncoded, WorkspacesViewEncoded } from "@zeke/shared";
import { afterEach, describe, expect, it, vi } from "vitest";
import { App } from "../src/renderer/App.tsx";
import { act } from "react";
import {
  adaAccount,
  emptyChannels,
  emptyMessages,
  emptyView,
  emptyWorkspaces,
  installDialogShims,
  noMessageFilesView,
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
  position: 1,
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

type SlackFileEncoded = NonNullable<ChannelMessages["messages"][number]["slackFiles"]>[number];

const fromSlack = (
  slackFiles: ReadonlyArray<
    Omit<SlackFileEncoded, "downloadable"> & { readonly downloadable?: boolean }
  >,
  text = "",
): ChannelMessages["messages"][number] => ({
  ...own(text, false),
  id: "m-2",
  sequence: 2,
  author: { userId: "u-grace", name: "Grace Hopper" },
  isOwn: false,
  canEdit: false,
  fromSlack: true,
  slackFiles: slackFiles.map((file) => ({ downloadable: false, ...file })),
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
    const cards = within(list).getByRole("list", { name: "Files from Slack" });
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

  it("opens a file in Slack from the keyboard", async () => {
    const user = userEvent.setup();
    const zeke = showing([
      fromSlack([
        {
          position: 1,
          name: "deck.pdf",
          size: 2048,
          state: "in-slack",
          link: "https://acme.slack.com/files/U1/F1/x",
        },
      ]),
    ]);
    render(<App />);
    const list = await screen.findByRole("region", { name: "Messages in #general" });
    const button = within(list).getByRole("button", { name: "Open deck.pdf in Slack" });
    button.focus();
    await user.keyboard("{Enter}");
    await user.keyboard(" ");
    expect(zeke.messageCalls.filter((call) => call.name === "openSlackFile")).toEqual([
      { name: "openSlackFile", arguments: [adaAccount.id, engineId, "c-general", "m-2", 1] },
      { name: "openSlackFile", arguments: [adaAccount.id, engineId, "c-general", "m-2", 1] },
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
    // start with no line of text (56 less 22), the gap of 6 and the card's 56.
    expect(row.querySelector(".wrap-anywhere")).toBeNull();
    expect(row.style.containIntrinsicSize).toBe(`auto ${94 - 22 + 6 + 56}px`);
  });
});

/** The Slack file at position 2 of "m-2", as the main process says its download stands. */
const slackDownload = (
  status: "downloading" | "done" | "failed" | "unreachable" | "later" | "too-fast" | "gone",
  received = 0,
  savedName?: string,
  retryAfterSeconds?: number,
) => ({
  ...noMessageFilesView,
  slackDownloads: [
    {
      accountId: adaAccount.id,
      messageId: "m-2",
      position: 2,
      status,
      received,
      size: 1000,
      ...(savedName === undefined ? {} : { savedName }),
      ...(retryAfterSeconds === undefined ? {} : { retryAfterSeconds }),
    },
  ],
});

const recording = {
  position: 2,
  name: "recording.mov",
  size: 300_000_000,
  state: "in-slack" as const,
  link: "https://acme.slack.com/files/U1/F1/x",
  downloadable: true,
};

describe("downloading a Slack file left in Slack", () => {
  it("downloads it on a press that names the message and the position only, and opens it in Slack from its own button", async () => {
    const user = userEvent.setup();
    const zeke = showing([fromSlack([recording])]);
    render(<App />);
    const list = await screen.findByRole("region", { name: "Messages in #general" });
    const card = within(within(list).getByRole("list", { name: "Files from Slack" })).getByRole(
      "listitem",
    );
    expect(card.textContent).toBe("recording.mov300 MB · In Slack");
    await user.click(within(card).getByRole("button", { name: "Download recording.mov" }));
    expect(zeke.messageFileCalls).toEqual([
      {
        name: "downloadSlackFile",
        place: {
          accountId: adaAccount.id,
          workspaceId: engineId,
          channelId: "c-general",
          messageId: "m-2",
          position: 2,
        },
      },
    ]);
    await user.click(within(card).getByRole("button", { name: "Open recording.mov in Slack" }));
    expect(zeke.messageCalls.filter((call) => call.name === "openSlackFile")).toEqual([
      { name: "openSlackFile", arguments: [adaAccount.id, engineId, "c-general", "m-2", 2] },
    ]);
    // One more press than the download's, and nothing else asked.
    expect(zeke.messageFileCalls).toHaveLength(1);
  });

  it("says how its download stands, offers Try again, Show in Finder, and nothing once unreachable or gone", async () => {
    const user = userEvent.setup();
    const zeke = showing([fromSlack([recording])]);
    render(<App />);
    const list = await screen.findByRole("region", { name: "Messages in #general" });
    const card = () =>
      within(within(list).getByRole("list", { name: "Files from Slack" })).getByRole("listitem");

    act(() => zeke.pushMessageFiles(slackDownload("downloading", 400)));
    expect(card().textContent).toContain("Downloading… 40%");
    const busy = within(card()).getByRole("button", { name: "Downloading recording.mov" });
    expect(busy.getAttribute("aria-disabled")).toBe("true");

    act(() => zeke.pushMessageFiles(slackDownload("failed")));
    expect(card().textContent).toContain("Download failed. Try again");
    await user.click(
      within(card()).getByRole("button", { name: "Try again: download recording.mov" }),
    );

    act(() => zeke.pushMessageFiles(slackDownload("later", 0, undefined, 150)));
    expect(card().textContent).toContain("Slack asked Zeke to wait. Try again in 3 minutes.");
    await user.click(
      within(card()).getByRole("button", { name: "Try again: download recording.mov" }),
    );
    act(() => zeke.pushMessageFiles(slackDownload("too-fast")));
    expect(card().textContent).toContain("You are downloading too fast. Try again in a moment.");
    await user.click(
      within(card()).getByRole("button", { name: "Try again: download recording.mov" }),
    );
    expect(zeke.messageFileCalls.map((call) => call.name)).toEqual([
      "downloadSlackFile",
      "downloadSlackFile",
      "downloadSlackFile",
    ]);

    act(() => zeke.pushMessageFiles(slackDownload("done", 1000, "recording (1).mov")));
    await user.click(
      within(card()).getByRole("button", { name: "Show in Finder: recording (1).mov" }),
    );
    expect(zeke.messageFileCalls.at(-1)).toEqual({
      name: "showDownloadedSlackFile",
      accountId: adaAccount.id,
      messageId: "m-2",
      position: 2,
    });
    expect(
      within(card()).getByRole("button", { name: "Download recording.mov again" }),
    ).toBeTruthy();

    act(() => zeke.pushMessageFiles(slackDownload("unreachable")));
    expect(card().textContent).toContain("Nobody connected to Slack can reach this file any more.");
    // Only Open in Slack is left to press.
    expect(
      within(card())
        .getAllByRole("button")
        .map((button) => button.ariaLabel),
    ).toEqual(["Open recording.mov in Slack"]);

    act(() => zeke.pushMessageFiles(slackDownload("gone")));
    expect(card().textContent).toContain("This file is no longer available.");
    expect(within(card()).queryByRole("button")).toBeNull();
  });

  it("says once in the list's polite region how a download its press started ended", async () => {
    const user = userEvent.setup();
    const zeke = showing([fromSlack([recording])]);
    render(<App />);
    const list = await screen.findByRole("region", { name: "Messages in #general" });
    await user.click(within(list).getByRole("button", { name: "Download recording.mov" }));
    act(() => zeke.pushMessageFiles(slackDownload("downloading", 10)));
    act(() => zeke.pushMessageFiles(slackDownload("done", 1000, "recording.mov")));
    const region = document.querySelector("[data-download-announcements]");
    expect(region?.textContent).toBe("recording.mov downloaded.");
    // Pushed again, it says nothing more.
    act(() => zeke.pushMessageFiles(slackDownload("done", 1000, "recording.mov")));
    expect(region?.querySelectorAll("p")).toHaveLength(1);
  });

  it("keeps a file that cannot be downloaded as it was, and the card's height either way", async () => {
    showing([fromSlack([{ ...recording, downloadable: false }])]);
    render(<App />);
    const list = await screen.findByRole("region", { name: "Messages in #general" });
    const row = within(list).getAllByRole("listitem")[0]!;
    expect(within(row).queryByRole("button", { name: "Download recording.mov" })).toBeNull();
    expect(within(row).getByRole("button", { name: "Open recording.mov in Slack" })).toBeTruthy();
    expect(row.style.containIntrinsicSize).toBe(`auto ${94 - 22 + 6 + 56}px`);
    cleanup();
    showing([fromSlack([recording])]);
    render(<App />);
    const again = await screen.findByRole("region", { name: "Messages in #general" });
    const downloadable = within(again).getAllByRole("listitem")[0]!;
    expect(downloadable.style.containIntrinsicSize).toBe(`auto ${94 - 22 + 6 + 56}px`);
    const card = downloadable.querySelector("[data-file-card]");
    expect(card?.className).toContain("h-14");
  });
});

describe("why a file from Slack stays in Slack", () => {
  it("says it after where the file is for a reason the card words, and only In Slack for any other", async () => {
    showing([
      fromSlack([
        { ...recording, position: 0, size: 1_400_000_000, reason: "too-large" },
        {
          ...recording,
          position: 1,
          name: "setup.exe",
          size: 2_000_000,
          reason: "blocked",
          downloadable: false,
        },
        {
          ...recording,
          position: 2,
          name: "map.key",
          size: 5_000_000,
          reason: "not-hosted",
          downloadable: false,
        },
        {
          ...recording,
          position: 3,
          name: "notes.txt",
          size: 1000,
          reason: "later",
          downloadable: false,
        },
        { ...recording, position: 4, name: "old.txt", size: 1000, downloadable: false },
        {
          ...recording,
          position: 5,
          name: "photo.png",
          size: 1000,
          state: "copying",
          link: null,
          downloadable: false,
        },
      ]),
    ]);
    render(<App />);
    const list = await screen.findByRole("region", { name: "Messages in #general" });
    const cards = within(list).getByRole("list", { name: "Files from Slack" });
    expect(
      within(cards)
        .getAllByRole("listitem")
        .map((item) => item.textContent),
    ).toEqual([
      "recording.mov1.4 GB · in Slack, over 1 GB",
      "setup.exe2 MB · in Slack, programs aren't copied",
      "map.key5 MB · In Slack",
      "notes.txt1 KB · In Slack",
      "old.txt1 KB · In Slack",
      "photo.png1 KB · Copying from Slack…",
    ]);
  });
});

/** A message's own file that is no picture, drawn as a card. */
const fileCard = (id: string, name: string) => ({
  id,
  name,
  size: 2048,
  kind: null,
  width: null,
  height: null,
  hasPreview: false,
});

describe("what did not reach Slack because of a file", () => {
  it("says Slack refused a file of a message of two, with no Try again, which would be refused again", async () => {
    showing([
      {
        ...own("The contract", true),
        files: [fileCard("f-1", "contract.pdf"), fileCard("f-2", "setup.exe")],
        slackNotSentReason: "file-refused",
      },
    ]);
    render(<App />);
    const list = await screen.findByRole("region", { name: "Messages in #general" });
    const row = within(list).getAllByRole("listitem")[0]!;
    expect(row.textContent).toContain("contract.pdf");
    expect(row.textContent).toContain("setup.exe");
    expect(row.textContent).toContain(
      "Not sent to Slack. Slack refused a file in this message. Delete the message and send it again without that file.",
    );
    expect(within(row).queryByRole("button", { name: "Try again" })).toBeNull();
  });

  it("offers Try again for files an earlier version did not send", async () => {
    showing([{ ...own("", true), slackNotSentReason: "files-only" }]);
    render(<App />);
    const list = await screen.findByRole("region", { name: "Messages in #general" });
    const row = within(list).getAllByRole("listitem")[0]!;
    expect(row.textContent).toContain("Not sent to Slack. Its files weren't sent to Slack.");
    expect(within(row).getByRole("button", { name: "Try again" })).toBeTruthy();
  });
});
