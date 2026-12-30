import {
  docImageContentTypes,
  docImageMaxBytes,
  docImageMaxSide,
} from "@zeke/shared/docImageRules";
import {
  type DocAccessRole,
  docAccessRoles,
  type DocKind,
  isDocKind,
  isValidDocBlockId,
} from "@zeke/shared/docRules";
import {
  type DocCommentInboxReason,
  docCommentInboxReasons,
  inboxMessageItemKinds,
  inboxReactorsNamed,
} from "@zeke/shared/inboxFilters";
import { isRetentionChoice, type RetentionChoice } from "@zeke/shared/messageRetention";
import { pinnedMessagesMaxLimit } from "@zeke/shared/pinRules";
import {
  isSavedItemStatus,
  type SavedItemStatus,
  savedItemsMaxLimit,
} from "@zeke/shared/savedItemRules";
import {
  type FileKind,
  fileKinds,
  fileNameMaxLength,
  maxFilesPerMessage,
} from "@zeke/shared/messageFileRules";
import {
  type ChannelNotify,
  channelNotifyValues,
  notifyAboutValues,
} from "@zeke/shared/notifySettings";
import {
  type SearchFileType,
  type SearchTab,
  searchFileTypes,
  searchTabs,
} from "@zeke/shared/searchQuery";
import {
  type SlackFileState,
  slackFileLinkMaxLength,
  slackFileStates,
  slackFilesPerMessage,
} from "@zeke/shared/slackFiles";
import { type SlackBotChannelState, slackBotChannelStates } from "@zeke/shared/slackBot";
import {
  type SlackLinkAttention,
  slackLinkAttentions,
  type SlackUnlinkReason,
  slackUnlinkReasons,
} from "@zeke/shared/slackChannelLimits";
import {
  type SlackDmRevokedReason,
  slackDmRevokedReasons,
  type SlackDmSyncState,
  slackDmSyncStates,
} from "@zeke/shared/slackDms";
import { slackHistoryFailures, slackHistoryWaitings } from "@zeke/shared/slackHistoryFailures";
import { type SlackReadMarkState, slackReadMarkStates } from "@zeke/shared/slackReadMarks";
import {
  type SlackSharedInviteStatus,
  slackSharedInviteStatuses,
} from "@zeke/shared/slackSharedChannels";
import { unreadCountCap } from "@zeke/shared/unreadCounts";
import { isUtcInstantText } from "@zeke/shared/utcInstants";
import { uuidPattern } from "@zeke/shared/uuids";
import { type DocLinkPreview, readDocLinkPreview } from "./docMediaModel.ts";

/**
 * The server answers the app reads, as plain types with hand-written
 * checks. The server writes them from the Effect Schemas in `@zeke/shared`
 * (`CurrentUser.ts`, `Workspaces.ts`, `Invites.ts`, `Channels.ts`,
 * `Conversations.ts`, `Messages.ts`, `Threads.ts`, `WorkspaceMembers.ts`,
 * `Inbox.ts`, `NotificationSettings.ts`, `PushDevices.ts`, `Search.ts`, `MessageFiles.ts`,
 * `Slack.ts`, `WorkspaceStorage.ts`, `MessageRetentionRoutes.ts`, `Docs.ts`,
 * `DocComments.ts`, `DocVersions.ts`, `Spaces.ts`), which the app
 * does not bundle: React Native screens stay free of Effect.
 * `test/wire.test.ts` checks these types against the Schemas' encoded
 * types, so a change on either side fails `pnpm typecheck`.
 *
 * Each check reads only the fields the app uses and ignores the rest, as
 * a Schema decode does; a value of the wrong type is refused.
 */

export type WorkspaceRole = "owner" | "admin" | "member" | "guest";
export type GrantableRole = "admin" | "member" | "guest";

export interface CurrentUser {
  readonly _tag: "CurrentUser";
  readonly id: string;
  readonly name: string;
  readonly email: string;
}

export interface Workspace {
  readonly _tag: "Workspace";
  readonly id: string;
  readonly name: string;
  readonly role: WorkspaceRole;
  /** "Show link previews". Missing (an older server, or a row cached before it was kept) reads as on. */
  readonly linkPreviews?: boolean;
  /**
   * "Keep messages" for the workspace. Missing (an older server, a row
   * cached before it was kept, or a choice this app does not know yet)
   * reads as forever.
   */
  readonly messageRetention?: RetentionChoice;
  /** Whether its docs may have public links. Missing (an older server) reads as allowed. */
  readonly publicDocLinksEnabled?: boolean;
  readonly iconVersion?: number | null;
}

export interface WorkspaceList {
  readonly _tag: "WorkspaceList";
  readonly workspaces: ReadonlyArray<Workspace>;
}

export interface InvitePreview {
  readonly _tag: "InvitePreview";
  readonly workspaceName: string;
  readonly role: GrantableRole;
}

export interface AcceptedInvite {
  readonly _tag: "AcceptedInvite";
  readonly workspace: Workspace;
  readonly alreadyMember: boolean;
}

/**
 * Better Auth's answer from the code exchange. Better Auth writes it, not
 * our server code, so there is no shared Schema; see `NewSessionAnswer` in
 * the desktop app's `workspacesApi.ts`.
 */
export interface NewSession {
  readonly token: string;
  readonly user: { readonly id: string; readonly name: string; readonly email: string };
}

export const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/** `AccountId` in `@zeke/shared`: a Better Auth user id. */
export const accountIdPattern = /^[A-Za-z0-9_-]{1,128}$/;

const workspaceRoles: ReadonlyArray<string> = ["owner", "admin", "member", "guest"];
const grantableRoles: ReadonlyArray<string> = ["admin", "member", "guest"];

export const isWorkspaceRole = (value: unknown): value is WorkspaceRole =>
  typeof value === "string" && workspaceRoles.includes(value);

const isGrantableRole = (value: unknown): value is GrantableRole =>
  typeof value === "string" && grantableRoles.includes(value);

export const readCurrentUser = (body: unknown): CurrentUser | undefined => {
  if (!isRecord(body) || body["_tag"] !== "CurrentUser") {
    return undefined;
  }
  const { id, name, email } = body;
  if (typeof id !== "string" || typeof name !== "string" || typeof email !== "string") {
    return undefined;
  }
  return { _tag: "CurrentUser", id, name, email };
};

export const readWorkspace = (body: unknown): Workspace | undefined => {
  if (!isRecord(body) || body["_tag"] !== "Workspace") {
    return undefined;
  }
  const { id, name, role, iconVersion, linkPreviews, messageRetention, publicDocLinksEnabled } =
    body;
  if (typeof id !== "string" || !uuidPattern.test(id) || typeof name !== "string") {
    return undefined;
  }
  if (!isWorkspaceRole(role) || !isAbsentOr(linkPreviews, isBoolean)) {
    return undefined;
  }
  if (!isAbsentOr(publicDocLinksEnabled, isBoolean)) {
    return undefined;
  }
  if (iconVersion !== undefined && iconVersion !== null && !isIntAtLeast(iconVersion, 1)) {
    return undefined;
  }
  // A choice is a string; one this app does not know yet (a newer server's)
  // reads as unknown, never as a failed workspace list.
  if (messageRetention !== undefined && typeof messageRetention !== "string") {
    return undefined;
  }
  return {
    _tag: "Workspace",
    id,
    name,
    role,
    ...(linkPreviews === undefined ? {} : { linkPreviews }),
    ...(isRetentionChoice(messageRetention) ? { messageRetention } : {}),
    ...(publicDocLinksEnabled === undefined ? {} : { publicDocLinksEnabled }),
    ...(iconVersion === undefined ? {} : { iconVersion }),
  };
};

export const readWorkspaceList = (body: unknown): WorkspaceList | undefined => {
  if (!isRecord(body) || body["_tag"] !== "WorkspaceList") {
    return undefined;
  }
  const items: unknown = body["workspaces"];
  if (!Array.isArray(items)) {
    return undefined;
  }
  const workspaces: Array<Workspace> = [];
  for (const item of items) {
    const workspace = readWorkspace(item);
    if (workspace === undefined) {
      return undefined;
    }
    workspaces.push(workspace);
  }
  return { _tag: "WorkspaceList", workspaces };
};

export const readInvitePreview = (body: unknown): InvitePreview | undefined => {
  if (!isRecord(body) || body["_tag"] !== "InvitePreview") {
    return undefined;
  }
  const { workspaceName, role } = body;
  if (typeof workspaceName !== "string" || !isGrantableRole(role)) {
    return undefined;
  }
  return { _tag: "InvitePreview", workspaceName, role };
};

export const readAcceptedInvite = (body: unknown): AcceptedInvite | undefined => {
  if (!isRecord(body) || body["_tag"] !== "AcceptedInvite") {
    return undefined;
  }
  const workspace = readWorkspace(body["workspace"]);
  const alreadyMember = body["alreadyMember"];
  if (workspace === undefined || typeof alreadyMember !== "boolean") {
    return undefined;
  }
  return { _tag: "AcceptedInvite", workspace, alreadyMember };
};

export const readNewSession = (body: unknown): NewSession | undefined => {
  if (!isRecord(body) || !isRecord(body["user"])) {
    return undefined;
  }
  const { token } = body;
  const { id, name, email } = body["user"];
  if (typeof token !== "string" || token.length === 0) {
    return undefined;
  }
  // The id the account store keeps; one it would refuse later is refused now.
  if (typeof id !== "string" || !accountIdPattern.test(id)) {
    return undefined;
  }
  if (typeof name !== "string" || typeof email !== "string") {
    return undefined;
  }
  return { token, user: { id, name, email } };
};

/*
 * The workspace shell's answers (`Channels.ts`, `Conversations.ts`,
 * `Messages.ts`, `WorkspaceMembers.ts`). Each type names only the fields
 * the app reads; a field the server marks optional stays optional here, so
 * an answer from an older server still reads.
 */

export interface ChannelSlackLink {
  readonly channelName: string;
  /** Shared with another company (Slack Connect): the row shows `EXT`. Missing reads as not shared. */
  readonly shared?: boolean;
  /** Whether writes there reach Slack now. Missing reads as synced. */
  readonly synced?: boolean;
  /** How its Slack history copy stands; missing (a row cached before it, or an older server) or `null` for none. */
  readonly history?: SlackHistory | null;
  /** Whether Zeke Sync may post there for someone with no connected Slack account. Missing reads as no. */
  readonly botPosts?: boolean;
  /** The latest Slack Connect invite sent from Zeke for it, or `null`; missing from an older server. */
  readonly sharedInvite?: SlackSharedInvite | null;
}

export interface Channel {
  readonly _tag: "Channel";
  readonly id: string;
  readonly name: string;
  readonly visibility: "public" | "private";
  readonly isGeneral: boolean;
  /** Whether the person is in it, not only able to see it. Missing (a row cached before it was kept) reads as in it. */
  readonly isInChannel?: boolean;
  readonly memberCount: number;
  readonly isFavorite?: boolean;
  readonly slack?: ChannelSlackLink | null;
  readonly description?: string | null;
  /**
   * Whether the person created it. Missing (a row cached before it was
   * kept) reads as not, which only hides buttons the server would allow.
   */
  readonly isCreator?: boolean;
  /** What it keeps: its own choice (`null` while it follows the workspace) and the one in force. */
  readonly messageRetention?: ChannelRetention;
  /** ISO 8601: when it was archived, or `null` while active. */
  readonly archivedAt?: string | null;
  /** ISO 8601. */
  readonly createdAt?: string;
  /** Who created it, by name, or `null` once their account is gone. */
  readonly createdByName?: string | null;
  /** How many of its messages are pinned and shown; missing from a server before pins (none). */
  readonly pinnedCount?: number;
}

export interface ChannelRetention {
  readonly own: RetentionChoice | null;
  readonly keep: RetentionChoice;
}

export interface ConversationPerson {
  readonly userId: string;
  readonly name: string;
  readonly image: string | null;
  readonly isInWorkspace: boolean;
}

export interface ConversationSlackPerson {
  readonly id: string;
  readonly name: string;
  readonly external: boolean;
  readonly company: string | null;
  /** A deactivated or forgotten Slack account: kept for names, never offered by the `@` picker. */
  readonly inactive?: true;
}

export interface ConversationSlack {
  readonly kind: "im" | "mpim";
  readonly external: boolean;
  readonly linkedAt: string;
  readonly outbound?: boolean;
  readonly canStop?: true;
}

export interface SlackDmLinkUpdated {
  readonly _tag: "SlackDmLinkUpdated";
  readonly changed: boolean;
}

export interface ConversationLastEntryPreview {
  readonly kind: "message" | "file" | "deleted";
  readonly text: string;
  readonly authorName: string | null;
  readonly isSelf: boolean;
}

export interface Conversation {
  readonly _tag: "Conversation";
  readonly id: string;
  /** Everyone in it, the signed-in person included. */
  readonly people: ReadonlyArray<ConversationPerson>;
  readonly slackPeople?: ReadonlyArray<ConversationSlackPerson>;
  readonly slack?: ConversationSlack | null;
  readonly slackStopped?: true;
  /** ISO 8601, or `null` while it has no entry. */
  readonly lastEntryAt: string | null;
  readonly isNotes: boolean;
  readonly isFavorite?: boolean;
  readonly lastEntryPreview?: ConversationLastEntryPreview | null;
  /** As `Channel.pinnedCount`. */
  readonly pinnedCount?: number;
}

export interface ChannelList {
  readonly _tag: "ChannelList";
  readonly channels: ReadonlyArray<Channel>;
  readonly conversations: ReadonlyArray<Conversation>;
  readonly unlistedConversationIds: ReadonlyArray<string>;
  /** The conversations the person hid from Home, for the DMs list. */
  readonly hiddenConversations?: ReadonlyArray<Conversation>;
}

/** One channel's latest sequence and the person's read state there; the read state is optional on older servers. */
export interface ChannelSequence {
  readonly channelId: string;
  readonly latestSequence: number;
  readonly lastReadSequence?: number;
  readonly unreadCount?: number;
  readonly mentionCount?: number;
  /** The person's own notification setting there; a server before them sends none (`usual`). */
  readonly notifySetting?: ChannelNotify;
}

export interface ChannelSequences {
  readonly _tag: "ChannelSequences";
  readonly channels: ReadonlyArray<ChannelSequence>;
  readonly unlistedConversationIds: ReadonlyArray<string>;
}

export interface Member {
  readonly _tag: "Member";
  readonly userId: string;
  readonly name: string;
  readonly email: string;
  readonly image: string | null;
  readonly role: WorkspaceRole;
  /** ISO 8601: when a guest's access ends, or `null`. */
  readonly accessEndsAt: string | null;
  /** ISO 8601. */
  readonly joinedAt: string;
}

export interface MemberList {
  readonly _tag: "MemberList";
  readonly members: ReadonlyArray<Member>;
}

export interface ConversationCandidate {
  readonly _tag: "ConversationCandidate";
  readonly userId: string;
  readonly name: string;
  readonly email: string;
  readonly image: string | null;
  readonly role: WorkspaceRole;
  /**
   * Whether the person may add them to a Space: not when only an old
   * conversation still reaches them. Missing from a server from before it.
   */
  readonly canShareWith?: boolean;
}

export interface ConversationCandidateList {
  readonly _tag: "ConversationCandidateList";
  readonly people: ReadonlyArray<ConversationCandidate>;
}

export interface OpenedConversation {
  readonly _tag: "OpenedConversation";
  readonly conversation: Conversation;
  readonly created: boolean;
}

export interface FoundConversation {
  readonly _tag: "FoundConversation";
  readonly conversation: Conversation | null;
}

export interface ChannelFavoriteSaved {
  readonly _tag: "ChannelFavoriteSaved";
  readonly channelId: string;
  readonly favorite: boolean;
}

/** An answer that carries nothing but its tag (`ConversationHidden`, `LiveChecked`). */
export interface TagOnly<Tag extends string> {
  readonly _tag: Tag;
}

export const isUuid = (value: unknown): value is string =>
  typeof value === "string" && uuidPattern.test(value);

export const isChannelNotify = (value: unknown): value is ChannelNotify =>
  channelNotifyValues.some((setting) => setting === value);

export const isIntAtLeast = (value: unknown, min: number): value is number =>
  typeof value === "number" && Number.isInteger(value) && value >= min;

const isStringOrNull = (value: unknown): value is string | null =>
  value === null || typeof value === "string";

/** An ISO 8601 date-time, as `Schema.DateTimeUtcFromString` writes it. */
export const isDateTimeText = (value: unknown): value is string =>
  typeof value === "string" && !Number.isNaN(Date.parse(value));

const isDateTimeOrNull = (value: unknown): value is string | null =>
  value === null || isDateTimeText(value);

/** An optional field: absent, or one `check` accepts. */
const isAbsentOr = <A>(
  value: unknown,
  check: (item: unknown) => item is A,
): value is A | undefined => value === undefined || check(value);

const isBoolean = (value: unknown): value is boolean => typeof value === "boolean";

/** An optional field read by `read`: absent, or the value `read` gives; `false` when it cannot be read. */
const optionalField = <A>(value: unknown, read: (item: unknown) => A | undefined) => {
  if (value === undefined) {
    return { present: false as const };
  }
  const found = read(value);
  return found === undefined ? false : { present: true as const, value: found };
};

/** Every item read by `read`, or `undefined` when the value is not an array or any item fails. */
export const readEach = <A>(
  value: unknown,
  read: (item: unknown) => A | undefined,
): Array<A> | undefined => {
  if (!Array.isArray(value)) {
    return undefined;
  }
  const items: Array<A> = [];
  for (const item of value) {
    const entry = read(item);
    if (entry === undefined) {
      return undefined;
    }
    items.push(entry);
  }
  return items;
};

const readUuids = (value: unknown): Array<string> | undefined =>
  readEach(value, (item) => (isUuid(item) ? item : undefined));

/** A value one of `values` names. */
const isOneOf =
  <T extends string>(values: ReadonlyArray<T>) =>
  (value: unknown): value is T =>
    values.some((item) => item === value);

/** An optional, nullable field read leniently: absent or unreadable is `undefined`. */
const readNullable = <A>(value: unknown, read: (item: unknown) => A | undefined) =>
  value === null ? null : value === undefined ? undefined : read(value);

/** How a linked channel's Slack history copy stands (`SlackHistory` in `Channels.ts`). */
export interface SlackHistory {
  readonly state: "copying" | "done" | "failed";
  /** 0 to 100: the share of the time back to where the copy stops that is copied. */
  readonly percent: number;
  /** When the oldest message copied so far was sent, or `null` before the first. */
  readonly since: string | null;
  readonly failure?: SlackHistoryFailure;
  readonly waiting?: SlackHistoryWaiting;
}

export type SlackHistoryFailure = (typeof slackHistoryFailures)[number];
export type SlackHistoryWaiting = (typeof slackHistoryWaitings)[number];

/** The latest Slack Connect invite sent from Zeke (`SlackSharedInvite` in `Channels.ts`). */
export interface SlackSharedInvite {
  readonly recipientEmail: string;
  readonly status: SlackSharedInviteStatus;
  /** ISO 8601. */
  readonly createdAt: string;
  /** ISO 8601, or `null` while pending. */
  readonly resolvedAt: string | null;
}

const isHistoryState = isOneOf(["copying", "done", "failed"] as const);
const isHistoryFailure = isOneOf(slackHistoryFailures);
const isHistoryWaiting = isOneOf(slackHistoryWaitings);
const isSharedInviteStatus = isOneOf(slackSharedInviteStatuses);

export const readSlackHistory = (value: unknown): SlackHistory | undefined => {
  if (!isRecord(value)) {
    return undefined;
  }
  const { state, percent, since, failure, waiting } = value;
  if (!isHistoryState(state) || !isIntAtLeast(percent, 0) || percent > 100) {
    return undefined;
  }
  if (!isStringOrNull(since) || !isAbsentOr(failure, isHistoryFailure)) {
    return undefined;
  }
  if (!isAbsentOr(waiting, isHistoryWaiting)) {
    return undefined;
  }
  return {
    state,
    percent,
    since,
    ...(failure === undefined ? {} : { failure }),
    ...(waiting === undefined ? {} : { waiting }),
  };
};

export const readSlackSharedInvite = (value: unknown): SlackSharedInvite | undefined => {
  if (!isRecord(value)) {
    return undefined;
  }
  const { recipientEmail, status, createdAt, resolvedAt } = value;
  if (typeof recipientEmail !== "string" || !isSharedInviteStatus(status)) {
    return undefined;
  }
  return typeof createdAt === "string" && isStringOrNull(resolvedAt)
    ? { recipientEmail, status, createdAt, resolvedAt }
    : undefined;
};

const readSlackLink = (value: unknown): ChannelSlackLink | null | undefined => {
  if (value === null) {
    return null;
  }
  if (!isRecord(value)) {
    return undefined;
  }
  const { channelName, shared, synced, botPosts } = value;
  if (typeof channelName !== "string" || !isAbsentOr(shared, isBoolean)) {
    return undefined;
  }
  if (!isAbsentOr(synced, isBoolean) || !isAbsentOr(botPosts, isBoolean)) {
    return undefined;
  }
  // A newer server may name a copy state or invite status this app does not
  // know yet: the channel still reads, without it, rather than failing its list.
  const history = readNullable(value["history"], readSlackHistory);
  const sharedInvite = readNullable(value["sharedInvite"], readSlackSharedInvite);
  return {
    channelName,
    ...(shared === undefined ? {} : { shared }),
    ...(synced === undefined ? {} : { synced }),
    ...(history === undefined ? {} : { history }),
    ...(botPosts === undefined ? {} : { botPosts }),
    ...(sharedInvite === undefined ? {} : { sharedInvite }),
  };
};

const readChannelRetention = (value: unknown): ChannelRetention | undefined => {
  if (!isRecord(value)) {
    return undefined;
  }
  const { own, keep } = value;
  return (own === null || isRetentionChoice(own)) && isRetentionChoice(keep)
    ? { own, keep }
    : undefined;
};

/** A count of shown pins: 0 or more. */
const isPinnedCount = (value: unknown): value is number =>
  typeof value === "number" && Number.isInteger(value) && value >= 0;

/** The fields a `Channel` may leave out about how it is run: each absent, or of its type. */
const readChannelDetails = (body: Record<string, unknown>) => {
  const { isCreator, archivedAt, createdAt, createdByName, pinnedCount } = body;
  if (!isAbsentOr(isCreator, isBoolean) || !isAbsentOr(createdByName, isStringOrNull)) {
    return undefined;
  }
  if (!isAbsentOr(pinnedCount, isPinnedCount)) {
    return undefined;
  }
  if (!isAbsentOr(archivedAt, isDateTimeOrNull) || !isAbsentOr(createdAt, isDateTimeText)) {
    return undefined;
  }
  // A newer server may keep for a choice this app does not know yet: the
  // channel still reads, without the retention, rather than failing its list.
  const retention = readChannelRetention(body["messageRetention"]);
  return {
    ...(isCreator === undefined ? {} : { isCreator }),
    ...(retention === undefined ? {} : { messageRetention: retention }),
    ...(archivedAt === undefined ? {} : { archivedAt }),
    ...(createdAt === undefined ? {} : { createdAt }),
    ...(createdByName === undefined ? {} : { createdByName }),
    ...(pinnedCount === undefined ? {} : { pinnedCount }),
  };
};

export const readChannel = (body: unknown): Channel | undefined => {
  if (!isRecord(body) || body["_tag"] !== "Channel") {
    return undefined;
  }
  const { id, name, visibility, isGeneral, isInChannel, memberCount, isFavorite, description } =
    body;
  if (!isUuid(id) || typeof name !== "string" || typeof isGeneral !== "boolean") {
    return undefined;
  }
  if (!isAbsentOr(isInChannel, isBoolean)) {
    return undefined;
  }
  if (visibility !== "public" && visibility !== "private") {
    return undefined;
  }
  if (typeof memberCount !== "number" || !Number.isInteger(memberCount)) {
    return undefined;
  }
  if (!isAbsentOr(isFavorite, isBoolean)) {
    return undefined;
  }
  if (!isAbsentOr(description, isStringOrNull)) {
    return undefined;
  }
  const slack = body["slack"] === undefined ? undefined : readSlackLink(body["slack"]);
  if (body["slack"] !== undefined && slack === undefined) {
    return undefined;
  }
  const details = readChannelDetails(body);
  if (details === undefined) {
    return undefined;
  }
  return {
    _tag: "Channel",
    id,
    name,
    visibility,
    isGeneral,
    ...(isInChannel === undefined ? {} : { isInChannel }),
    memberCount,
    ...(isFavorite === undefined ? {} : { isFavorite }),
    ...(slack === undefined ? {} : { slack }),
    ...(description === undefined ? {} : { description }),
    ...details,
  };
};

const readConversationPerson = (value: unknown): ConversationPerson | undefined => {
  if (!isRecord(value)) {
    return undefined;
  }
  const { userId, name, image, isInWorkspace } = value;
  if (typeof userId !== "string" || typeof name !== "string" || !isStringOrNull(image)) {
    return undefined;
  }
  return typeof isInWorkspace === "boolean" ? { userId, name, image, isInWorkspace } : undefined;
};

const readConversationSlackPerson = (value: unknown): ConversationSlackPerson | undefined => {
  if (!isRecord(value)) {
    return undefined;
  }
  const { id, name, external, company, inactive } = value;
  if (typeof id !== "string" || typeof name !== "string" || typeof external !== "boolean") {
    return undefined;
  }
  if (!isStringOrNull(company) || (inactive !== undefined && inactive !== true)) {
    return undefined;
  }
  return inactive === true
    ? { id, name, external, company, inactive }
    : { id, name, external, company };
};

const readConversationSlack = (value: unknown): ConversationSlack | null | undefined => {
  if (value === null) {
    return null;
  }
  if (!isRecord(value)) {
    return undefined;
  }
  const { kind, external, linkedAt, outbound, canStop } = value;
  if ((kind !== "im" && kind !== "mpim") || typeof external !== "boolean") {
    return undefined;
  }
  if (
    !isDateTimeText(linkedAt) ||
    !isAbsentOr(outbound, isBoolean) ||
    (canStop !== undefined && canStop !== true)
  ) {
    return undefined;
  }
  return {
    kind,
    external,
    linkedAt,
    ...(outbound === undefined ? {} : { outbound }),
    ...(canStop === true ? { canStop } : {}),
  };
};

const readLastEntryPreview = (value: unknown): ConversationLastEntryPreview | null | undefined => {
  if (value === null) {
    return null;
  }
  if (!isRecord(value)) {
    return undefined;
  }
  const { kind, text, authorName, isSelf } = value;
  if (kind !== "message" && kind !== "file" && kind !== "deleted") {
    return undefined;
  }
  if (typeof text !== "string" || !isStringOrNull(authorName) || typeof isSelf !== "boolean") {
    return undefined;
  }
  return { kind, text, authorName, isSelf };
};

export const readConversation = (body: unknown): Conversation | undefined => {
  if (!isRecord(body) || body["_tag"] !== "Conversation") {
    return undefined;
  }
  const { id, lastEntryAt, isNotes, isFavorite, slackStopped, pinnedCount } = body;
  if (
    !isUuid(id) ||
    typeof isNotes !== "boolean" ||
    !isAbsentOr(isFavorite, isBoolean) ||
    !isAbsentOr(pinnedCount, isPinnedCount) ||
    (slackStopped !== undefined && slackStopped !== true)
  ) {
    return undefined;
  }
  if (lastEntryAt !== null && !isDateTimeText(lastEntryAt)) {
    return undefined;
  }
  const people = readEach(body["people"], readConversationPerson);
  const slackPeople =
    body["slackPeople"] === undefined
      ? undefined
      : readEach(body["slackPeople"], readConversationSlackPerson);
  const slack = body["slack"] === undefined ? undefined : readConversationSlack(body["slack"]);
  const preview =
    body["lastEntryPreview"] === undefined
      ? undefined
      : readLastEntryPreview(body["lastEntryPreview"]);
  if (
    people === undefined ||
    (body["slackPeople"] !== undefined && slackPeople === undefined) ||
    (body["slack"] !== undefined && slack === undefined) ||
    (body["lastEntryPreview"] !== undefined && preview === undefined)
  ) {
    return undefined;
  }
  return {
    _tag: "Conversation",
    id,
    people,
    ...(slackPeople === undefined ? {} : { slackPeople }),
    ...(slack === undefined ? {} : { slack }),
    ...(slackStopped === true ? { slackStopped } : {}),
    lastEntryAt,
    isNotes,
    ...(isFavorite === undefined ? {} : { isFavorite }),
    ...(preview === undefined ? {} : { lastEntryPreview: preview }),
    ...(pinnedCount === undefined ? {} : { pinnedCount }),
  };
};

export const readChannelList = (body: unknown): ChannelList | undefined => {
  if (!isRecord(body) || body["_tag"] !== "ChannelList") {
    return undefined;
  }
  const channels = readEach(body["channels"], readChannel);
  const conversations = readEach(body["conversations"], readConversation);
  const unlistedConversationIds = readUuids(body["unlistedConversationIds"]);
  const hidden =
    body["hiddenConversations"] === undefined
      ? undefined
      : readEach(body["hiddenConversations"], readConversation);
  if (
    channels === undefined ||
    conversations === undefined ||
    unlistedConversationIds === undefined ||
    (body["hiddenConversations"] !== undefined && hidden === undefined)
  ) {
    return undefined;
  }
  return {
    _tag: "ChannelList",
    channels,
    conversations,
    unlistedConversationIds,
    ...(hidden === undefined ? {} : { hiddenConversations: hidden }),
  };
};

/** An unread or mention count: 0 through `unreadCountCap`. */
const isCount = (value: unknown): value is number =>
  isIntAtLeast(value, 0) && value <= unreadCountCap;

const readChannelSequence = (value: unknown): ChannelSequence | undefined => {
  if (!isRecord(value)) {
    return undefined;
  }
  const { channelId, latestSequence, lastReadSequence, unreadCount, mentionCount } = value;
  const { notifySetting } = value;
  if (!isUuid(channelId) || !isIntAtLeast(latestSequence, 0)) {
    return undefined;
  }
  if (notifySetting !== undefined && !isChannelNotify(notifySetting)) {
    return undefined;
  }
  if (lastReadSequence !== undefined && !isIntAtLeast(lastReadSequence, 0)) {
    return undefined;
  }
  if (!isAbsentOr(unreadCount, isCount) || !isAbsentOr(mentionCount, isCount)) {
    return undefined;
  }
  return {
    channelId,
    latestSequence,
    ...(lastReadSequence === undefined ? {} : { lastReadSequence }),
    ...(unreadCount === undefined ? {} : { unreadCount }),
    ...(mentionCount === undefined ? {} : { mentionCount }),
    ...(notifySetting === undefined ? {} : { notifySetting }),
  };
};

export const readChannelSequences = (body: unknown): ChannelSequences | undefined => {
  if (!isRecord(body) || body["_tag"] !== "ChannelSequences") {
    return undefined;
  }
  const channels = readEach(body["channels"], readChannelSequence);
  const unlistedConversationIds = readUuids(body["unlistedConversationIds"]);
  if (channels === undefined || unlistedConversationIds === undefined) {
    return undefined;
  }
  return { _tag: "ChannelSequences", channels, unlistedConversationIds };
};

/** The fields a `Member` and a `ConversationCandidate` share. */
const readPersonFields = (value: Record<string, unknown>) => {
  const { userId, name, email, image, role } = value;
  if (typeof userId !== "string" || typeof name !== "string" || typeof email !== "string") {
    return undefined;
  }
  return isStringOrNull(image) && isWorkspaceRole(role)
    ? { userId, name, email, image, role }
    : undefined;
};

export const readMember = (value: unknown): Member | undefined => {
  if (!isRecord(value) || value["_tag"] !== "Member") {
    return undefined;
  }
  const { accessEndsAt, joinedAt } = value;
  if ((accessEndsAt !== null && !isDateTimeText(accessEndsAt)) || !isDateTimeText(joinedAt)) {
    return undefined;
  }
  const fields = readPersonFields(value);
  return fields === undefined ? undefined : { _tag: "Member", ...fields, accessEndsAt, joinedAt };
};

export const readMemberList = (body: unknown): MemberList | undefined => {
  if (!isRecord(body) || body["_tag"] !== "MemberList") {
    return undefined;
  }
  const members = readEach(body["members"], readMember);
  return members === undefined ? undefined : { _tag: "MemberList", members };
};

const readCandidate = (value: unknown): ConversationCandidate | undefined => {
  if (!isRecord(value) || value["_tag"] !== "ConversationCandidate") {
    return undefined;
  }
  const fields = readPersonFields(value);
  const { canShareWith } = value;
  if (fields === undefined || (canShareWith !== undefined && !isBoolean(canShareWith))) {
    return undefined;
  }
  return {
    _tag: "ConversationCandidate",
    ...fields,
    ...(canShareWith === undefined ? {} : { canShareWith }),
  };
};

export const readConversationCandidateList = (
  body: unknown,
): ConversationCandidateList | undefined => {
  if (!isRecord(body) || body["_tag"] !== "ConversationCandidateList") {
    return undefined;
  }
  const people = readEach(body["people"], readCandidate);
  return people === undefined ? undefined : { _tag: "ConversationCandidateList", people };
};

export const readOpenedConversation = (body: unknown): OpenedConversation | undefined => {
  if (!isRecord(body) || body["_tag"] !== "OpenedConversation") {
    return undefined;
  }
  const conversation = readConversation(body["conversation"]);
  const created = body["created"];
  return conversation === undefined || typeof created !== "boolean"
    ? undefined
    : { _tag: "OpenedConversation", conversation, created };
};

export const readFoundConversation = (body: unknown): FoundConversation | undefined => {
  if (!isRecord(body) || body["_tag"] !== "FoundConversation") {
    return undefined;
  }
  if (body["conversation"] === null) {
    return { _tag: "FoundConversation", conversation: null };
  }
  const conversation = readConversation(body["conversation"]);
  return conversation === undefined ? undefined : { _tag: "FoundConversation", conversation };
};

export const readChannelFavoriteSaved = (body: unknown): ChannelFavoriteSaved | undefined => {
  if (!isRecord(body) || body["_tag"] !== "ChannelFavoriteSaved") {
    return undefined;
  }
  const { channelId, favorite } = body;
  return isUuid(channelId) && typeof favorite === "boolean"
    ? { _tag: "ChannelFavoriteSaved", channelId, favorite }
    : undefined;
};

/** `AppBadge` in `PushDevices.ts`: the person's app badge, the icon's number. */
export interface AppBadge {
  readonly _tag: "AppBadge";
  readonly count: number;
}

export const readAppBadge = (body: unknown): AppBadge | undefined =>
  isRecord(body) && body["_tag"] === "AppBadge" && isCountFrom0(body["count"])
    ? { _tag: "AppBadge", count: body["count"] }
    : undefined;

/** A reader for an answer that is only its tag. */
export const readTagOnly =
  <Tag extends string>(tag: Tag) =>
  (body: unknown): TagOnly<Tag> | undefined =>
    isRecord(body) && body["_tag"] === tag ? { _tag: tag } : undefined;

/*
 * Messages and threads (`Messages.ts`, `Threads.ts`, `LinkPreviews.ts`)
 * and a channel's people (`Channels.ts`). As above, each type names only
 * the fields the app reads, and a field the server may leave out stays
 * optional. Messages are always asked for by position (`positions=1`), so
 * every message the app reads carries its `position`.
 */

export interface MessageAuthor {
  readonly _tag: "Person";
  readonly userId: string;
  readonly name: string;
  readonly image: string | null;
}

/** The author of a message from Slack who is matched to no member. */
export interface SlackAuthor {
  readonly slackPersonId: string;
  readonly name: string;
  readonly kind: "person" | "app";
  readonly company: string | null;
  readonly hasPicture: boolean;
}

/** One of a thread's recent repliers; `slack:<id>` for someone only in Slack. */
export interface ThreadReplier {
  readonly userId: string;
  readonly name: string | null;
}

/** A thread's state on its parent; the last three are missing from a server before them. */
export interface ThreadSummary {
  readonly replyCount: number;
  readonly lastReplyAt: string;
  readonly lastReplySequence: number;
  readonly recentRepliers?: ReadonlyArray<ThreadReplier>;
  readonly following?: boolean;
  readonly lastSeenSequence?: number;
}

export interface MessageReply {
  readonly parentMessageId: string;
  readonly parentSequence: number;
  readonly parentExcerpt: string;
  readonly parentExcerptCut: boolean;
  readonly alsoInChannel: boolean;
  readonly thread: ThreadSummary;
}

export interface MessageMentionPerson {
  readonly userId: string;
  readonly name: string;
  /** Someone only in Slack, by their Slack person's id. */
  readonly slack?: true;
}

export interface MessageMentions {
  readonly people: ReadonlyArray<MessageMentionPerson>;
  readonly channel: boolean;
  readonly here: boolean;
}

export interface MessageReaction {
  readonly emoji: string;
  readonly count: number;
  readonly reacted: boolean;
  readonly people: ReadonlyArray<{ readonly userId: string; readonly name: string }>;
}

/** A history line: people added to a conversation, or a channel linked to Slack. */
export type MessageEvent =
  | {
      readonly _tag: "PeopleAdded";
      readonly people: ReadonlyArray<{ readonly userId: string; readonly name: string }>;
      readonly sharedHistory: boolean;
    }
  | { readonly _tag: "SlackLinked"; readonly slackChannelName: string; readonly automatic?: true };

export interface LinkPreview {
  readonly position: number;
  readonly url: string;
  readonly state: "loading" | "ready";
  readonly source: "page" | "slack";
  readonly siteName?: string;
  readonly title?: string;
  readonly description?: string;
  readonly hasImage: boolean;
  readonly hasIcon: boolean;
}

/**
 * What a file of a media kind is (`MessageFileMedia` in `MessageFiles.ts`):
 * `kind` is read loosely, as any string, so a kind a later server adds
 * never breaks a page; `durationMillis` and `pages` are the uploader's
 * claims, for showing only.
 */
export interface MessageFileMedia {
  readonly kind: string;
  readonly durationMillis?: number;
  readonly pages?: number;
}

/**
 * A file as a message carries it (`MessageFile` in `MessageFiles.ts`).
 * `kind` is decided by the server from the bytes: only these four are ever
 * drawn as pictures. `width` and `height` are the uploader's claim, for
 * layout only, and are clamped before use (`fileModel.ts`).
 */
export interface MessageFile {
  readonly id: string;
  readonly name: string;
  readonly size: number;
  readonly kind: FileKind | null;
  readonly width: number | null;
  readonly height: number | null;
  readonly hasPreview: boolean;
  readonly media?: MessageFileMedia;
}

/**
 * A file of a message from Slack that is not one of its Zeke files
 * (`SlackFile` in `Messages.ts`): being copied into Zeke (`copying`), or
 * left in Slack (`in-slack`) with its Slack link when Slack gave one.
 */
export interface SlackFile {
  readonly position: number;
  readonly name: string;
  readonly size: number | null;
  readonly state: SlackFileState;
  readonly link: string | null;
  readonly downloadable?: boolean;
  readonly reason?: string;
}

export interface Message {
  readonly _tag: "Message";
  readonly id: string;
  readonly channelId: string;
  readonly sequence: number;
  /** Its place by time; every answer the app asks for carries it. */
  readonly position?: number;
  readonly clientMessageId: string;
  readonly author: MessageAuthor | null;
  readonly text: string;
  /** The agent that wrote and sent it as its author; missing when no agent did. */
  readonly sentByAgent?: string;
  readonly createdAt: string;
  readonly event: MessageEvent | null;
  readonly thread: ThreadSummary | null;
  readonly reply: MessageReply | null;
  readonly mentions?: MessageMentions | null;
  readonly mentionsReader?: boolean;
  readonly editedAt?: string | null;
  readonly change?: number | null;
  readonly deletedAt?: string | null;
  readonly reactions?: ReadonlyArray<MessageReaction>;
  readonly files?: ReadonlyArray<MessageFile>;
  readonly filesNotCopied?: number;
  /** A Slack message's files still on their way into Zeke, or left in Slack. */
  readonly slackFiles?: ReadonlyArray<SlackFile>;
  readonly slackAuthor?: SlackAuthor | null;
  readonly fromSlack?: boolean;
  readonly slackNotSent?: boolean;
  readonly slackNotSentReason?: string;
  readonly slackPending?: boolean;
  readonly linkPreviews?: ReadonlyArray<LinkPreview>;
  /** A doc card: the doc its author shared here. It grants nothing; opening it checks access. */
  readonly docShared?: DocSharedCard;
  /** That it is pinned in its channel; missing or `null` when not. A deleted message never is. */
  readonly pinned?: MessagePin | null;
  /** The reader saved it for later, whatever its saved item's status; missing means not. */
  readonly isSaved?: boolean;
}

/** Who pinned a message and when (`MessagePin` in `Messages.ts`); `null` names once their account is gone. */
export interface MessagePin {
  readonly pinnedByUserId: string | null;
  readonly pinnedByName: string | null;
  readonly pinnedAt: string;
}

/** The card of a doc shared with a channel or a one-to-one (`DocSharedCard` in `Messages.ts`). */
export interface DocSharedCard {
  readonly docId: string;
  readonly title: string;
  /** The role the share gave when it was posted. */
  readonly role: DocAccessRole;
}

export interface MessagePage {
  readonly _tag: "MessagePage";
  readonly messages: ReadonlyArray<Message>;
  readonly latestSequence: number;
  readonly latestChange?: number;
  readonly latestPosition?: number;
  readonly hasMore: boolean;
}

export interface ThreadPage {
  readonly _tag: "ThreadPage";
  readonly parent: Message;
  readonly replies: ReadonlyArray<Message>;
  readonly latestSequence: number;
  readonly latestChange?: number;
  readonly hasMore: boolean;
}

export interface MessageChanges {
  readonly _tag: "MessageChanges";
  readonly messages: ReadonlyArray<Message>;
  readonly latestChange: number;
  readonly hasMore: boolean;
}

export interface MessageSent {
  readonly _tag: "MessageSent";
  readonly message: Message;
  readonly latestSequence: number;
}

/** The answer to an edit, a reaction, or a change of link previews: the message now. */
export interface MessageAnswer<Tag extends "MessageEdited" | "MessageReactionChanged"> {
  readonly _tag: Tag;
  readonly message: Message;
}

export interface MessageDeleted {
  readonly _tag: "MessageDeleted";
  readonly messages: ReadonlyArray<Message>;
  readonly change: number;
}

export interface SlackSyncRetried {
  readonly _tag: "SlackSyncRetried";
  readonly queued: number;
}

export interface ChannelReadPosition {
  readonly _tag: "ChannelReadPosition";
  readonly channelId: string;
  readonly lastReadSequence: number;
}

export interface ChannelUnreadPosition {
  readonly _tag: "ChannelUnreadPosition";
  readonly channelId: string;
  readonly markId: string;
  readonly lastReadSequence: number;
  readonly latestSequence: number;
  readonly unreadCount: number;
  readonly mentionCount: number;
}

export interface ThreadReadPosition {
  readonly _tag: "ThreadReadPosition";
  readonly channelId: string;
  readonly parentMessageId: string;
  readonly lastSeenSequence: number;
}

export interface ThreadFollowState {
  readonly _tag: "ThreadFollowState";
  readonly channelId: string;
  readonly parentMessageId: string;
  readonly following: boolean;
  readonly lastSeenSequence: number;
}

export interface FollowedThreadLatestReply {
  readonly messageId: string;
  readonly sequence: number;
  readonly author: MessageAuthor | null;
  readonly slackAuthor: SlackAuthor | null;
  readonly excerpt: string;
  readonly excerptCut: boolean;
  readonly createdAt: string;
  readonly fileCount: number;
}

/** One thread the person follows, with where it is, for Home › Threads. */
export interface FollowedThreadItem {
  readonly channelId: string;
  readonly channelKind: "channel" | "conversation";
  readonly channelName: string | null;
  readonly channelVisibility: "public" | "private";
  readonly people: ReadonlyArray<ConversationPerson>;
  readonly slackPeople: ReadonlyArray<ConversationSlackPerson>;
  readonly parentMessageId: string;
  readonly parentSequence: number;
  readonly parentAuthor: MessageAuthor | null;
  readonly parentSlackAuthor: SlackAuthor | null;
  readonly parentExcerpt: string;
  readonly parentExcerptCut: boolean;
  readonly parentCreatedAt: string;
  readonly parentFileCount: number;
  readonly replyCount: number;
  readonly lastReplyAt: string;
  readonly lastReplySequence: number;
  readonly lastSeenSequence: number;
  readonly recentRepliers: ReadonlyArray<ThreadReplier>;
  readonly latestReply: FollowedThreadLatestReply | null;
  readonly following: boolean;
  readonly hasNew: boolean;
}

export interface FollowedThreadsCursor {
  readonly lastReplyAt: string;
  readonly parentMessageId: string;
}

export interface FollowedThreadList {
  readonly _tag: "FollowedThreadList";
  readonly threads: ReadonlyArray<FollowedThreadItem>;
  readonly hasMore: boolean;
  readonly hasUnread: boolean;
  readonly nextBefore: FollowedThreadsCursor | null;
}

export interface ChannelMember {
  readonly _tag: "ChannelMember";
  readonly userId: string;
  readonly name: string;
  readonly image: string | null;
  readonly role: WorkspaceRole;
}

/** Someone only in Slack whom a Slack-linked channel's messages may mention. */
export interface ChannelSlackPerson extends ConversationSlackPerson {
  readonly inChannel: boolean;
}

export interface ChannelMemberList {
  readonly _tag: "ChannelMemberList";
  readonly members: ReadonlyArray<ChannelMember>;
  readonly slackPeople?: ReadonlyArray<ChannelSlackPerson>;
  /** More Slack-only people than the list holds: search them as the person types. */
  readonly slackPeopleHasMore?: true;
}

export interface ChannelSlackPeopleList {
  readonly _tag: "ChannelSlackPeopleList";
  readonly slackPeople: ReadonlyArray<ChannelSlackPerson>;
}

export interface PublicChannelList {
  readonly _tag: "PublicChannelList";
  readonly channels: ReadonlyArray<Channel>;
}

const isPositive = (value: unknown): value is number => isIntAtLeast(value, 1);

const isCountFrom0 = (value: unknown): value is number => isIntAtLeast(value, 0);

const isStringValue = (value: unknown): value is string => typeof value === "string";

const readMessageAuthor = (value: unknown): MessageAuthor | null | undefined => {
  if (value === null) {
    return null;
  }
  if (!isRecord(value) || value["_tag"] !== "Person") {
    return undefined;
  }
  const { userId, name, image } = value;
  return typeof userId === "string" && typeof name === "string" && isStringOrNull(image)
    ? { _tag: "Person", userId, name, image }
    : undefined;
};

const readSlackAuthor = (value: unknown): SlackAuthor | null | undefined => {
  if (value === null) {
    return null;
  }
  if (!isRecord(value)) {
    return undefined;
  }
  const { slackPersonId, name, kind, company, hasPicture } = value;
  if (typeof slackPersonId !== "string" || typeof name !== "string") {
    return undefined;
  }
  if ((kind !== "person" && kind !== "app") || !isStringOrNull(company)) {
    return undefined;
  }
  return typeof hasPicture === "boolean"
    ? { slackPersonId, name, kind, company, hasPicture }
    : undefined;
};

const readReplier = (value: unknown): ThreadReplier | undefined => {
  if (!isRecord(value)) {
    return undefined;
  }
  const { userId, name, hasPicture } = value;
  if (typeof userId !== "string" || !isStringOrNull(name) || !isAbsentOr(hasPicture, isBoolean)) {
    return undefined;
  }
  return { userId, name };
};

/** `maxRecentRepliers` in `threadSummaries.ts`. */
const maxRepliers = 3;

const readRepliers = (value: unknown): Array<ThreadReplier> | undefined => {
  const repliers = readEach(value, readReplier);
  return repliers !== undefined && repliers.length <= maxRepliers ? repliers : undefined;
};

const readThreadSummary = (value: unknown): ThreadSummary | null | undefined => {
  if (value === null) {
    return null;
  }
  if (!isRecord(value)) {
    return undefined;
  }
  const { replyCount, lastReplyAt, lastReplySequence, following, lastSeenSequence } = value;
  if (!isPositive(replyCount) || !isDateTimeText(lastReplyAt) || !isPositive(lastReplySequence)) {
    return undefined;
  }
  if (!isAbsentOr(following, isBoolean) || !isAbsentOr(lastSeenSequence, isCountFrom0)) {
    return undefined;
  }
  const repliers =
    value["recentRepliers"] === undefined ? undefined : readRepliers(value["recentRepliers"]);
  if (value["recentRepliers"] !== undefined && repliers === undefined) {
    return undefined;
  }
  return {
    replyCount,
    lastReplyAt,
    lastReplySequence,
    ...(repliers === undefined ? {} : { recentRepliers: repliers }),
    ...(following === undefined ? {} : { following }),
    ...(lastSeenSequence === undefined ? {} : { lastSeenSequence }),
  };
};

const readReply = (value: unknown): MessageReply | null | undefined => {
  if (value === null) {
    return null;
  }
  if (!isRecord(value)) {
    return undefined;
  }
  const { parentMessageId, parentSequence, parentPosition, parentExcerpt } = value;
  const { parentExcerptCut, alsoInChannel } = value;
  if (!isUuid(parentMessageId) || !isPositive(parentSequence)) {
    return undefined;
  }
  if (!isAbsentOr(parentPosition, isPositive) || typeof parentExcerpt !== "string") {
    return undefined;
  }
  if (typeof parentExcerptCut !== "boolean" || typeof alsoInChannel !== "boolean") {
    return undefined;
  }
  const thread = readThreadSummary(value["thread"]);
  if (thread === undefined || thread === null) {
    return undefined;
  }
  return {
    parentMessageId,
    parentSequence,
    parentExcerpt,
    parentExcerptCut,
    alsoInChannel,
    thread,
  };
};

const readNamedPerson = (
  value: unknown,
): { readonly userId: string; readonly name: string } | undefined => {
  if (!isRecord(value)) {
    return undefined;
  }
  const { userId, name } = value;
  return typeof userId === "string" && typeof name === "string" ? { userId, name } : undefined;
};

const readMentionPerson = (value: unknown): MessageMentionPerson | undefined => {
  const person = readNamedPerson(value);
  if (person === undefined || !isRecord(value)) {
    return undefined;
  }
  const { slack } = value;
  if (slack === undefined) {
    return person;
  }
  return slack === true ? { ...person, slack } : undefined;
};

const readMentions = (value: unknown): MessageMentions | null | undefined => {
  if (value === null) {
    return null;
  }
  if (!isRecord(value)) {
    return undefined;
  }
  const people = readEach(value["people"], readMentionPerson);
  const { channel, here } = value;
  return people !== undefined && typeof channel === "boolean" && typeof here === "boolean"
    ? { people, channel, here }
    : undefined;
};

const readReaction = (value: unknown): MessageReaction | undefined => {
  if (!isRecord(value)) {
    return undefined;
  }
  const { emoji, count, reacted } = value;
  const people = readEach(value["people"], readNamedPerson);
  // `ShownEmoji`: only its shape, so an emoji newer than this phone still reads.
  if (typeof emoji !== "string" || emoji.length === 0 || emoji.length > 64) {
    return undefined;
  }
  return isCountFrom0(count) && typeof reacted === "boolean" && people !== undefined
    ? { emoji, count, reacted, people }
    : undefined;
};

const readEvent = (value: unknown): MessageEvent | null | undefined => {
  if (value === null) {
    return null;
  }
  if (!isRecord(value)) {
    return undefined;
  }
  if (value["_tag"] === "PeopleAdded") {
    const people = readEach(value["people"], readNamedPerson);
    const { sharedHistory } = value;
    return people !== undefined && typeof sharedHistory === "boolean"
      ? { _tag: "PeopleAdded", people, sharedHistory }
      : undefined;
  }
  if (value["_tag"] === "SlackLinked") {
    const { slackChannelName, automatic } = value;
    if (typeof slackChannelName !== "string" || (automatic !== undefined && automatic !== true)) {
      return undefined;
    }
    return automatic === true
      ? { _tag: "SlackLinked", slackChannelName, automatic }
      : { _tag: "SlackLinked", slackChannelName };
  }
  return undefined;
};

const readLinkPreview = (value: unknown): LinkPreview | undefined => {
  if (!isRecord(value)) {
    return undefined;
  }
  const { position, url, state, source, siteName, title, description, hasImage, hasIcon } = value;
  if (!isCountFrom0(position) || typeof url !== "string") {
    return undefined;
  }
  if ((state !== "loading" && state !== "ready") || (source !== "page" && source !== "slack")) {
    return undefined;
  }
  if (typeof hasImage !== "boolean" || typeof hasIcon !== "boolean") {
    return undefined;
  }
  if (
    !isAbsentOr(siteName, isStringValue) ||
    !isAbsentOr(title, isStringValue) ||
    !isAbsentOr(description, isStringValue)
  ) {
    return undefined;
  }
  return {
    position,
    url,
    state,
    source,
    ...(siteName === undefined ? {} : { siteName }),
    ...(title === undefined ? {} : { title }),
    ...(description === undefined ? {} : { description }),
    hasImage,
    hasIcon,
  };
};

const isIntOrNull = (value: unknown): value is number | null =>
  value === null || (typeof value === "number" && Number.isInteger(value));

const isFileKindValue = (value: unknown): value is FileKind | null =>
  value === null || fileKinds.some((kind) => kind === value);

const isInt = (item: unknown): item is number => typeof item === "number" && Number.isInteger(item);

const readFileMedia = (value: unknown): MessageFileMedia | undefined => {
  if (!isRecord(value)) {
    return undefined;
  }
  const { kind, durationMillis, pages } = value;
  if (typeof kind !== "string" || !isAbsentOr(durationMillis, isInt) || !isAbsentOr(pages, isInt)) {
    return undefined;
  }
  return {
    kind,
    ...(durationMillis === undefined ? {} : { durationMillis }),
    ...(pages === undefined ? {} : { pages }),
  };
};

/** One file of a message, or of a completed upload's answer. */
export const readMessageFile = (value: unknown): MessageFile | undefined => {
  if (!isRecord(value)) {
    return undefined;
  }
  const { id, name, size, kind, width, height, hasPreview } = value;
  if (!isUuid(id) || typeof name !== "string" || !isPositive(size)) {
    return undefined;
  }
  if (!isFileKindValue(kind) || !isIntOrNull(width) || !isIntOrNull(height)) {
    return undefined;
  }
  if (typeof hasPreview !== "boolean") {
    return undefined;
  }
  const media = optionalField(value["media"], readFileMedia);
  if (media === false) {
    return undefined;
  }
  return {
    id,
    name,
    size,
    kind,
    width,
    height,
    hasPreview,
    ...(media.present ? { media: media.value } : {}),
  };
};

/** The longest `SlackFile.reason` read (`slackFileReasonMaxLength` in `Messages.ts`). */
const slackFileReasonMaxLength = 64;

const readSlackFile = (value: unknown): SlackFile | undefined => {
  if (!isRecord(value)) {
    return undefined;
  }
  const { position, name, size, state, link, downloadable, reason } = value;
  if (!isCountFrom0(position) || position >= slackFilesPerMessage) {
    return undefined;
  }
  if (typeof name !== "string" || name.length > fileNameMaxLength) {
    return undefined;
  }
  if (size !== null && !isCountFrom0(size)) {
    return undefined;
  }
  if (!slackFileStates.some((known) => known === state)) {
    return undefined;
  }
  if (link !== null && (typeof link !== "string" || link.length > slackFileLinkMaxLength)) {
    return undefined;
  }
  if (!isAbsentOr(downloadable, isBoolean)) {
    return undefined;
  }
  if (
    reason !== undefined &&
    (typeof reason !== "string" || reason.length > slackFileReasonMaxLength)
  ) {
    return undefined;
  }
  return {
    position,
    name,
    size,
    state: state === "copying" ? "copying" : "in-slack",
    link,
    ...(downloadable === undefined ? {} : { downloadable }),
    ...(reason === undefined ? {} : { reason }),
  };
};

const readSlackFiles = (value: unknown): Array<SlackFile> | undefined => {
  const files = readEach(value, readSlackFile);
  return files === undefined || files.length > slackFilesPerMessage ? undefined : files;
};

/** A message's files: at most `maxFilesPerMessage`, each read by {@link readMessageFile}. */
export const readMessageFiles = (value: unknown): Array<MessageFile> | undefined => {
  const files = readEach(value, readMessageFile);
  return files === undefined || files.length > maxFilesPerMessage ? undefined : files;
};

const isPositiveOrNull = (value: unknown): value is number | null =>
  value === null || isPositive(value);

/** The optional flags and short fields of a message, checked and copied when present. */
const messageExtras = (body: Record<string, unknown>) => {
  const checks: ReadonlyArray<readonly [string, (value: unknown) => boolean]> = [
    ["sentByAgent", isStringValue],
    ["mentionsReader", isBoolean],
    ["editedAt", isDateTimeOrNull],
    ["change", isPositiveOrNull],
    ["deletedAt", isDateTimeOrNull],
    ["filesNotCopied", isCountFrom0],
    ["fromSlack", isBoolean],
    ["slackNotSent", isBoolean],
    ["slackNotSentReason", isStringValue],
    ["slackPending", isBoolean],
  ];
  const extras: Record<string, unknown> = {};
  for (const [key, check] of checks) {
    const value = body[key];
    if (value === undefined) {
      continue;
    }
    if (!check(value)) {
      return undefined;
    }
    extras[key] = value;
  }
  return extras;
};

const readDocSharedCard = (value: unknown): DocSharedCard | undefined => {
  if (!isRecord(value)) {
    return undefined;
  }
  const { docId, title, role } = value;
  return typeof docId === "string" && typeof title === "string" && isDocAccessRole(role)
    ? { docId, title, role }
    : undefined;
};

/** A message's pin (`MessagePin`), or `undefined` when it cannot be read. */
export const readMessagePin = (value: unknown): MessagePin | undefined => {
  if (!isRecord(value)) {
    return undefined;
  }
  const { pinnedByUserId, pinnedByName, pinnedAt } = value;
  return isStringOrNull(pinnedByUserId) && isStringOrNull(pinnedByName) && isDateTimeText(pinnedAt)
    ? { pinnedByUserId, pinnedByName, pinnedAt }
    : undefined;
};

const readNullablePin = (value: unknown): MessagePin | null | undefined =>
  value === null ? null : readMessagePin(value);

export const readMessage = (body: unknown): Message | undefined => {
  if (!isRecord(body) || body["_tag"] !== "Message") {
    return undefined;
  }
  const { id, channelId, sequence, position, clientMessageId, text, createdAt } = body;
  if (!isUuid(id) || !isUuid(channelId) || !isPositive(sequence) || !isUuid(clientMessageId)) {
    return undefined;
  }
  if (!isAbsentOr(position, isPositive) || typeof text !== "string") {
    return undefined;
  }
  if (!isDateTimeText(createdAt)) {
    return undefined;
  }
  const author = readMessageAuthor(body["author"]);
  const event = readEvent(body["event"]);
  const thread = readThreadSummary(body["thread"]);
  const reply = readReply(body["reply"]);
  const extras = messageExtras(body);
  const mentions = optionalField(body["mentions"], readMentions);
  const reactions = optionalField(body["reactions"], (value) => readEach(value, readReaction));
  const files = optionalField(body["files"], readMessageFiles);
  const slackFiles = optionalField(body["slackFiles"], readSlackFiles);
  const slackAuthor = optionalField(body["slackAuthor"], readSlackAuthor);
  const previews = optionalField(body["linkPreviews"], (value) => readEach(value, readLinkPreview));
  const docShared = optionalField(body["docShared"], readDocSharedCard);
  const pinned = optionalField(body["pinned"], readNullablePin);
  const { isSaved } = body;
  if (
    !isAbsentOr(isSaved, isBoolean) ||
    pinned === false ||
    author === undefined ||
    event === undefined ||
    thread === undefined ||
    reply === undefined ||
    extras === undefined ||
    mentions === false ||
    reactions === false ||
    files === false ||
    slackFiles === false ||
    slackAuthor === false ||
    previews === false ||
    docShared === false
  ) {
    return undefined;
  }
  return {
    _tag: "Message",
    id,
    channelId,
    sequence,
    ...(position === undefined ? {} : { position }),
    clientMessageId,
    author,
    text,
    createdAt,
    event,
    thread,
    reply,
    ...(mentions.present ? { mentions: mentions.value } : {}),
    ...(reactions.present ? { reactions: reactions.value } : {}),
    ...(files.present ? { files: files.value } : {}),
    ...(slackFiles.present ? { slackFiles: slackFiles.value } : {}),
    ...(slackAuthor.present ? { slackAuthor: slackAuthor.value } : {}),
    ...(previews.present ? { linkPreviews: previews.value } : {}),
    ...(docShared.present ? { docShared: docShared.value } : {}),
    ...(pinned.present && pinned.value !== null ? { pinned: pinned.value } : {}),
    ...(isSaved === true ? { isSaved } : {}),
    ...extras,
  };
};

const readMessages = (value: unknown) => readEach(value, readMessage);

export const readMessagePage = (body: unknown): MessagePage | undefined => {
  if (!isRecord(body) || body["_tag"] !== "MessagePage") {
    return undefined;
  }
  const messages = readMessages(body["messages"]);
  const { latestSequence, latestChange, latestPosition, hasMore } = body;
  if (messages === undefined || !isCountFrom0(latestSequence) || typeof hasMore !== "boolean") {
    return undefined;
  }
  if (!isAbsentOr(latestChange, isCountFrom0) || !isAbsentOr(latestPosition, isCountFrom0)) {
    return undefined;
  }
  return {
    _tag: "MessagePage",
    messages,
    latestSequence,
    ...(latestChange === undefined ? {} : { latestChange }),
    ...(latestPosition === undefined ? {} : { latestPosition }),
    hasMore,
  };
};

export const readThreadPage = (body: unknown): ThreadPage | undefined => {
  if (!isRecord(body) || body["_tag"] !== "ThreadPage") {
    return undefined;
  }
  const parent = readMessage(body["parent"]);
  const replies = readMessages(body["replies"]);
  const { latestSequence, latestChange, latestPosition, hasMore } = body;
  if (parent === undefined || replies === undefined || !isPositive(latestSequence)) {
    return undefined;
  }
  if (!isAbsentOr(latestChange, isCountFrom0) || !isAbsentOr(latestPosition, isCountFrom0)) {
    return undefined;
  }
  return typeof hasMore === "boolean"
    ? {
        _tag: "ThreadPage",
        parent,
        replies,
        latestSequence,
        ...(latestChange === undefined ? {} : { latestChange }),
        hasMore,
      }
    : undefined;
};

export const readMessageChanges = (body: unknown): MessageChanges | undefined => {
  if (!isRecord(body) || body["_tag"] !== "MessageChanges") {
    return undefined;
  }
  const messages = readMessages(body["messages"]);
  const { latestChange, hasMore } = body;
  return messages !== undefined && isCountFrom0(latestChange) && typeof hasMore === "boolean"
    ? { _tag: "MessageChanges", messages, latestChange, hasMore }
    : undefined;
};

export const readMessageSent = (body: unknown): MessageSent | undefined => {
  if (!isRecord(body) || body["_tag"] !== "MessageSent") {
    return undefined;
  }
  const message = readMessage(body["message"]);
  const { latestSequence, latestPosition } = body;
  if (message === undefined || !isCountFrom0(latestSequence)) {
    return undefined;
  }
  return isAbsentOr(latestPosition, isCountFrom0)
    ? { _tag: "MessageSent", message, latestSequence }
    : undefined;
};

/** A reader for an answer that is a tag and one message. */
export const readMessageAnswer =
  <Tag extends "MessageEdited" | "MessageReactionChanged">(tag: Tag) =>
  (body: unknown): MessageAnswer<Tag> | undefined => {
    if (!isRecord(body) || body["_tag"] !== tag) {
      return undefined;
    }
    const message = readMessage(body["message"]);
    return message === undefined ? undefined : { _tag: tag, message };
  };

export const readMessageDeleted = (body: unknown): MessageDeleted | undefined => {
  if (!isRecord(body) || body["_tag"] !== "MessageDeleted") {
    return undefined;
  }
  const messages = readMessages(body["messages"]);
  const { change } = body;
  return messages !== undefined && isPositive(change)
    ? { _tag: "MessageDeleted", messages, change }
    : undefined;
};

export const readSlackSyncRetried = (body: unknown): SlackSyncRetried | undefined =>
  isRecord(body) && body["_tag"] === "SlackSyncRetried" && isCountFrom0(body["queued"])
    ? { _tag: "SlackSyncRetried", queued: body["queued"] }
    : undefined;

export const readChannelReadPosition = (body: unknown): ChannelReadPosition | undefined => {
  if (!isRecord(body) || body["_tag"] !== "ChannelReadPosition") {
    return undefined;
  }
  const { channelId, lastReadSequence } = body;
  return isUuid(channelId) && isCountFrom0(lastReadSequence)
    ? { _tag: "ChannelReadPosition", channelId, lastReadSequence }
    : undefined;
};

export const readChannelUnreadPosition = (body: unknown): ChannelUnreadPosition | undefined => {
  if (!isRecord(body) || body["_tag"] !== "ChannelUnreadPosition") {
    return undefined;
  }
  const { channelId, markId, lastReadSequence, latestSequence, unreadCount, mentionCount } = body;
  if (!isUuid(channelId) || !isUuid(markId)) {
    return undefined;
  }
  if (!isCountFrom0(lastReadSequence) || !isCountFrom0(latestSequence)) {
    return undefined;
  }
  return isCount(unreadCount) && isCount(mentionCount)
    ? {
        _tag: "ChannelUnreadPosition",
        channelId,
        markId,
        lastReadSequence,
        latestSequence,
        unreadCount,
        mentionCount,
      }
    : undefined;
};

export const readThreadReadPosition = (body: unknown): ThreadReadPosition | undefined => {
  if (!isRecord(body) || body["_tag"] !== "ThreadReadPosition") {
    return undefined;
  }
  const { channelId, parentMessageId, lastSeenSequence } = body;
  return isUuid(channelId) && isUuid(parentMessageId) && isCountFrom0(lastSeenSequence)
    ? { _tag: "ThreadReadPosition", channelId, parentMessageId, lastSeenSequence }
    : undefined;
};

export const readThreadFollowState = (body: unknown): ThreadFollowState | undefined => {
  if (!isRecord(body) || body["_tag"] !== "ThreadFollowState") {
    return undefined;
  }
  const { channelId, parentMessageId, following, lastSeenSequence } = body;
  if (!isUuid(channelId) || !isUuid(parentMessageId)) {
    return undefined;
  }
  return typeof following === "boolean" && isCountFrom0(lastSeenSequence)
    ? { _tag: "ThreadFollowState", channelId, parentMessageId, following, lastSeenSequence }
    : undefined;
};

const readLatestReply = (value: unknown): FollowedThreadLatestReply | null | undefined => {
  if (value === null) {
    return null;
  }
  if (!isRecord(value)) {
    return undefined;
  }
  const { messageId, sequence, excerpt, excerptCut, createdAt, fileCount } = value;
  const author = readMessageAuthor(value["author"]);
  const slackAuthor = readSlackAuthor(value["slackAuthor"]);
  if (!isUuid(messageId) || !isPositive(sequence) || author === undefined) {
    return undefined;
  }
  if (slackAuthor === undefined || typeof excerpt !== "string") {
    return undefined;
  }
  if (typeof excerptCut !== "boolean" || !isDateTimeText(createdAt) || !isCountFrom0(fileCount)) {
    return undefined;
  }
  return { messageId, sequence, author, slackAuthor, excerpt, excerptCut, createdAt, fileCount };
};

/** The place fields of a followed thread (`placeFields` in `Threads.ts`). */
const readThreadPlace = (
  value: Record<string, unknown>,
):
  | Pick<
      FollowedThreadItem,
      "channelId" | "channelKind" | "channelName" | "channelVisibility" | "people" | "slackPeople"
    >
  | undefined => {
  const { channelId, channelKind, channelName, channelVisibility } = value;
  if (!isUuid(channelId) || (channelKind !== "channel" && channelKind !== "conversation")) {
    return undefined;
  }
  if (!isStringOrNull(channelName)) {
    return undefined;
  }
  if (channelVisibility !== "public" && channelVisibility !== "private") {
    return undefined;
  }
  const people = readEach(value["people"], readConversationPerson);
  const slackPeople = readEach(value["slackPeople"], readConversationSlackPerson);
  return people === undefined || slackPeople === undefined
    ? undefined
    : { channelId, channelKind, channelName, channelVisibility, people, slackPeople };
};

const readFollowedThread = (value: unknown): FollowedThreadItem | undefined => {
  if (!isRecord(value)) {
    return undefined;
  }
  const place = readThreadPlace(value);
  const { parentMessageId, parentSequence, parentExcerpt, parentExcerptCut } = value;
  const { parentCreatedAt, parentFileCount, replyCount, lastReplyAt, lastReplySequence } = value;
  const { lastSeenSequence, following, hasNew } = value;
  const parentAuthor = readMessageAuthor(value["parentAuthor"]);
  const parentSlackAuthor = readSlackAuthor(value["parentSlackAuthor"]);
  const recentRepliers = readRepliers(value["recentRepliers"]);
  const latestReply = readLatestReply(value["latestReply"]);
  if (place === undefined || !isUuid(parentMessageId) || !isPositive(parentSequence)) {
    return undefined;
  }
  if (parentAuthor === undefined || parentSlackAuthor === undefined) {
    return undefined;
  }
  if (typeof parentExcerpt !== "string" || typeof parentExcerptCut !== "boolean") {
    return undefined;
  }
  if (!isDateTimeText(parentCreatedAt) || !isCountFrom0(parentFileCount)) {
    return undefined;
  }
  if (!isPositive(replyCount) || !isDateTimeText(lastReplyAt) || !isPositive(lastReplySequence)) {
    return undefined;
  }
  if (!isCountFrom0(lastSeenSequence) || recentRepliers === undefined) {
    return undefined;
  }
  if (latestReply === undefined || typeof following !== "boolean" || typeof hasNew !== "boolean") {
    return undefined;
  }
  return {
    ...place,
    parentMessageId,
    parentSequence,
    parentAuthor,
    parentSlackAuthor,
    parentExcerpt,
    parentExcerptCut,
    parentCreatedAt,
    parentFileCount,
    replyCount,
    lastReplyAt,
    lastReplySequence,
    lastSeenSequence,
    recentRepliers,
    latestReply,
    following,
    hasNew,
  };
};

const readThreadsCursor = (value: unknown): FollowedThreadsCursor | null | undefined => {
  if (value === null) {
    return null;
  }
  if (!isRecord(value)) {
    return undefined;
  }
  const { lastReplyAt, parentMessageId } = value;
  return typeof lastReplyAt === "string" && isUuid(parentMessageId)
    ? { lastReplyAt, parentMessageId }
    : undefined;
};

export const readFollowedThreadList = (body: unknown): FollowedThreadList | undefined => {
  if (!isRecord(body) || body["_tag"] !== "FollowedThreadList") {
    return undefined;
  }
  const threads = readEach(body["threads"], readFollowedThread);
  const nextBefore = readThreadsCursor(body["nextBefore"]);
  const { hasMore, hasUnread } = body;
  if (threads === undefined || nextBefore === undefined) {
    return undefined;
  }
  return typeof hasMore === "boolean" && typeof hasUnread === "boolean"
    ? { _tag: "FollowedThreadList", threads, hasMore, hasUnread, nextBefore }
    : undefined;
};

const readChannelMember = (value: unknown): ChannelMember | undefined => {
  if (!isRecord(value) || value["_tag"] !== "ChannelMember") {
    return undefined;
  }
  const { userId, name, image, role, joinedAt } = value;
  if (typeof userId !== "string" || typeof name !== "string" || !isStringOrNull(image)) {
    return undefined;
  }
  return isWorkspaceRole(role) && isDateTimeText(joinedAt)
    ? { _tag: "ChannelMember", userId, name, image, role }
    : undefined;
};

const readChannelSlackPerson = (value: unknown): ChannelSlackPerson | undefined => {
  const person = readConversationSlackPerson(value);
  if (person === undefined || !isRecord(value)) {
    return undefined;
  }
  const { inChannel } = value;
  return typeof inChannel === "boolean" ? { ...person, inChannel } : undefined;
};

export const readChannelMemberList = (body: unknown): ChannelMemberList | undefined => {
  if (!isRecord(body) || body["_tag"] !== "ChannelMemberList") {
    return undefined;
  }
  const members = readEach(body["members"], readChannelMember);
  const slackPeople = optionalField(body["slackPeople"], (value) =>
    readEach(value, readChannelSlackPerson),
  );
  const { slackPeopleHasMore } = body;
  if (members === undefined || slackPeople === false) {
    return undefined;
  }
  if (slackPeopleHasMore !== undefined && slackPeopleHasMore !== true) {
    return undefined;
  }
  return {
    _tag: "ChannelMemberList",
    members,
    ...(slackPeople.present ? { slackPeople: slackPeople.value } : {}),
    ...(slackPeopleHasMore === true ? { slackPeopleHasMore } : {}),
  };
};

export const readChannelSlackPeopleList = (body: unknown): ChannelSlackPeopleList | undefined => {
  if (!isRecord(body) || body["_tag"] !== "ChannelSlackPeopleList") {
    return undefined;
  }
  const slackPeople = readEach(body["slackPeople"], readChannelSlackPerson);
  return slackPeople === undefined ? undefined : { _tag: "ChannelSlackPeopleList", slackPeople };
};

export const readPublicChannelList = (body: unknown): PublicChannelList | undefined => {
  if (!isRecord(body) || body["_tag"] !== "PublicChannelList") {
    return undefined;
  }
  const channels = readEach(body["channels"], readChannel);
  return channels === undefined ? undefined : { _tag: "PublicChannelList", channels };
};

/*
 * The Inbox (`Inbox.ts`), notification settings (`NotificationSettings.ts`)
 * and push devices (`PushDevices.ts`).
 */

/** The kinds of Inbox item about a message, marked read by channel and message. */
export type InboxMessageItemKind = (typeof inboxMessageItemKinds)[number];

/** Where an Inbox page continues: hand back the page's `nextBefore` unchanged. */
export interface InboxCursor {
  readonly activityAt: string;
  readonly itemKey: string;
}

/** What every Inbox item has: its key, its time, whether it is unread, and where it is. */
interface InboxItemFields extends Pick<
  FollowedThreadItem,
  "channelId" | "channelKind" | "channelName" | "channelVisibility" | "people" | "slackPeople"
> {
  readonly itemKey: string;
  readonly activityAt: string;
  readonly isUnread: boolean;
}

export interface InboxMention extends InboxItemFields {
  readonly _tag: "InboxMention";
  readonly messageId: string;
  readonly sequence: number;
  readonly parentMessageId: string | null;
  readonly mentionKind: "direct" | "channel" | "here";
  readonly author: MessageAuthor | null;
  readonly slackAuthor: SlackAuthor | null;
  readonly excerpt: string;
  readonly excerptCut: boolean;
  readonly createdAt: string;
  readonly fileCount: number;
}

export interface InboxThread
  extends
    InboxItemFields,
    Pick<
      FollowedThreadItem,
      | "parentMessageId"
      | "parentSequence"
      | "parentAuthor"
      | "parentSlackAuthor"
      | "parentExcerpt"
      | "parentExcerptCut"
      | "parentCreatedAt"
      | "parentFileCount"
      | "replyCount"
      | "lastReplyAt"
      | "lastReplySequence"
      | "lastSeenSequence"
      | "recentRepliers"
      | "latestReply"
    > {
  readonly _tag: "InboxThread";
}

export interface InboxReactionEmoji {
  readonly emoji: string;
  readonly count: number;
}

export interface InboxReaction extends InboxItemFields {
  readonly _tag: "InboxReaction";
  readonly messageId: string;
  readonly messageSequence: number;
  readonly parentMessageId: string | null;
  readonly messageExcerpt: string;
  readonly messageExcerptCut: boolean;
  readonly messageFileCount: number;
  readonly emojis: ReadonlyArray<InboxReactionEmoji>;
  readonly reactors: ReadonlyArray<{ readonly userId: string; readonly name: string }>;
  readonly totalReactorCount: number;
  readonly lastReactedAt: string;
}

/**
 * A doc comment that concerns the person, by its newest such comment or
 * reply. It has no channel: it opens the doc, which this app cannot yet.
 */
export interface InboxDocComment {
  readonly _tag: "InboxDocComment";
  readonly itemKey: string;
  readonly activityAt: string;
  readonly isUnread: boolean;
  readonly docId: string;
  readonly docTitle: string;
  readonly commentId: string;
  readonly reason: DocCommentInboxReason;
  readonly author: MessageAuthor;
  readonly quote: string;
  readonly excerpt: string;
  readonly excerptCut: boolean;
  readonly replyCount: number;
}

/**
 * Someone else turned on the public link of a doc the person owns. It has
 * no channel: it opens the doc, which this app cannot yet.
 */
export interface InboxDocPublicLink {
  readonly _tag: "InboxDocPublicLink";
  readonly itemKey: string;
  readonly activityAt: string;
  readonly isUnread: boolean;
  readonly docId: string;
  readonly docTitle: string;
  readonly enabledBy: MessageAuthor;
}

/** A message the person saved whose reminder has fired, at `activityAt`. */
export interface InboxSavedReminder extends InboxItemFields {
  readonly _tag: "InboxSavedReminder";
  readonly savedItemId: string;
  readonly messageId: string;
  readonly sequence: number;
  readonly parentMessageId: string | null;
  readonly author: MessageAuthor | null;
  readonly slackAuthor: SlackAuthor | null;
  readonly excerpt: string;
  readonly excerptCut: boolean;
  readonly createdAt: string;
  readonly fileCount: number;
  /** A doc card, whose excerpt is empty; `null` for any other message. */
  readonly docShared: DocSharedCard | null;
}

export type InboxItem =
  | InboxMention
  | InboxThread
  | InboxReaction
  | InboxDocComment
  | InboxDocPublicLink
  | InboxSavedReminder;

export interface InboxPage {
  readonly _tag: "InboxPage";
  readonly items: ReadonlyArray<InboxItem>;
  readonly hasMore: boolean;
  readonly nextBefore: InboxCursor | null;
  /** Unread items of the whole Inbox, whatever page or filter was asked. */
  readonly unreadCount: number;
}

export type InboxItemRead =
  | {
      readonly _tag: "InboxItemRead";
      readonly kind: InboxMessageItemKind;
      readonly channelId: string;
      readonly messageId: string;
      readonly unreadCount: number;
    }
  | {
      readonly _tag: "InboxItemRead";
      readonly kind: "doc_comment";
      readonly docId: string;
      readonly commentId: string;
      readonly unreadCount: number;
    }
  | {
      readonly _tag: "InboxItemRead";
      readonly kind: "doc_public_link";
      readonly docId: string;
      readonly unreadCount: number;
    };

export interface InboxMarkedAllRead {
  readonly _tag: "InboxMarkedAllRead";
  readonly markedAllReadAt: string;
  readonly unreadCount: number;
}

export type NotifyAbout = (typeof notifyAboutValues)[number];

/**
 * The account's notification settings as the server answers them:
 * `notifyReactions` and `pausedUntil` came later, so either may be missing
 * from an older server's answer.
 */
export interface NotificationSettings {
  readonly _tag: "NotificationSettings";
  readonly notifyAbout: NotifyAbout;
  readonly showMessage: boolean;
  readonly playSound: boolean;
  readonly notifyReactions?: boolean;
  readonly pausedUntil?: string | null;
}

export interface ChannelNotifySaved {
  readonly _tag: "ChannelNotifySaved";
  readonly channelId: string;
  readonly setting: ChannelNotify;
}

const isInboxMessageItemKind = (value: unknown): value is InboxMessageItemKind =>
  inboxMessageItemKinds.some((kind) => kind === value);

const isDocCommentInboxReason = (value: unknown): value is DocCommentInboxReason =>
  docCommentInboxReasons.some((reason) => reason === value);

/** `ShownEmoji`: only its shape, so an emoji newer than this phone still reads. */
const isShownEmojiShape = (value: unknown): value is string =>
  typeof value === "string" && value.length > 0 && value.length <= 64;

const readItemFields = (value: Record<string, unknown>): InboxItemFields | undefined => {
  const place = readThreadPlace(value);
  const { itemKey, activityAt, isUnread } = value;
  if (place === undefined || typeof itemKey !== "string" || !isDateTimeText(activityAt)) {
    return undefined;
  }
  return typeof isUnread === "boolean" ? { ...place, itemKey, activityAt, isUnread } : undefined;
};

/** The message of a mention or a saved reminder. */
const readInboxMessage = (value: Record<string, unknown>) => {
  const { messageId, sequence, parentMessageId, excerpt, excerptCut } = value;
  const { createdAt, fileCount } = value;
  const author = readMessageAuthor(value["author"]);
  const slackAuthor = readSlackAuthor(value["slackAuthor"]);
  if (!isUuid(messageId) || !isPositive(sequence)) {
    return undefined;
  }
  if (parentMessageId !== null && !isUuid(parentMessageId)) {
    return undefined;
  }
  if (author === undefined || slackAuthor === undefined || typeof excerpt !== "string") {
    return undefined;
  }
  if (typeof excerptCut !== "boolean" || !isDateTimeText(createdAt) || !isCountFrom0(fileCount)) {
    return undefined;
  }
  return {
    messageId,
    sequence,
    parentMessageId,
    author,
    slackAuthor,
    excerpt,
    excerptCut,
    createdAt,
    fileCount,
  };
};

const readInboxMention = (value: Record<string, unknown>): InboxMention | undefined => {
  const fields = readItemFields(value);
  const message = readInboxMessage(value);
  const { mentionKind } = value;
  if (mentionKind !== "direct" && mentionKind !== "channel" && mentionKind !== "here") {
    return undefined;
  }
  return fields === undefined || message === undefined
    ? undefined
    : { _tag: "InboxMention", ...fields, ...message, mentionKind };
};

const readInboxSavedReminder = (value: Record<string, unknown>): InboxSavedReminder | undefined => {
  const fields = readItemFields(value);
  const message = readInboxMessage(value);
  const { savedItemId } = value;
  const docShared = value["docShared"] === null ? null : readDocSharedCard(value["docShared"]);
  if (!isUuid(savedItemId) || docShared === undefined) {
    return undefined;
  }
  return fields === undefined || message === undefined
    ? undefined
    : { _tag: "InboxSavedReminder", ...fields, ...message, savedItemId, docShared };
};

const readInboxThread = (value: Record<string, unknown>): InboxThread | undefined => {
  const fields = readItemFields(value);
  // The thread's preview fields are `FollowedThreadItem`'s, without `following` and `hasNew`.
  const thread = readFollowedThread({ ...value, following: true, hasNew: false });
  if (fields === undefined || thread === undefined) {
    return undefined;
  }
  return {
    _tag: "InboxThread",
    ...fields,
    parentMessageId: thread.parentMessageId,
    parentSequence: thread.parentSequence,
    parentAuthor: thread.parentAuthor,
    parentSlackAuthor: thread.parentSlackAuthor,
    parentExcerpt: thread.parentExcerpt,
    parentExcerptCut: thread.parentExcerptCut,
    parentCreatedAt: thread.parentCreatedAt,
    parentFileCount: thread.parentFileCount,
    replyCount: thread.replyCount,
    lastReplyAt: thread.lastReplyAt,
    lastReplySequence: thread.lastReplySequence,
    lastSeenSequence: thread.lastSeenSequence,
    recentRepliers: thread.recentRepliers,
    latestReply: thread.latestReply,
  };
};

const readReactionEmoji = (value: unknown): InboxReactionEmoji | undefined => {
  if (!isRecord(value)) {
    return undefined;
  }
  const { emoji, count } = value;
  return isShownEmojiShape(emoji) && isPositive(count) ? { emoji, count } : undefined;
};

const readInboxReaction = (value: Record<string, unknown>): InboxReaction | undefined => {
  const fields = readItemFields(value);
  const { messageId, messageSequence, parentMessageId, messageExcerpt, messageExcerptCut } = value;
  const { messageFileCount, totalReactorCount, lastReactedAt } = value;
  const emojis = readEach(value["emojis"], readReactionEmoji);
  const reactors = readEach(value["reactors"], readNamedPerson);
  if (fields === undefined || !isUuid(messageId) || !isPositive(messageSequence)) {
    return undefined;
  }
  if (parentMessageId !== null && !isUuid(parentMessageId)) {
    return undefined;
  }
  if (typeof messageExcerpt !== "string" || typeof messageExcerptCut !== "boolean") {
    return undefined;
  }
  if (!isCountFrom0(messageFileCount) || emojis === undefined || reactors === undefined) {
    return undefined;
  }
  if (reactors.length > inboxReactorsNamed || !isPositive(totalReactorCount)) {
    return undefined;
  }
  if (!isDateTimeText(lastReactedAt)) {
    return undefined;
  }
  return {
    _tag: "InboxReaction",
    ...fields,
    messageId,
    messageSequence,
    parentMessageId,
    messageExcerpt,
    messageExcerptCut,
    messageFileCount,
    emojis,
    reactors,
    totalReactorCount,
    lastReactedAt,
  };
};

const readInboxDocComment = (value: Record<string, unknown>): InboxDocComment | undefined => {
  const { itemKey, activityAt, isUnread, docId, docTitle, commentId, reason } = value;
  const { quote, excerpt, excerptCut, replyCount } = value;
  const author = readMessageAuthor(value["author"]);
  if (typeof itemKey !== "string" || !isDateTimeText(activityAt) || !isBoolean(isUnread)) {
    return undefined;
  }
  if (!isUuid(docId) || typeof docTitle !== "string" || !isUuid(commentId)) {
    return undefined;
  }
  if (!isDocCommentInboxReason(reason) || author === undefined || author === null) {
    return undefined;
  }
  if (typeof quote !== "string" || typeof excerpt !== "string" || !isBoolean(excerptCut)) {
    return undefined;
  }
  return isCountFrom0(replyCount)
    ? {
        _tag: "InboxDocComment",
        itemKey,
        activityAt,
        isUnread,
        docId,
        docTitle,
        commentId,
        reason,
        author,
        quote,
        excerpt,
        excerptCut,
        replyCount,
      }
    : undefined;
};

const readInboxDocPublicLink = (value: Record<string, unknown>): InboxDocPublicLink | undefined => {
  const { itemKey, activityAt, isUnread, docId, docTitle } = value;
  const enabledBy = readMessageAuthor(value["enabledBy"]);
  if (typeof itemKey !== "string" || !isDateTimeText(activityAt) || !isBoolean(isUnread)) {
    return undefined;
  }
  if (!isUuid(docId) || typeof docTitle !== "string") {
    return undefined;
  }
  return enabledBy === undefined || enabledBy === null
    ? undefined
    : {
        _tag: "InboxDocPublicLink",
        itemKey,
        activityAt,
        isUnread,
        docId,
        docTitle,
        enabledBy,
      };
};

export const readInboxItem = (value: unknown): InboxItem | undefined => {
  if (!isRecord(value)) {
    return undefined;
  }
  switch (value["_tag"]) {
    case "InboxMention":
      return readInboxMention(value);
    case "InboxThread":
      return readInboxThread(value);
    case "InboxReaction":
      return readInboxReaction(value);
    case "InboxDocComment":
      return readInboxDocComment(value);
    case "InboxDocPublicLink":
      return readInboxDocPublicLink(value);
    case "InboxSavedReminder":
      return readInboxSavedReminder(value);
    default:
      return undefined;
  }
};

const readInboxCursor = (value: unknown): InboxCursor | null | undefined => {
  if (value === null) {
    return null;
  }
  if (!isRecord(value)) {
    return undefined;
  }
  const { activityAt, itemKey } = value;
  return typeof activityAt === "string" && typeof itemKey === "string"
    ? { activityAt, itemKey }
    : undefined;
};

export const readInboxPage = (body: unknown): InboxPage | undefined => {
  if (!isRecord(body) || body["_tag"] !== "InboxPage") {
    return undefined;
  }
  const items = readEach(body["items"], readInboxItem);
  const nextBefore = readInboxCursor(body["nextBefore"]);
  const { hasMore, unreadCount } = body;
  if (items === undefined || nextBefore === undefined || typeof hasMore !== "boolean") {
    return undefined;
  }
  return isCountFrom0(unreadCount)
    ? { _tag: "InboxPage", items, hasMore, nextBefore, unreadCount }
    : undefined;
};

export const readInboxItemRead = (body: unknown): InboxItemRead | undefined => {
  if (!isRecord(body) || body["_tag"] !== "InboxItemRead") {
    return undefined;
  }
  const { kind, unreadCount } = body;
  if (!isCountFrom0(unreadCount)) {
    return undefined;
  }
  if (kind === "doc_comment") {
    const { docId, commentId } = body;
    return isUuid(docId) && isUuid(commentId)
      ? { _tag: "InboxItemRead", kind, docId, commentId, unreadCount }
      : undefined;
  }
  if (kind === "doc_public_link") {
    const { docId } = body;
    return isUuid(docId) ? { _tag: "InboxItemRead", kind, docId, unreadCount } : undefined;
  }
  const { channelId, messageId } = body;
  if (!isInboxMessageItemKind(kind) || !isUuid(channelId) || !isUuid(messageId)) {
    return undefined;
  }
  return { _tag: "InboxItemRead", kind, channelId, messageId, unreadCount };
};

export const readInboxMarkedAllRead = (body: unknown): InboxMarkedAllRead | undefined => {
  if (!isRecord(body) || body["_tag"] !== "InboxMarkedAllRead") {
    return undefined;
  }
  const { markedAllReadAt, unreadCount } = body;
  return isDateTimeText(markedAllReadAt) && isCountFrom0(unreadCount)
    ? { _tag: "InboxMarkedAllRead", markedAllReadAt, unreadCount }
    : undefined;
};

const isNotifyAbout = (value: unknown): value is NotifyAbout =>
  notifyAboutValues.some((choice) => choice === value);

/** `PausedUntil`: an ISO 8601 time in UTC, or `null`. */
const isPausedUntil = (value: unknown): value is string | null =>
  value === null || (typeof value === "string" && isUtcInstantText(value));

export const readNotificationSettings = (body: unknown): NotificationSettings | undefined => {
  if (!isRecord(body) || body["_tag"] !== "NotificationSettings") {
    return undefined;
  }
  const { notifyAbout, showMessage, playSound, notifyReactions, pausedUntil } = body;
  if (!isNotifyAbout(notifyAbout) || !isBoolean(showMessage) || !isBoolean(playSound)) {
    return undefined;
  }
  if (!isAbsentOr(notifyReactions, isBoolean) || !isAbsentOr(pausedUntil, isPausedUntil)) {
    return undefined;
  }
  return {
    _tag: "NotificationSettings",
    notifyAbout,
    showMessage,
    playSound,
    ...(notifyReactions === undefined ? {} : { notifyReactions }),
    ...(pausedUntil === undefined ? {} : { pausedUntil }),
  };
};

/** `AnalyticsPreference`: whether the account allows product analytics. */
export const readAnalyticsPreference = (body: unknown): boolean | undefined =>
  isRecord(body) && body["_tag"] === "AnalyticsPreference" && isBoolean(body["enabled"])
    ? body["enabled"]
    : undefined;

export const readChannelNotifySaved = (body: unknown): ChannelNotifySaved | undefined => {
  if (!isRecord(body) || body["_tag"] !== "ChannelNotifySaved") {
    return undefined;
  }
  const { channelId, setting } = body;
  return isUuid(channelId) && isChannelNotify(setting)
    ? { _tag: "ChannelNotifySaved", channelId, setting }
    : undefined;
};

const notificationSettingsKeys: ReadonlySet<string> = new Set([
  "__proto__",
  "_tag",
  "notifyAbout",
  "showMessage",
  "playSound",
  "notifyReactions",
  "pausedUntil",
]);

/**
 * The account's settings with every field a newer server sent that this
 * app does not know, so a save hands those back unchanged.
 */
export interface ServerNotificationSettings {
  readonly settings: NotificationSettings;
  readonly extra: Readonly<Record<string, unknown>>;
}

export const readServerNotificationSettings = (
  body: unknown,
): ServerNotificationSettings | undefined => {
  const settings = readNotificationSettings(body);
  if (settings === undefined || !isRecord(body)) {
    return undefined;
  }
  const extra: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(body)) {
    if (!notificationSettingsKeys.has(key)) {
      extra[key] = value;
    }
  }
  return { settings, extra };
};

/*
 * Workspace search (`Search.ts`): one page of one tab's hits. As above,
 * each check refuses a value of the wrong type and ignores fields the app
 * does not read; a hit of a kind this app does not know refuses the page,
 * as the Schema's union does.
 */

/** Where a page of results continues: hand back the page's `nextCursor` unchanged. */
export interface SearchCursor {
  readonly key: string;
  readonly id: string;
  readonly rank: string | null;
}

/** Where a message or file hit is (`placeFields` in `Threads.ts`). */
type SearchPlace = Pick<
  FollowedThreadItem,
  "channelId" | "channelKind" | "channelName" | "channelVisibility" | "people" | "slackPeople"
>;

export interface SearchMessageHit extends SearchPlace {
  readonly _tag: "SearchMessageHit";
  readonly messageId: string;
  readonly sequence: number;
  /** Its thread's parent for a reply, else `null`. */
  readonly parentMessageId: string | null;
  readonly author: MessageAuthor | null;
  readonly slackAuthor: SlackAuthor | null;
  readonly excerpt: string;
  readonly excerptCutBefore: boolean;
  readonly excerptCut: boolean;
  readonly createdAt: string;
  readonly replyCount: number;
  readonly fileCount: number;
  readonly hasLink: boolean;
  /** Pinned in its channel; missing from a server before pins, which reads as not. */
  readonly isPinned?: boolean;
}

export interface SearchFileHit extends SearchPlace {
  readonly _tag: "SearchFileHit";
  readonly fileId: string;
  readonly messageId: string;
  readonly sequence: number;
  readonly parentMessageId: string | null;
  readonly name: string;
  readonly kind: FileKind | null;
  readonly media: string | null;
  readonly fileType: SearchFileType;
  readonly size: number;
  readonly hasPreview: boolean;
  readonly author: MessageAuthor | null;
  readonly slackAuthor: SlackAuthor | null;
  readonly createdAt: string;
}

export interface SearchChannelHit {
  readonly _tag: "SearchChannelHit";
  readonly channelId: string;
  readonly name: string;
  readonly visibility: "public" | "private";
  readonly isGeneral: boolean;
  readonly isMember: boolean;
  readonly memberCount: number;
  readonly createdAt: string;
}

export interface SearchPersonHit {
  readonly _tag: "SearchPersonHit";
  readonly userId: string;
  readonly name: string;
  readonly image: string | null;
  readonly role: WorkspaceRole;
  readonly isSelf: boolean;
}

export interface SearchDocHit {
  readonly _tag: "SearchDocHit";
  readonly docId: string;
  /** As `Doc.kind`; left out by a server from before kinds, which reads as `doc`. */
  readonly kind: DocKind;
  readonly spaceId: string | null;
  readonly title: string;
  readonly ownerId: string;
  readonly ownerName: string;
  readonly isOwner: boolean;
  readonly isShared: boolean;
  readonly role: DocAccessRole;
  readonly sharedChannelNames: ReadonlyArray<string>;
  readonly excerpt: string;
  readonly excerptCutBefore: boolean;
  readonly excerptCut: boolean;
  readonly editedAt: string;
  readonly updatedAt: string;
}

export type SearchHit =
  SearchMessageHit | SearchDocHit | SearchFileHit | SearchChannelHit | SearchPersonHit;

export interface SearchResults {
  readonly _tag: "SearchResults";
  readonly tab: SearchTab;
  readonly hits: ReadonlyArray<SearchHit>;
  /** Where the next page starts; `null` on the last. */
  readonly nextCursor: SearchCursor | null;
}

const isSearchTabValue = (value: unknown): value is SearchTab =>
  searchTabs.some((tab) => tab === value);

const isSearchFileTypeValue = (value: unknown): value is SearchFileType =>
  searchFileTypes.some((fileType) => fileType === value);

const isFileKindOrNull = (value: unknown): value is FileKind | null =>
  value === null || fileKinds.some((kind) => kind === value);

const isUuidOrNull = (value: unknown): value is string | null => value === null || isUuid(value);

/** The fields a message hit and a file hit share: their message's place, author and time. */
const readSearchMessageFields = (value: Record<string, unknown>) => {
  const place = readThreadPlace(value);
  const author = readMessageAuthor(value["author"]);
  const slackAuthor = readSlackAuthor(value["slackAuthor"]);
  const { messageId, sequence, parentMessageId, createdAt } = value;
  if (place === undefined || author === undefined || slackAuthor === undefined) {
    return undefined;
  }
  if (!isUuid(messageId) || !isPositive(sequence) || !isUuidOrNull(parentMessageId)) {
    return undefined;
  }
  return isDateTimeText(createdAt)
    ? { ...place, messageId, sequence, parentMessageId, author, slackAuthor, createdAt }
    : undefined;
};

const readSearchMessageHit = (value: Record<string, unknown>): SearchMessageHit | undefined => {
  const fields = readSearchMessageFields(value);
  const { excerpt, excerptCutBefore, excerptCut, replyCount, fileCount, hasLink, isPinned } = value;
  if (fields === undefined || typeof excerpt !== "string" || !isAbsentOr(isPinned, isBoolean)) {
    return undefined;
  }
  if (!isBoolean(excerptCutBefore) || !isBoolean(excerptCut) || !isBoolean(hasLink)) {
    return undefined;
  }
  return isCountFrom0(replyCount) && isCountFrom0(fileCount)
    ? {
        _tag: "SearchMessageHit",
        ...fields,
        excerpt,
        excerptCutBefore,
        excerptCut,
        replyCount,
        fileCount,
        hasLink,
        ...(isPinned === undefined ? {} : { isPinned }),
      }
    : undefined;
};

const readSearchFileHit = (value: Record<string, unknown>): SearchFileHit | undefined => {
  const fields = readSearchMessageFields(value);
  const { fileId, name, kind, media, fileType, size, hasPreview } = value;
  if (fields === undefined || !isUuid(fileId) || typeof name !== "string") {
    return undefined;
  }
  if (!isFileKindOrNull(kind) || !isStringOrNull(media) || !isSearchFileTypeValue(fileType)) {
    return undefined;
  }
  return isPositive(size) && isBoolean(hasPreview)
    ? { _tag: "SearchFileHit", ...fields, fileId, name, kind, media, fileType, size, hasPreview }
    : undefined;
};

const readSearchChannelHit = (value: Record<string, unknown>): SearchChannelHit | undefined => {
  const { channelId, name, visibility, isGeneral, isMember, memberCount, createdAt } = value;
  if (!isUuid(channelId) || typeof name !== "string") {
    return undefined;
  }
  if ((visibility !== "public" && visibility !== "private") || !isBoolean(isGeneral)) {
    return undefined;
  }
  return isBoolean(isMember) && isCountFrom0(memberCount) && isDateTimeText(createdAt)
    ? {
        _tag: "SearchChannelHit",
        channelId,
        name,
        visibility,
        isGeneral,
        isMember,
        memberCount,
        createdAt,
      }
    : undefined;
};

const readSearchPersonHit = (value: Record<string, unknown>): SearchPersonHit | undefined => {
  const { userId, name, image, role, isSelf } = value;
  if (typeof userId !== "string" || typeof name !== "string" || !isStringOrNull(image)) {
    return undefined;
  }
  return isWorkspaceRole(role) && isBoolean(isSelf)
    ? { _tag: "SearchPersonHit", userId, name, image, role, isSelf }
    : undefined;
};

const isDocAccessRole = (value: unknown): value is DocAccessRole =>
  docAccessRoles.some((role) => role === value);

const readString = (value: unknown) => (typeof value === "string" ? value : undefined);

/** A doc's kind; left out (a server or a cached copy from before kinds) reads as `doc`. */
const readDocKind = (value: unknown): DocKind | undefined =>
  value === undefined ? "doc" : typeof value === "string" && isDocKind(value) ? value : undefined;

/** A doc's Space; left out reads as none. */
const readSpaceId = (value: unknown): string | null | undefined =>
  value === undefined ? null : isStringOrNull(value) ? value : undefined;

const readSearchDocHit = (value: Record<string, unknown>): SearchDocHit | undefined => {
  const { docId, title, ownerId, ownerName, isOwner, isShared, role } = value;
  const { excerpt, excerptCutBefore, excerptCut, editedAt, updatedAt } = value;
  const sharedChannelNames = readEach(value["sharedChannelNames"], readString);
  const kind = readDocKind(value["kind"]);
  const spaceId = readSpaceId(value["spaceId"]);
  if (!isUuid(docId) || typeof title !== "string" || typeof ownerId !== "string") {
    return undefined;
  }
  if (kind === undefined || spaceId === undefined) {
    return undefined;
  }
  if (typeof ownerName !== "string" || !isBoolean(isOwner) || !isBoolean(isShared)) {
    return undefined;
  }
  if (!isDocAccessRole(role) || sharedChannelNames === undefined || typeof excerpt !== "string") {
    return undefined;
  }
  if (!isBoolean(excerptCutBefore) || !isBoolean(excerptCut)) {
    return undefined;
  }
  return isDateTimeText(editedAt) && isDateTimeText(updatedAt)
    ? {
        _tag: "SearchDocHit",
        docId,
        kind,
        spaceId,
        title,
        ownerId,
        ownerName,
        isOwner,
        isShared,
        role,
        sharedChannelNames,
        excerpt,
        excerptCutBefore,
        excerptCut,
        editedAt,
        updatedAt,
      }
    : undefined;
};

export const readSearchHit = (value: unknown): SearchHit | undefined => {
  if (!isRecord(value)) {
    return undefined;
  }
  switch (value["_tag"]) {
    case "SearchMessageHit":
      return readSearchMessageHit(value);
    case "SearchDocHit":
      return readSearchDocHit(value);
    case "SearchFileHit":
      return readSearchFileHit(value);
    case "SearchChannelHit":
      return readSearchChannelHit(value);
    case "SearchPersonHit":
      return readSearchPersonHit(value);
    default:
      return undefined;
  }
};

const readSearchCursor = (value: unknown): SearchCursor | null | undefined => {
  if (value === null) {
    return null;
  }
  if (!isRecord(value)) {
    return undefined;
  }
  const { key, id, rank } = value;
  return typeof key === "string" && typeof id === "string" && isStringOrNull(rank)
    ? { key, id, rank }
    : undefined;
};

export const readSearchResults = (body: unknown): SearchResults | undefined => {
  if (!isRecord(body) || body["_tag"] !== "SearchResults") {
    return undefined;
  }
  const { tab } = body;
  const hits = readEach(body["hits"], readSearchHit);
  const nextCursor = readSearchCursor(body["nextCursor"]);
  if (!isSearchTabValue(tab) || hits === undefined || nextCursor === undefined) {
    return undefined;
  }
  return { _tag: "SearchResults", tab, hits, nextCursor };
};

/*
 * The answers of a file's upload (`MessageFiles.ts`): its start, each
 * piece, its preview, its completion and its removal, and the removal of
 * the installation's unsent uploads.
 */

export interface FileUploadStarted {
  readonly _tag: "FileUploadStarted";
  readonly fileId: string;
  readonly pieceSize: number;
  readonly pieces: number;
}

export interface FilePieceStored {
  readonly _tag: "FilePieceStored";
  readonly piece: number;
  readonly kind: FileKind | null;
  /** Read loosely, as any string: a media kind a later server adds never breaks an upload. */
  readonly media?: string | null;
}

export interface FilePreviewStored {
  readonly _tag: "FilePreviewStored";
  readonly fileId: string;
}

export interface FileUploadCompleted {
  readonly _tag: "FileUploadCompleted";
  readonly file: MessageFile;
}

export interface FileUploadRemoved {
  readonly _tag: "FileUploadRemoved";
  readonly fileId: string;
}

export interface UnsentUploadsRemoved {
  readonly _tag: "UnsentUploadsRemoved";
  readonly removed: number;
  readonly remaining: number;
}

export const readFileUploadStarted = (body: unknown): FileUploadStarted | undefined => {
  if (!isRecord(body) || body["_tag"] !== "FileUploadStarted") {
    return undefined;
  }
  const { fileId, pieceSize, pieces } = body;
  return isUuid(fileId) && isPositive(pieceSize) && isPositive(pieces)
    ? { _tag: "FileUploadStarted", fileId, pieceSize, pieces }
    : undefined;
};

export const readFilePieceStored = (body: unknown): FilePieceStored | undefined => {
  if (!isRecord(body) || body["_tag"] !== "FilePieceStored") {
    return undefined;
  }
  const { piece, kind, media } = body;
  if (!isPositive(piece) || !isFileKindValue(kind)) {
    return undefined;
  }
  if (media !== undefined && media !== null && typeof media !== "string") {
    return undefined;
  }
  return { _tag: "FilePieceStored", piece, kind, ...(media === undefined ? {} : { media }) };
};

export const readFilePreviewStored = (body: unknown): FilePreviewStored | undefined =>
  isRecord(body) && body["_tag"] === "FilePreviewStored" && isUuid(body["fileId"])
    ? { _tag: "FilePreviewStored", fileId: body["fileId"] }
    : undefined;

export const readFileUploadCompleted = (body: unknown): FileUploadCompleted | undefined => {
  if (!isRecord(body) || body["_tag"] !== "FileUploadCompleted") {
    return undefined;
  }
  const file = readMessageFile(body["file"]);
  return file === undefined ? undefined : { _tag: "FileUploadCompleted", file };
};

export const readFileUploadRemoved = (body: unknown): FileUploadRemoved | undefined =>
  isRecord(body) && body["_tag"] === "FileUploadRemoved" && isUuid(body["fileId"])
    ? { _tag: "FileUploadRemoved", fileId: body["fileId"] }
    : undefined;

export const readUnsentUploadsRemoved = (body: unknown): UnsentUploadsRemoved | undefined => {
  if (!isRecord(body) || body["_tag"] !== "UnsentUploadsRemoved") {
    return undefined;
  }
  const { removed, remaining } = body;
  return isCountFrom0(removed) && isCountFrom0(remaining)
    ? { _tag: "UnsentUploadsRemoved", removed, remaining }
    : undefined;
};

/*
 * Invite links and email invites (`Invites.ts`), for the owner and admins.
 */

/** A live invite: not revoked, not expired, not used up. Its link is never shown again. */
export interface Invite {
  readonly _tag: "Invite";
  readonly id: string;
  readonly role: GrantableRole;
  /** ISO 8601. */
  readonly createdAt: string;
  /** ISO 8601: `inviteLifetimeDays` after `createdAt`. */
  readonly expiresAt: string;
  /** ISO 8601: when a guest link's access ends, or `null`. */
  readonly guestAccessEndsAt: string | null;
  readonly createdByName: string | null;
  /** Made for one person from Slack's roster: single-use, and never regenerated. */
  readonly forSlackPerson?: true;
  /** The recipient's address when it was sent by email; missing or `null` for a copyable link. */
  readonly email?: string | null;
}

/** An invite just made, with its whole `link`: the only time the server shows it. */
export interface CreatedInvite extends Omit<Invite, "_tag"> {
  readonly _tag: "CreatedInvite";
  readonly link: string;
}

export interface InviteList {
  readonly _tag: "InviteList";
  /** Newest first. */
  readonly invites: ReadonlyArray<Invite>;
  /** Whether this server sends email invites; a server before them leaves it out. */
  readonly emailEnabled?: boolean;
}

export interface EmailInviteFailure {
  readonly email: string;
  readonly message: string;
}

export interface EmailInvitesSent {
  readonly _tag: "EmailInvitesSent";
  readonly sent: ReadonlyArray<Invite>;
  readonly alreadyMembers: ReadonlyArray<string>;
  readonly failed: ReadonlyArray<EmailInviteFailure>;
  /** The live invites after the call, newest first. */
  readonly invites: ReadonlyArray<Invite>;
}

export interface InviteResent {
  readonly _tag: "InviteResent";
  /** The fresh email invite; the old one is revoked. */
  readonly invite: Invite;
  readonly invites: ReadonlyArray<Invite>;
}

const readInviteFields = (value: Record<string, unknown>) => {
  const { id, role, createdAt, expiresAt, guestAccessEndsAt, createdByName } = value;
  const { forSlackPerson, email } = value;
  if (!isUuid(id) || !isGrantableRole(role) || !isStringOrNull(createdByName)) {
    return undefined;
  }
  if (!isDateTimeText(createdAt) || !isDateTimeText(expiresAt)) {
    return undefined;
  }
  if (!isDateTimeOrNull(guestAccessEndsAt) || !isAbsentOr(email, isStringOrNull)) {
    return undefined;
  }
  if (forSlackPerson !== undefined && forSlackPerson !== true) {
    return undefined;
  }
  return {
    id,
    role,
    createdAt,
    expiresAt,
    guestAccessEndsAt,
    createdByName,
    ...(forSlackPerson === true ? { forSlackPerson: true as const } : {}),
    ...(email === undefined ? {} : { email }),
  };
};

export const readInvite = (value: unknown): Invite | undefined => {
  if (!isRecord(value) || value["_tag"] !== "Invite") {
    return undefined;
  }
  const fields = readInviteFields(value);
  return fields === undefined ? undefined : { _tag: "Invite", ...fields };
};

const readInvites = (value: unknown) => readEach(value, readInvite);

export const readCreatedInvite = (body: unknown): CreatedInvite | undefined => {
  if (!isRecord(body) || body["_tag"] !== "CreatedInvite" || typeof body["link"] !== "string") {
    return undefined;
  }
  const fields = readInviteFields(body);
  return fields === undefined
    ? undefined
    : { _tag: "CreatedInvite", ...fields, link: body["link"] };
};

export const readInviteList = (body: unknown): InviteList | undefined => {
  if (!isRecord(body) || body["_tag"] !== "InviteList") {
    return undefined;
  }
  const invites = readInvites(body["invites"]);
  const { emailEnabled } = body;
  if (invites === undefined || !isAbsentOr(emailEnabled, isBoolean)) {
    return undefined;
  }
  return {
    _tag: "InviteList",
    invites,
    ...(emailEnabled === undefined ? {} : { emailEnabled }),
  };
};

const readEmailInviteFailure = (value: unknown): EmailInviteFailure | undefined => {
  if (!isRecord(value)) {
    return undefined;
  }
  const { email, message } = value;
  return typeof email === "string" && typeof message === "string" ? { email, message } : undefined;
};

export const readEmailInvitesSent = (body: unknown): EmailInvitesSent | undefined => {
  if (!isRecord(body) || body["_tag"] !== "EmailInvitesSent") {
    return undefined;
  }
  const sent = readInvites(body["sent"]);
  const alreadyMembers = readEach(body["alreadyMembers"], (item) =>
    isStringValue(item) ? item : undefined,
  );
  const failed = readEach(body["failed"], readEmailInviteFailure);
  const invites = readInvites(body["invites"]);
  if (
    sent === undefined ||
    alreadyMembers === undefined ||
    failed === undefined ||
    invites === undefined
  ) {
    return undefined;
  }
  return { _tag: "EmailInvitesSent", sent, alreadyMembers, failed, invites };
};

export const readInviteResent = (body: unknown): InviteResent | undefined => {
  if (!isRecord(body) || body["_tag"] !== "InviteResent") {
    return undefined;
  }
  const invite = readInvite(body["invite"]);
  const invites = readInvites(body["invites"]);
  return invite === undefined || invites === undefined
    ? undefined
    : { _tag: "InviteResent", invite, invites };
};

/*
 * Zeke Sync, the Slack bridge (`Slack.ts`): the workspace's connection as
 * this member sees it, connecting their own account, and the Slack
 * channels Zeke read with their links. No answer carries a token or a
 * Slack id.
 */

export type SlackBotState = "none" | "ready" | "revoked";

export interface SlackWorkspaceInfo {
  readonly teamName: string;
  readonly status: "connected" | "disconnected";
  readonly connectedByName: string | null;
  /** ISO 8601. */
  readonly connectedAt: string;
  readonly disconnectedBy: "admin" | "slack" | null;
  /** Left out by a server with `SLACK_BOT=off`: nothing may promise the bot then. */
  readonly bot?: { readonly state: SlackBotState; readonly approvedByName?: string };
  readonly canApproveBot?: true;
  readonly autoSync?: { readonly on: boolean; readonly canChange?: true };
  /** "Let people sync their Slack DMs", while connected. */
  readonly dmSync?: { readonly allowed: boolean; readonly canChange?: true };
  readonly sharedChannels?: {
    readonly enabled: boolean;
    readonly hasScopes: boolean;
    readonly canChange?: true;
  };
}

export interface SlackAccountInfo {
  readonly status: "connected" | "revoked";
  readonly revokedReason: "slack" | "unreadable" | null;
  /** ISO 8601. */
  readonly connectedAt: string;
  readonly readMarks?: SlackReadMarkState;
  readonly invitesBot?: true;
}

export interface SlackPeopleSummary {
  /** ISO 8601, or `null` before the first read finished. */
  readonly readAt: string | null;
  readonly count: number | null;
  readonly members?: number | null;
  readonly apps?: number | null;
  readonly ownPersonFound: boolean;
}

export interface SlackDmSyncInfo {
  readonly state: SlackDmSyncState;
  readonly revokedReason: SlackDmRevokedReason | null;
  readonly hasScopes: boolean;
  readonly discovering: boolean;
  readonly totalConversations: number;
  readonly syncedConversations: number;
  readonly removingConversations: number;
}

export interface SlackConnection {
  readonly _tag: "SlackConnection";
  /** Whether this server has the Slack app set up. */
  readonly available: boolean;
  readonly workspace: SlackWorkspaceInfo | null;
  /** The person's own Slack account here, or `null` for none. */
  readonly account: SlackAccountInfo | null;
  readonly people?: SlackPeopleSummary | null;
  /** How many Slack channels the list holds; `count` is `null` for a guest. */
  readonly channels?: { readonly count: number | null } | null;
  /** The person's own DM sync, `null` while the workspace is not connected. */
  readonly dmSync?: SlackDmSyncInfo | null;
}

export interface SlackConnectStarted {
  readonly _tag: "SlackConnectStarted";
  /** Slack's authorize address, checked to be nothing else. */
  readonly authorizeUrl: string;
  readonly attemptId: string;
}

export interface SlackConnectFinished {
  readonly _tag: "SlackConnectFinished";
  readonly workspaceId: string;
  readonly connection: SlackConnection;
}

export interface SlackChannelLink {
  readonly id: string;
  /** The Zeke channel, or `null` when the person cannot see it. */
  readonly channel: {
    readonly id: string;
    readonly name: string;
    readonly visibility: "public" | "private";
  } | null;
  readonly attention: SlackLinkAttention | null;
  readonly history?: SlackHistory | null;
  readonly bot?: SlackBotChannelState;
  readonly canAddBot?: true;
  readonly sharedInvite?: SlackSharedInvite | null;
}

/** One Slack channel Zeke read: `id` is Zeke's own, never Slack's. */
export interface SlackChannel {
  readonly id: string;
  readonly name: string;
  readonly isPrivate: boolean;
  readonly isShared: boolean;
  readonly isArchived: boolean;
  readonly memberCount: number | null;
  readonly link: SlackChannelLink | null;
  readonly unlinkedReason: SlackUnlinkReason | null;
}

export interface SlackChannelsPage {
  readonly _tag: "SlackChannelsPage";
  readonly channels: ReadonlyArray<SlackChannel>;
  readonly nextCursor: string | null;
}

export interface SlackLinkChoice {
  readonly id: string;
  readonly name: string;
  readonly visibility: "public" | "private";
  readonly memberCount: number;
}

export interface SlackLinkChoices {
  readonly _tag: "SlackLinkChoices";
  readonly channels: ReadonlyArray<SlackLinkChoice>;
}

export interface SlackChannelLinked {
  readonly _tag: "SlackChannelLinked";
  readonly linkId: string;
  readonly channelId: string;
  readonly created: boolean;
  /** The row after the link, `null` when the list no longer shows it; missing from an older server. */
  readonly channel?: SlackChannel | null;
}

export interface SlackChannelUnlinked {
  readonly _tag: "SlackChannelUnlinked";
  /** `null` when the person cannot see the channel. */
  readonly channelId: string | null;
  readonly channel?: SlackChannel | null;
}

/** An optional `true`: absent, or exactly `true`. */
const isAbsentOrTrue = (value: unknown): value is true | undefined =>
  value === undefined || value === true;

const isNonNegativeInt = (value: unknown): value is number => isIntAtLeast(value, 0);

const isIntValueOrNull = (value: unknown): value is number | null =>
  value === null || (typeof value === "number" && Number.isInteger(value));

const isVisibility = isOneOf(["public", "private"] as const);
const isBotState = isOneOf(["none", "ready", "revoked"] as const);
const isReadMarkState = isOneOf(slackReadMarkStates);
const isAccountRevokedReason = isOneOf(["slack", "unreadable"] as const);
const isDmSyncState = isOneOf(slackDmSyncStates);
const isDmRevokedReason = isOneOf(slackDmRevokedReasons);
const isLinkAttention = isOneOf(slackLinkAttentions);
const isUnlinkReason = isOneOf(slackUnlinkReasons);
const isBotChannelState = isOneOf(slackBotChannelStates);

/*
 * Enum fields a newer server may grow are read leniently, so an older App
 * Store build still shows Zeke Sync: an unknown value drops an optional
 * field, reads as `null` where `null` already means "nothing to say", and
 * drops the struct it decides (`dmSync`) rather than failing the answer.
 */

/** `value` when `is` knows it, else `undefined`: an unknown optional enum drops its field. */
const knownOrAbsent = <T>(value: unknown, is: (item: unknown) => item is T): T | undefined =>
  is(value) ? value : undefined;

/** `value` when `is` knows it, else `null`: an unknown nullable enum reads as none. */
const knownOrNull = <T>(value: unknown, is: (item: unknown) => item is T): T | null =>
  is(value) ? value : null;

/** An optional nested struct: absent, or one `read` reads; `false` when it cannot be read. */
const optionalStruct = <A>(
  value: unknown,
  read: (item: Record<string, unknown>) => A | undefined,
) => optionalField(value, (item) => (isRecord(item) ? read(item) : undefined));

const readSlackBot = (value: Record<string, unknown>) => {
  const { state, approvedByName } = value;
  if (!isBotState(state) || !isAbsentOr(approvedByName, isStringValue)) {
    return undefined;
  }
  return { state, ...(approvedByName === undefined ? {} : { approvedByName }) };
};

const readAutoSync = (value: Record<string, unknown>) => {
  const { on, canChange } = value;
  if (typeof on !== "boolean" || !isAbsentOrTrue(canChange)) {
    return undefined;
  }
  return { on, ...(canChange === undefined ? {} : { canChange }) };
};

const readDmPolicy = (value: Record<string, unknown>) => {
  const { allowed, canChange } = value;
  if (typeof allowed !== "boolean" || !isAbsentOrTrue(canChange)) {
    return undefined;
  }
  return { allowed, ...(canChange === undefined ? {} : { canChange }) };
};

const readSharedChannels = (value: Record<string, unknown>) => {
  const { enabled, hasScopes, canChange } = value;
  if (typeof enabled !== "boolean" || typeof hasScopes !== "boolean") {
    return undefined;
  }
  return isAbsentOrTrue(canChange)
    ? { enabled, hasScopes, ...(canChange === undefined ? {} : { canChange }) }
    : undefined;
};

const readSlackWorkspace = (value: unknown): SlackWorkspaceInfo | null | undefined => {
  if (value === null) {
    return null;
  }
  if (!isRecord(value)) {
    return undefined;
  }
  const { teamName, status, connectedByName, connectedAt, disconnectedBy, canApproveBot } = value;
  if (typeof teamName !== "string" || (status !== "connected" && status !== "disconnected")) {
    return undefined;
  }
  if (!isStringOrNull(connectedByName) || !isDateTimeText(connectedAt)) {
    return undefined;
  }
  if (disconnectedBy !== null && disconnectedBy !== "admin" && disconnectedBy !== "slack") {
    return undefined;
  }
  if (!isAbsentOrTrue(canApproveBot)) {
    return undefined;
  }
  // An unknown bot state leaves `bot` out, as a server without the bot does.
  const bot = isRecord(value["bot"]) ? readSlackBot(value["bot"]) : undefined;
  const autoSync = optionalStruct(value["autoSync"], readAutoSync);
  const dmSync = optionalStruct(value["dmSync"], readDmPolicy);
  const sharedChannels = optionalStruct(value["sharedChannels"], readSharedChannels);
  if (autoSync === false || dmSync === false || sharedChannels === false) {
    return undefined;
  }
  return {
    teamName,
    status,
    connectedByName,
    connectedAt,
    disconnectedBy,
    ...(bot === undefined ? {} : { bot }),
    ...(canApproveBot === undefined ? {} : { canApproveBot }),
    ...(autoSync.present ? { autoSync: autoSync.value } : {}),
    ...(dmSync.present ? { dmSync: dmSync.value } : {}),
    ...(sharedChannels.present ? { sharedChannels: sharedChannels.value } : {}),
  };
};

const readSlackAccount = (value: unknown): SlackAccountInfo | null | undefined => {
  if (value === null) {
    return null;
  }
  if (!isRecord(value)) {
    return undefined;
  }
  const { status, connectedAt, invitesBot } = value;
  if (status !== "connected" && status !== "revoked") {
    return undefined;
  }
  if (!isDateTimeText(connectedAt)) {
    return undefined;
  }
  const revokedReason = knownOrNull(value["revokedReason"], isAccountRevokedReason);
  const readMarks = knownOrAbsent(value["readMarks"], isReadMarkState);
  if (!isAbsentOrTrue(invitesBot)) {
    return undefined;
  }
  return {
    status,
    revokedReason,
    connectedAt,
    ...(readMarks === undefined ? {} : { readMarks }),
    ...(invitesBot === undefined ? {} : { invitesBot }),
  };
};

const readPeopleSummary = (value: Record<string, unknown>): SlackPeopleSummary | undefined => {
  const { readAt, count, members, apps, ownPersonFound } = value;
  if (
    !isDateTimeOrNull(readAt) ||
    !isIntValueOrNull(count) ||
    typeof ownPersonFound !== "boolean"
  ) {
    return undefined;
  }
  if (!isAbsentOr(members, isIntValueOrNull) || !isAbsentOr(apps, isIntValueOrNull)) {
    return undefined;
  }
  return {
    readAt,
    count,
    ...(members === undefined ? {} : { members }),
    ...(apps === undefined ? {} : { apps }),
    ownPersonFound,
  };
};

const readDmSyncInfo = (value: Record<string, unknown>): SlackDmSyncInfo | undefined => {
  const { state, hasScopes, discovering } = value;
  const { totalConversations, syncedConversations, removingConversations } = value;
  if (!isDmSyncState(state)) {
    return undefined;
  }
  const revokedReason = knownOrNull(value["revokedReason"], isDmRevokedReason);
  if (typeof hasScopes !== "boolean" || typeof discovering !== "boolean") {
    return undefined;
  }
  if (
    !isNonNegativeInt(totalConversations) ||
    !isNonNegativeInt(syncedConversations) ||
    !isNonNegativeInt(removingConversations)
  ) {
    return undefined;
  }
  return {
    state,
    revokedReason,
    hasScopes,
    discovering,
    totalConversations,
    syncedConversations,
    removingConversations,
  };
};

/** An optional, nullable struct read strictly: absent, `null`, or what `read` reads. */
const optionalNullableStruct = <A>(
  value: unknown,
  read: (item: Record<string, unknown>) => A | undefined,
) =>
  optionalField(value, (item) => (item === null ? null : isRecord(item) ? read(item) : undefined));

export const readSlackConnection = (body: unknown): SlackConnection | undefined => {
  if (!isRecord(body) || body["_tag"] !== "SlackConnection" || !isBoolean(body["available"])) {
    return undefined;
  }
  const workspace = readSlackWorkspace(body["workspace"]);
  const account = readSlackAccount(body["account"]);
  if (workspace === undefined || account === undefined) {
    return undefined;
  }
  const people = optionalNullableStruct(body["people"], readPeopleSummary);
  const channels = optionalNullableStruct(body["channels"], (item) =>
    isIntValueOrNull(item["count"]) ? { count: item["count"] } : undefined,
  );
  // A DM sync state this build does not know reads as absent: the screen then
  // offers nothing about DMs rather than failing Zeke Sync as a whole.
  const dmSyncValue = body["dmSync"];
  const dmSync = optionalNullableStruct(
    isRecord(dmSyncValue) && !isDmSyncState(dmSyncValue["state"]) ? undefined : dmSyncValue,
    readDmSyncInfo,
  );
  if (people === false || channels === false || dmSync === false) {
    return undefined;
  }
  return {
    _tag: "SlackConnection",
    available: body["available"],
    workspace,
    account,
    ...(people.present ? { people: people.value } : {}),
    ...(channels.present ? { channels: channels.value } : {}),
    ...(dmSync.present ? { dmSync: dmSync.value } : {}),
  };
};

/**
 * Slack's authorize address with a query (`isSlackAuthorizeUrl` in
 * `Slack.ts`): the only address a started connection may open, whatever a
 * server answers.
 */
export const isSlackAuthorizeUrl = (value: string) => {
  const url = URL.parse(value);
  return (
    url !== null &&
    `${url.origin}${url.pathname}` === "https://slack.com/oauth/v2/authorize" &&
    url.username === "" &&
    url.password === "" &&
    url.hash === "" &&
    url.search !== ""
  );
};

export const readSlackDmLinkUpdated = (body: unknown): SlackDmLinkUpdated | undefined => {
  if (
    !isRecord(body) ||
    body["_tag"] !== "SlackDmLinkUpdated" ||
    typeof body["changed"] !== "boolean"
  ) {
    return undefined;
  }
  return { _tag: "SlackDmLinkUpdated", changed: body["changed"] };
};

export const readSlackConnectStarted = (body: unknown): SlackConnectStarted | undefined => {
  if (!isRecord(body) || body["_tag"] !== "SlackConnectStarted") {
    return undefined;
  }
  const { authorizeUrl, attemptId } = body;
  return typeof authorizeUrl === "string" && isSlackAuthorizeUrl(authorizeUrl) && isUuid(attemptId)
    ? { _tag: "SlackConnectStarted", authorizeUrl, attemptId }
    : undefined;
};

export const readSlackConnectFinished = (body: unknown): SlackConnectFinished | undefined => {
  if (!isRecord(body) || body["_tag"] !== "SlackConnectFinished" || !isUuid(body["workspaceId"])) {
    return undefined;
  }
  const connection = readSlackConnection(body["connection"]);
  return connection === undefined
    ? undefined
    : { _tag: "SlackConnectFinished", workspaceId: body["workspaceId"], connection };
};

const readLinkedZekeChannel = (value: unknown): SlackChannelLink["channel"] | undefined => {
  if (value === null) {
    return null;
  }
  if (!isRecord(value)) {
    return undefined;
  }
  const { id, name, visibility } = value;
  return isUuid(id) && typeof name === "string" && isVisibility(visibility)
    ? { id, name, visibility }
    : undefined;
};

const readSlackChannelLink = (value: unknown): SlackChannelLink | null | undefined => {
  if (value === null) {
    return null;
  }
  if (!isRecord(value)) {
    return undefined;
  }
  const { id, canAddBot } = value;
  const channel = readLinkedZekeChannel(value["channel"]);
  if (typeof id !== "string" || channel === undefined || !isAbsentOrTrue(canAddBot)) {
    return undefined;
  }
  // No line fits an attention this build does not know, so the row shows none.
  const attention = knownOrNull(value["attention"], isLinkAttention);
  const bot = knownOrAbsent(value["bot"], isBotChannelState);
  // Read leniently, as on a channel: a newer server's state drops the field, not the row.
  const history = readNullable(value["history"], readSlackHistory);
  const sharedInvite = readNullable(value["sharedInvite"], readSlackSharedInvite);
  return {
    id,
    channel,
    attention,
    ...(history === undefined ? {} : { history }),
    ...(bot === undefined ? {} : { bot }),
    ...(canAddBot === undefined ? {} : { canAddBot }),
    ...(sharedInvite === undefined ? {} : { sharedInvite }),
  };
};

export const readSlackChannel = (value: unknown): SlackChannel | undefined => {
  if (!isRecord(value)) {
    return undefined;
  }
  const { id, name, isPrivate, isShared, isArchived, memberCount } = value;
  if (typeof id !== "string" || typeof name !== "string") {
    return undefined;
  }
  if (!isBoolean(isPrivate) || !isBoolean(isShared) || !isBoolean(isArchived)) {
    return undefined;
  }
  if (!isIntValueOrNull(memberCount)) {
    return undefined;
  }
  const unlinkedReason = knownOrNull(value["unlinkedReason"], isUnlinkReason);
  const link = readSlackChannelLink(value["link"]);
  if (link === undefined) {
    return undefined;
  }
  return { id, name, isPrivate, isShared, isArchived, memberCount, link, unlinkedReason };
};

export const readSlackChannelsPage = (body: unknown): SlackChannelsPage | undefined => {
  if (!isRecord(body) || body["_tag"] !== "SlackChannelsPage") {
    return undefined;
  }
  const channels = readEach(body["channels"], readSlackChannel);
  const { nextCursor } = body;
  return channels !== undefined && isStringOrNull(nextCursor)
    ? { _tag: "SlackChannelsPage", channels, nextCursor }
    : undefined;
};

const readLinkChoice = (value: unknown): SlackLinkChoice | undefined => {
  if (!isRecord(value)) {
    return undefined;
  }
  const { id, name, visibility, memberCount } = value;
  return isUuid(id) &&
    typeof name === "string" &&
    isVisibility(visibility) &&
    typeof memberCount === "number"
    ? { id, name, visibility, memberCount }
    : undefined;
};

export const readSlackLinkChoices = (body: unknown): SlackLinkChoices | undefined => {
  if (!isRecord(body) || body["_tag"] !== "SlackLinkChoices") {
    return undefined;
  }
  const channels = readEach(body["channels"], readLinkChoice);
  return channels === undefined ? undefined : { _tag: "SlackLinkChoices", channels };
};

/** The row an answer may carry: absent, `null`, or a channel; `false` when it cannot be read. */
const optionalSlackRow = (value: unknown) =>
  optionalField(value, (item) => (item === null ? null : readSlackChannel(item)));

export const readSlackChannelLinked = (body: unknown): SlackChannelLinked | undefined => {
  if (!isRecord(body) || body["_tag"] !== "SlackChannelLinked") {
    return undefined;
  }
  const { linkId, channelId, created } = body;
  const channel = optionalSlackRow(body["channel"]);
  if (
    typeof linkId !== "string" ||
    !isUuid(channelId) ||
    !isBoolean(created) ||
    channel === false
  ) {
    return undefined;
  }
  return {
    _tag: "SlackChannelLinked",
    linkId,
    channelId,
    created,
    ...(channel.present ? { channel: channel.value } : {}),
  };
};

export const readSlackChannelUnlinked = (body: unknown): SlackChannelUnlinked | undefined => {
  if (!isRecord(body) || body["_tag"] !== "SlackChannelUnlinked") {
    return undefined;
  }
  const { channelId } = body;
  const channel = optionalSlackRow(body["channel"]);
  if ((channelId !== null && !isUuid(channelId)) || channel === false) {
    return undefined;
  }
  return {
    _tag: "SlackChannelUnlinked",
    channelId,
    ...(channel.present ? { channel: channel.value } : {}),
  };
};

/*
 * Workspace settings (`WorkspaceStorage.ts`): how much of its file
 * storage the workspace's files hold, for its owners and admins.
 */

export interface WorkspaceStorage {
  readonly _tag: "WorkspaceStorage";
  readonly usedBytes: number;
  readonly limitBytes: number;
  /** Its owners, admins and members: guests add nothing to the pool. */
  readonly members: number;
}

export const readWorkspaceStorage = (body: unknown): WorkspaceStorage | undefined => {
  if (!isRecord(body) || body["_tag"] !== "WorkspaceStorage") {
    return undefined;
  }
  const { usedBytes, limitBytes, members } = body;
  return isIntAtLeast(usedBytes, 0) && isIntAtLeast(limitBytes, 1) && isIntAtLeast(members, 0)
    ? { _tag: "WorkspaceStorage", usedBytes, limitBytes, members }
    : undefined;
};

/*
 * Docs (`Docs.ts`, `DocComments.ts`, `DocVersions.ts`, the public links of
 * `Workspaces.ts`, and the Slack people page of `Slack.ts` the share
 * picker reads). A doc's text is not here: it travels as Yjs frames on
 * the doc's own socket (`docSyncProtocol.ts`).
 */

/** A role an access list entry gives (`DocRole`): `view`, `comment` or `edit`. */
export type DocRole = DocAccessRole;

export interface DocSharedChannel {
  readonly channelId: string;
  readonly name: string;
  readonly role: DocRole;
}

export interface DocSharedPerson {
  readonly userId: string;
  readonly name: string;
  readonly role: DocRole;
}

/** The fields a `Doc` and a `DocDetails` share. */
interface DocFields {
  readonly id: string;
  /**
   * A prose doc, a deck or a workbook. The phone names every kind it opens
   * (`docKindsRoutes.ts`); a server from before kinds, or a copy cached
   * before them, leaves it out, which reads as `doc`.
   */
  readonly kind: DocKind;
  /** The Space it is in, whose members have it; `null` outside one, and when left out. */
  readonly spaceId: string | null;
  readonly title: string;
  readonly ownerId: string;
  readonly ownerName: string;
  readonly isOwner: boolean;
  /** Whether the doc is in a Space or has any access list entry; Private when not. */
  readonly isShared: boolean;
  readonly hasPublicLink: boolean;
  /** The person's role on it: `edit` for its owner. */
  readonly role: DocRole;
  /** The owner's own folder, for the owner only. */
  readonly folderId: string | null;
  /** Its folder in its Space, `null` at the top. Missing from a server from before Space folders. */
  readonly spaceFolderId?: string | null;
  /**
   * Its order key in its place (`byOrder` in `docOrder.ts`), `null` while
   * nobody placed it. Missing from a server from before the order, and from
   * a copy cached then: the lists keep their own order.
   */
  readonly position?: string | null;
  readonly sharedChannelIds: ReadonlyArray<string>;
  readonly sharedChannels: ReadonlyArray<DocSharedChannel>;
  readonly sharedPeople: ReadonlyArray<DocSharedPerson>;
  /** The stored format; one newer than this app knows opens read-only. */
  readonly formatVersion: number;
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly editedAt: string;
}

/** A doc as the person sees it in their list. */
export interface Doc extends DocFields {
  readonly _tag: "Doc";
}

export type DocAccessEntry =
  | {
      readonly kind: "user";
      readonly userId: string;
      readonly name: string;
      readonly image: string | null;
      readonly role: DocRole;
    }
  | {
      readonly kind: "channel";
      readonly channelId: string;
      readonly name: string;
      readonly role: DocRole;
    };

/** A doc's public link: its whole address (for its owner and editors only), and who turned it on. */
export interface DocPublicLink {
  readonly url: string;
  readonly enabledByUserId: string;
  readonly enabledByName: string;
  readonly enabledAt: string;
}

/** One doc with its owner and access list. */
export interface DocDetails extends DocFields {
  readonly _tag: "DocDetails";
  readonly ownerImage: string | null;
  readonly entries: ReadonlyArray<DocAccessEntry>;
  readonly publicLink: DocPublicLink | null;
}

/** One of the person's own folders; nobody else ever sees it. */
export interface DocFolder {
  readonly _tag: "DocFolder";
  readonly id: string;
  readonly name: string;
  /** Its order key among the person's own docs and folders, as a `Doc`'s `position`. */
  readonly position?: string | null;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface DocList {
  readonly _tag: "DocList";
  readonly docs: ReadonlyArray<Doc>;
  readonly folders: ReadonlyArray<DocFolder>;
}

/** The check route's answer: the person's role on the doc now, and its stored format. */
export interface DocLiveChecked {
  readonly _tag: "DocLiveChecked";
  readonly role: DocRole;
  readonly formatVersion: number;
}

export interface DocDeleted {
  readonly _tag: "DocDeleted";
  readonly id: string;
}

export interface DocFolderDeleted {
  readonly _tag: "DocFolderDeleted";
  readonly id: string;
  /** The docs now at the top level. */
  readonly movedDocIds: ReadonlyArray<string>;
}

/** Who an access list entry names (`DocShareTarget`). */
export type DocShareTarget =
  | { readonly kind: "user"; readonly userId: string }
  | { readonly kind: "channel"; readonly channelId: string };

export interface DocCommentReply {
  readonly _tag: "DocCommentReply";
  readonly id: string;
  readonly commentId: string;
  readonly authorId: string;
  readonly authorName: string;
  readonly authorImage: string | null;
  readonly body: string;
  readonly mentionedUserIds: ReadonlyArray<string>;
  readonly createdAt: string;
}

export interface DocComment {
  readonly _tag: "DocComment";
  readonly id: string;
  readonly docId: string;
  readonly authorId: string;
  readonly authorName: string;
  readonly authorImage: string | null;
  /** The commented text as it read when the comment was made. */
  readonly quote: string;
  readonly body: string;
  readonly mentionedUserIds: ReadonlyArray<string>;
  /**
   * The block the comment stands on as a whole (an image), or `null` for a
   * comment on text or on the doc. A server from before block comments
   * leaves it out, which reads as `null`.
   */
  readonly targetBlockId: string | null;
  readonly resolvedAt: string | null;
  readonly resolvedByUserId: string | null;
  readonly resolvedByName: string | null;
  readonly createdAt: string;
  readonly replies: ReadonlyArray<DocCommentReply>;
}

export interface DocCommentList {
  readonly _tag: "DocCommentList";
  readonly comments: ReadonlyArray<DocComment>;
}

/** Where a comment's text starts and ends: encoded Yjs relative positions, in base64. */
export interface DocCommentAnchor {
  readonly start: string;
  readonly end: string;
}

/** Where a comment on a whiteboard stands: an item, which it follows, or a spot. */
export type BoardCommentAnchor =
  | { readonly kind: "board"; readonly itemId: string }
  | { readonly kind: "board"; readonly point: { readonly x: number; readonly y: number } };

export interface DocVersionSummary {
  readonly _tag: "DocVersionSummary";
  readonly id: string;
  readonly docId: string;
  readonly versionNumber: number;
  /** The doc's title when the version was kept. */
  readonly title: string;
  readonly formatVersion: number;
  readonly createdAt: string;
}

export interface DocVersionList {
  readonly _tag: "DocVersionList";
  readonly versions: ReadonlyArray<DocVersionSummary>;
}

/** One version with its Yjs state, a whole `Y.encodeStateAsUpdate` in base64. */
export interface DocVersionDetail extends Omit<DocVersionSummary, "_tag"> {
  readonly _tag: "DocVersionDetail";
  readonly snapshot: string;
}

/** One doc with its public link on, as an owner or admin sees it: never its text or address. */
export interface WorkspacePublicDocLink {
  readonly docId: string;
  readonly title: string;
  readonly enabledByUserId: string;
  readonly enabledByName: string;
  readonly enabledAt: string;
}

export interface WorkspacePublicDocLinks {
  readonly _tag: "WorkspacePublicDocLinks";
  readonly enabled: boolean;
  readonly links: ReadonlyArray<WorkspacePublicDocLink>;
}

/** One person Zeke read from Slack, as far as the doc share picker reads them (`SlackPerson`). */
export interface SlackPeoplePerson {
  readonly id: string;
  readonly name: string;
  readonly kind: "person" | "app";
  /** Of another company (a shared channel): never matched to a member. */
  readonly external: boolean;
  /** The member they are matched to, or `null` for "Not in Zeke". */
  readonly match: { readonly userId: string; readonly name: string } | null;
}

/** One page of the people Zeke read from Slack (`SlackPeoplePage`). */
export interface SlackPeoplePage {
  readonly _tag: "SlackPeoplePage";
  readonly people: ReadonlyArray<SlackPeoplePerson>;
  readonly nextCursor: string | null;
}

const readDocSharedChannel = (value: unknown): DocSharedChannel | undefined => {
  if (!isRecord(value)) {
    return undefined;
  }
  const { channelId, name, role } = value;
  return typeof channelId === "string" && typeof name === "string" && isDocAccessRole(role)
    ? { channelId, name, role }
    : undefined;
};

const readDocSharedPerson = (value: unknown): DocSharedPerson | undefined => {
  if (!isRecord(value)) {
    return undefined;
  }
  const { userId, name, role } = value;
  return typeof userId === "string" && typeof name === "string" && isDocAccessRole(role)
    ? { userId, name, role }
    : undefined;
};

/** Whether an order key or a Space folder's id is one, `null`, or left out by an older server. */
const isStringOrNullOrMissing = (value: unknown): value is string | null | undefined =>
  value === undefined || isStringOrNull(value);

const readDocFields = (value: Record<string, unknown>): DocFields | undefined => {
  const { id, title, ownerId, ownerName, isOwner, isShared, hasPublicLink, role } = value;
  const kind = readDocKind(value["kind"]);
  const spaceId = readSpaceId(value["spaceId"]);
  if (kind === undefined || spaceId === undefined) {
    return undefined;
  }
  const { folderId, formatVersion, createdAt, updatedAt, editedAt } = value;
  const { spaceFolderId, position } = value;
  if (!isStringOrNullOrMissing(spaceFolderId) || !isStringOrNullOrMissing(position)) {
    return undefined;
  }
  const sharedChannelIds = readEach(value["sharedChannelIds"], readString);
  const sharedChannels = readEach(value["sharedChannels"], readDocSharedChannel);
  const sharedPeople = readEach(value["sharedPeople"], readDocSharedPerson);
  if (typeof id !== "string" || typeof title !== "string" || typeof ownerId !== "string") {
    return undefined;
  }
  if (typeof ownerName !== "string" || !isBoolean(isOwner) || !isBoolean(isShared)) {
    return undefined;
  }
  if (!isBoolean(hasPublicLink) || !isDocAccessRole(role) || !isStringOrNull(folderId)) {
    return undefined;
  }
  if (sharedChannelIds === undefined || sharedChannels === undefined) {
    return undefined;
  }
  if (sharedPeople === undefined || !isInt(formatVersion)) {
    return undefined;
  }
  if (!isDateTimeText(createdAt) || !isDateTimeText(updatedAt) || !isDateTimeText(editedAt)) {
    return undefined;
  }
  return {
    id,
    kind,
    spaceId,
    title,
    ownerId,
    ownerName,
    isOwner,
    isShared,
    hasPublicLink,
    role,
    folderId,
    ...(spaceFolderId === undefined ? {} : { spaceFolderId }),
    ...(position === undefined ? {} : { position }),
    sharedChannelIds,
    sharedChannels,
    sharedPeople,
    formatVersion,
    createdAt,
    updatedAt,
    editedAt,
  };
};

export const readDoc = (body: unknown): Doc | undefined => {
  if (!isRecord(body) || body["_tag"] !== "Doc") {
    return undefined;
  }
  const fields = readDocFields(body);
  return fields === undefined ? undefined : { _tag: "Doc", ...fields };
};

const readDocAccessEntry = (value: unknown): DocAccessEntry | undefined => {
  if (!isRecord(value)) {
    return undefined;
  }
  const { kind, name, role } = value;
  if (typeof name !== "string" || !isDocAccessRole(role)) {
    return undefined;
  }
  if (kind === "user") {
    const { userId, image } = value;
    return typeof userId === "string" && isStringOrNull(image)
      ? { kind, userId, name, image, role }
      : undefined;
  }
  if (kind === "channel") {
    const { channelId } = value;
    return typeof channelId === "string" ? { kind, channelId, name, role } : undefined;
  }
  return undefined;
};

const readDocPublicLink = (value: unknown): DocPublicLink | undefined => {
  if (!isRecord(value)) {
    return undefined;
  }
  const { url, enabledByUserId, enabledByName, enabledAt } = value;
  return typeof url === "string" &&
    typeof enabledByUserId === "string" &&
    typeof enabledByName === "string" &&
    isDateTimeText(enabledAt)
    ? { url, enabledByUserId, enabledByName, enabledAt }
    : undefined;
};

export const readDocDetails = (body: unknown): DocDetails | undefined => {
  if (!isRecord(body) || body["_tag"] !== "DocDetails") {
    return undefined;
  }
  const fields = readDocFields(body);
  const { ownerImage } = body;
  const entries = readEach(body["entries"], readDocAccessEntry);
  const publicLink = readNullable(body["publicLink"], readDocPublicLink);
  if (fields === undefined || !isStringOrNull(ownerImage) || entries === undefined) {
    return undefined;
  }
  return publicLink === undefined
    ? undefined
    : { _tag: "DocDetails", ...fields, ownerImage, entries, publicLink };
};

/** The doc as a docs list has it, from its details. */
export const docOfDetails = ({
  ownerImage: _ownerImage,
  entries: _entries,
  publicLink: _publicLink,
  ...doc
}: DocDetails): Doc => ({ ...doc, _tag: "Doc" });

export const readDocFolder = (body: unknown): DocFolder | undefined => {
  if (!isRecord(body) || body["_tag"] !== "DocFolder") {
    return undefined;
  }
  const { id, name, position, createdAt, updatedAt } = body;
  return typeof id === "string" &&
    typeof name === "string" &&
    isStringOrNullOrMissing(position) &&
    isDateTimeText(createdAt) &&
    isDateTimeText(updatedAt)
    ? {
        _tag: "DocFolder",
        id,
        name,
        ...(position === undefined ? {} : { position }),
        createdAt,
        updatedAt,
      }
    : undefined;
};

export const readDocList = (body: unknown): DocList | undefined => {
  if (!isRecord(body) || body["_tag"] !== "DocList") {
    return undefined;
  }
  const docs = readEach(body["docs"], readDoc);
  const folders = readEach(body["folders"], readDocFolder);
  return docs === undefined || folders === undefined
    ? undefined
    : { _tag: "DocList", docs, folders };
};

export const readDocLiveChecked = (body: unknown): DocLiveChecked | undefined => {
  if (!isRecord(body) || body["_tag"] !== "DocLiveChecked") {
    return undefined;
  }
  const { role, formatVersion } = body;
  return isDocAccessRole(role) && isInt(formatVersion)
    ? { _tag: "DocLiveChecked", role, formatVersion }
    : undefined;
};

export const readDocDeleted = (body: unknown): DocDeleted | undefined => {
  if (!isRecord(body) || body["_tag"] !== "DocDeleted") {
    return undefined;
  }
  const { id } = body;
  return typeof id === "string" ? { _tag: "DocDeleted", id } : undefined;
};

export const readDocFolderDeleted = (body: unknown): DocFolderDeleted | undefined => {
  if (!isRecord(body) || body["_tag"] !== "DocFolderDeleted") {
    return undefined;
  }
  const { id } = body;
  const movedDocIds = readEach(body["movedDocIds"], readString);
  return typeof id === "string" && movedDocIds !== undefined
    ? { _tag: "DocFolderDeleted", id, movedDocIds }
    : undefined;
};

export const readDocCommentReply = (body: unknown): DocCommentReply | undefined => {
  if (!isRecord(body) || body["_tag"] !== "DocCommentReply") {
    return undefined;
  }
  const { id, commentId, authorId, authorName, authorImage, createdAt } = body;
  const replyBody = body["body"];
  const mentionedUserIds = readEach(body["mentionedUserIds"], readString);
  if (!isUuid(id) || !isUuid(commentId) || typeof authorId !== "string") {
    return undefined;
  }
  if (typeof authorName !== "string" || !isStringOrNull(authorImage)) {
    return undefined;
  }
  return typeof replyBody === "string" &&
    mentionedUserIds !== undefined &&
    isDateTimeText(createdAt)
    ? {
        _tag: "DocCommentReply",
        id,
        commentId,
        authorId,
        authorName,
        authorImage,
        body: replyBody,
        mentionedUserIds,
        createdAt,
      }
    : undefined;
};

export const readDocComment = (body: unknown): DocComment | undefined => {
  if (!isRecord(body) || body["_tag"] !== "DocComment") {
    return undefined;
  }
  const { id, docId, authorId, authorName, authorImage, quote, createdAt } = body;
  const { resolvedAt, resolvedByUserId, resolvedByName } = body;
  const commentBody = body["body"];
  const mentionedUserIds = readEach(body["mentionedUserIds"], readString);
  const replies = readEach(body["replies"], readDocCommentReply);
  if (!isUuid(id) || typeof docId !== "string" || typeof authorId !== "string") {
    return undefined;
  }
  if (typeof authorName !== "string" || !isStringOrNull(authorImage)) {
    return undefined;
  }
  if (typeof quote !== "string" || typeof commentBody !== "string") {
    return undefined;
  }
  if (mentionedUserIds === undefined || replies === undefined || !isDateTimeText(createdAt)) {
    return undefined;
  }
  if (!isDateTimeOrNull(resolvedAt) || !isStringOrNull(resolvedByUserId)) {
    return undefined;
  }
  const targetBlockId = body["targetBlockId"] ?? null;
  if (
    targetBlockId !== null &&
    !(typeof targetBlockId === "string" && isValidDocBlockId(targetBlockId))
  ) {
    return undefined;
  }
  return isStringOrNull(resolvedByName)
    ? {
        _tag: "DocComment",
        id,
        docId,
        authorId,
        authorName,
        authorImage,
        quote,
        body: commentBody,
        mentionedUserIds,
        targetBlockId,
        resolvedAt,
        resolvedByUserId,
        resolvedByName,
        createdAt,
        replies,
      }
    : undefined;
};

export const readDocCommentList = (body: unknown): DocCommentList | undefined => {
  if (!isRecord(body) || body["_tag"] !== "DocCommentList") {
    return undefined;
  }
  const comments = readEach(body["comments"], readDocComment);
  return comments === undefined ? undefined : { _tag: "DocCommentList", comments };
};

const readDocVersionFields = (value: Record<string, unknown>) => {
  const { id, docId, versionNumber, title, formatVersion, createdAt } = value;
  return isUuid(id) &&
    isUuid(docId) &&
    isPositive(versionNumber) &&
    typeof title === "string" &&
    isPositive(formatVersion) &&
    isDateTimeText(createdAt)
    ? { id, docId, versionNumber, title, formatVersion, createdAt }
    : undefined;
};

export const readDocVersionSummary = (body: unknown): DocVersionSummary | undefined => {
  if (!isRecord(body) || body["_tag"] !== "DocVersionSummary") {
    return undefined;
  }
  const fields = readDocVersionFields(body);
  return fields === undefined ? undefined : { _tag: "DocVersionSummary", ...fields };
};

export const readDocVersionList = (body: unknown): DocVersionList | undefined => {
  if (!isRecord(body) || body["_tag"] !== "DocVersionList") {
    return undefined;
  }
  const versions = readEach(body["versions"], readDocVersionSummary);
  return versions === undefined ? undefined : { _tag: "DocVersionList", versions };
};

export const readDocVersionDetail = (body: unknown): DocVersionDetail | undefined => {
  if (!isRecord(body) || body["_tag"] !== "DocVersionDetail") {
    return undefined;
  }
  const fields = readDocVersionFields(body);
  const { snapshot } = body;
  return fields === undefined || typeof snapshot !== "string"
    ? undefined
    : { _tag: "DocVersionDetail", ...fields, snapshot };
};

const readWorkspacePublicDocLink = (value: unknown): WorkspacePublicDocLink | undefined => {
  if (!isRecord(value)) {
    return undefined;
  }
  const { docId, title, enabledByUserId, enabledByName, enabledAt } = value;
  return typeof docId === "string" &&
    typeof title === "string" &&
    typeof enabledByUserId === "string" &&
    typeof enabledByName === "string" &&
    isDateTimeText(enabledAt)
    ? { docId, title, enabledByUserId, enabledByName, enabledAt }
    : undefined;
};

export const readWorkspacePublicDocLinks = (body: unknown): WorkspacePublicDocLinks | undefined => {
  if (!isRecord(body) || body["_tag"] !== "WorkspacePublicDocLinks") {
    return undefined;
  }
  const { enabled } = body;
  const links = readEach(body["links"], readWorkspacePublicDocLink);
  return isBoolean(enabled) && links !== undefined
    ? { _tag: "WorkspacePublicDocLinks", enabled, links }
    : undefined;
};

const readSlackPeopleMatch = (value: unknown): SlackPeoplePerson["match"] | undefined => {
  if (value === null) {
    return null;
  }
  if (!isRecord(value)) {
    return undefined;
  }
  const { userId, name, how } = value;
  return typeof userId === "string" &&
    typeof name === "string" &&
    (how === "email" || how === "account" || how === "admin")
    ? { userId, name }
    : undefined;
};

const readSlackPeoplePerson = (value: unknown): SlackPeoplePerson | undefined => {
  if (!isRecord(value)) {
    return undefined;
  }
  const { id, name, kind, company, external, pinned } = value;
  const match = readSlackPeopleMatch(value["match"]);
  if (typeof id !== "string" || typeof name !== "string" || (kind !== "person" && kind !== "app")) {
    return undefined;
  }
  return isStringOrNull(company) && isBoolean(external) && isBoolean(pinned) && match !== undefined
    ? { id, name, kind, external, match }
    : undefined;
};

export const readSlackPeoplePage = (body: unknown): SlackPeoplePage | undefined => {
  if (!isRecord(body) || body["_tag"] !== "SlackPeoplePage") {
    return undefined;
  }
  const people = readEach(body["people"], readSlackPeoplePerson);
  const { nextCursor } = body;
  const matchedUserIds = readEach(body["matchedUserIds"], readString);
  return people !== undefined && isStringOrNull(nextCursor) && matchedUserIds !== undefined
    ? { _tag: "SlackPeoplePage", people, nextCursor }
    : undefined;
};

// --- Doc images and link previews (`DocMedia.ts`) ---------------------------

export type DocImageContentType = (typeof docImageContentTypes)[number];

/** One image of a doc, as the server stored it: its kind and sides read from its bytes. */
export interface DocImage {
  readonly _tag: "DocImage";
  readonly id: string;
  readonly docId: string;
  readonly contentType: DocImageContentType;
  readonly size: number;
  readonly width: number;
  readonly height: number;
}

/** `POST` `docImagesPath`: the image stored, and the doc's stored format now. */
export interface DocImageUploaded {
  readonly _tag: "DocImageUploaded";
  readonly image: DocImage;
  readonly formatVersion: number;
}

/** `GET` `docLinkPreviewsPath`: every page the doc lists; empty while previews are off. */
export interface DocLinkPreviewList {
  readonly _tag: "DocLinkPreviewList";
  readonly previews: ReadonlyArray<DocLinkPreview>;
}

/** `POST` `docLinkPreviewsResolvePath`: the page, now listed on the doc. */
export interface DocLinkPreviewResolved {
  readonly _tag: "DocLinkPreviewResolved";
  readonly preview: DocLinkPreview;
  readonly formatVersion: number;
}

const isDocImageContentType = isOneOf(docImageContentTypes);

const isImageSideValue = (value: unknown): value is number =>
  isIntAtLeast(value, 1) && value <= docImageMaxSide;

const readDocImage = (value: unknown): DocImage | undefined => {
  if (!isRecord(value) || value["_tag"] !== "DocImage") {
    return undefined;
  }
  const { id, docId, contentType, size, width, height } = value;
  return isUuid(id) &&
    typeof docId === "string" &&
    isDocImageContentType(contentType) &&
    isIntAtLeast(size, 1) &&
    size <= docImageMaxBytes &&
    isImageSideValue(width) &&
    isImageSideValue(height)
    ? { _tag: "DocImage", id, docId, contentType, size, width, height }
    : undefined;
};

export const readDocImageUploaded = (body: unknown): DocImageUploaded | undefined => {
  if (!isRecord(body) || body["_tag"] !== "DocImageUploaded") {
    return undefined;
  }
  const image = readDocImage(body["image"]);
  const { formatVersion } = body;
  return image !== undefined && isIntAtLeast(formatVersion, 1)
    ? { _tag: "DocImageUploaded", image, formatVersion }
    : undefined;
};

export const readDocLinkPreviewList = (body: unknown): DocLinkPreviewList | undefined => {
  if (!isRecord(body) || body["_tag"] !== "DocLinkPreviewList") {
    return undefined;
  }
  const previews = readEach(body["previews"], (value) => readDocLinkPreview(value));
  return previews === undefined ? undefined : { _tag: "DocLinkPreviewList", previews };
};

export const readDocLinkPreviewResolved = (body: unknown): DocLinkPreviewResolved | undefined => {
  if (!isRecord(body) || body["_tag"] !== "DocLinkPreviewResolved") {
    return undefined;
  }
  const preview = readDocLinkPreview(body["preview"]);
  const { formatVersion } = body;
  return preview !== undefined && isIntAtLeast(formatVersion, 1)
    ? { _tag: "DocLinkPreviewResolved", preview, formatVersion }
    : undefined;
};

/* ------------------------------------------------------------------ */
/* Spaces (`Spaces.ts`): shared collections of docs, decks and sheets. */
/* ------------------------------------------------------------------ */

/** One member of a Space and their role on everything in it. */
export interface SpaceMember {
  readonly userId: string;
  readonly name: string;
  readonly image: string | null;
  readonly role: DocRole;
}

/** A folder in a Space, one level, the same for everyone in the Space. */
export interface SpaceFolder {
  readonly _tag: "SpaceFolder";
  readonly id: string;
  readonly name: string;
  /** Its order key among the documents and folders at the Space's top. */
  readonly position: string | null;
  readonly createdAt: string;
  readonly updatedAt: string;
}

/** The fields a `SpaceSummary` and a `SpaceDetails` share. */
interface SpaceFields {
  readonly id: string;
  readonly name: string;
  readonly description: string | null;
  /** Who created it; `null` once their account is gone. */
  readonly createdBy: string | null;
  /** The person's role in it. */
  readonly role: DocRole;
  /** Whether the person may delete it now: its creator while a member, else any editor. */
  readonly canDelete: boolean;
  readonly memberCount: number;
  /**
   * Its order key in the person's own list of Spaces, `null` while they
   * never placed it. Missing from a server from before the order.
   */
  readonly position?: string | null;
  /** Its folders. Missing from a server from before Space folders. */
  readonly folders?: ReadonlyArray<SpaceFolder>;
  readonly createdAt: string;
  readonly updatedAt: string;
}

/** A Space as the person sees it in their list. */
export interface SpaceSummary extends SpaceFields {
  readonly _tag: "SpaceSummary";
}

/** A Space with its members, by name. */
export interface SpaceDetails extends SpaceFields {
  readonly _tag: "SpaceDetails";
  readonly members: ReadonlyArray<SpaceMember>;
}

/** The Spaces the person is in, by name. */
export interface SpaceList {
  readonly _tag: "SpaceList";
  readonly spaces: ReadonlyArray<SpaceSummary>;
}

/** A Space's documents, most recently changed first. */
export interface SpaceDocList {
  readonly _tag: "SpaceDocList";
  readonly docs: ReadonlyArray<Doc>;
}

/** The Space is gone; its documents are Private to their owners. */
export interface SpaceDeleted {
  readonly _tag: "SpaceDeleted";
  readonly id: string;
}

/** The folder is gone; its documents are at the Space's top. */
export interface SpaceFolderDeleted {
  readonly _tag: "SpaceFolderDeleted";
  readonly id: string;
}

/** The person is no longer in the Space. */
export interface SpaceLeft {
  readonly _tag: "SpaceLeft";
  readonly id: string;
}

const readSpaceMember = (value: unknown): SpaceMember | undefined => {
  if (!isRecord(value)) {
    return undefined;
  }
  const { userId, name, image, role } = value;
  return typeof userId === "string" &&
    typeof name === "string" &&
    isStringOrNull(image) &&
    isDocAccessRole(role)
    ? { userId, name, image, role }
    : undefined;
};

export const readSpaceFolder = (body: unknown): SpaceFolder | undefined => {
  if (!isRecord(body) || body["_tag"] !== "SpaceFolder") {
    return undefined;
  }
  const { id, name, position, createdAt, updatedAt } = body;
  return typeof id === "string" &&
    typeof name === "string" &&
    isStringOrNull(position) &&
    isDateTimeText(createdAt) &&
    isDateTimeText(updatedAt)
    ? { _tag: "SpaceFolder", id, name, position, createdAt, updatedAt }
    : undefined;
};

const readSpaceFields = (value: Record<string, unknown>): SpaceFields | undefined => {
  const { id, name, description, createdBy, role, canDelete, memberCount } = value;
  const { position, createdAt, updatedAt } = value;
  const folders =
    value["folders"] === undefined ? null : readEach(value["folders"], readSpaceFolder);
  if (!isStringOrNullOrMissing(position) || folders === undefined) {
    return undefined;
  }
  if (typeof id !== "string" || typeof name !== "string" || !isStringOrNull(description)) {
    return undefined;
  }
  if (!isStringOrNull(createdBy) || !isDocAccessRole(role) || !isBoolean(canDelete)) {
    return undefined;
  }
  if (!isInt(memberCount) || !isDateTimeText(createdAt) || !isDateTimeText(updatedAt)) {
    return undefined;
  }
  return {
    id,
    name,
    description,
    createdBy,
    role,
    canDelete,
    memberCount,
    ...(position === undefined ? {} : { position }),
    ...(folders === null ? {} : { folders }),
    createdAt,
    updatedAt,
  };
};

export const readSpaceSummary = (body: unknown): SpaceSummary | undefined => {
  if (!isRecord(body) || body["_tag"] !== "SpaceSummary") {
    return undefined;
  }
  const fields = readSpaceFields(body);
  return fields === undefined ? undefined : { _tag: "SpaceSummary", ...fields };
};

export const readSpaceDetails = (body: unknown): SpaceDetails | undefined => {
  if (!isRecord(body) || body["_tag"] !== "SpaceDetails") {
    return undefined;
  }
  const fields = readSpaceFields(body);
  const members = readEach(body["members"], readSpaceMember);
  return fields === undefined || members === undefined
    ? undefined
    : { _tag: "SpaceDetails", ...fields, members };
};

export const readSpaceList = (body: unknown): SpaceList | undefined => {
  if (!isRecord(body) || body["_tag"] !== "SpaceList") {
    return undefined;
  }
  const spaces = readEach(body["spaces"], readSpaceSummary);
  return spaces === undefined ? undefined : { _tag: "SpaceList", spaces };
};

export const readSpaceDocList = (body: unknown): SpaceDocList | undefined => {
  if (!isRecord(body) || body["_tag"] !== "SpaceDocList") {
    return undefined;
  }
  const docs = readEach(body["docs"], readDoc);
  return docs === undefined ? undefined : { _tag: "SpaceDocList", docs };
};

export const readSpaceDeleted = (body: unknown): SpaceDeleted | undefined => {
  if (!isRecord(body) || body["_tag"] !== "SpaceDeleted") {
    return undefined;
  }
  const { id } = body;
  return typeof id === "string" ? { _tag: "SpaceDeleted", id } : undefined;
};

export const readSpaceFolderDeleted = (body: unknown): SpaceFolderDeleted | undefined => {
  if (!isRecord(body) || body["_tag"] !== "SpaceFolderDeleted") {
    return undefined;
  }
  const { id } = body;
  return typeof id === "string" ? { _tag: "SpaceFolderDeleted", id } : undefined;
};

export const readSpaceLeft = (body: unknown): SpaceLeft | undefined => {
  if (!isRecord(body) || body["_tag"] !== "SpaceLeft") {
    return undefined;
  }
  const { id } = body;
  return typeof id === "string" ? { _tag: "SpaceLeft", id } : undefined;
};

/*
 * Pinned messages (`Pins.ts`) and the person's saved items (`SavedItems.ts`).
 * As above, each reader refuses a value of the wrong type and ignores
 * fields the app does not read.
 */

/** One pinned message, with what its card shows and what a jump to it needs. */
export interface PinnedMessageItem extends MessagePin {
  readonly id: string;
  readonly channelId: string;
  readonly sequence: number;
  readonly position: number;
  /** Its thread's parent for a reply, else `null`. */
  readonly parentMessageId: string | null;
  readonly text: string;
  readonly mentions: MessageMentions | null;
  readonly author: MessageAuthor | null;
  readonly slackAuthor: SlackAuthor | null;
  readonly createdAt: string;
  readonly editedAt: string | null;
  readonly replyCount: number;
  readonly files: ReadonlyArray<MessageFile>;
  readonly docShared: DocSharedCard | null;
  /** Whether the person reading saved it for later. */
  readonly isSaved: boolean;
}

/** A page of a channel's pins, newest pin first. */
export interface PinnedMessagesList {
  readonly _tag: "PinnedMessagesList";
  readonly items: ReadonlyArray<PinnedMessageItem>;
  /** How many pins the channel shows now, whatever the page (`Channel.pinnedCount`). */
  readonly totalCount: number;
  readonly nextCursor: string | null;
}

/** The answer to a pin or an unpin. */
export interface PinMessageResult {
  readonly _tag: "PinMessageResult";
  readonly pinned: boolean;
  readonly pinnedCount: number;
  readonly pin: MessagePin | null;
}

const readPinnedMessageItem = (value: unknown): PinnedMessageItem | undefined => {
  if (!isRecord(value)) {
    return undefined;
  }
  const pin = readMessagePin(value);
  const { id, channelId, sequence, position, parentMessageId, text, createdAt, editedAt } = value;
  const { replyCount, isSaved } = value;
  const author = readMessageAuthor(value["author"]);
  const slackAuthor = readSlackAuthor(value["slackAuthor"]);
  const mentions = readMentions(value["mentions"]);
  const files = readMessageFiles(value["files"]);
  const docShared = value["docShared"] === null ? null : readDocSharedCard(value["docShared"]);
  if (pin === undefined || !isUuid(id) || !isUuid(channelId) || !isUuidOrNull(parentMessageId)) {
    return undefined;
  }
  if (!isPositive(sequence) || !isPositive(position) || typeof text !== "string") {
    return undefined;
  }
  if (!isDateTimeText(createdAt) || !isDateTimeOrNull(editedAt) || !isCountFrom0(replyCount)) {
    return undefined;
  }
  if (author === undefined || slackAuthor === undefined || mentions === undefined) {
    return undefined;
  }
  if (files === undefined || docShared === undefined || typeof isSaved !== "boolean") {
    return undefined;
  }
  return {
    id,
    channelId,
    sequence,
    position,
    parentMessageId,
    text,
    mentions,
    author,
    slackAuthor,
    createdAt,
    editedAt,
    replyCount,
    files,
    docShared,
    ...pin,
    isSaved,
  };
};

export const readPinnedMessagesList = (body: unknown): PinnedMessagesList | undefined => {
  if (!isRecord(body) || body["_tag"] !== "PinnedMessagesList") {
    return undefined;
  }
  const items = readEach(body["items"], readPinnedMessageItem);
  const { totalCount, nextCursor } = body;
  if (items === undefined || items.length > pinnedMessagesMaxLimit) {
    return undefined;
  }
  return isCountFrom0(totalCount) && isStringOrNull(nextCursor)
    ? { _tag: "PinnedMessagesList", items, totalCount, nextCursor }
    : undefined;
};

export const readPinMessageResult = (body: unknown): PinMessageResult | undefined => {
  if (!isRecord(body) || body["_tag"] !== "PinMessageResult") {
    return undefined;
  }
  const { pinned, pinnedCount } = body;
  const pin = readNullablePin(body["pin"]);
  return typeof pinned === "boolean" && isCountFrom0(pinnedCount) && pin !== undefined
    ? { _tag: "PinMessageResult", pinned, pinnedCount, pin }
    : undefined;
};

export type { SavedItemStatus };

/**
 * A saved message as the person's list shows it (`SavedItem` in
 * `SavedItems.ts`): the item, where its message is, and the message.
 */
export interface SavedItem extends Pick<
  FollowedThreadItem,
  "channelId" | "channelKind" | "channelName" | "channelVisibility" | "people" | "slackPeople"
> {
  readonly _tag: "SavedItem";
  readonly id: string;
  readonly workspaceId: string;
  readonly messageId: string;
  readonly status: SavedItemStatus;
  /** ISO 8601, or `null` for no reminder. */
  readonly remindAt: string | null;
  readonly remindedAt: string | null;
  /** The reminder has passed, by the server's clock, for an item in progress. */
  readonly isDue: boolean;
  readonly savedAt: string;
  readonly updatedAt: string;
  /** Its thread's parent for a reply, else `null`. */
  readonly parentMessageId: string | null;
  readonly sequence: number;
  readonly text: string;
  readonly author: MessageAuthor | null;
  readonly slackAuthor: SlackAuthor | null;
  readonly messageCreatedAt: string;
  readonly replyCount: number;
  readonly fileCount: number;
  readonly docShared: DocSharedCard | null;
}

export interface SavedItemCounts {
  readonly inProgress: number;
  readonly archived: number;
  readonly completed: number;
  readonly due: number;
}

/** A page of the person's saved items of one status. */
export interface SavedItemsList {
  readonly _tag: "SavedItemsList";
  readonly items: ReadonlyArray<SavedItem>;
  readonly counts: SavedItemCounts;
  readonly nextCursor: string | null;
}

/** How many saved items in progress are due, and how many are in progress. */
export interface SavedItemsDueCount {
  readonly _tag: "SavedItemsDueCount";
  readonly dueCount: number;
  readonly inProgressCount: number;
}

export const readSavedItem = (body: unknown): SavedItem | undefined => {
  if (!isRecord(body) || body["_tag"] !== "SavedItem") {
    return undefined;
  }
  const place = readThreadPlace(body);
  const { id, workspaceId, messageId, status, remindAt, remindedAt, isDue, savedAt } = body;
  const { updatedAt, parentMessageId, sequence, text, messageCreatedAt } = body;
  const { replyCount, fileCount } = body;
  const author = readMessageAuthor(body["author"]);
  const slackAuthor = readSlackAuthor(body["slackAuthor"]);
  const docShared = body["docShared"] === null ? null : readDocSharedCard(body["docShared"]);
  if (place === undefined || !isUuid(id) || typeof workspaceId !== "string") {
    return undefined;
  }
  if (!isUuid(messageId) || typeof status !== "string" || !isSavedItemStatus(status)) {
    return undefined;
  }
  if (!isDateTimeOrNull(remindAt) || !isDateTimeOrNull(remindedAt) || typeof isDue !== "boolean") {
    return undefined;
  }
  if (!isDateTimeText(savedAt) || !isDateTimeText(updatedAt) || !isUuidOrNull(parentMessageId)) {
    return undefined;
  }
  if (!isPositive(sequence) || typeof text !== "string" || !isDateTimeText(messageCreatedAt)) {
    return undefined;
  }
  if (!isCountFrom0(replyCount) || !isCountFrom0(fileCount)) {
    return undefined;
  }
  if (author === undefined || slackAuthor === undefined || docShared === undefined) {
    return undefined;
  }
  return {
    _tag: "SavedItem",
    id,
    workspaceId,
    messageId,
    status,
    remindAt,
    remindedAt,
    isDue,
    savedAt,
    updatedAt,
    ...place,
    parentMessageId,
    sequence,
    text,
    author,
    slackAuthor,
    messageCreatedAt,
    replyCount,
    fileCount,
    docShared,
  };
};

const readSavedItemCounts = (value: unknown): SavedItemCounts | undefined => {
  if (!isRecord(value)) {
    return undefined;
  }
  const { inProgress, archived, completed, due } = value;
  return isCountFrom0(inProgress) &&
    isCountFrom0(archived) &&
    isCountFrom0(completed) &&
    isCountFrom0(due)
    ? { inProgress, archived, completed, due }
    : undefined;
};

export const readSavedItemsList = (body: unknown): SavedItemsList | undefined => {
  if (!isRecord(body) || body["_tag"] !== "SavedItemsList") {
    return undefined;
  }
  const items = readEach(body["items"], readSavedItem);
  const counts = readSavedItemCounts(body["counts"]);
  const { nextCursor } = body;
  if (items === undefined || items.length > savedItemsMaxLimit || counts === undefined) {
    return undefined;
  }
  return isStringOrNull(nextCursor)
    ? { _tag: "SavedItemsList", items, counts, nextCursor }
    : undefined;
};

export const readSavedItemsDueCount = (body: unknown): SavedItemsDueCount | undefined => {
  if (!isRecord(body) || body["_tag"] !== "SavedItemsDueCount") {
    return undefined;
  }
  const { dueCount, inProgressCount } = body;
  return isCountFrom0(dueCount) && isCountFrom0(inProgressCount)
    ? { _tag: "SavedItemsDueCount", dueCount, inProgressCount }
    : undefined;
};

// ---------------------------------------------------------------------------
// Drafts (`MessageDrafts.ts` in `@zeke/shared`).

/** Someone picked in a draft (`DraftPickedPerson`): `slack` marks someone only in Slack. */
export interface DraftPick {
  readonly userId: string;
  readonly name: string;
  readonly slack?: true;
}

/**
 * One of the person's drafts, as the phone uses it: its box, its words and
 * when the server saved it. Where it is, the phone reads from its own lists.
 */
export interface MessageDraft {
  readonly id: string;
  readonly channelId: string;
  readonly parentMessageId: string | null;
  readonly text: string;
  readonly picked: ReadonlyArray<DraftPick>;
  readonly updatedAt: string;
}

/** Every draft the person can still send in the workspace, last saved first. */
export interface MessageDraftsList {
  readonly drafts: ReadonlyArray<MessageDraft>;
}

/** What a save answers: kept as of `updatedAt`, or over (`null`: sent or deleted, now or before). */
export interface MessageDraftAnswer {
  readonly draftId: string;
  readonly updatedAt: string | null;
}

export const readDraftPick = (value: unknown): DraftPick | undefined => {
  if (!isRecord(value)) {
    return undefined;
  }
  const { userId, name, slack } = value;
  return typeof userId === "string" && typeof name === "string"
    ? { userId, name, ...(slack === true ? { slack } : {}) }
    : undefined;
};

const readMessageDraft = (value: unknown): MessageDraft | undefined => {
  if (!isRecord(value) || value["_tag"] !== "MessageDraft") {
    return undefined;
  }
  const { id, channelId, parentMessageId, text, updatedAt } = value;
  const picked = readEach(value["picked"], readDraftPick);
  if (!isUuid(id) || !isUuid(channelId) || !isUuidOrNull(parentMessageId)) {
    return undefined;
  }
  return typeof text === "string" && picked !== undefined && isDateTimeText(updatedAt)
    ? { id, channelId, parentMessageId, text, picked, updatedAt }
    : undefined;
};

export const readMessageDraftsList = (body: unknown): MessageDraftsList | undefined => {
  if (!isRecord(body) || body["_tag"] !== "MessageDraftsList") {
    return undefined;
  }
  const drafts = readEach(body["drafts"], readMessageDraft);
  return drafts === undefined ? undefined : { drafts };
};

export const readMessageDraftAnswer = (body: unknown): MessageDraftAnswer | undefined => {
  if (!isRecord(body) || !isUuid(body["draftId"])) {
    return undefined;
  }
  const { draftId, updatedAt } = body;
  if (body["_tag"] === "MessageDraftEnded") {
    return { draftId, updatedAt: null };
  }
  return body["_tag"] === "MessageDraftSaved" && isDateTimeText(updatedAt)
    ? { draftId, updatedAt }
    : undefined;
};
