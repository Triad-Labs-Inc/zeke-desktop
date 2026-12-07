// @vitest-environment jsdom
import { act, cleanup, render, screen, waitFor, within } from "@testing-library/react";
import { userEvent } from "@testing-library/user-event";
import type {
  ChannelsViewEncoded,
  MessagesViewEncoded,
  SlackViewEncoded,
  WorkspaceRole,
  WorkspacesViewEncoded,
} from "@zeke/shared";
import { slackBotPostOffRefusal, slackPostedAsYouRefusal } from "@zeke/shared/workspacePermissions";
import { afterEach, describe, expect, it, vi } from "vitest";
import { App } from "../src/renderer/App.tsx";
import {
  slackBotReactionNote,
  slackLockedReason,
} from "../src/renderer/components/slack-connect-bar.tsx";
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
 * Zeke Sync, the Slack bot that posts for people with no connected Slack
 * account, in the window: the usual message box with "You post as Zeke
 * Sync…" where the server says the bot may post, reactions that say they
 * stay in Zeke, the server's own words for a refused edit or delete, the
 * `bot` reason, and Settings › Slack (the Approve card, the bot's state on
 * the Channels tab, Add Zeke Sync, the link dialog's line). First: with
 * none of the bot's keys (a server with `SLACK_BOT=off`, or one before the
 * bot), everything is as before it. Names invented.
 */

installDialogShims();

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const engineId = "00000000-0000-4000-8000-000000000001";
const generalId = "00000000-0000-4000-8000-0000000000c1";
const hint = "You post as Zeke Sync until you connect your Slack";

const workspacesAs = (role: WorkspaceRole): WorkspacesViewEncoded => ({
  ...emptyWorkspaces,
  accounts: [
    {
      accountId: adaAccount.id,
      status: "loaded",
      workspaces: [{ id: engineId, name: "Analytical Engine", role }],
    },
  ],
  selected: { accountId: adaAccount.id, workspaceId: engineId },
});

/** The list with "general" linked to Slack; `botPosts` as the server sends it, or left out. */
const channelsWith = (botPosts?: boolean): ChannelsViewEncoded => ({
  ...emptyChannels,
  workspace: {
    accountId: adaAccount.id,
    workspaceId: engineId,
    status: "loaded",
    channels: [
      {
        id: generalId,
        name: "general",
        visibility: "public",
        isGeneral: true,
        isInChannel: true,
        isCreator: false,
        memberCount: 3,
        conversation: null,
        slack: {
          channelName: "general",
          history: null,
          synced: true,
          ...(botPosts === undefined ? {} : { botPosts }),
        },
      },
    ],
    selectedChannelId: generalId,
    viewedChannel: null,
    people: null,
    browse: null,
    candidates: null,
  },
});

type ChannelMessages = NonNullable<MessagesViewEncoded["channel"]>;
type MessageEncoded = ChannelMessages["messages"][number];

const message = (
  id: string,
  text: string,
  extra: Partial<MessageEncoded> = {},
): MessageEncoded => ({
  id,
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
  ...extra,
});

const withReaction = message("m-1", "Hello", {
  reactions: [
    {
      emoji: "👍",
      count: 1,
      reacted: false,
      people: [{ userId: "u-grace", name: "Grace Hopper" }],
    },
  ],
});

const messagesOf = (
  shown: ReadonlyArray<MessageEncoded>,
  extra: Partial<ChannelMessages> = {},
): MessagesViewEncoded => ({
  ...emptyMessages,
  channel: {
    accountId: adaAccount.id,
    workspaceId: engineId,
    channelId: generalId,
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
    ...extra,
  },
});

type SlackWorkspace = NonNullable<SlackViewEncoded["workspace"]>;
type Connection = NonNullable<SlackWorkspace["connection"]>;
type ConnectedWorkspace = NonNullable<Connection["workspace"]>;

/**
 * The workspace's Slack connection: the person's own account `account`,
 * and the bot's keys as a server with `SLACK_BOT=on` sends them (`bot`,
 * `canApproveBot`), or none.
 */
const slackView = (
  options: {
    readonly account?: "connected" | "revoked" | null;
    readonly bot?: ConnectedWorkspace["bot"];
    readonly canApproveBot?: boolean;
    readonly channels?: SlackWorkspace["channels"];
    readonly connecting?: SlackWorkspace["connecting"];
    /** Whether one's own account invites the bot (`invitesBot`). */
    readonly invitesBot?: boolean;
  } = {},
): SlackViewEncoded => {
  const account = options.account ?? null;
  return {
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
          ...(options.bot === undefined ? {} : { bot: options.bot }),
          ...(options.canApproveBot === true ? { canApproveBot: true as const } : {}),
        },
        account:
          account === null
            ? null
            : {
                status: account,
                revokedReason: account === "revoked" ? "slack" : null,
                connectedAt: "2026-11-20T10:00:00.000Z",
                ...(options.invitesBot === true ? { invitesBot: true as const } : {}),
              },
        people: { readAt: "2026-11-20T10:05:00.000Z", count: 2, ownPersonFound: true },
        channels: { count: 2 },
      },
      connecting: options.connecting ?? "idle",
      canRetryFinish: false,
      connectingPurpose: "workspace",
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
      channels: options.channels ?? null,
    },
    notice: null,
  };
};

const ready = { state: "ready" as const, approvedByName: "Grace" };

const renderChannel = (options: {
  readonly botPosts?: boolean;
  readonly slack: SlackViewEncoded;
  readonly messages?: MessagesViewEncoded;
}) => {
  const zeke = stubZeke({
    view: { ...emptyView, accounts: [adaAccount] },
    workspaces: workspacesAs("member"),
    channels: channelsWith(options.botPosts),
    messages: options.messages ?? messagesOf([withReaction]),
    slack: options.slack,
  });
  render(<App />);
  return zeke;
};

const mainList = () => screen.findByRole("region", { name: "Messages in #general" });

describe("with none of the bot's keys, or the bot not posting there", () => {
  it.each([
    ["no bot and no botPosts (SLACK_BOT=off, or an older server)", undefined, undefined],
    ["a ready bot but no botPosts", ready, undefined],
    ["botPosts but no bot", undefined, true],
    ["a ready bot that may not post there", ready, false],
    ["botPosts with the bot revoked", { state: "revoked" as const }, true],
    ["botPosts with the bot never approved", { state: "none" as const }, true],
  ])(
    "keeps the locked box, with no hint and nothing of Zeke Sync: %s",
    async (_, bot, botPosts) => {
      renderChannel({
        ...(botPosts === undefined ? {} : { botPosts }),
        slack: slackView(bot === undefined ? {} : { bot }),
      });
      expect(await screen.findByText(slackLockedReason)).toBeTruthy();
      expect(screen.queryByRole("textbox", { name: "Message #general" })).toBeNull();
      expect(screen.queryByText(hint)).toBeNull();
      expect(document.body.textContent).not.toContain("Zeke Sync");
      expect(document.querySelector("[data-reaction-note]")).toBeNull();
      // Reacting stays off, as before.
      expect(document.querySelector("[data-reacting-blocked]")).not.toBeNull();
    },
  );

  it("keeps the usual box with no hint for someone whose own Slack is connected, bot or not", async () => {
    renderChannel({ botPosts: true, slack: slackView({ account: "connected", bot: ready }) });
    expect(await screen.findByRole("textbox", { name: "Message #general" })).toBeTruthy();
    expect(screen.queryByText(hint)).toBeNull();
    expect(screen.queryByText(slackLockedReason)).toBeNull();
  });
});

describe("writing through Zeke Sync", () => {
  it("shows the usual box with the hint, and Connect starts the own connection", async () => {
    const user = userEvent.setup();
    const zeke = renderChannel({ botPosts: true, slack: slackView({ bot: ready }) });
    expect(await screen.findByRole("textbox", { name: "Message #general" })).toBeTruthy();
    expect(screen.queryByText(slackLockedReason)).toBeNull();
    const line = screen.getByText(hint).closest("p")!;
    expect(line.textContent).toBe(`${hint}·Connect`);
    // Reacting and editing work: the server keeps the reactions in Zeke.
    expect(document.querySelector("[data-reacting-blocked]")).toBeNull();
    await user.click(within(line).getByRole("button", { name: "Connect" }));
    expect(zeke.slackCalls).toContainEqual({
      name: "connectOwnSlack",
      arguments: [adaAccount.id, engineId],
    });
    // Once their own Slack is connected, the hint goes.
    act(() => zeke.pushSlack(slackView({ account: "connected", bot: ready })));
    await waitFor(() => expect(screen.queryByText(hint)).toBeNull());
    expect(screen.getByRole("textbox", { name: "Message #general" })).toBeTruthy();
  });

  it("shows the hint under a thread's box too", async () => {
    const parent = message("m-parent", "Thread start");
    renderChannel({
      botPosts: true,
      slack: slackView({ bot: ready }),
      messages: messagesOf([parent], {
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
      }),
    });
    const panel = await screen.findByRole("complementary", { name: "Thread" });
    expect(within(panel).getByRole("textbox", { name: "Reply in thread" })).toBeTruthy();
    expect(within(panel).getByText(hint)).toBeTruthy();
  });

  it("says the reactions stay in Zeke, in the picker's footer and the tooltips", async () => {
    const user = userEvent.setup();
    // The emoji picker measures its rows; jsdom lays nothing out.
    vi.stubGlobal(
      "ResizeObserver",
      class {
        observe() {}
        unobserve() {}
        disconnect() {}
      },
    );
    renderChannel({ botPosts: true, slack: slackView({ bot: ready }) });
    const list = await mainList();
    const pills = within(list).getByRole("toolbar", { name: "Reactions" });
    await user.hover(within(pills).getByRole("button", { name: /^thumbs up/ }));
    await waitFor(() =>
      expect(screen.getByRole("tooltip").textContent).toContain(slackBotReactionNote),
    );
    await user.hover(within(pills).getByRole("button", { name: "Add reaction" }));
    await waitFor(() =>
      expect(screen.getByRole("tooltip").textContent).toBe(`Add reaction${slackBotReactionNote}`),
    );
    await user.click(within(pills).getByRole("button", { name: "Add reaction" }));
    const picker = await screen.findByRole("dialog", { name: "Add reaction" });
    expect(picker.querySelector("[data-reaction-note]")?.textContent).toBe(slackBotReactionNote);
  });

  it("says the reactions stay in Zeke on the bar's buttons", async () => {
    const user = userEvent.setup();
    renderChannel({ botPosts: true, slack: slackView({ bot: ready }) });
    const list = await mainList();
    const row = within(list)
      .getAllByRole("listitem")
      .find((item) => item.textContent?.includes("Hello"))!;
    await user.hover(row);
    const bar = await within(row).findByRole("toolbar", { name: "Message actions" });
    await user.hover(within(bar).getByRole("button", { name: "Add reaction" }));
    await waitFor(() =>
      expect(screen.getByRole("tooltip").textContent).toBe(`Add reaction. ${slackBotReactionNote}`),
    );
  });
});

describe("the server's words for a refused edit or delete", () => {
  it("shows the sentence the server sent, as plain text", async () => {
    renderChannel({
      botPosts: true,
      slack: slackView({ bot: ready }),
      messages: messagesOf([message("m-1", "Through the bot")], {
        edits: [
          {
            messageId: "m-1",
            text: "Changed",
            status: "failed",
            problem: "not-allowed",
            refusal: slackBotPostOffRefusal,
          },
        ],
      }),
    });
    const list = await mainList();
    expect(list.textContent).toContain(`Not saved. ${slackBotPostOffRefusal}`);
    cleanup();
    const markup = "<b>Not markup</b>";
    renderChannel({
      botPosts: true,
      slack: slackView({ bot: ready }),
      messages: messagesOf([message("m-1", "As myself")], {
        deletes: [
          {
            messageId: "m-1",
            status: "failed",
            problem: "slack-account",
            refusal: `${slackPostedAsYouRefusal} ${markup}`,
          },
        ],
      }),
    });
    const again = await mainList();
    expect(again.textContent).toContain(`Not deleted. ${slackPostedAsYouRefusal} ${markup}`);
    expect(again.querySelector("b")).toBeNull();
  });
});

describe("the bot reason", () => {
  it("says Zeke Sync can't post here now, with Try again", async () => {
    renderChannel({
      botPosts: true,
      slack: slackView({ bot: ready }),
      messages: messagesOf([
        message("m-1", "Waited", { slackNotSent: true, slackNotSentReason: "bot" }),
      ]),
    });
    const list = await mainList();
    expect(list.textContent).toContain(
      "Not sent to Slack. Zeke Sync can't post here now. Connect your Slack, or ask an admin to add Zeke Sync.",
    );
    expect(within(list).getByRole("button", { name: "Try again" })).toBeTruthy();
  });
});

/** Opens Settings from the account menu, then its Slack section; resolves to the page. */
async function openSlack(user: ReturnType<typeof userEvent.setup>) {
  await user.click(await screen.findByRole("button", { name: "Account menu" }));
  await user.click(await screen.findByRole("menuitem", { name: /^Settings/ }));
  const sections = await screen.findByRole("navigation", { name: "Settings sections" });
  const group = within(sections).getByRole("list", { name: "Workspace settings" });
  await user.click(within(group).getByRole("button", { name: "Slack" }));
  return screen.findByRole("main", { name: "Slack" });
}

const renderSettings = (role: WorkspaceRole, slack: SlackViewEncoded) => {
  const zeke = stubZeke({
    view: { ...emptyView, accounts: [adaAccount] },
    workspaces: workspacesAs(role),
    channels: channelsWith(),
    slack,
  });
  render(<App />);
  return zeke;
};

const approveButton = { name: "Approve Zeke Sync in Slack" };

describe("Settings › Slack's Approve card", () => {
  it("is not there without canApproveBot: SLACK_BOT=off, an older server, or a member", async () => {
    const user = userEvent.setup();
    for (const [role, slack] of [
      ["owner", slackView()],
      ["admin", slackView({ account: "connected" })],
      ["member", slackView({ bot: { state: "none" } })],
    ] as const) {
      renderSettings(role, slack);
      const page = await openSlack(user);
      expect(within(page).queryByRole("button", approveButton)).toBeNull();
      expect(page.querySelector("[data-approve-bot]")).toBeNull();
      // The own account's line is as before the bot.
      expect(page.textContent).not.toContain("post as Zeke Sync");
      cleanup();
    }
  });

  it("offers Approve, which connects the workspace again, before and after the bot is approved", async () => {
    const user = userEvent.setup();
    const zeke = renderSettings(
      "admin",
      slackView({ account: "connected", bot: { state: "none" }, canApproveBot: true }),
    );
    const page = await openSlack(user);
    const card = within(page).getByRole("region", { name: "Zeke Sync" });
    expect(card.textContent).toContain(
      "Approve Zeke Sync so people who don't use Slack can write in linked channels.",
    );
    await user.click(within(card).getByRole("button", approveButton));
    expect(zeke.slackCalls).toContainEqual({
      name: "connectSlack",
      arguments: [adaAccount.id, engineId],
    });
    // While it waits for the browser, the card says so and takes Slack's code.
    act(() =>
      zeke.pushSlack(
        slackView({
          account: "connected",
          bot: { state: "none" },
          canApproveBot: true,
          connecting: "waiting",
        }),
      ),
    );
    expect(await within(card).findByLabelText("Paste code")).toBeTruthy();
    expect(within(card).getByRole("button", approveButton).hasAttribute("disabled")).toBe(true);
    act(() => zeke.pushSlack(slackView({ account: "connected", bot: ready, canApproveBot: true })));
    await waitFor(() => expect(card.textContent).toContain("Approved by Grace."));
    // Approve again, with when that is needed.
    expect(within(card).queryByRole("button", approveButton)).toBeNull();
    expect(within(card).getByRole("button", { name: "Approve again" })).toBeTruthy();
    expect(card.textContent).toContain(
      "Only needed if Zeke Sync was approved before it asked for its current Slack permissions.",
    );
    expect(card.textContent).toContain("Approved");
  });

  it("offers Approve again once Slack ended the bot", async () => {
    const user = userEvent.setup();
    renderSettings(
      "owner",
      slackView({ account: "connected", bot: { state: "revoked" }, canApproveBot: true }),
    );
    const card = within(await openSlack(user)).getByRole("region", { name: "Zeke Sync" });
    expect(card.textContent).toContain("Zeke Sync stopped working in Slack.");
    expect(within(card).getByRole("button", approveButton)).toBeTruthy();
  });

  it("tells someone with no Slack of their own that they post as Zeke Sync once it is approved", async () => {
    const user = userEvent.setup();
    renderSettings("member", slackView({ bot: ready }));
    const page = await openSlack(user);
    expect(page.textContent).toContain(
      "Not connected. In linked channels you post as Zeke Sync under your name; connect to post as yourself.",
    );
  });
});

type SlackChannelEncoded = NonNullable<SlackWorkspace["channels"]>["channels"][number];
type LinkEncoded = NonNullable<SlackChannelEncoded["link"]>;

const linkedRow = (
  id: string,
  name: string,
  isPrivate: boolean,
  bot: Partial<Pick<LinkEncoded, "bot" | "canAddBot">>,
): SlackChannelEncoded => ({
  id,
  name,
  isPrivate,
  isShared: false,
  isArchived: false,
  memberCount: 3,
  link: {
    id: `link-${id}`,
    channel: { id: generalId, name: "general", visibility: isPrivate ? "private" : "public" },
    attention: null,
    ...bot,
  },
  unlinkedReason: null,
});

const tabOf = (
  rows: ReadonlyArray<SlackChannelEncoded>,
): NonNullable<SlackWorkspace["channels"]> => ({
  query: "",
  status: "loaded",
  channels: rows,
  hasMore: false,
  loadingMore: false,
  linking: [],
  outdated: [],
  refused: false,
  linkFailures: [],
});

const rowNamed = (table: HTMLElement, name: string) => {
  const row = within(table)
    .getAllByRole("row")
    .find((candidate) => within(candidate).queryByRole("switch", { name: `Link # ${name}` }));
  if (row === undefined) throw new Error(`No row ${name}`);
  return row;
};

const unlinkedRow: SlackChannelEncoded = {
  id: "s-design",
  name: "design",
  isPrivate: false,
  isShared: false,
  isArchived: false,
  memberCount: 3,
  link: null,
  unlinkedReason: null,
};

describe("Settings › Slack › Channels with Zeke Sync", () => {
  it("shows the bot's state per row, the step by hand, and Add Zeke Sync only where offered", async () => {
    const user = userEvent.setup();
    const rows = [
      linkedRow("s-in", "general", false, { bot: "in" }),
      linkedRow("s-adding", "launch", false, { bot: "adding" }),
      linkedRow("s-hand", "hiring", true, { bot: "add-by-hand", canAddBot: true }),
      linkedRow("s-gone", "board", false, { bot: "removed", canAddBot: true }),
      linkedRow("s-member", "leads", true, { bot: "add-by-hand" }),
    ];
    const zeke = renderSettings(
      "admin",
      slackView({ account: "connected", bot: ready, canApproveBot: true, channels: tabOf(rows) }),
    );
    const page = await openSlack(user);
    const table = await within(page).findByRole("table");
    expect(rowNamed(table, "general").textContent).toContain("Zeke Sync is in the channel.");
    expect(rowNamed(table, "launch").textContent).toContain(
      "Zeke Sync is not in the channel yet. Zeke is trying to add it.",
    );
    expect(rowNamed(table, "hiring").textContent).toContain(
      "Add @Zeke Sync to #hiring in Slack (/invite @Zeke Sync)",
    );
    expect(rowNamed(table, "board").textContent).toContain("Zeke Sync was removed in Slack.");
    // Only the rows the server offers it on (`canAddBot`).
    for (const name of ["general", "launch", "leads"]) {
      expect(
        within(rowNamed(table, name)).queryByRole("button", { name: "Add Zeke Sync" }),
      ).toBeNull();
    }
    await user.click(
      within(rowNamed(table, "board")).getByRole("button", { name: "Add Zeke Sync" }),
    );
    expect(zeke.slackCalls).toContainEqual({
      name: "addSlackBot",
      arguments: [adaAccount.id, engineId, "s-gone", "link-s-gone"],
    });
  });

  it("offers Try again for an Add Zeke Sync that could not reach the server", async () => {
    const user = userEvent.setup();
    const rows = [linkedRow("s-gone", "board", false, { bot: "removed", canAddBot: true })];
    const zeke = renderSettings(
      "owner",
      slackView({
        account: "connected",
        bot: ready,
        channels: {
          ...tabOf(rows),
          linkFailures: [
            {
              slackChannelId: "s-gone",
              channelName: "board",
              notice: "Zeke could not reach the server.",
              request: { kind: "bot", linkId: "link-s-gone" },
              canRetry: true,
            },
          ],
        },
      }),
    );
    const table = await within(await openSlack(user)).findByRole("table");
    await user.click(within(table).getByRole("button", { name: "Try again" }));
    expect(zeke.slackCalls).toContainEqual({
      name: "addSlackBot",
      arguments: [adaAccount.id, engineId, "s-gone", "link-s-gone"],
    });
  });

  it("says under the row why Add Zeke Sync was refused, with no Try again", async () => {
    const user = userEvent.setup();
    const rows = [linkedRow("s-gone", "board", false, { bot: "removed", canAddBot: true })];
    const notice =
      "Only workspace owners and admins can add Zeke Sync to a channel. Ask one of them to add it.";
    renderSettings(
      "owner",
      slackView({
        account: "connected",
        bot: ready,
        channels: {
          ...tabOf(rows),
          linkFailures: [
            {
              slackChannelId: "s-gone",
              channelName: "board",
              notice,
              request: { kind: "bot", linkId: "link-s-gone" },
              canRetry: false,
            },
          ],
        },
      }),
    );
    const table = await within(await openSlack(user)).findByRole("table");
    expect(table.textContent).toContain(notice);
    expect(within(table).queryByRole("button", { name: "Try again" })).toBeNull();
  });

  it("shows no bot state, no step and no Add Zeke Sync with none of the bot's keys", async () => {
    const user = userEvent.setup();
    const rows = [linkedRow("s-in", "general", false, {}), unlinkedRow];
    renderSettings("admin", slackView({ account: "connected", channels: tabOf(rows) }));
    const page = await openSlack(user);
    const table = await within(page).findByRole("table");
    expect(table.querySelector("[data-slack-bot]")).toBeNull();
    expect(table.textContent).not.toContain("Zeke Sync");
    expect(within(table).queryByRole("button", { name: "Add Zeke Sync" })).toBeNull();
  });

  const privateRow: SlackChannelEncoded = {
    ...unlinkedRow,
    id: "s-secret",
    name: "secret",
    isPrivate: true,
  };

  it.each([
    ["a public channel with the bot approved: it will be added", ready, unlinkedRow, false, "add"],
    [
      "a public channel with none of the bot's keys: nothing of it",
      undefined,
      unlinkedRow,
      false,
      "none",
    ],
    [
      "a public channel with the bot not approved: nothing of it",
      { state: "none" as const },
      unlinkedRow,
      false,
      "none",
    ],
    [
      "a private channel whose linker can invite it: it will be added",
      ready,
      privateRow,
      true,
      "add",
    ],
    ["a private channel whose linker cannot: the step by hand", ready, privateRow, false, "hand"],
  ] as const)("the link dialog, %s", async (_, bot, row, invitesBot, said) => {
    const user = userEvent.setup();
    stubZeke({
      view: { ...emptyView, accounts: [adaAccount] },
      workspaces: workspacesAs("admin"),
      channels: channelsWith(),
      slack: slackView({
        account: "connected",
        invitesBot,
        ...(bot === undefined ? {} : { bot }),
        channels: tabOf([row]),
      }),
      slackLinkChoices: () => Promise.resolve({ kind: "choices", channels: [] }),
    });
    render(<App />);
    const table = await within(await openSlack(user)).findByRole("table");
    await user.click(within(rowNamed(table, row.name)).getByRole("switch"));
    const text = (await screen.findByRole("dialog")).textContent ?? "";
    expect(text.includes(`Zeke will try to add Zeke Sync to #${row.name} in Slack.`)).toBe(
      said === "add",
    );
    // Never a promise: Slack can still refuse the join or the invite.
    expect(text.includes("will be added")).toBe(false);
    expect(text.includes(`Add @Zeke Sync to #${row.name} in Slack (/invite @Zeke Sync)`)).toBe(
      said === "hand",
    );
    expect(text.includes("Zeke Sync")).toBe(said !== "none");
    // The step reads as on the Channels tab, with no period of its own.
    expect(text.includes("(/invite @Zeke Sync).")).toBe(false);
  });
});
