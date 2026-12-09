import { unreadCountCap } from "@zeke/shared/unreadCounts";
import { uuidPattern } from "@zeke/shared/uuids";

/**
 * The server answers the app reads, as plain types with hand-written
 * checks. The server writes them from the Effect Schemas in `@zeke/shared`
 * (`CurrentUser.ts`, `Workspaces.ts`, `Invites.ts`, `Channels.ts`,
 * `Conversations.ts`, `Messages.ts`, `WorkspaceMembers.ts`), which the app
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
  const { id, name, role, iconVersion } = body;
  if (typeof id !== "string" || !uuidPattern.test(id) || typeof name !== "string") {
    return undefined;
  }
  if (!isWorkspaceRole(role)) {
    return undefined;
  }
  if (iconVersion === undefined) {
    return { _tag: "Workspace", id, name, role };
  }
  if (iconVersion !== null && !(Number.isInteger(iconVersion) && Number(iconVersion) >= 1)) {
    return undefined;
  }
  return {
    _tag: "Workspace",
    id,
    name,
    role,
    iconVersion: iconVersion === null ? null : Number(iconVersion),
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
}

export interface Channel {
  readonly _tag: "Channel";
  readonly id: string;
  readonly name: string;
  readonly visibility: "public" | "private";
  readonly isGeneral: boolean;
  readonly memberCount: number;
  readonly isFavorite?: boolean;
  readonly slack?: ChannelSlackLink | null;
  readonly description?: string | null;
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
}

export interface ConversationSlack {
  readonly kind: "im" | "mpim";
  readonly external: boolean;
  readonly linkedAt: string;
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
  /** ISO 8601, or `null` while it has no entry. */
  readonly lastEntryAt: string | null;
  readonly isNotes: boolean;
  readonly isFavorite?: boolean;
  readonly lastEntryPreview?: ConversationLastEntryPreview | null;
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

export const isIntAtLeast = (value: unknown, min: number): value is number =>
  typeof value === "number" && Number.isInteger(value) && value >= min;

const isStringOrNull = (value: unknown): value is string | null =>
  value === null || typeof value === "string";

/** An ISO 8601 date-time, as `Schema.DateTimeUtcFromString` writes it. */
const isDateTimeText = (value: unknown): value is string =>
  typeof value === "string" && !Number.isNaN(Date.parse(value));

/** An optional field: absent, or one `check` accepts. */
const isAbsentOr = <A>(
  value: unknown,
  check: (item: unknown) => item is A,
): value is A | undefined => value === undefined || check(value);

const isBoolean = (value: unknown): value is boolean => typeof value === "boolean";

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

const readSlackLink = (value: unknown): ChannelSlackLink | null | undefined => {
  if (value === null) {
    return null;
  }
  if (!isRecord(value)) {
    return undefined;
  }
  const { channelName, shared, synced } = value;
  if (typeof channelName !== "string" || !isAbsentOr(shared, isBoolean)) {
    return undefined;
  }
  if (!isAbsentOr(synced, isBoolean)) {
    return undefined;
  }
  return {
    channelName,
    ...(shared === undefined ? {} : { shared }),
    ...(synced === undefined ? {} : { synced }),
  };
};

export const readChannel = (body: unknown): Channel | undefined => {
  if (!isRecord(body) || body["_tag"] !== "Channel") {
    return undefined;
  }
  const { id, name, visibility, isGeneral, memberCount, isFavorite, description } = body;
  if (!isUuid(id) || typeof name !== "string" || typeof isGeneral !== "boolean") {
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
  return {
    _tag: "Channel",
    id,
    name,
    visibility,
    isGeneral,
    memberCount,
    ...(isFavorite === undefined ? {} : { isFavorite }),
    ...(slack === undefined ? {} : { slack }),
    ...(description === undefined ? {} : { description }),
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
  const { id, name, external, company } = value;
  if (typeof id !== "string" || typeof name !== "string" || typeof external !== "boolean") {
    return undefined;
  }
  return isStringOrNull(company) ? { id, name, external, company } : undefined;
};

const readConversationSlack = (value: unknown): ConversationSlack | null | undefined => {
  if (value === null) {
    return null;
  }
  if (!isRecord(value)) {
    return undefined;
  }
  const { kind, external, linkedAt } = value;
  if ((kind !== "im" && kind !== "mpim") || typeof external !== "boolean") {
    return undefined;
  }
  return isDateTimeText(linkedAt) ? { kind, external, linkedAt } : undefined;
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
  const { id, lastEntryAt, isNotes, isFavorite } = body;
  if (!isUuid(id) || typeof isNotes !== "boolean" || !isAbsentOr(isFavorite, isBoolean)) {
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
    lastEntryAt,
    isNotes,
    ...(isFavorite === undefined ? {} : { isFavorite }),
    ...(preview === undefined ? {} : { lastEntryPreview: preview }),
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
  if (!isUuid(channelId) || !isIntAtLeast(latestSequence, 0)) {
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

const readMember = (value: unknown): Member | undefined => {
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
  return fields === undefined ? undefined : { _tag: "ConversationCandidate", ...fields };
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

/** A reader for an answer that is only its tag. */
export const readTagOnly =
  <Tag extends string>(tag: Tag) =>
  (body: unknown): TagOnly<Tag> | undefined =>
    isRecord(body) && body["_tag"] === tag ? { _tag: tag } : undefined;
