// @vitest-environment jsdom
import { act, cleanup, render, screen, waitFor, within } from "@testing-library/react";
import { userEvent } from "@testing-library/user-event";
import type {
  ChannelsViewEncoded,
  MessagesViewEncoded,
  SlackViewEncoded,
  WorkspacesViewEncoded,
} from "@zeke/shared";
import {
  slackAccountNeededRefusal,
  slackMessageRefusal,
  slackModeratorDeleteRefusals,
} from "@zeke/shared/workspacePermissions";
import { afterEach, describe, expect, it, vi } from "vitest";
import { App } from "../src/renderer/App.tsx";
import { slackLockedReason } from "../src/renderer/components/slack-connect-bar.tsx";
import { deletedInSlackToo } from "../src/renderer/lib/messageDeletes.ts";
import {
  adaAccount,
  emptyChannels,
  emptyMessages,
  emptyView,
  emptyWorkspaces,
  installDialogShims,
  menuItemWords,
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

/** The workspace's Slack connection, with the person's own account `account`. */
const slack = (
  account: "connected" | "revoked" | null,
  notice: string | null = null,
): SlackViewEncoded => ({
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
          : {
              status: account,
              revokedReason: account === "revoked" ? "slack" : null,
              connectedAt: "2026-11-20T10:00:00.000Z",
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
  notice,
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
    expect(items.map(menuItemWords)).toEqual([
      `Edit message, ${slackMessageRefusal}`,
      "Copy link",
      "Copy text",
      "Save for laterS",
      "Remind me about this",
      "Pin to #generalP",
      `Delete message…, ${slackMessageRefusal}`,
    ]);
    expect(items.map((item) => item.getAttribute("aria-disabled"))).toEqual([
      "true",
      null,
      null,
      null,
      null,
      null,
      "true",
    ]);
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
    expect(list.textContent).toContain("Not deleted in Slack (sent");
    await user.click(within(list).getByRole("button", { name: "Try again" }));
    expect(zeke.messageCalls.filter((call) => call.name === "retrySlackSync")).toEqual([
      { name: "retrySlackSync", arguments: [adaAccount.id, engineId, "c-general", "m-gone"] },
    ]);
  });
});

describe("the locked box, more", () => {
  it("asks to connect again when the person's own Slack stopped working, and shows a failed connection", async () => {
    stubZeke({
      view: { ...emptyView, accounts: [adaAccount] },
      workspaces,
      channels,
      messages: messages([own("Hello", false)]),
      slack: slack("revoked", "Zeke could not start a connection to Slack. Try again."),
    });
    render(<App />);
    expect(await screen.findByText("Your Slack connection stopped working")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Connect Slack again" })).toBeTruthy();
    expect(screen.queryByRole("textbox", { name: "Message #general" })).toBeNull();
    const bar = screen
      .getByText("Your Slack connection stopped working")
      .closest<HTMLElement>("[data-slack-locked]")!;
    expect(within(bar).getByRole("status").textContent).toBe(
      "Zeke could not start a connection to Slack. Try again.",
    );
  });

  it("asks for the connection again on focus with Settings closed, and unlocks when it is connected", async () => {
    const zeke = stubZeke({
      view: { ...emptyView, accounts: [adaAccount] },
      workspaces,
      channels,
      messages: messages([]),
      slack: slack(null),
    });
    render(<App />);
    await screen.findByText(slackLockedReason);
    // The focus listener is added in an effect after the box renders, so on
    // a loaded machine the first focus can come before it: focus again until
    // the reload is asked (this test counts nothing; the next one does).
    await waitFor(() => {
      act(() => {
        window.dispatchEvent(new Event("focus"));
      });
      expect(zeke.slackCalls.map((call) => call.name)).toContain("reloadSlack");
    });
    // The person connected in the browser: the answer unlocks the box.
    act(() => zeke.pushSlack(slack("connected")));
    expect(await screen.findByRole("textbox", { name: "Message #general" })).toBeTruthy();
  });

  it("asks once per focus with two locked boxes, the channel's and a thread's", async () => {
    const parent = { ...own("Thread start", false), id: "m-parent" };
    const view = messages([parent]);
    const zeke = stubZeke({
      view: { ...emptyView, accounts: [adaAccount] },
      workspaces,
      channels,
      messages: {
        ...view,
        channel: {
          ...view.channel!,
          thread: {
            parentMessageId: parent.id,
            parent,
            replies: [],
            status: "loaded",
            hasOlder: false,
            olderStatus: "idle",
            unsent: [],
            newAfterSequence: null,
            following: false,
          },
        },
      },
      slack: slack(null),
    });
    render(<App />);
    await screen.findByRole("complementary", { name: "Thread" });
    expect(screen.getAllByText(slackLockedReason)).toHaveLength(2);
    const reloads = () => zeke.slackCalls.filter((call) => call.name === "reloadSlack").length;
    // The listener is added in an effect after the boxes render: focus until
    // it answers, then count what one more focus asks.
    await waitFor(() => {
      act(() => {
        window.dispatchEvent(new Event("focus"));
      });
      expect(reloads()).toBeGreaterThan(0);
    });
    const before = reloads();
    act(() => {
      window.dispatchEvent(new Event("focus"));
    });
    expect(reloads()).toBe(before + 1);
  });

  it("keeps what was typed when the link is turned off meanwhile, and drops Slack's cap", async () => {
    const user = userEvent.setup();
    const zeke = stubZeke({
      view: { ...emptyView, accounts: [adaAccount] },
      workspaces,
      channels,
      messages: messages([]),
      slack: slack("connected"),
    });
    render(<App />);
    const box = await screen.findByRole<HTMLTextAreaElement>("textbox", {
      name: "Message #general",
    });
    await user.click(box);
    await user.paste("a".repeat(4001));
    expect(screen.getByRole("alert").textContent).toBe("This message is 1 character too long.");
    act(() => zeke.pushChannels(notSyncedChannels));
    const still = screen.getByRole<HTMLTextAreaElement>("textbox", { name: "Message #general" });
    expect(still.value).toBe("a".repeat(4001));
    expect(screen.queryByRole("alert")).toBeNull();
  });
});

describe("the More menu in a locked channel", () => {
  it("shows Edit and Delete off, each described by the locked box's reason, in the list and the thread", async () => {
    const user = userEvent.setup();
    const parent = { ...own("Thread start", false), id: "m-parent" };
    const view = messages([parent]);
    stubZeke({
      view: { ...emptyView, accounts: [adaAccount] },
      workspaces,
      channels,
      messages: {
        ...view,
        channel: {
          ...view.channel!,
          thread: {
            parentMessageId: parent.id,
            parent,
            replies: [],
            status: "loaded",
            hasOlder: false,
            olderStatus: "idle",
            unsent: [],
            newAfterSequence: null,
            following: false,
          },
        },
      },
      slack: slack(null),
    });
    render(<App />);
    const list = await screen.findByRole("region", { name: "Messages in #general" });
    const panel = await screen.findByRole("complementary", { name: "Thread" });
    for (const place of [list, panel]) {
      const row = within(place)
        .getAllByRole("listitem")
        .find((item) => item.textContent?.includes("Thread start"))!;
      await user.hover(row);
      const bar = within(row).getByRole("toolbar", { name: "Message actions" });
      await user.click(within(bar).getByRole("button", { name: "More" }));
      const menu = await screen.findByRole("menu");
      expect(within(menu).getAllByRole("menuitem").map(menuItemWords)).toEqual([
        `Edit message, ${slackLockedReason}`,
        "Copy link",
        "Copy text",
        "Save for laterS",
        "Remind me about this",
        "Pin to #generalP",
        `Delete message…, ${slackLockedReason}`,
      ]);
      for (const name of ["Edit message", "Delete message…"]) {
        const item = within(menu).getByRole("menuitem", { name, description: slackLockedReason });
        expect(item.getAttribute("aria-disabled")).toBe("true");
        expect(item.getAttribute("aria-keyshortcuts")).toBeNull();
      }
      await user.keyboard("{Escape}");
      await waitFor(() => expect(screen.queryByRole("menu")).toBeNull());
    }
  });
});

describe("Slack's limit in the box", () => {
  it("counts the text as Slack will hold it: an emoji as two, an ampersand as five", async () => {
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
    await user.paste(`${"😀".repeat(2000)}a`);
    expect(screen.getByRole("alert").textContent).toBe("This message is 1 character too long.");
    await user.clear(box);
    await user.paste("&".repeat(801));
    expect(screen.getByRole("alert").textContent).toBe("This message is 5 characters too long.");
  });

  it("caps an edit too", async () => {
    const user = userEvent.setup();
    stubZeke({
      view: { ...emptyView, accounts: [adaAccount] },
      workspaces,
      channels,
      messages: messages([own("Short", false)]),
      slack: slack("connected"),
    });
    render(<App />);
    const list = await screen.findByRole("region", { name: "Messages in #general" });
    const row = within(list).getAllByRole("listitem")[0]!;
    await user.hover(row);
    await user.keyboard("e");
    const edit = await within(row).findByRole("textbox", { name: "Edit message" });
    await user.clear(edit);
    await user.paste("<".repeat(1001));
    expect(within(row).getByRole("alert").textContent).toBe(
      "This message is 4 characters too long.",
    );
  });
});

/** The messages view of #general with `shown` and the channel fields `extra`. */
const withSlack = (
  shown: ChannelMessages["messages"],
  extra: Partial<ChannelMessages> = {},
): MessagesViewEncoded => {
  const view = messages(shown);
  return { ...view, channel: { ...view.channel!, ...extra } };
};

/** The workspaces with Ada an admin of the Analytical Engine. */
const adminWorkspaces: WorkspacesViewEncoded = {
  ...workspaces,
  accounts: [
    {
      accountId: adaAccount.id,
      status: "loaded",
      workspaces: [{ id: engineId, name: "Analytical Engine", role: "admin" }],
    },
  ],
};

/** Grace's message, kept after Ada's delete was refused with `refusal`. */
const shownWithRefusal = (refusal: string) => {
  cleanup();
  stubZeke({
    view: { ...emptyView, accounts: [adaAccount] },
    workspaces: adminWorkspaces,
    channels,
    messages: withSlack([others("m-zeke", "Still here", false)], {
      moderates: true,
      slackModerated: true,
      deletes: [{ messageId: "m-zeke", status: "failed", problem: "not-allowed", refusal }],
    }),
    slack: slack("connected"),
  });
  render(<App />);
  return screen.findByRole("region", { name: "Messages in #general" });
};

/** Ada's message `id` that did not reach Slack, for `reason`. */
const reasoned = (id: string, text: string, reason: string) => ({
  ...own(text, true),
  id,
  slackNotSentReason: reason,
});

/** Grace's message `id`, from Slack or not. */
const others = (id: string, text: string, fromSlack: boolean) => ({
  ...own(text, false),
  id,
  author: { userId: "u-grace", name: "Grace Hopper" },
  isOwn: false,
  canEdit: false,
  ...(fromSlack ? { fromSlack: true as const } : {}),
});

describe("what did not reach Slack, more", () => {
  it("says why, offers Try again only where it helps, shows it pending, then Sent to Slack", async () => {
    const user = userEvent.setup();
    const both = [
      reasoned("m-1", "Busy one", "unavailable"),
      reasoned("m-2", "Long one", "too-long"),
    ];
    const zeke = stubZeke({
      view: { ...emptyView, accounts: [adaAccount] },
      workspaces,
      channels,
      messages: withSlack(both),
      // The main process answers the press with the view that holds it out.
      answerMessages: { retrySlackSync: withSlack(both, { slackRetrying: ["m-1"] }) },
      slack: slack("connected"),
    });
    render(<App />);
    const list = await screen.findByRole("region", { name: "Messages in #general" });
    const busy = within(list)
      .getAllByRole("listitem")
      .find((item) => item.textContent?.includes("Busy one"))!;
    const long = within(list)
      .getAllByRole("listitem")
      .find((item) => item.textContent?.includes("Long one"))!;
    expect(busy.textContent).toContain("Not sent to Slack. Slack is busy, try again later.");
    expect(long.textContent).toContain("Not sent to Slack. It's too long for Slack.");
    expect(within(long).queryByRole("button", { name: "Try again" })).toBeNull();
    // Drawn as the channel opens, they are no live regions: nothing is read out.
    expect(within(busy).queryByRole("status")).toBeNull();
    expect(within(long).queryByRole("status")).toBeNull();
    const tryAgain = within(busy).getByRole("button", { name: "Try again" });
    await user.click(tryAgain);
    await user.click(within(busy).getByRole("button", { name: /Try/ }));
    // The main process is asked once; the press is out, and the button waits.
    const pending = within(busy).getByRole("button", { name: "Trying again…" });
    expect(
      pending.getAttribute("aria-disabled") ?? pending.getAttribute("disabled"),
    ).not.toBeNull();
    expect(zeke.messageCalls.filter((call) => call.name === "retrySlackSync").length).toBe(1);
    // The press left the focus on the button, which stays focusable while it waits.
    expect(document.activeElement).toBe(pending);
    act(() =>
      zeke.pushMessages(
        withSlack(
          [{ ...own("Busy one", false), change: 2 }, reasoned("m-2", "Long one", "too-long")],
          {
            slackSent: ["m-1"],
          },
        ),
      ),
    );
    const sent = within(busy).getByRole("status");
    expect(sent.textContent).toBe("Sent to Slack.");
    expect(document.activeElement).toBe(sent);
  });

  it("offers Try again in the thread panel too", async () => {
    const user = userEvent.setup();
    const parent = { ...own("Thread start", false), id: "m-parent" };
    const reply = {
      ...own("A reply", true),
      id: "m-reply",
      sequence: 2,
      reply: {
        parentMessageId: "m-parent",
        parentSequence: 1,
        parentExcerpt: "Thread start",
        parentExcerptCut: false,
        alsoInChannel: false,
      },
      slackNotSentReason: "not-in-channel",
    };
    const zeke = stubZeke({
      view: { ...emptyView, accounts: [adaAccount] },
      workspaces,
      channels,
      messages: withSlack([parent], {
        thread: {
          parentMessageId: parent.id,
          parent,
          replies: [reply],
          status: "loaded",
          hasOlder: false,
          olderStatus: "idle",
          unsent: [],
          newAfterSequence: null,
          following: false,
        },
      }),
      slack: slack("connected"),
    });
    render(<App />);
    const panel = await screen.findByRole("complementary", { name: "Thread" });
    expect(panel.textContent).toContain("You're not in this channel in Slack.");
    await user.click(within(panel).getByRole("button", { name: "Try again" }));
    expect(zeke.messageCalls.filter((call) => call.name === "retrySlackSync")).toEqual([
      { name: "retrySlackSync", arguments: [adaAccount.id, engineId, "c-general", "m-reply"] },
    ]);
  });

  it("says Connect your Slack in the failed line of an edit, a delete and a reaction refused for the account", async () => {
    stubZeke({
      view: { ...emptyView, accounts: [adaAccount] },
      workspaces,
      channels,
      messages: withSlack([own("Changed", false)], {
        edits: [
          { messageId: "m-1", text: "Changed again", status: "failed", problem: "slack-account" },
        ],
        reactionFailures: [{ messageId: "m-1", emoji: "👍", on: true, problem: "slack-account" }],
      }),
      slack: slack("connected"),
    });
    render(<App />);
    const list = await screen.findByRole("region", { name: "Messages in #general" });
    expect(list.textContent).toContain(`Not saved. ${slackAccountNeededRefusal}.`);
    expect(list.textContent).toContain(`Reaction not added. ${slackAccountNeededRefusal}.`);
    cleanup();
    stubZeke({
      view: { ...emptyView, accounts: [adaAccount] },
      workspaces,
      channels,
      messages: withSlack([own("Gone soon", false)], {
        deletes: [{ messageId: "m-1", status: "failed", problem: "slack-account" }],
      }),
      slack: slack("connected"),
    });
    render(<App />);
    const again = await screen.findByRole("region", { name: "Messages in #general" });
    expect(again.textContent).toContain(`Not deleted. ${slackAccountNeededRefusal}.`);
  });

  it("offers a moderator Delete of anyone's message, from Zeke or from Slack, saying it goes in Slack too", async () => {
    const user = userEvent.setup();
    stubZeke({
      view: { ...emptyView, accounts: [adaAccount] },
      workspaces: adminWorkspaces,
      channels,
      messages: withSlack(
        [others("m-zeke", "From Zeke", false), others("m-slack", "From Slack", true)],
        { moderates: true, slackModerated: true },
      ),
      slack: slack("connected"),
    });
    render(<App />);
    const list = await screen.findByRole("region", { name: "Messages in #general" });
    const openMenu = async (text: string) => {
      const row = within(list)
        .getAllByRole("listitem")
        .find((item) => item.textContent?.includes(text))!;
      await user.hover(row);
      const bar = within(row).getByRole("toolbar", { name: "Message actions" });
      await user.click(within(bar).getByRole("button", { name: "More" }));
      return screen.findByRole("menu");
    };
    for (const text of ["From Zeke", "From Slack"]) {
      const menu = await openMenu(text);
      expect(within(menu).getAllByRole("menuitem").map(menuItemWords)).toEqual([
        "Copy link",
        "Copy text",
        "Save for laterS",
        "Remind me about this",
        "Pin to #generalP",
        "Mark unreadU",
        "Delete message…\u2066Backspace\u2069",
      ]);
      await user.keyboard("{Escape}");
    }
    const menu = await openMenu("From Slack");
    await user.click(within(menu).getByRole("menuitem", { name: /Delete message…/ }));
    const dialog = await screen.findByRole("alertdialog");
    expect(dialog.textContent).toContain(deletedInSlackToo);
  });

  it("offers a member no Delete of someone else's message in a synced channel", async () => {
    const user = userEvent.setup();
    stubZeke({
      view: { ...emptyView, accounts: [adaAccount] },
      workspaces,
      channels,
      messages: withSlack([others("m-zeke", "From Zeke", false)]),
      slack: slack("connected"),
    });
    render(<App />);
    const list = await screen.findByRole("region", { name: "Messages in #general" });
    const row = within(list)
      .getAllByRole("listitem")
      .find((item) => item.textContent?.includes("From Zeke"))!;
    await user.hover(row);
    const bar = within(row).getByRole("toolbar", { name: "Message actions" });
    await user.click(within(bar).getByRole("button", { name: "More" }));
    const menu = await screen.findByRole("menu");
    expect(within(menu).getAllByRole("menuitem").map(menuItemWords)).toEqual([
      "Copy link",
      "Copy text",
      "Save for laterS",
      "Remind me about this",
      "Pin to #generalP",
      "Mark unreadU",
    ]);
  });

  it("shows a moderator's delete Slack refused as the server said, with Dismiss alone; one Slack may yet take keeps Try again", async () => {
    for (const refusal of [
      slackModeratorDeleteRefusals.refused,
      slackModeratorDeleteRefusals.noAccount,
    ]) {
      const list = await shownWithRefusal(refusal);
      expect(list.textContent).toContain("Still here");
      expect(list.textContent).toContain(`Not deleted. ${refusal}`);
      expect(within(list).getByRole("button", { name: "Dismiss" })).toBeTruthy();
      expect(within(list).queryByRole("button", { name: "Try again" })).toBeNull();
    }
    for (const refusal of [
      slackModeratorDeleteRefusals.unreachable,
      slackModeratorDeleteRefusals.onItsWay,
    ]) {
      const list = await shownWithRefusal(refusal);
      expect(list.textContent).toContain(`Not deleted. ${refusal}`);
      expect(within(list).getByRole("button", { name: "Try again" })).toBeTruthy();
      expect(within(list).getByRole("button", { name: "Cancel" })).toBeTruthy();
    }
  });
});
