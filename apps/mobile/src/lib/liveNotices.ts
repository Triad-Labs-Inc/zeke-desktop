import type { ChannelNotify } from "@zeke/shared/notifySettings";
import { isUtcInstantText } from "@zeke/shared/utcInstants";
import { isChannelNotify, isIntAtLeast, isRecord, isUuid, readEach } from "./wire.ts";

/**
 * The live room's protocol as the phone reads it: the values of
 * `packages/shared/src/Live.ts`, copied because that module brings Effect,
 * and a hand-written reader of its notices. `test/wire.test.ts` holds the
 * values and the reader to the shared ones.
 *
 * Like the shared `readLiveNotice`, the reader answers `undefined` for text
 * that is not JSON (`pong` included), a kind it does not know, and a known
 * kind it cannot read: the room adds kinds over time, and a notice only
 * ever says "look again", so dropping one is safe.
 */

/** `liveHeartbeatSeconds`: how often the app sends {@link livePing}. */
export const liveHeartbeatSeconds = 30;

/** `livePing`: the heartbeat, plain text. */
export const livePing = "ping";

/** `livePong`: the runtime's answer to the heartbeat. */
export const livePong = "pong";

/** `liveCheckIntervalSeconds`: how often a connected app calls the check route. */
export const liveCheckIntervalSeconds = 10 * 60;

/** `liveTypingExpirySeconds`: how long someone shows as typing without a new notice. */
export const liveTypingExpirySeconds = 6;

/** `liveStateChangeIntervalSeconds`: the room applies at most one `Viewing` per connection in this time. */
export const liveStateChangeIntervalSeconds = 2;

/** `liveTypingRepeatSeconds`: while the person types, `typing: true` goes at most this often. */
export const liveTypingRepeatSeconds = 3;

/** `liveCloseCodes`: the room's close codes; `Live.ts` says what each asks of the app. */
export const liveCloseCodes = {
  accessEnded: 4001,
  checkAgain: 4002,
  sessionEnded: 4003,
  tooManyConnections: 4004,
  policyViolation: 1008,
} as const;

export type LivePresence = "online" | "away" | "offline";

export interface LiveMentionNotice {
  readonly userIds: ReadonlyArray<string>;
  readonly channel: boolean;
  readonly here: boolean;
}

/** How many people have one document of a Space open now (`LiveSpaceDocCount`). */
export interface SpaceDocCount {
  readonly spaceId: string;
  readonly docId: string;
  readonly count: number;
}

/** Every notice of `LiveNotice`, with the fields the phone reads. */
export type LiveNotice =
  | {
      readonly _tag: "Hello";
      readonly protocolVersion: number;
      readonly people: ReadonlyArray<{
        readonly userId: string;
        readonly presence: LivePresence;
      }>;
      /** Every open document of the person's Spaces; left out by an older server. */
      readonly hereNow?: ReadonlyArray<SpaceDocCount>;
    }
  | {
      readonly _tag: "ChannelMessage";
      readonly channelId: string;
      readonly sequence: number;
      /** The channel's largest position as the message left it: the message's own. */
      readonly position?: number;
      readonly authorUserId?: string | null;
      readonly inMainList?: boolean;
      readonly isReply?: boolean;
      readonly mentions?: LiveMentionNotice;
    }
  | {
      readonly _tag: "MessagesChanged";
      readonly channelId: string;
      readonly change: number;
      readonly mentions?: LiveMentionNotice;
      readonly mentionsRemoved?: boolean;
      readonly countsChanged?: boolean;
      readonly deletedSequence?: number;
      readonly reactionOnly?: boolean;
    }
  | { readonly _tag: "MessageReacted"; readonly channelId: string }
  | { readonly _tag: "ChannelRead"; readonly channelId: string; readonly lastReadSequence: number }
  | {
      readonly _tag: "ChannelUnread";
      readonly channelId: string;
      readonly lastReadSequence: number;
      readonly latestSequence: number;
      readonly unreadCount: number;
      readonly mentionCount: number;
    }
  | { readonly _tag: "ThreadRead"; readonly channelId: string; readonly parentMessageId: string }
  | {
      readonly _tag: "ThreadFollow";
      readonly channelId: string;
      readonly parentMessageId: string;
    }
  | {
      readonly _tag: "ChannelNotifyChanged";
      readonly channelId: string;
      readonly setting: ChannelNotify;
    }
  | { readonly _tag: "NotificationSettingsChanged" }
  | { readonly _tag: "InboxChanged" }
  | { readonly _tag: "ChannelsChanged" }
  | { readonly _tag: "MembersChanged" }
  | { readonly _tag: "SlackChanged"; readonly linksChanged?: boolean }
  | { readonly _tag: "CustomEmojiChanged" }
  | { readonly _tag: "DocsChanged" }
  | { readonly _tag: "SpacesChanged" }
  | { readonly _tag: "DocCommentsChanged"; readonly docId: string }
  /** Agents changed a Space's doc, or somebody undid what they did. */
  | { readonly _tag: "DocAgentRunsChanged"; readonly docId: string }
  /** The count of a Space's document changed; `0` once the last person closed it. */
  | ({ readonly _tag: "SpaceDocHereNow" } & SpaceDocCount)
  /** A channel's pins changed: its count of shown pins is now `pinnedCount`. */
  | { readonly _tag: "PinsChanged"; readonly channelId: string; readonly pinnedCount: number }
  /**
   * The person's saved items changed, or one of their reminders fired
   * (`remindedItemId`): `dueCount` is how many in progress are due now.
   */
  | {
      readonly _tag: "SavedItemsChanged";
      readonly dueCount: number;
      readonly remindedItemId: string | null;
    }
  /** One of the person's drafts was saved, or sent or deleted (`updatedAt` is `null`). */
  | {
      readonly _tag: "MessageDraftChanged";
      readonly draftId: string;
      readonly updatedAt: string | null;
    }
  | {
      readonly _tag: "Presence";
      readonly userId: string;
      readonly presence: LivePresence | "hidden";
    }
  | {
      readonly _tag: "Typing";
      readonly channelId: string;
      readonly userId: string;
      readonly typing: boolean;
    }
  | {
      readonly _tag: "ThreadTyping";
      readonly channelId: string;
      readonly parentMessageId: string;
      readonly userId: string;
      readonly typing: boolean;
    };

const isPresence = (value: unknown): value is LivePresence =>
  value === "online" || value === "away" || value === "offline";

const isOptionalBoolean = (value: unknown): value is boolean | undefined =>
  value === undefined || typeof value === "boolean";

const readMentions = (value: unknown): LiveMentionNotice | undefined => {
  if (!isRecord(value)) {
    return undefined;
  }
  const userIds = readEach(value["userIds"], (item) =>
    typeof item === "string" ? item : undefined,
  );
  const { channel, here } = value;
  return userIds !== undefined && typeof channel === "boolean" && typeof here === "boolean"
    ? { userIds, channel, here }
    : undefined;
};

/** `mentions` when the notice has it, `null` when it has none, `undefined` when it cannot be read. */
const optionalMentions = (value: unknown): LiveMentionNotice | null | undefined =>
  value === undefined ? null : readMentions(value);

const readSpaceDocCount = (value: unknown): SpaceDocCount | undefined => {
  if (!isRecord(value)) {
    return undefined;
  }
  const { spaceId, docId, count } = value;
  return typeof spaceId === "string" &&
    typeof docId === "string" &&
    typeof count === "number" &&
    Number.isInteger(count)
    ? { spaceId, docId, count }
    : undefined;
};

const readHello = (body: Record<string, unknown>): LiveNotice | undefined => {
  const { protocolVersion } = body;
  const people = readEach(body["people"], (item) => {
    if (!isRecord(item)) {
      return undefined;
    }
    const { userId, presence } = item;
    return typeof userId === "string" && isPresence(presence) ? { userId, presence } : undefined;
  });
  const hereNow =
    body["hereNow"] === undefined ? null : readEach(body["hereNow"], readSpaceDocCount);
  if (people === undefined || hereNow === undefined) {
    return undefined;
  }
  return Number.isInteger(protocolVersion) && typeof protocolVersion === "number"
    ? { _tag: "Hello", protocolVersion, people, ...(hereNow === null ? {} : { hereNow }) }
    : undefined;
};

const readChannelMessage = (body: Record<string, unknown>): LiveNotice | undefined => {
  const { channelId, sequence, position, authorUserId, inMainList, isReply } = body;
  if (!isUuid(channelId) || !isIntAtLeast(sequence, 1)) {
    return undefined;
  }
  if (position !== undefined && !isIntAtLeast(position, 1)) {
    return undefined;
  }
  if (authorUserId !== undefined && authorUserId !== null && typeof authorUserId !== "string") {
    return undefined;
  }
  if (!isOptionalBoolean(inMainList) || !isOptionalBoolean(isReply)) {
    return undefined;
  }
  const mentions = optionalMentions(body["mentions"]);
  if (mentions === undefined) {
    return undefined;
  }
  return {
    _tag: "ChannelMessage",
    channelId,
    sequence,
    ...(position === undefined ? {} : { position }),
    ...(authorUserId === undefined ? {} : { authorUserId }),
    ...(inMainList === undefined ? {} : { inMainList }),
    ...(isReply === undefined ? {} : { isReply }),
    ...(mentions === null ? {} : { mentions }),
  };
};

const readMessagesChanged = (body: Record<string, unknown>): LiveNotice | undefined => {
  const { channelId, change, mentionsRemoved, countsChanged, deletedSequence } = body;
  if (!isUuid(channelId) || !isIntAtLeast(change, 1)) {
    return undefined;
  }
  if (!isOptionalBoolean(mentionsRemoved) || !isOptionalBoolean(countsChanged)) {
    return undefined;
  }
  if (!isOptionalBoolean(body["reactionOnly"]) || !isOptionalBoolean(body["copied"])) {
    return undefined;
  }
  if (deletedSequence !== undefined && !isIntAtLeast(deletedSequence, 1)) {
    return undefined;
  }
  const mentions = optionalMentions(body["mentions"]);
  if (mentions === undefined) {
    return undefined;
  }
  return {
    _tag: "MessagesChanged",
    channelId,
    change,
    ...(mentions === null ? {} : { mentions }),
    ...(mentionsRemoved === undefined ? {} : { mentionsRemoved }),
    ...(countsChanged === undefined ? {} : { countsChanged }),
    ...(deletedSequence === undefined ? {} : { deletedSequence }),
    ...(body["reactionOnly"] === undefined ? {} : { reactionOnly: body["reactionOnly"] }),
  };
};

const readChannelUnread = (body: Record<string, unknown>): LiveNotice | undefined => {
  const { channelId, markId, lastReadSequence, latestSequence, unreadCount, mentionCount } = body;
  if (!isUuid(channelId) || !isUuid(markId)) {
    return undefined;
  }
  if (!isIntAtLeast(lastReadSequence, 0) || !isIntAtLeast(latestSequence, 0)) {
    return undefined;
  }
  if (!isIntAtLeast(unreadCount, 0) || !isIntAtLeast(mentionCount, 0)) {
    return undefined;
  }
  return {
    _tag: "ChannelUnread",
    channelId,
    lastReadSequence,
    latestSequence,
    unreadCount,
    mentionCount,
  };
};

/** A notice of one thread (`ThreadRead`, `ThreadFollow`), by its channel and parent. */
const readThreadNotice = (
  tag: "ThreadRead" | "ThreadFollow",
  body: Record<string, unknown>,
): LiveNotice | undefined => {
  const { channelId, parentMessageId, lastSeenSequence } = body;
  if (!isUuid(channelId) || !isUuid(parentMessageId) || !isIntAtLeast(lastSeenSequence, 0)) {
    return undefined;
  }
  if (tag === "ThreadFollow" && typeof body["following"] !== "boolean") {
    return undefined;
  }
  return { _tag: tag, channelId, parentMessageId };
};

const readTyping = (body: Record<string, unknown>): LiveNotice | undefined => {
  const { channelId, userId, typing } = body;
  return isUuid(channelId) && typeof userId === "string" && typeof typing === "boolean"
    ? { _tag: "Typing", channelId, userId, typing }
    : undefined;
};

const readThreadTyping = (body: Record<string, unknown>): LiveNotice | undefined => {
  const { channelId, parentMessageId, userId, typing } = body;
  if (!isUuid(channelId) || !isUuid(parentMessageId)) {
    return undefined;
  }
  return typeof userId === "string" && typeof typing === "boolean"
    ? { _tag: "ThreadTyping", channelId, parentMessageId, userId, typing }
    : undefined;
};

const readNotice = (body: Record<string, unknown>): LiveNotice | undefined => {
  const { channelId } = body;
  switch (body["_tag"]) {
    case "Hello":
      return readHello(body);
    case "ChannelMessage":
      return readChannelMessage(body);
    case "MessagesChanged":
      return readMessagesChanged(body);
    case "MessageReacted": {
      const { messageId, reactorUserId, sequence, change } = body;
      if (!isUuid(channelId) || !isUuid(messageId) || typeof reactorUserId !== "string") {
        return undefined;
      }
      return isIntAtLeast(sequence, 1) && isIntAtLeast(change, 1)
        ? { _tag: "MessageReacted", channelId }
        : undefined;
    }
    case "ChannelRead": {
      const { lastReadSequence } = body;
      return isUuid(channelId) && isIntAtLeast(lastReadSequence, 0)
        ? { _tag: "ChannelRead", channelId, lastReadSequence }
        : undefined;
    }
    case "ChannelUnread":
      return readChannelUnread(body);
    case "ThreadRead":
    case "ThreadFollow":
      return readThreadNotice(body["_tag"], body);
    case "ChannelNotifyChanged": {
      const { setting } = body;
      return isUuid(channelId) && isChannelNotify(setting)
        ? { _tag: "ChannelNotifyChanged", channelId, setting }
        : undefined;
    }
    case "NotificationSettingsChanged":
    case "InboxChanged":
    case "ChannelsChanged":
    case "MembersChanged":
    case "CustomEmojiChanged":
    case "DocsChanged":
    case "SpacesChanged":
      return { _tag: body["_tag"] };
    case "SpaceDocHereNow": {
      const count = readSpaceDocCount(body);
      return count === undefined ? undefined : { _tag: "SpaceDocHereNow", ...count };
    }
    case "DocCommentsChanged":
    case "DocAgentRunsChanged": {
      const { docId } = body;
      return isUuid(docId) ? { _tag: body["_tag"], docId } : undefined;
    }
    case "SlackChanged": {
      const { linksChanged } = body;
      if (!isOptionalBoolean(linksChanged)) {
        return undefined;
      }
      return linksChanged === undefined
        ? { _tag: "SlackChanged" }
        : { _tag: "SlackChanged", linksChanged };
    }
    case "Presence": {
      const { userId, presence } = body;
      return typeof userId === "string" && (isPresence(presence) || presence === "hidden")
        ? { _tag: "Presence", userId, presence }
        : undefined;
    }
    case "PinsChanged": {
      const { pinnedCount } = body;
      return isUuid(channelId) && isIntAtLeast(pinnedCount, 0)
        ? { _tag: "PinsChanged", channelId, pinnedCount }
        : undefined;
    }
    case "SavedItemsChanged": {
      const { dueCount, remindedItemId } = body;
      return isIntAtLeast(dueCount, 0) &&
        (remindedItemId === null || typeof remindedItemId === "string")
        ? { _tag: "SavedItemsChanged", dueCount, remindedItemId }
        : undefined;
    }
    case "MessageDraftChanged": {
      const { draftId, updatedAt } = body;
      return isUuid(draftId) &&
        (updatedAt === null || (typeof updatedAt === "string" && isUtcInstantText(updatedAt)))
        ? { _tag: "MessageDraftChanged", draftId, updatedAt }
        : undefined;
    }
    case "Typing":
      return readTyping(body);
    case "ThreadTyping":
      return readThreadTyping(body);
    default:
      return undefined;
  }
};

/** Reads one text message from the room; see the top of this file for what reads as nothing. */
export const readLiveNotice = (text: string): LiveNotice | undefined => {
  let body: unknown;
  try {
    body = JSON.parse(text);
  } catch {
    return undefined;
  }
  return isRecord(body) ? readNotice(body) : undefined;
};

/**
 * The messages the phone sends to the room (`LiveClientMessage` in
 * `Live.ts`): the channel on screen, and typing in a channel or a thread.
 * Presence (`Active`, `Away`) is not sent: the connection closes in the
 * background instead.
 */
export type LiveClientMessage =
  | { readonly _tag: "Viewing"; readonly channelId: string | null }
  | { readonly _tag: "Typing"; readonly channelId: string; readonly typing: boolean }
  | {
      readonly _tag: "ThreadTyping";
      readonly channelId: string;
      readonly parentMessageId: string;
      readonly typing: boolean;
    };

/** A client message as the JSON text the room reads (`writeLiveClientMessage`). */
export const writeLiveClientMessage = (message: LiveClientMessage) => JSON.stringify(message);
