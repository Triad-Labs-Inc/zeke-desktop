import { mobileLinkScheme, type MobileBuild } from "@zeke/shared/desktopSignIn";
import { desktopSlackLinkPath } from "@zeke/shared/desktopSlackLinks";
import { slackLinkAttentionLines, slackUnlinkReasonLines } from "@zeke/shared/slackChannelLimits";
import type { SlackReadMarkState } from "@zeke/shared/slackReadMarks";
import { canManageSlack, canSeeSlackPeople } from "@zeke/shared/workspacePermissions";
import type {
  ChannelSlackLink,
  SlackChannel,
  SlackConnection,
  SlackDmSyncInfo,
  SlackHistory,
  SlackSharedInvite,
  WorkspaceRole,
} from "./wire.ts";

/**
 * Zeke Sync's words and rules for the Slack screen and a channel's details,
 * as pure functions of the server's answers and the person's role. The
 * words follow the desktop app's Settings › Slack so the two read alike.
 */

/** Where Slack's page sends the browser back to, for `build`: `<scheme>://slack`. */
export const slackRedirectUrl = (build: MobileBuild) =>
  `${mobileLinkScheme[build]}:/${desktopSlackLinkPath}`;

/**
 * How long a started connection waits for its code: the server's code works
 * once, for ten minutes. A code that comes back later belongs to an attempt
 * the person gave up on.
 */
export const slackAttemptLifetimeMs = 10 * 60 * 1000;

/** One connection this run started; held in memory only, never its code. */
export interface SlackAttempt {
  readonly attemptId: string;
  readonly accountId: string;
  readonly workspaceId: string;
  readonly startedAt: number;
  /** Whether it asked Slack for the person's DM scopes. */
  readonly dms: boolean;
}

export type SlackCallbackCheck =
  | { readonly ok: true; readonly attempt: SlackAttempt }
  | { readonly ok: false; readonly reason: "unknown" | "expired" | "other-place" };

/**
 * Whether a finish code may be sent now: it must name an attempt this run
 * started, still within its lifetime, and the account and workspace on
 * screen must be the ones that started it, so a code never finishes with
 * another account's session or lands on another workspace's screen.
 */
export const checkSlackCallback = (input: {
  readonly attempt: SlackAttempt | undefined;
  readonly binding: { readonly accountId: string; readonly workspaceId: string } | null;
  readonly now: number;
}): SlackCallbackCheck => {
  const { attempt, binding, now } = input;
  if (attempt === undefined) {
    return { ok: false, reason: "unknown" };
  }
  if (now < attempt.startedAt || now - attempt.startedAt > slackAttemptLifetimeMs) {
    return { ok: false, reason: "expired" };
  }
  if (
    binding === null ||
    binding.accountId !== attempt.accountId ||
    binding.workspaceId !== attempt.workspaceId
  ) {
    return { ok: false, reason: "other-place" };
  }
  return { ok: true, attempt };
};

export const slackCallbackSentences: Record<
  Extract<SlackCallbackCheck, { ok: false }>["reason"],
  string
> = {
  unknown: "That Slack link isn't for a connection started here. Connect again.",
  expired: "That Slack connection took too long. Connect again.",
  "other-place":
    "That Slack connection was started in another workspace or account. Switch back to it and connect again.",
};

/** What the person may see and do on the Slack screen. */
export interface SlackAbilities {
  /** The workspace is connected to Slack on a server that has the Slack app. */
  readonly connected: boolean;
  /** Connect or disconnect their own Slack account: anyone, guests included, once connected. */
  readonly connectOwn: boolean;
  /** See the Slack channels and their links: everyone but guests. */
  readonly seeChannels: boolean;
  /** Link, unlink and read from Slack again: owners and admins. */
  readonly manage: boolean;
}

export const slackAbilitiesOf = (
  role: WorkspaceRole | null,
  connection: SlackConnection | null,
): SlackAbilities => {
  const connected =
    connection !== null &&
    connection.available &&
    connection.workspace !== null &&
    connection.workspace.status === "connected";
  return {
    connected,
    connectOwn: connected && role !== null,
    seeChannels: connected && role !== null && canSeeSlackPeople(role),
    manage: connected && role !== null && canManageSlack(role),
  };
};

/** The workspace's status in a line. */
export const workspaceStatusLine = (connection: SlackConnection): string => {
  if (!connection.available) {
    return "Slack is not set up on this server.";
  }
  const workspace = connection.workspace;
  if (workspace === null) {
    return "Not connected. An owner or admin connects Slack from Zeke on a computer.";
  }
  if (workspace.status === "disconnected") {
    return workspace.disconnectedBy === "slack"
      ? `Zeke Sync was removed from ${workspace.teamName} in Slack. An owner or admin can connect it again from Zeke on a computer.`
      : `Disconnected from ${workspace.teamName}. An owner or admin can connect it again from Zeke on a computer.`;
  }
  return workspace.connectedByName === null
    ? `Connected to ${workspace.teamName}.`
    : `Connected to ${workspace.teamName} by ${workspace.connectedByName}.`;
};

/** Where Zeke Sync's bot stands, or `null` when this server says nothing of it. */
export const botStatusLine = (connection: SlackConnection): string | null => {
  const bot = connection.workspace?.bot;
  if (bot === undefined || connection.workspace?.status !== "connected") {
    return null;
  }
  switch (bot.state) {
    case "ready":
      return bot.approvedByName === undefined
        ? "Zeke Sync is approved: it posts for people who haven't connected their Slack."
        : `Zeke Sync is approved by ${bot.approvedByName}: it posts for people who haven't connected their Slack.`;
    case "revoked":
      return "Zeke Sync's approval ended in Slack. An owner or admin can approve it again from Zeke on a computer.";
    default:
      return "Zeke Sync isn't approved yet, so people post to Slack only with their own account.";
  }
};

/** Whether Zeke Sync's bot is approved and ready (`SLACK_BOT=on` only). */
export const slackBotReady = (connection: SlackConnection | null) =>
  connection?.workspace?.bot?.state === "ready";

/** What the person's own account row says. */
export const ownAccountLine = (connection: SlackConnection): string => {
  const account = connection.account;
  if (account === null) {
    return slackBotReady(connection)
      ? "Not connected. In linked channels you post as Zeke Sync under your name; connect to post as yourself."
      : "Not connected. You can read linked channels; connect to write in them.";
  }
  if (account.status === "connected") {
    return "Connected. What you write in a linked channel is posted to Slack as you.";
  }
  return account.revokedReason === "unreadable"
    ? "Zeke can no longer read this connection. Connect again."
    : "Slack disconnected your account. Zeke no longer posts to Slack as you.";
};

/** Whether read marks are on for a connected account, and why not. */
export const readMarkLines: Readonly<Record<SlackReadMarkState, string>> = {
  on: "Read marks sync to Slack: a channel you read here is marked read there.",
  "server-off": "Read marks are off: this server does not ask Slack for them.",
  "not-granted":
    "Read marks are off: you did not allow them when you connected. Disconnect and connect again to allow them.",
  refused:
    "Read marks are off: Slack refused them for your account. Disconnect and connect again to try again.",
};

/** "1 conversation", "3 conversations". */
export const conversationCountWords = (count: number) =>
  count === 1 ? "1 conversation" : `${String(count)} conversations`;

/** Where the person's own DM sync stands, in one precedence order (`slack-dms.tsx` on desktop). */
export type DmSyncMode =
  | { readonly kind: "hidden" }
  | { readonly kind: "admin-disabled" }
  | { readonly kind: "revoked-account" }
  | { readonly kind: "revoked-permission" }
  | { readonly kind: "account-not-connected" }
  | { readonly kind: "removing"; readonly removingConversations: number }
  | {
      readonly kind: "backfilling";
      readonly dmSync: SlackDmSyncInfo;
      readonly percent: number | null;
    }
  | { readonly kind: "active"; readonly totalConversations: number }
  | { readonly kind: "permission-prompt" }
  | { readonly kind: "off" };

export const dmSyncModeOf = (
  connection: SlackConnection | null,
  needsPermission: boolean,
): DmSyncMode => {
  const workspace = connection?.workspace ?? null;
  const dmSync = connection?.dmSync ?? null;
  const policy = workspace?.dmSync;
  if (connection === null || workspace === null || workspace.status !== "connected") {
    return { kind: "hidden" };
  }
  if (policy === undefined && dmSync === null) {
    // A server before DM sync.
    return { kind: "hidden" };
  }
  if (policy?.allowed === false) {
    return { kind: "admin-disabled" };
  }
  const accountStatus = connection.account?.status ?? null;
  const state = dmSync?.state ?? "off";
  if (
    state === "revoked"
      ? dmSync?.revokedReason === "account"
      : accountStatus === "revoked" && dmSync !== null && dmSync.totalConversations > 0
  ) {
    return { kind: "revoked-account" };
  }
  if (accountStatus === "connected" && state === "revoked") {
    return { kind: "revoked-permission" };
  }
  if (accountStatus !== "connected") {
    return { kind: "account-not-connected" };
  }
  if (state === "removing") {
    return { kind: "removing", removingConversations: dmSync?.removingConversations ?? 0 };
  }
  if (state === "active" && dmSync !== null) {
    const backfilling =
      dmSync.discovering ||
      (dmSync.totalConversations > 0 && dmSync.syncedConversations < dmSync.totalConversations);
    if (backfilling) {
      const percent =
        dmSync.totalConversations > 0
          ? Math.min(
              100,
              Math.round((dmSync.syncedConversations / dmSync.totalConversations) * 100),
            )
          : null;
      return { kind: "backfilling", dmSync, percent };
    }
    return { kind: "active", totalConversations: dmSync.totalConversations };
  }
  if (needsPermission && dmSync?.hasScopes !== true) {
    return { kind: "permission-prompt" };
  }
  return { kind: "off" };
};

/** The line under "Your direct messages", for `mode`. */
export const dmSyncLine = (mode: DmSyncMode, workspaceName: string): string => {
  switch (mode.kind) {
    case "hidden":
      return "";
    case "admin-disabled":
      return `Turned off for ${workspaceName} by an admin.`;
    case "revoked-account":
      return "Slack disconnected your account. Nothing new comes in until you connect again. What is here stays.";
    case "revoked-permission":
      return "Slack took back the permission. Your channels still sync. Reconnect to bring direct messages again.";
    case "account-not-connected":
      return "Connect your Slack account first.";
    case "removing":
      return mode.removingConversations > 0
        ? `Removing your copies from Zeke (${conversationCountWords(mode.removingConversations)} left)…`
        : "Removing your copies from Zeke…";
    case "backfilling":
      return mode.dmSync.totalConversations > 0
        ? `Bringing them in · ${String(mode.dmSync.syncedConversations)} of ${String(mode.dmSync.totalConversations)} conversations. New messages already arrive.`
        : "Bringing them in… New messages already arrive.";
    case "active":
      return mode.totalConversations > 0
        ? `On. ${conversationCountWords(mode.totalConversations)} from Slack, only visible to the people in them.`
        : "On. Direct messages from Slack come in here, only visible to the people in them.";
    case "permission-prompt":
      return "Zeke needs one more permission from Slack to read your direct messages.";
    default:
      return "Bring your Slack direct messages into Zeke. Only the people in each conversation can see them.";
  }
};

/** Whether the DM switch shows on (`active` or bringing them in). */
export const dmSyncIsOn = (mode: DmSyncMode) =>
  mode.kind === "active" || mode.kind === "backfilling";

/** The confirmation before DM sync starts: for the person alone, never anyone else. */
export const startDmSyncConfirmation = (workspaceName: string) => ({
  title: "Bring your direct messages into Zeke?",
  message: [
    "From your own Slack account, for you alone.",
    "Your one-to-one and group messages from the last 180 days, then new ones as they come.",
    "Each one shows only to the people in it.",
    `${workspaceName}'s admins can't read them, and can't turn this on for anyone.`,
    "You can stop at any time.",
  ].join("\n\n"),
  action: "Bring them in",
});

export const stopDmSyncConfirmation = {
  title: "Stop bringing your direct messages?",
  message:
    "New Slack messages stop coming in. What you write in these conversations stays in Zeke.",
  keep: "Stop",
  remove: "Stop and remove copies",
};

/** "Copying history · 62%", "History paused · 62%", "History copied", or why it stopped. */
export const historyTitle = (history: SlackHistory): string => {
  switch (history.state) {
    case "done":
      return "History copied";
    case "failed":
      return "History stopped copying";
    default:
      return history.waiting === undefined || history.waiting === "starting"
        ? `Copying history · ${String(history.percent)}%`
        : `History paused · ${String(history.percent)}%`;
  }
};

const waitingLines: Readonly<Record<NonNullable<SlackHistory["waiting"]>, string>> = {
  "rate-limited": "Paused, waiting for Slack. It continues by itself.",
  "no-reader":
    "Paused: nobody connected can read this channel in Slack. It continues once someone can.",
  archived: "Paused: the channel is archived in Slack. It continues if it is unarchived.",
  starting:
    "Starting: waiting to read the channel's newest message in Slack. It continues by itself.",
};

/** The line under the history title: why it waits or stopped, or `null` when there is nothing to add. */
export const historyDetail = (history: SlackHistory): string | null => {
  if (history.state === "failed") {
    switch (history.failure) {
      case "now-private":
        return "This channel became private in Slack.";
      case "unlinked":
        return "The channel was unlinked. Link it again to go on.";
      case "slack-channel-closed":
        return "The channel was deleted in Slack.";
      case "no-room":
        return "This channel has been linked and unlinked too many times. Link the Slack channel to a new channel to copy its history.";
      case "bad-data":
        return "Slack sent something Zeke could not store. Link the Slack channel to a new channel to copy its history.";
      default:
        return "Link the Slack channel to a new channel to copy its history.";
    }
  }
  if (history.state === "copying" && history.waiting !== undefined) {
    return waitingLines[history.waiting];
  }
  return null;
};

/** The Slack Connect invite's line, or `null` once accepted or when there is none. */
export const sharedInviteLine = (invite: SlackSharedInvite | null | undefined): string | null => {
  if (invite === null || invite === undefined || invite.status === "accepted") {
    return null;
  }
  return invite.status === "pending"
    ? `Waiting for ${invite.recipientEmail} to accept the Slack Connect invite. Messages flow once they accept.`
    : `Invite declined: ${invite.recipientEmail} declined the Slack Connect invite.`;
};

/** A channel's sync line in its details. */
export const channelSyncLine = (slack: ChannelSlackLink): string =>
  slack.synced === false
    ? `Linked to #${slack.channelName} in Slack, but not syncing right now.`
    : `Synced with #${slack.channelName} in Slack.`;

/** Whether what someone without their own Slack writes there goes through Zeke Sync. */
export const botPostsLine = (
  slack: ChannelSlackLink,
  connection: SlackConnection | null,
): string | null => {
  if (slack.botPosts !== true || connection === null || !slackBotReady(connection)) {
    return null;
  }
  return connection.account?.status === "connected"
    ? "Zeke Sync posts here for people who haven't connected their Slack."
    : "You haven't connected your Slack: what you write here is posted by Zeke Sync under your name.";
};

/** "#general, synced with Slack, shared with another company": a channel's name for VoiceOver. */
export const channelAccessibilityName = (input: {
  readonly name: string;
  readonly visibility: "public" | "private";
  readonly slack?: ChannelSlackLink | null;
}): string => {
  const parts = [input.visibility === "private" ? `${input.name}, private` : `#${input.name}`];
  if (input.slack !== undefined && input.slack !== null) {
    parts.push(input.slack.synced === false ? "linked to Slack, not syncing" : "synced with Slack");
    if (input.slack.shared === true) {
      parts.push("shared with another company");
    }
  }
  return parts.join(", ");
};

/** A Slack channel row's status line: its link, or why Zeke unlinked it. */
export const slackChannelRowLine = (row: SlackChannel): string => {
  if (row.link !== null) {
    const target =
      row.link.channel === null
        ? "Linked to a private channel you're not in"
        : `Linked to ${row.link.channel.visibility === "private" ? "" : "#"}${row.link.channel.name}`;
    return row.link.attention === null
      ? target
      : `${target} · ${slackLinkAttentionLines[row.link.attention]}`;
  }
  if (row.unlinkedReason !== null) {
    return slackUnlinkReasonLines[row.unlinkedReason];
  }
  return row.isArchived ? "Archived in Slack" : "Not linked";
};

/** "#general", "🔒︎ plans", with "EXT" for a shared one, for VoiceOver too. */
export const slackChannelRowName = (row: SlackChannel) =>
  row.isPrivate ? `🔒︎ ${row.name}` : `#${row.name}`;

export const slackChannelRowAccessibility = (row: SlackChannel) =>
  [
    row.isPrivate ? `${row.name}, private Slack channel` : `#${row.name}, Slack channel`,
    ...(row.isShared ? ["shared with another company"] : []),
    slackChannelRowLine(row),
  ].join(", ");

/** The rows a link changed: the answer's row replaces the one with its id, or leaves when `null`. */
export const withSlackRow = (
  rows: ReadonlyArray<SlackChannel>,
  rowId: string,
  next: SlackChannel | null,
): ReadonlyArray<SlackChannel> =>
  next === null
    ? rows.filter(({ id }) => id !== rowId)
    : rows.map((row) => (row.id === rowId ? next : row));

/** The link choices whose name holds `query`, ignoring case. */
export const filterByName = <A extends { readonly name: string }>(
  items: ReadonlyArray<A>,
  query: string,
): ReadonlyArray<A> => {
  const needle = query.trim().toLowerCase();
  return needle === "" ? items : items.filter(({ name }) => name.toLowerCase().includes(needle));
};

/**
 * Quiet composer caption when a synced Slack DM keeps the viewer's replies in
 * Zeke (either because the viewer stopped syncing this DM or because an
 * all-Zeke DM is inbound-only regardless of whether the viewer can stop sync).
 */
export const dmSlackSyncCaption = (input: {
  readonly synced: boolean;
  readonly outbound: boolean;
  readonly stopped: boolean;
}): string | null => {
  if (!input.synced) {
    return null;
  }
  if (input.stopped) {
    return "You stopped Slack sync for this DM. Replies stay in Zeke.";
  }
  if (!input.outbound) {
    return "Replies stay in Zeke — Slack messages still arrive here.";
  }
  return null;
};
