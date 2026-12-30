import {
  canDeleteMessage,
  canPostInChannel,
  canPostInConversation,
  canEditMessage,
  deleteRefusals,
  canReadChannel,
  type ChannelNotify,
  EditMessageRequest,
  editRefusals,
  MarkChannelReadRequest,
  MarkChannelUnreadRequest,
  MarkThreadReadRequest,
  SetChannelNotifyRequest,
  type MessagesViewEncoded,
  refusalStatuses,
  SendMessageRequest,
  excerptOf,
  messageChangesMaxLimit,
  reactionRefusals,
} from "@zeke/shared";
import { reactionEmojiOf } from "@zeke/shared/reactionEmoji";
import { channelToken, hereToken, personToken } from "@zeke/shared/mentionTokens";
import { unreadCountCap } from "@zeke/shared/unreadCounts";
import { Effect, Layer, Option, Schema } from "effect";
import { Messages, MessagesListener } from "../src/main/messages/Messages.ts";
import { ServerApi } from "../src/main/ServerApi.ts";
import { Unread, UnreadListener } from "../src/main/unread/Unread.ts";
import {
  ada,
  type FakeServer,
  grace,
  isActiveMember,
  json,
  notFound,
  requestUrl,
  scheme,
  settle,
  type TestUser,
  type TestWorld,
} from "./accountsFakes.ts";
import {
  type ChannelsWorld,
  channelsLayer,
  conversationSentences,
  type FakeChannel,
  type installChannelRoutes,
  isArchivedFake,
} from "./channelsFakes.ts";
import type { MembersWorld } from "./membersFakes.ts";
import { type AccountsOptions, serverAddressOf, type WorkspacesWorld } from "./workspacesFakes.ts";

/**
 * The message routes on the fake server (`accountsFakes.ts`), on the
 * channels of `installChannelRoutes`, with the real server's rules and
 * order (`apps/server/src/messageRoutes.ts`): sign-in, membership, the
 * channel check (`canReadChannel`), the body or query (`before`, `after`
 * and `limit`), then the posting rule (`canPostInChannel`); and
 * `GET …/channel-sequences`, the latest sequence of each channel the
 * person is in, and the conversations in their list. Adding people to a
 * conversation writes its history lines here, and copies its history
 * keeping each `clientMessageId`, its threads attached to the copied
 * parents, as the server does. Also a stand-in for the messages' window.
 *
 * Threads as the real server keeps them: a reply takes the channel's next
 * sequence like any message; the newest page and a `before` page hold the
 * main-list messages only (no plain reply), read up to the latest
 * sequence read first; an `after` page holds everything; every parent
 * carries its thread's summary and every reply its mark with the parent's
 * summary now; `…/messages/<id>/replies` answers a thread's page; a reply
 * to an unknown message is 404 `MessageNotFound`, to a reply or a history
 * line 403 `ReplyNotAllowed`.
 *
 * Read positions as the real server keeps them (`readPositions.ts` in
 * `@zeke/db`): `channel-sequences` answers each person's position and the
 * unread count (written main-list messages past it by someone else,
 * capped), and `POST …/channels/<id>/read` moves it forward, never past
 * the channel's latest sequence, for someone in the channel only. Every
 * position starts at 0 here unless a test sets one (`readPositions`).
 *
 * Each person's own notification setting of a channel, as the real server
 * keeps it on their `channel_members` row: `channel-sequences` answers it,
 * and `PUT …/channels/<id>/notification-setting` sets it, for someone in
 * the channel only (`usual` unless set).
 *
 * Threads' recent repliers and each person's seen position in a thread,
 * as the real server keeps them (`threadReads.ts` in `@zeke/db`): a reply
 * moves its author's position to it and gives the people it names a
 * position at 0, `POST …/messages/<id>/thread-read` moves the position of
 * someone who follows the thread forward, never past the last reply (and
 * writes nothing for anyone else), and every summary
 * says whether its reader follows the thread (wrote its parent, or has a
 * position) and what they have seen (`seenPositions`).
 *
 * Deleting as the real server does (`messageDeletes.ts` in `@zeke/db`):
 * `DELETE …/messages/<id>` (or `remove`, as another computer would) keeps
 * a tombstone that reads with no text or author, gives it the channel's
 * next change and, for a reply, its parent the one after with the summary
 * of the replies left; a tombstone with no reply left, and every deleted
 * reply, is in no page and no count, only in `?changedAfter=` and the
 * delete's answer; a send retried after its message was deleted answers
 * the tombstone.
 *
 * Reactions as the real server keeps them (`messageReactions.ts` in
 * `@zeke/db`): `PUT` and `DELETE …/messages/<id>/reactions/<emoji>` (or
 * `react`, as another person or computer would) add or take back one
 * person's emoji, idempotently; a change gives the message the channel's
 * next change; at most 20 different emoji (a 409 `TooManyReactions`);
 * every read carries each emoji's count, whether the reader reacted and up
 * to ten others, in order of first use. A delete takes them away.
 * `reactionGate`, when set, holds a reaction's answer until it resolves,
 * after the server has saved it, so a test can act while one is out.
 *
 * Positions as the real server keeps them (`messagePositions.ts` in
 * `@zeke/db`), on a small scale that reads easily: each message the channel
 * writes takes position `10 × sequence` (or one past the largest), fixed for
 * good, so its own messages rise in the order of their sequences with room
 * between; a message of the Slack history copy takes the free one just below
 * the next message above it, unless a test names one (to sit among the
 * channel's own by time). Every read asked by position (`positions=1`,
 * `beforePosition`, `afterPosition`, a thread's `positions=1`, a send's,
 * `?changedAfter=`, `channel-sequences`, and an edit's, a delete's and a
 * reaction's answer) answers them, in order of
 * position for the main list, with `latestPosition`; the line of a Slack
 * link to an existing channel (`reserveBand` with a Slack name) shows only
 * there, as `SlackLinked`, and reads by sequence never carry a position.
 * `byPositionDown`, when set, answers every read by position as an older
 * server does: none of its keys.
 */

/** A message on the fake server. */
export interface FakeMessage {
  readonly id: string;
  readonly channelId: string;
  readonly sequence: number;
  /** Its place by time, fixed once written (see the top). */
  readonly position: number;
  readonly clientMessageId: string;
  /** `null` when the account that wrote it no longer exists. */
  readonly author: TestUser | null;
  /** Its text now: an edit changes it in place (`edit`). */
  text: string;
  readonly createdAt: string;
  /** When its text was last edited, `null` when never. */
  editedAt: string | null;
  /** Its place in its channel's changes, `null` when it never changed. */
  change: number | null;
  /** The id of the edit request that last changed its text (`edit_id`), `null` for none. */
  editId: string | null;
  /** What a history line says; `null` for a written message. */
  readonly event: {
    readonly people: ReadonlyArray<TestUser>;
    readonly sharedHistory: boolean;
  } | null;
  /** The parent of a reply; `null` for any other message. */
  readonly parent: FakeMessage | null;
  /** Whether a reply shows in the main list too. */
  readonly alsoInChannel: boolean;
  /** The agent that wrote it as its author; `undefined` for a message a person wrote. */
  sentByAgent?: string;
  /** When it was deleted (`remove`), `null` while it is not. */
  deletedAt: string | null;
  /** Its reactions, one per person and emoji, in the order they were added. */
  reactions: Array<{ readonly emoji: string; readonly person: TestUser }>;
  /** The files sent with it, as reads answer them (`MessageFile`); missing for none. */
  files?: ReadonlyArray<FakeMessageFile>;
  /** For a copy in a conversation's shared history: how many files it did not carry over. */
  filesNotCopied?: number;
  /** For a message from someone only in Slack: who; its `author` then reads as none. */
  slackAuthor?: {
    readonly slackPersonId: string;
    readonly name: string;
    readonly kind: "person" | "app";
    readonly company: string | null;
    readonly hasPicture: boolean;
  };
  /** For an app's message from Slack: its Slack address, for "Open in Slack". */
  openInSlack?: string;
  /** For a message the Slack history copy wrote (`copyIntoBand`). */
  copiedFromSlack?: true;
  /** For the band's top row of a link to an existing channel: the Slack channel's name (its line). */
  readonly slackLinked?: string;
  /** Whose write about it did not reach Slack (`Message.slackNotSent`, in their reads only). */
  slackNotSentFor?: string | null;
  /** Why, with `slackNotSentFor` (`Message.slackNotSentReason`). */
  slackNotSentReason?: string;
  /** Whose Try again of it is still on its way (`Message.slackPending`, in their reads only). */
  slackPendingFor?: string | null;
  /** For a message from Slack: its Slack files not among its files (`Message.slackFiles`). */
  slackFiles?: ReadonlyArray<{
    readonly position: number;
    readonly name: string;
    readonly size: number | null;
    readonly state: "copying" | "in-slack";
    readonly link: string | null;
    readonly downloadable?: boolean;
  }>;
  /**
   * Its link previews as the server keeps them (`LinkPreview`, with
   * `removed` for one its author removed, which reads leave out), read
   * only by position; missing for none.
   */
  linkPreviews?: Array<FakeLinkPreview>;
}

/** A link preview of a fake message: `LinkPreview`'s fields, and whether its author removed it. */
export interface FakeLinkPreview {
  readonly position: number;
  readonly url: string;
  readonly state: "loading" | "ready";
  readonly source: "page" | "slack";
  readonly siteName?: string;
  readonly title?: string;
  readonly description?: string;
  readonly hasImage: boolean;
  readonly hasIcon: boolean;
  readonly imageWidth?: number;
  readonly imageHeight?: number;
  removed?: boolean;
}

/** A file of a message, as the server's reads answer it (`MessageFile`). */
export interface FakeMessageFile {
  readonly id: string;
  readonly name: string;
  readonly size: number;
  readonly kind: "png" | "jpeg" | "gif" | "webp" | null;
  readonly width: number | null;
  readonly height: number | null;
  readonly hasPreview: boolean;
  /** A video's, a sound's or a PDF's kind and claims, as the server answers by position. */
  readonly media?: {
    readonly kind: string;
    readonly durationMillis?: number;
    readonly pages?: number;
  };
}

/**
 * What the file routes (`attachmentsFakes.ts`) say of the files a send
 * names, as the real server's `attachFiles` does: the files to attach, in
 * order, or the refusal (`FileNotFound`, `FileNotReady`).
 */
export type AttachFiles = (
  channelId: string,
  userId: string,
  fileIds: ReadonlyArray<string>,
) =>
  | { readonly files: ReadonlyArray<FakeMessageFile> }
  | { readonly status: number; readonly tag: string };

/** Whether a message shows in the main list: every one but the plain replies. */
const isMainList = (message: FakeMessage) => message.parent === null || message.alsoInChannel;

const decodeSend = Schema.decodeUnknownOption(Schema.fromJsonString(SendMessageRequest));
const decodeEdit = Schema.decodeUnknownOption(Schema.fromJsonString(EditMessageRequest));
const decodeMarkRead = Schema.decodeUnknownOption(Schema.fromJsonString(MarkChannelReadRequest));
const decodeMarkUnread = Schema.decodeUnknownOption(
  Schema.fromJsonString(MarkChannelUnreadRequest),
);
const decodeSetNotify = Schema.decodeUnknownOption(Schema.fromJsonString(SetChannelNotifyRequest));
const decodeMarkThreadRead = Schema.decodeUnknownOption(
  Schema.fromJsonString(MarkThreadReadRequest),
);

/** The key of one person's read position in one channel. */
const readKey = (channelId: string, userId: string) => JSON.stringify([channelId, userId]);

/** A whole number written plainly, as the real server reads a query value. */
const wholeNumber = (value: string | null) =>
  value !== null && /^(0|[1-9][0-9]*)$/.test(value) ? Number(value) : undefined;

/**
 * Adds the message routes to `server`, in front of whatever answers now,
 * for the channels `routes` holds. Call it after `installChannelRoutes`.
 */
export const installMessageRoutes = (
  server: FakeServer,
  routes: ReturnType<typeof installChannelRoutes>,
) => {
  const messages: Array<FakeMessage> = [];
  /** Set by the file routes (`installFileRoutes`), which know the uploads. */
  const fileHooks: { attach: AttachFiles | undefined } = { attach: undefined };
  /** When each channel's newest message was saved, on the channel routes' clock. */
  const postedAt = new Map<string, number>();
  /** Each person's own notification setting, by `readKey`; `usual` when missing. */
  const notifySettings = new Map<string, ChannelNotify>();
  const notifyOf = (channelId: string, userId: string): ChannelNotify =>
    notifySettings.get(readKey(channelId, userId)) ?? "usual";
  /** Sets `userId`'s own setting of `channelId`, as a change from another computer would. */
  const setNotify = (channelId: string, userId: string, setting: ChannelNotify) =>
    notifySettings.set(readKey(channelId, userId), setting);
  /** Each person's read position, by `readKey`; 0 when missing. */
  const readPositions = new Map<string, number>();
  const readPositionOf = (channelId: string, userId: string) =>
    readPositions.get(readKey(channelId, userId)) ?? 0;
  /** Sets `userId`'s read position in `channelId`, as a mark from elsewhere would. */
  const setReadPosition = (channelId: string, userId: string, sequence: number) =>
    readPositions.set(readKey(channelId, userId), sequence);
  /** The unread count the real server works out (`unreadCountOf` in `@zeke/db`). */
  const unreadCountOf = (channelId: string, userId: string) =>
    Math.min(
      messagesOf(channelId).filter(
        (message) =>
          isMainList(message) &&
          message.event === null &&
          message.deletedAt === null &&
          message.sequence > readPositionOf(channelId, userId) &&
          message.author?.id !== userId,
      ).length,
      unreadCountCap,
    );

  /**
   * The mention count, roughly as the real server keeps it
   * (`mentionCountOf` in `@zeke/db`): messages past the position that name
   * the person, or say `<!channel>` or `<!here>` outside a plain reply
   * (everyone here counts as online), by someone else.
   */
  const mentionCountOf = (channelId: string, userId: string) =>
    Math.min(
      messagesOf(channelId).filter(
        (message) =>
          message.deletedAt === null &&
          message.sequence > readPositionOf(channelId, userId) &&
          message.author?.id !== userId &&
          (message.text.includes(personToken(userId)) ||
            (isMainList(message) &&
              (message.text.includes(channelToken) || message.text.includes(hereToken)))),
      ).length,
      unreadCountCap,
    );

  const messagesOf = (channelId: string) =>
    messages.filter((message) => message.channelId === channelId);

  const latestOf = (channelId: string) => messagesOf(channelId).at(-1)?.sequence ?? 0;

  /** The channel's largest position: 0 with no message. */
  const latestPositionOf = (channelId: string) =>
    Math.max(0, ...messagesOf(channelId).map((message) => message.position));

  /** The position a message the channel writes at `sequence` takes: past every other. */
  const nextLivePosition = (channelId: string, sequence: number) =>
    Math.max(10 * sequence, latestPositionOf(channelId) + 1);

  /** The channel's latest change to an existing message: 0 when none changed. */
  const latestChangeOf = (channelId: string) =>
    Math.max(0, ...messagesOf(channelId).map((message) => message.change ?? 0));

  /**
   * The change of the edit that added each person's mention row, by
   * `readKey` of the message's id and the person, as the server's
   * `message_mentions.change`: a row a send wrote, or kept since, has none.
   */
  const mentionChanges = new Map<string, number>();

  /**
   * Edits `message`'s text as the server does: the channel's next change
   * number, and `editedAt` now; the same text changes nothing. In a reply,
   * someone it newly names by name, in the channel, follows the thread, as
   * at a send. It keeps the request's id (`editId`), as the server's
   * `edit_id`. Returns the change number it took (`null` for none).
   */
  const edit = (message: FakeMessage, text: string, editId: string | null = null) => {
    if (message.text === text) {
      return null;
    }
    const change = latestChangeOf(message.channelId) + 1;
    const readersBefore = [ada, grace].filter((person) => mentionsReaderOf(message, person.id));
    const channel = routes.channels.find((candidate) => candidate.id === message.channelId);
    if (message.parent !== null && channel !== undefined) {
      for (const person of [ada, grace]) {
        const key = readKey(message.parent.id, person.id);
        if (
          person.id !== message.author?.id &&
          text.includes(personToken(person.id)) &&
          !message.text.includes(personToken(person.id)) &&
          channel.members.has(person.id) &&
          !seenPositions.has(key)
        ) {
          seenPositions.set(key, 0);
        }
      }
    }
    message.text = text;
    message.change = change;
    message.editId = editId;
    message.editedAt = new Date(Date.UTC(2026, 10, 28, 12, 0, change)).toISOString();
    for (const person of [ada, grace]) {
      const key = readKey(message.id, person.id);
      if (!mentionsReaderOf(message, person.id)) {
        mentionChanges.delete(key);
      } else if (!readersBefore.includes(person)) {
        mentionChanges.set(key, change);
      }
    }
    return change;
  };

  /** The replies of `parent` not deleted. */
  const repliesOf = (parent: FakeMessage) =>
    messages.filter((message) => message.parent?.id === parent.id && message.deletedAt === null);

  /**
   * Whether a page leaves `message` out (`isDroppedMessage`): deleted, and
   * a reply or with no reply left.
   */
  const isDropped = (message: FakeMessage) =>
    message.deletedAt !== null && (message.parent !== null || repliesOf(message).length === 0);

  /**
   * Deletes `message` as the server does: the channel's next change, and
   * for a reply its parent the one after. Returns the rows it changed, in
   * change order.
   */
  const remove = (message: FakeMessage): ReadonlyArray<FakeMessage> => {
    const change = latestChangeOf(message.channelId) + 1;
    message.deletedAt = new Date(Date.UTC(2026, 10, 29, 12, 0, change)).toISOString();
    message.change = change;
    message.editedAt = null;
    message.reactions = [];
    for (const person of [ada, grace]) {
      mentionChanges.delete(readKey(message.id, person.id));
    }
    if (message.parent === null) {
      return [message];
    }
    message.parent.change = change + 1;
    return [message, message.parent];
  };

  /**
   * Adds (`on`) or takes back `person`'s `emoji` on `message`, as the server
   * does: a change takes the channel's next change number; asking for what
   * is so changes nothing. Returns whether it changed, or `too-many` for a
   * twenty-first different emoji.
   */
  /**
   * What `person` wrote about `message` did not reach Slack (`null`: it
   * did, after Try again), as the server marks it: the message takes the
   * channel's next change, a tombstone too.
   */
  const markSlackNotSent = (message: FakeMessage, person: TestUser | null, reason?: string) => {
    message.slackNotSentFor = person?.id ?? null;
    if (reason === undefined) {
      delete message.slackNotSentReason;
    } else {
      message.slackNotSentReason = reason;
    }
    message.change = latestChangeOf(message.channelId) + 1;
    return message.change;
  };

  /**
   * `person`'s Try again of `message` is on its way (`null`: it ended), as
   * the server marks it: the message takes the channel's next change.
   */
  const markSlackPending = (message: FakeMessage, person: TestUser | null) => {
    message.slackPendingFor = person?.id ?? null;
    message.change = latestChangeOf(message.channelId) + 1;
    return message.change;
  };

  const react = (message: FakeMessage, person: TestUser, emoji: string, on: boolean) => {
    const index = message.reactions.findIndex(
      (reaction) => reaction.emoji === emoji && reaction.person.id === person.id,
    );
    if (on === index >= 0) {
      return false;
    }
    if (on) {
      const kinds = new Set(message.reactions.map((reaction) => reaction.emoji));
      if (!kinds.has(emoji) && kinds.size >= 20) {
        return "too-many" as const;
      }
      message.reactions.push({ emoji, person });
    } else {
      message.reactions.splice(index, 1);
    }
    message.change = latestChangeOf(message.channelId) + 1;
    return true;
  };

  /** A message's reactions as `readerId` reads them (`MessageReaction`), in order of first use. */
  const reactionsJson = (message: FakeMessage, readerId: string | undefined) => {
    const kinds = [...new Set(message.reactions.map((reaction) => reaction.emoji))];
    return kinds.map((emoji) => {
      const of = message.reactions.filter((reaction) => reaction.emoji === emoji);
      return {
        emoji,
        count: of.length,
        reacted: of.some((reaction) => reaction.person.id === readerId),
        people: of
          .filter((reaction) => reaction.person.id !== readerId)
          .slice(0, 10)
          .map((reaction) => ({ userId: reaction.person.id, name: reaction.person.name })),
      };
    });
  };

  /**
   * `reactionGate`, when set, holds each reaction's answer, after it is
   * saved, until it resolves. `newerEmoji` are emoji the server's runtime
   * knows and this one does not, which it takes as they are.
   * `reactionLimited`, when set, answers every reaction 429: with our
   * server's `ReactingTooFast` tag (`ours`), or with a proxy's page.
   */
  const hooks: {
    reactionGate: Promise<void> | undefined;
    newerEmoji: Set<string>;
    reactionLimited: "ours" | "proxy" | undefined;
    /** Answers reads by position as a server from before positions: none of their keys. */
    byPositionDown: boolean;
    /**
     * The pictures of link previews, by `<messageId>/<position>/<image|icon>`:
     * their bytes and `content-type`. A picture not here is the one 404.
     */
    linkPreviewPictures: Map<string, { readonly bytes: Uint8Array; readonly type: string }>;
    /** When set, Remove preview and Show previews answer with it (a status and a tag). */
    linkPreviewRefusal: { readonly status: number; readonly tag: string } | undefined;
    /** When set, Remove preview and Show previews wait for it before answering. */
    linkPreviewGate: Promise<void> | undefined;
  } = {
    reactionGate: undefined,
    newerEmoji: new Set(),
    reactionLimited: undefined,
    byPositionDown: false,
    linkPreviewPictures: new Map(),
    linkPreviewRefusal: undefined,
    linkPreviewGate: undefined,
  };

  /** Each person's seen position in each thread, by `readKey` of the parent's id and the person. */
  const seenPositions = new Map<string, number>();
  /** Moves `userId`'s seen position in the thread of `parentId` forward to `sequence`. */
  const setSeen = (parentId: string, userId: string, sequence: number) =>
    seenPositions.set(
      readKey(parentId, userId),
      Math.max(seenPositions.get(readKey(parentId, userId)) ?? 0, sequence),
    );

  /**
   * A thread's summary now, as the server keeps it on its parent, for the
   * person `readerId`; `null` with no reply. The recent repliers are the
   * last three different authors, newest first (an account gone is left
   * out here).
   */
  const summaryOf = (parent: FakeMessage, readerId: string | undefined) => {
    const replies = repliesOf(parent);
    const last = replies.at(-1);
    if (last === undefined) {
      return null;
    }
    const repliers: Array<{ userId: string; name: string; hasPicture?: boolean }> = [];
    for (const reply of replies.toReversed()) {
      // Someone only in Slack is `slack:` and their Slack person's id, as the server names them.
      const replier =
        reply.slackAuthor !== undefined
          ? {
              userId: `slack:${reply.slackAuthor.slackPersonId}`,
              name: reply.slackAuthor.name,
              hasPicture: reply.slackAuthor.hasPicture,
            }
          : reply.author === null
            ? null
            : { userId: reply.author.id, name: reply.author.name };
      if (replier !== null && !repliers.some((known) => known.userId === replier.userId)) {
        repliers.push(replier);
      }
    }
    const seen =
      readerId === undefined ? undefined : seenPositions.get(readKey(parent.id, readerId));
    return {
      replyCount: replies.length,
      lastReplyAt: last.createdAt,
      lastReplySequence: last.sequence,
      recentRepliers: repliers.slice(0, 3),
      following: readerId !== undefined && (parent.author?.id === readerId || seen !== undefined),
      lastSeenSequence: seen ?? 0,
    };
  };

  /**
   * What a message mentions, roughly as the real server resolves it: the
   * test people whose token it holds, and `<!channel>` and `<!here>` in a
   * channel only; `null` for nothing.
   */
  const mentionsOf = (message: FakeMessage) => {
    const isChannel =
      routes.channels.find((channel) => channel.id === message.channelId)?.kind === "channel";
    const people = [ada, grace]
      .filter((person) => message.text.includes(personToken(person.id)))
      .map((person) => ({ userId: person.id, name: person.name }));
    const channel = isChannel && message.text.includes(channelToken);
    const here = isChannel && message.text.includes(hereToken);
    return people.length === 0 && !channel && !here ? null : { people, channel, here };
  };

  /** The messages whose `<!here>` counted for nobody (nobody was online). */
  const hereReachesNobody = new Set<string>();

  /**
   * Whether `message` counts as a mention for `readerId`, as `mentionCountOf`
   * counts one (everyone here counts as online), unless `hereReachesNobody`
   * names the message.
   */
  const mentionsReaderOf = (message: FakeMessage, readerId: string) => {
    const mentions = mentionsOf(message);
    return (
      message.author?.id !== readerId &&
      mentions !== null &&
      (mentions.people.some((person) => person.userId === readerId) ||
        (isMainList(message) &&
          (mentions.channel || (mentions.here && !hereReachesNobody.has(message.id)))))
    );
  };

  /** Whether a request asks its answer by position (`positions=1`), from a server that reads so. */
  const askedByPosition = (url: URL) =>
    url.searchParams.get("positions") === "1" && !hooks.byPositionDown;

  /**
   * A message as a read answers it; `byPosition` for a read asked by
   * position, with the positions, and the link's line as `SlackLinked`
   * (by sequence it is the hidden row it is).
   */
  const messageJson = (message: FakeMessage, readerId?: string, byPosition = false) =>
    byPosition && message.slackLinked !== undefined
      ? {
          ...liveJson(message, readerId, true),
          author: null,
          event: { _tag: "SlackLinked", slackChannelName: message.slackLinked },
        }
      : message.deletedAt === null
        ? liveJson(message, readerId, byPosition)
        : tombstoneJson(message, readerId, byPosition);

  /** A deleted message as every read answers it: no text, author, mentions or reply. */
  const tombstoneJson = (message: FakeMessage, readerId?: string, byPosition = false) => ({
    ...liveJson(message, readerId, byPosition),
    mentions: null,
    mentionsReader: false,
    mentionChange: null,
    author: null,
    text: "",
    editedAt: null,
    reply: null,
    thread: message.parent === null ? summaryOf(message, readerId) : null,
    deletedAt: message.deletedAt,
    reactions: [],
    files: [],
  });

  const liveJson = (message: FakeMessage, readerId?: string, byPosition = false) => ({
    _tag: "Message",
    ...(byPosition ? { position: message.position } : {}),
    mentions: mentionsOf(message),
    mentionsReader: readerId === undefined ? false : mentionsReaderOf(message, readerId),
    mentionChange:
      readerId === undefined ? null : (mentionChanges.get(readKey(message.id, readerId)) ?? null),
    id: message.id,
    channelId: message.channelId,
    sequence: message.sequence,
    clientMessageId: message.clientMessageId,
    author:
      message.author === null || message.slackAuthor !== undefined
        ? null
        : { _tag: "Person", userId: message.author.id, name: message.author.name, image: null },
    ...(message.slackAuthor === undefined ? {} : { slackAuthor: message.slackAuthor }),
    ...(message.sentByAgent === undefined ? {} : { sentByAgent: message.sentByAgent }),
    ...(message.openInSlack === undefined ? {} : { openInSlack: message.openInSlack }),
    ...(readerId !== undefined && message.slackNotSentFor === readerId
      ? {
          slackNotSent: true,
          ...(message.slackNotSentReason === undefined
            ? {}
            : { slackNotSentReason: message.slackNotSentReason }),
        }
      : {}),
    ...(readerId !== undefined && message.slackPendingFor === readerId
      ? { slackPending: true }
      : {}),
    ...(message.slackFiles === undefined ? {} : { slackFiles: message.slackFiles }),
    // Only by position, without the removed ones, as the server answers them.
    ...linkPreviewsJson(message, byPosition),
    text: message.text,
    createdAt: message.createdAt,
    editedAt: message.editedAt,
    change: message.change,
    event:
      message.event === null
        ? null
        : {
            _tag: "PeopleAdded",
            people: message.event.people.map((person) => ({
              userId: person.id,
              name: person.name,
            })),
            sharedHistory: message.event.sharedHistory,
          },
    thread: message.parent === null ? summaryOf(message, readerId) : null,
    reply:
      message.parent === null
        ? null
        : {
            parentMessageId: message.parent.id,
            parentSequence: message.parent.sequence,
            ...(byPosition ? { parentPosition: message.parent.position } : {}),
            parentExcerpt:
              message.parent.deletedAt === null ? excerptOf(message.parent.text).excerpt : "",
            parentExcerptCut:
              message.parent.deletedAt === null && excerptOf(message.parent.text).cut,
            alsoInChannel: message.alsoInChannel,
            thread: summaryOf(message.parent, readerId),
          },
    reactions: reactionsJson(message, readerId),
    ...(message.files === undefined ? {} : { files: message.files }),
    ...(message.copiedFromSlack === true ? { copiedFromSlack: true } : {}),
    // Only above 0, and never for a deleted message, as the server answers it.
    ...(message.deletedAt === null && (message.filesNotCopied ?? 0) > 0
      ? { filesNotCopied: message.filesNotCopied }
      : {}),
  });

  /** A message's link previews on the wire (`linkPreviews`, `linkPreviewsRemoved`), by position only. */
  const linkPreviewsJson = (message: FakeMessage, byPosition: boolean) => {
    if (!byPosition || message.deletedAt !== null || message.linkPreviews === undefined) {
      return {};
    }
    const shown = message.linkPreviews
      .filter((preview) => preview.removed !== true)
      .map(({ removed: _removed, ...preview }) => preview);
    const removed = message.linkPreviews.some((preview) => preview.removed === true);
    return {
      ...(shown.length === 0 ? {} : { linkPreviews: shown }),
      ...(removed ? { linkPreviewsRemoved: true } : {}),
    };
  };

  /** Saves a message, as a send does; returns it. With `parent`, a reply in its thread. */
  const post = (
    channel: FakeChannel,
    author: TestUser | null,
    text: string,
    clientMessageId: string = crypto.randomUUID(),
    event: FakeMessage["event"] = null,
    parent: FakeMessage | null = null,
    alsoInChannel = false,
  ) => {
    const sequence = latestOf(channel.id) + 1;
    const message: FakeMessage = {
      id: crypto.randomUUID(),
      channelId: channel.id,
      sequence,
      position: nextLivePosition(channel.id, sequence),
      clientMessageId,
      author,
      text,
      createdAt: new Date(Date.UTC(2026, 10, 27, 12, 0, sequence)).toISOString(),
      editedAt: null,
      change: null,
      editId: null,
      event,
      parent,
      alsoInChannel,
      deletedAt: null,
      reactions: [],
    };
    messages.push(message);
    postedAt.set(channel.id, routes.hooks.tick());
    if (parent !== null && author !== null) {
      // The author has seen their own reply.
      setSeen(parent.id, author.id, sequence);
      // Someone it names by name, in the channel, follows the thread, with
      // the reply new to them.
      for (const person of [ada, grace]) {
        const key = readKey(parent.id, person.id);
        if (
          person.id !== author.id &&
          text.includes(personToken(person.id)) &&
          channel.members.has(person.id) &&
          !seenPositions.has(key)
        ) {
          seenPositions.set(key, 0);
        }
      }
    }
    return message;
  };

  /** Puts `message` among its channel's in sequence order (`latestOf` reads the last). */
  const insertInPlace = (message: FakeMessage) => {
    const at = messages.findIndex(
      (entry) => entry.channelId === message.channelId && entry.sequence > message.sequence,
    );
    if (at === -1) {
      messages.push(message);
    } else {
      messages.splice(at, 0, message);
    }
  };

  /**
   * Reserves `size` sequences for the Slack history copy, as linking a
   * Slack channel does: one hidden row (a tombstone with no reply) at the
   * band's top, at the channel's next position (the link's place). With
   * `slackLinked`, the Slack channel's name, the row is the line of a link
   * to an existing channel. Returns the band's top; the copy writes below
   * it (`copyIntoBand`), and later sends go above it.
   */
  const reserveBand = (channel: FakeChannel, size: number, slackLinked?: string) => {
    const top = latestOf(channel.id) + size;
    messages.push({
      id: crypto.randomUUID(),
      channelId: channel.id,
      sequence: top,
      position: nextLivePosition(channel.id, top),
      ...(slackLinked === undefined ? {} : { slackLinked }),
      clientMessageId: crypto.randomUUID(),
      author: null,
      text: "",
      createdAt: new Date(Date.UTC(2026, 10, 27, 12, 0, 0)).toISOString(),
      editedAt: null,
      change: null,
      editId: null,
      event: null,
      parent: null,
      alsoInChannel: false,
      deletedAt: new Date(Date.UTC(2026, 10, 27, 12, 0, 0)).toISOString(),
      reactions: [],
    });
    return top;
  };

  /**
   * Writes a message of the Slack history copy at `sequence`, a free one
   * in a reserved band, stamped with the channel's next change, as each
   * copied row is, at the `position` given (its place by time among the
   * channel's messages), or by default the free one just below the next
   * message above it in the band (as a copy held below the link's place).
   * Returns it.
   */
  const copyIntoBand = (
    channel: FakeChannel,
    sequence: number,
    text: string,
    position?: number,
  ) => {
    const taken = new Set(messagesOf(channel.id).map((entry) => entry.position));
    const above = messagesOf(channel.id).find((entry) => entry.sequence > sequence);
    let place = position ?? (above?.position ?? latestPositionOf(channel.id) + 2) - 1;
    if (position === undefined) {
      while (taken.has(place)) {
        place -= 1;
      }
    }
    const message: FakeMessage = {
      id: crypto.randomUUID(),
      channelId: channel.id,
      sequence,
      position: place,
      clientMessageId: crypto.randomUUID(),
      author: grace,
      text,
      createdAt: new Date(Date.UTC(2026, 5, 5, 12, 0, 0)).toISOString(),
      editedAt: null,
      change: latestChangeOf(channel.id) + 1,
      editId: null,
      event: null,
      parent: null,
      alsoInChannel: false,
      deletedAt: null,
      reactions: [],
      copiedFromSlack: true,
    };
    insertInPlace(message);
    return message;
  };

  /** Saves a reply by `author` in `parent`'s thread, as a send with a parent does. */
  const reply = (
    parent: FakeMessage,
    author: TestUser,
    text: string,
    options: { readonly alsoInChannel?: boolean; readonly clientMessageId?: string } = {},
  ) => {
    const channel = routes.channels.find((candidate) => candidate.id === parent.channelId);
    if (channel === undefined) throw new Error("No channel");
    return post(
      channel,
      author,
      text,
      options.clientMessageId,
      null,
      parent,
      options.alsoInChannel ?? false,
    );
  };

  /** Saves `count` plain replies by `author` in `parent`'s thread, numbered in their text. */
  const replyMany = (parent: FakeMessage, author: TestUser, count: number) => {
    for (let index = 0; index < count; index += 1) {
      reply(parent, author, `Reply ${latestOf(parent.channelId) + 1}`);
    }
  };

  routes.hooks.latestOf = latestOf;
  routes.hooks.lastEntryAtOf = (channelId) => messagesOf(channelId).at(-1)?.createdAt ?? null;
  routes.hooks.lastEntryPreviewOf = (channelId, viewerId) => {
    const last = messagesOf(channelId)
      .filter((message) => message.parent === null && message.event === null)
      .at(-1);
    if (last === undefined) {
      return null;
    }
    return {
      kind: last.deletedAt === null ? "message" : "deleted",
      text: last.deletedAt === null ? last.text : "Message deleted",
      authorName: last.author?.name ?? null,
      isSelf: last.author?.id === viewerId,
    };
  };
  routes.hooks.newestPostOf = (channelId) => postedAt.get(channelId) ?? -1;
  routes.hooks.peopleAdded = ({ from, to, actor, added, history }) => {
    if (history === "shared") {
      // Copied with new ids, keeping each `clientMessageId`, and each
      // reply attached to the copy of its parent.
      const copies = new Map<string, FakeMessage>();
      for (const message of messagesOf(from.id)) {
        const parent = message.parent === null ? null : (copies.get(message.parent.id) ?? null);
        copies.set(
          message.id,
          post(
            to,
            message.author,
            message.text,
            message.clientMessageId,
            message.event,
            parent,
            message.alsoInChannel,
          ),
        );
      }
    }
    const line = { people: added, sharedHistory: history === "shared" };
    post(to, actor, "", crypto.randomUUID(), line);
    post(from, actor, "", crypto.randomUUID(), line);
  };

  /** Saves `count` messages by `author`, numbered in their text. */
  const postMany = (channel: FakeChannel, author: TestUser, count: number) => {
    for (let index = 0; index < count; index += 1) {
      post(channel, author, `Message ${latestOf(channel.id) + 1}`);
    }
  };

  /** `GET /api/workspaces/<id>/channel-sequences`, as the real server answers it. */
  const answerSequences = (
    workspaceId: string,
    url: URL,
    init: RequestInit | undefined,
  ): Response => {
    const method = init?.method ?? "GET";
    const headers = Object.fromEntries(new Headers(init?.headers).entries());
    server.requests.push({
      method,
      path: `${url.pathname}${url.search}`,
      headers,
      body: undefined,
    });
    if (server.mode === "down") {
      throw new TypeError("fetch failed");
    }
    if (server.mode === "unavailable") {
      return json(503, { _tag: "WorkspacesUnavailable", message: "Not now." });
    }
    const bearer = headers["authorization"]?.replace(/^Bearer /, "");
    const user = bearer === undefined ? undefined : server.sessions.get(bearer);
    if (user === undefined) return json(401, { _tag: "NotSignedIn", message: "Sign in." });
    const workspace = server.workspaces.find(
      (candidate) => candidate.id === workspaceId && isActiveMember(candidate, user.id),
    );
    if (workspace === undefined) return notFound("WorkspaceNotFound");
    if (method !== "GET") return new Response("Not found", { status: 404 });
    const byPosition = askedByPosition(url);
    return json(200, {
      _tag: "ChannelSequences",
      channels: routes.listedFor(workspace, user.id).map((channel) => ({
        channelId: channel.id,
        latestSequence: latestOf(channel.id),
        ...(byPosition ? { latestPosition: latestPositionOf(channel.id) } : {}),
        lastReadSequence: readPositionOf(channel.id, user.id),
        unreadCount: unreadCountOf(channel.id, user.id),
        mentionCount: mentionCountOf(channel.id, user.id),
        notifySetting: notifyOf(channel.id, user.id),
        latestChange: latestChangeOf(channel.id),
      })),
      unlistedConversationIds: routes.unlistedFor(workspace, user.id),
    });
  };

  /** `POST /api/workspaces/<id>/channels/<channelId>/unread`, as the real server answers it. */
  const answerMarkUnread = (
    workspaceId: string,
    channelId: string,
    url: URL,
    init: RequestInit | undefined,
  ): Response => {
    const method = init?.method ?? "GET";
    const headers = Object.fromEntries(new Headers(init?.headers).entries());
    const body = typeof init?.body === "string" ? init.body : undefined;
    server.requests.push({ method, path: url.pathname, headers, body });
    if (server.mode === "down") {
      throw new TypeError("fetch failed");
    }
    if (server.mode === "unavailable") {
      return json(503, { _tag: "WorkspacesUnavailable", message: "Not now." });
    }
    const bearer = headers["authorization"]?.replace(/^Bearer /, "");
    const user = bearer === undefined ? undefined : server.sessions.get(bearer);
    if (user === undefined) return json(401, { _tag: "NotSignedIn", message: "Sign in." });
    const workspace = server.workspaces.find(
      (candidate) => candidate.id === workspaceId && isActiveMember(candidate, user.id),
    );
    if (workspace === undefined) return notFound("WorkspaceNotFound");
    const role = workspace.roles.get(user.id) ?? "guest";
    const channel = routes.channels.find(
      (candidate) => candidate.id === channelId && candidate.workspaceId === workspace.id,
    );
    const isInChannel = channel?.members.has(user.id) ?? false;
    if (
      channel === undefined ||
      !canReadChannel({ role, visibility: channel.visibility, isInChannel })
    ) {
      return notFound("ChannelNotFound");
    }
    if (method !== "POST") return new Response("Not found", { status: 404 });
    const request =
      headers["content-type"] === "application/json" ? decodeMarkUnread(body) : Option.none();
    if (Option.isNone(request)) {
      return json(400, { _tag: "InvalidWorkspaceRequest", message: "Bad." });
    }
    if (!isInChannel) {
      return json(403, { _tag: "WorkspaceActionNotAllowed", message: "Join first." });
    }
    const target = messagesOf(channel.id).find(
      (message) =>
        message.id === request.value.messageId &&
        isMainList(message) &&
        message.event === null &&
        message.deletedAt === null,
    );
    if (target === undefined) return notFound("MessageNotFound");
    setReadPosition(channel.id, user.id, Math.max(target.sequence - 1, 0));
    return json(200, {
      _tag: "ChannelUnreadPosition",
      channelId: channel.id,
      markId: request.value.markId,
      lastReadSequence: readPositionOf(channel.id, user.id),
      latestSequence: latestOf(channel.id),
      unreadCount: unreadCountOf(channel.id, user.id),
      mentionCount: mentionCountOf(channel.id, user.id),
    });
  };

  /** `POST /api/workspaces/<id>/channels/<channelId>/read`, as the real server answers it. */
  const answerMarkRead = (
    workspaceId: string,
    channelId: string,
    url: URL,
    init: RequestInit | undefined,
  ): Response => {
    const method = init?.method ?? "GET";
    const headers = Object.fromEntries(new Headers(init?.headers).entries());
    const body = typeof init?.body === "string" ? init.body : undefined;
    server.requests.push({ method, path: url.pathname, headers, body });
    if (server.mode === "down") {
      throw new TypeError("fetch failed");
    }
    if (server.mode === "unavailable") {
      return json(503, { _tag: "WorkspacesUnavailable", message: "Not now." });
    }
    const bearer = headers["authorization"]?.replace(/^Bearer /, "");
    const user = bearer === undefined ? undefined : server.sessions.get(bearer);
    if (user === undefined) return json(401, { _tag: "NotSignedIn", message: "Sign in." });
    const workspace = server.workspaces.find(
      (candidate) => candidate.id === workspaceId && isActiveMember(candidate, user.id),
    );
    if (workspace === undefined) return notFound("WorkspaceNotFound");
    const role = workspace.roles.get(user.id) ?? "guest";
    const channel = routes.channels.find(
      (candidate) => candidate.id === channelId && candidate.workspaceId === workspace.id,
    );
    const isInChannel = channel?.members.has(user.id) ?? false;
    if (
      channel === undefined ||
      !canReadChannel({ role, visibility: channel.visibility, isInChannel })
    ) {
      return notFound("ChannelNotFound");
    }
    if (method !== "POST") return new Response("Not found", { status: 404 });
    const request =
      headers["content-type"] === "application/json" ? decodeMarkRead(body) : Option.none();
    if (Option.isNone(request)) {
      return json(400, { _tag: "InvalidWorkspaceRequest", message: "Bad." });
    }
    if (!isInChannel) {
      return json(403, { _tag: "WorkspaceActionNotAllowed", message: "Join first." });
    }
    const stored = Math.max(
      readPositionOf(channel.id, user.id),
      Math.min(request.value.sequence, latestOf(channel.id)),
    );
    setReadPosition(channel.id, user.id, stored);
    return json(200, {
      _tag: "ChannelReadPosition",
      channelId: channel.id,
      lastReadSequence: stored,
    });
  };

  /** `PUT …/channels/<channelId>/notification-setting`, as the real server answers it. */
  const answerSetNotify = (
    workspaceId: string,
    channelId: string,
    url: URL,
    init: RequestInit | undefined,
  ): Response => {
    const method = init?.method ?? "GET";
    const headers = Object.fromEntries(new Headers(init?.headers).entries());
    const body = typeof init?.body === "string" ? init.body : undefined;
    server.requests.push({ method, path: url.pathname, headers, body });
    if (server.mode === "down") {
      throw new TypeError("fetch failed");
    }
    if (server.mode === "unavailable") {
      return json(503, { _tag: "WorkspacesUnavailable", message: "Not now." });
    }
    const bearer = headers["authorization"]?.replace(/^Bearer /, "");
    const user = bearer === undefined ? undefined : server.sessions.get(bearer);
    if (user === undefined) return json(401, { _tag: "NotSignedIn", message: "Sign in." });
    const workspace = server.workspaces.find(
      (candidate) => candidate.id === workspaceId && isActiveMember(candidate, user.id),
    );
    if (workspace === undefined) return notFound("WorkspaceNotFound");
    const role = workspace.roles.get(user.id) ?? "guest";
    const channel = routes.channels.find(
      (candidate) => candidate.id === channelId && candidate.workspaceId === workspace.id,
    );
    const isInChannel = channel?.members.has(user.id) ?? false;
    if (
      channel === undefined ||
      !canReadChannel({ role, visibility: channel.visibility, isInChannel })
    ) {
      return notFound("ChannelNotFound");
    }
    if (method !== "PUT") return new Response("Not found", { status: 404 });
    const request =
      headers["content-type"] === "application/json" ? decodeSetNotify(body) : Option.none();
    if (Option.isNone(request)) {
      return json(400, { _tag: "InvalidWorkspaceRequest", message: "Bad." });
    }
    if (!isInChannel) {
      return json(403, { _tag: "WorkspaceActionNotAllowed", message: "Join first." });
    }
    setNotify(channel.id, user.id, request.value.setting);
    return json(200, {
      _tag: "ChannelNotifySaved",
      channelId: channel.id,
      setting: request.value.setting,
    });
  };

  /** `POST …/messages/<messageId>/thread-read`, as the real server answers it. */
  const answerMarkThreadRead = (
    workspaceId: string,
    channelId: string,
    messageId: string,
    url: URL,
    init: RequestInit | undefined,
  ): Response => {
    const method = init?.method ?? "GET";
    const headers = Object.fromEntries(new Headers(init?.headers).entries());
    const body = typeof init?.body === "string" ? init.body : undefined;
    server.requests.push({ method, path: url.pathname, headers, body });
    if (server.mode === "down") {
      throw new TypeError("fetch failed");
    }
    if (server.mode === "unavailable") {
      return json(503, { _tag: "WorkspacesUnavailable", message: "Not now." });
    }
    const bearer = headers["authorization"]?.replace(/^Bearer /, "");
    const user = bearer === undefined ? undefined : server.sessions.get(bearer);
    if (user === undefined) return json(401, { _tag: "NotSignedIn", message: "Sign in." });
    const workspace = server.workspaces.find(
      (candidate) => candidate.id === workspaceId && isActiveMember(candidate, user.id),
    );
    if (workspace === undefined) return notFound("WorkspaceNotFound");
    const role = workspace.roles.get(user.id) ?? "guest";
    const channel = routes.channels.find(
      (candidate) => candidate.id === channelId && candidate.workspaceId === workspace.id,
    );
    const isInChannel = channel?.members.has(user.id) ?? false;
    if (
      channel === undefined ||
      !canReadChannel({ role, visibility: channel.visibility, isInChannel })
    ) {
      return notFound("ChannelNotFound");
    }
    if (method !== "POST") return new Response("Not found", { status: 404 });
    const request =
      headers["content-type"] === "application/json" ? decodeMarkThreadRead(body) : Option.none();
    if (Option.isNone(request)) {
      return json(400, { _tag: "InvalidWorkspaceRequest", message: "Bad." });
    }
    const parent = messagesOf(channel.id).find(
      (message) => message.id === messageId && message.parent === null && message.event === null,
    );
    if (parent === undefined) {
      return json(404, { _tag: "MessageNotFound", message: "No such message." });
    }
    // Only someone who follows the thread has a seen position.
    if (parent.author?.id === user.id || seenPositions.has(readKey(parent.id, user.id))) {
      setSeen(
        parent.id,
        user.id,
        Math.min(request.value.sequence, repliesOf(parent).at(-1)?.sequence ?? 0),
      );
    }
    return json(200, {
      _tag: "ThreadReadPosition",
      channelId: channel.id,
      parentMessageId: parent.id,
      lastSeenSequence: seenPositions.get(readKey(parent.id, user.id)) ?? 0,
    });
  };

  /**
   * `POST …/messages/<messageId>/link-previews/remove|show` and `GET
   * …/link-previews/<position>/<image|icon>`, as the real server answers
   * them (`linkPreviewRoutes.ts`): only the author changes their message's
   * previews (never one from Slack), and a change takes the channel's next
   * change.
   */
  const answerLinkPreviews = async (
    workspaceId: string,
    channelId: string,
    messageId: string,
    rest: string,
    url: URL,
    init: RequestInit | undefined,
  ): Promise<Response> => {
    const method = init?.method ?? "GET";
    const headers = Object.fromEntries(new Headers(init?.headers).entries());
    const body = typeof init?.body === "string" ? init.body : undefined;
    server.requests.push({ method, path: `${url.pathname}${url.search}`, headers, body });
    if (server.mode === "down") {
      throw new TypeError("fetch failed");
    }
    if (server.mode === "unavailable") {
      return json(503, { _tag: "WorkspacesUnavailable", message: "Not now." });
    }
    const bearer = headers["authorization"]?.replace(/^Bearer /, "");
    const user = bearer === undefined ? undefined : server.sessions.get(bearer);
    if (user === undefined) return json(401, { _tag: "NotSignedIn", message: "Sign in." });
    const workspace = server.workspaces.find(
      (candidate) => candidate.id === workspaceId && isActiveMember(candidate, user.id),
    );
    if (workspace === undefined) return notFound("WorkspaceNotFound");
    const role = workspace.roles.get(user.id) ?? "guest";
    const channel = routes.channels.find(
      (candidate) => candidate.id === channelId && candidate.workspaceId === workspace.id,
    );
    const isInChannel = channel?.members.has(user.id) ?? false;
    if (
      channel === undefined ||
      !canReadChannel({ role, visibility: channel.visibility, isInChannel })
    ) {
      return notFound("ChannelNotFound");
    }
    const found = messagesOf(channel.id).find(
      (candidate) => candidate.id === messageId && candidate.deletedAt === null,
    );
    const picture = /^(\d)\/(image|icon)$/.exec(rest);
    if (picture !== null) {
      const held =
        method === "GET" && found !== undefined
          ? hooks.linkPreviewPictures.get(`${messageId}/${picture[1] ?? ""}/${picture[2] ?? ""}`)
          : undefined;
      return held === undefined
        ? json(404, { _tag: "FileNotFound", message: "No such file." })
        : new Response(held.bytes.slice(), {
            status: 200,
            headers: { "content-type": held.type, "content-length": String(held.bytes.length) },
          });
    }
    if (method !== "POST" || headers["content-type"] !== "application/json") {
      return json(400, { _tag: "InvalidWorkspaceRequest", message: "Bad." });
    }
    if (found === undefined) {
      return json(404, { _tag: "MessageNotFound", message: "No such message." });
    }
    if (hooks.linkPreviewGate !== undefined) {
      await hooks.linkPreviewGate;
    }
    if (hooks.linkPreviewRefusal !== undefined) {
      return json(hooks.linkPreviewRefusal.status, {
        _tag: hooks.linkPreviewRefusal.tag,
        message: "Refused.",
      });
    }
    if (found.author?.id !== user.id || found.slackAuthor !== undefined) {
      return json(403, {
        _tag: "WorkspaceActionNotAllowed",
        message: "Only the person who wrote a message can remove its previews.",
      });
    }
    let changed = false;
    if (rest === "remove") {
      const parsed: unknown = JSON.parse(body ?? "{}");
      const asked =
        typeof parsed === "object" && parsed !== null && "url" in parsed ? parsed.url : undefined;
      for (const preview of found.linkPreviews ?? []) {
        if (preview.url === asked && preview.removed !== true) {
          preview.removed = true;
          changed = true;
        }
      }
    } else if (rest === "show") {
      for (const preview of found.linkPreviews ?? []) {
        if (preview.removed === true) {
          preview.removed = false;
          changed = true;
        }
      }
    } else {
      return notFound("WorkspaceNotFound");
    }
    if (changed) {
      found.change = latestChangeOf(found.channelId) + 1;
    }
    return json(200, {
      _tag: "MessageLinkPreviewsChanged",
      message: messageJson(found, user.id, askedByPosition(url)),
    });
  };

  /**
   * `PUT` and `DELETE …/messages/<messageId>/reactions/<emoji>`, as the real
   * server answers them (`messageRoutes.ts`).
   */
  const answerReaction = async (
    workspaceId: string,
    channelId: string,
    messageId: string,
    emoji: string,
    url: URL,
    init: RequestInit | undefined,
  ): Promise<Response> => {
    const method = init?.method ?? "GET";
    const headers = Object.fromEntries(new Headers(init?.headers).entries());
    server.requests.push({
      method,
      path: `${url.pathname}${url.search}`,
      headers,
      body: undefined,
    });
    if (server.mode === "down") {
      throw new TypeError("fetch failed");
    }
    if (server.mode === "unavailable") {
      return json(503, { _tag: "WorkspacesUnavailable", message: "Not now." });
    }
    const bearer = headers["authorization"]?.replace(/^Bearer /, "");
    const user = bearer === undefined ? undefined : server.sessions.get(bearer);
    if (user === undefined) return json(401, { _tag: "NotSignedIn", message: "Sign in." });
    const workspace = server.workspaces.find(
      (candidate) => candidate.id === workspaceId && isActiveMember(candidate, user.id),
    );
    if (workspace === undefined) return notFound("WorkspaceNotFound");
    const role = workspace.roles.get(user.id) ?? "guest";
    const channel = routes.channels.find(
      (candidate) => candidate.id === channelId && candidate.workspaceId === workspace.id,
    );
    const isInChannel = channel?.members.has(user.id) ?? false;
    if (
      channel === undefined ||
      !canReadChannel({ role, visibility: channel.visibility, isInChannel })
    ) {
      return notFound("ChannelNotFound");
    }
    if (hooks.reactionLimited !== undefined) {
      return hooks.reactionLimited === "ours"
        ? json(429, { _tag: "ReactingTooFast", message: "Slow down." })
        : new Response("Too many requests", { status: 429 });
    }
    if (
      (method !== "PUT" && method !== "DELETE") ||
      headers["content-type"] !== "application/json" ||
      (reactionEmojiOf(emoji) !== emoji && !hooks.newerEmoji.has(emoji))
    ) {
      return json(400, { _tag: "InvalidWorkspaceRequest", message: "Bad." });
    }
    const found = messagesOf(channel.id).find(
      (candidate) => candidate.id === messageId && candidate.deletedAt === null,
    );
    if (found === undefined) {
      return json(404, { _tag: "MessageNotFound", message: "No such message." });
    }
    if (found.event !== null) {
      return json(403, { _tag: "WorkspaceActionNotAllowed", message: reactionRefusals.notText });
    }
    if (!canPostInChannel({ isInChannel, isArchived: isArchivedFake(channel) })) {
      return json(403, { _tag: "WorkspaceActionNotAllowed", message: "Join first." });
    }
    const changed = react(found, user, emoji, method === "PUT");
    if (changed === "too-many") {
      return json(409, { _tag: "TooManyReactions", message: "Too many." });
    }
    const answer = json(200, {
      _tag: "MessageReactionChanged",
      message: messageJson(found, user.id, askedByPosition(url)),
    });
    if (hooks.reactionGate !== undefined) {
      await hooks.reactionGate;
    }
    return answer;
  };

  /**
   * `PATCH` and `DELETE …/messages/<messageId>`, as the real server answers
   * them (`messageRoutes.ts`).
   */
  const answerMessage = (
    workspaceId: string,
    channelId: string,
    messageId: string,
    url: URL,
    init: RequestInit | undefined,
  ): Response => {
    const method = init?.method ?? "GET";
    const headers = Object.fromEntries(new Headers(init?.headers).entries());
    const body = typeof init?.body === "string" ? init.body : undefined;
    server.requests.push({ method, path: `${url.pathname}${url.search}`, headers, body });
    if (server.mode === "down") {
      throw new TypeError("fetch failed");
    }
    if (server.mode === "unavailable") {
      return json(503, { _tag: "WorkspacesUnavailable", message: "Not now." });
    }
    const bearer = headers["authorization"]?.replace(/^Bearer /, "");
    const user = bearer === undefined ? undefined : server.sessions.get(bearer);
    if (user === undefined) return json(401, { _tag: "NotSignedIn", message: "Sign in." });
    const workspace = server.workspaces.find(
      (candidate) => candidate.id === workspaceId && isActiveMember(candidate, user.id),
    );
    if (workspace === undefined) return notFound("WorkspaceNotFound");
    const role = workspace.roles.get(user.id) ?? "guest";
    const channel = routes.channels.find(
      (candidate) => candidate.id === channelId && candidate.workspaceId === workspace.id,
    );
    const isInChannel = channel?.members.has(user.id) ?? false;
    if (
      channel === undefined ||
      !canReadChannel({ role, visibility: channel.visibility, isInChannel })
    ) {
      return notFound("ChannelNotFound");
    }
    if (method === "DELETE") {
      if (headers["content-type"] !== "application/json") {
        return json(400, { _tag: "InvalidWorkspaceRequest", message: "Bad." });
      }
      const found = messagesOf(channel.id).find(
        (candidate) => candidate.id === messageId && candidate.deletedAt === null,
      );
      if (found === undefined) {
        return json(404, { _tag: "MessageNotFound", message: "No such message." });
      }
      if (found.event !== null) {
        return json(403, { _tag: "WorkspaceActionNotAllowed", message: deleteRefusals.notText });
      }
      if (!canDeleteMessage({ isAuthor: found.author?.id === user.id, role, kind: channel.kind })) {
        return json(403, {
          _tag: "WorkspaceActionNotAllowed",
          message: deleteRefusals.notAllowed,
        });
      }
      const changed = remove(found);
      return json(200, {
        _tag: "MessageDeleted",
        messages: changed.map((entry) => messageJson(entry, user.id, askedByPosition(url))),
        change: latestChangeOf(channel.id),
      });
    }
    if (method !== "PATCH") return new Response("Not found", { status: 404 });
    const request =
      headers["content-type"] === "application/json" ? decodeEdit(body) : Option.none();
    if (Option.isNone(request)) {
      return json(400, { _tag: "InvalidWorkspaceRequest", message: "Bad." });
    }
    const message = messagesOf(channel.id).find(
      (candidate) => candidate.id === messageId && candidate.deletedAt === null,
    );
    if (message === undefined) {
      return json(404, { _tag: "MessageNotFound", message: "No such message." });
    }
    if (message.event !== null) {
      return json(403, { _tag: "WorkspaceActionNotAllowed", message: editRefusals.notText });
    }
    if (message.author?.id !== user.id) {
      return json(403, { _tag: "WorkspaceActionNotAllowed", message: editRefusals.notAuthor });
    }
    if (!canEditMessage({ isAuthor: true, isInChannel, isArchived: isArchivedFake(channel) })) {
      return json(403, { _tag: "WorkspaceActionNotAllowed", message: "Join first." });
    }
    if (
      channel.kind === "conversation" &&
      !canPostInConversation({
        people: channel.people.map((person) => ({
          isInWorkspace: isActiveMember(workspace, person.id),
        })),
      })
    ) {
      return json(403, {
        _tag: "ConversationPersonGone",
        message: conversationSentences.personLeft,
      });
    }
    edit(message, request.value.text, request.value.editId ?? null);
    return json(200, {
      _tag: "MessageEdited",
      message: messageJson(message, user.id, askedByPosition(url)),
    });
  };

  /**
   * `POST …/messages/<id>/slack-retry`: recorded in `server.requests`, and
   * answered with how many writes go to Slack again (`slackRetry.queued`),
   * or, with `slackRetry.refusal`, 403 `WorkspaceActionNotAllowed` with
   * that sentence, as the real server answers someone whose own Slack
   * account is not connected.
   */
  const slackRetry: { queued: number; refusal: string | null } = { queued: 1, refusal: null };

  const answering = server.answer;
  server.answer = async (input, init) => {
    const url = requestUrl(input);
    if (
      /^\/api\/workspaces\/[^/]+\/channels\/[^/]+\/messages\/[^/]+\/slack-retry$/.test(url.pathname)
    ) {
      const headers = Object.fromEntries(new Headers(init?.headers).entries());
      server.requests.push({
        method: init?.method ?? "GET",
        path: url.pathname,
        headers,
        body: undefined,
      });
      const bearer = headers["authorization"]?.replace(/^Bearer /, "");
      if (bearer === undefined || server.sessions.get(bearer) === undefined) {
        return json(401, { _tag: "NotSignedIn", message: "Sign in." });
      }
      return slackRetry.refusal === null
        ? json(200, { _tag: "SlackSyncRetried", queued: slackRetry.queued })
        : json(403, { _tag: "WorkspaceActionNotAllowed", message: slackRetry.refusal });
    }
    const threadRead =
      /^\/api\/workspaces\/([^/]+)\/channels\/([^/]+)\/messages\/([^/]+)\/thread-read$/.exec(
        url.pathname,
      );
    if (threadRead !== null) {
      return answerMarkThreadRead(
        threadRead[1] ?? "",
        decodeURIComponent(threadRead[2] ?? ""),
        decodeURIComponent(threadRead[3] ?? ""),
        url,
        init,
      );
    }
    const notify = /^\/api\/workspaces\/([^/]+)\/channels\/([^/]+)\/notification-setting$/.exec(
      url.pathname,
    );
    if (notify !== null) {
      return answerSetNotify(notify[1] ?? "", decodeURIComponent(notify[2] ?? ""), url, init);
    }
    const sequences = /^\/api\/workspaces\/([^/]+)\/channel-sequences$/.exec(url.pathname);
    if (sequences !== null) {
      return answerSequences(sequences[1] ?? "", url, init);
    }
    const markedUnread = /^\/api\/workspaces\/([^/]+)\/channels\/([^/]+)\/unread$/.exec(
      url.pathname,
    );
    if (markedUnread !== null) {
      return answerMarkUnread(
        markedUnread[1] ?? "",
        decodeURIComponent(markedUnread[2] ?? ""),
        url,
        init,
      );
    }
    const read = /^\/api\/workspaces\/([^/]+)\/channels\/([^/]+)\/read$/.exec(url.pathname);
    if (read !== null) {
      return answerMarkRead(read[1] ?? "", decodeURIComponent(read[2] ?? ""), url, init);
    }
    const previews =
      /^\/api\/workspaces\/([^/]+)\/channels\/([^/]+)\/messages\/([^/]+)\/link-previews\/(.+)$/.exec(
        url.pathname,
      );
    if (previews !== null) {
      return answerLinkPreviews(
        previews[1] ?? "",
        decodeURIComponent(previews[2] ?? ""),
        decodeURIComponent(previews[3] ?? ""),
        previews[4] ?? "",
        url,
        init,
      );
    }
    const reaction =
      /^\/api\/workspaces\/([^/]+)\/channels\/([^/]+)\/messages\/([^/]+)\/reactions\/([^/]+)$/.exec(
        url.pathname,
      );
    if (reaction !== null) {
      return answerReaction(
        reaction[1] ?? "",
        decodeURIComponent(reaction[2] ?? ""),
        decodeURIComponent(reaction[3] ?? ""),
        decodeURIComponent(reaction[4] ?? ""),
        url,
        init,
      );
    }
    const edited = /^\/api\/workspaces\/([^/]+)\/channels\/([^/]+)\/messages\/([^/]+)$/.exec(
      url.pathname,
    );
    if (edited !== null) {
      return answerMessage(
        edited[1] ?? "",
        decodeURIComponent(edited[2] ?? ""),
        decodeURIComponent(edited[3] ?? ""),
        url,
        init,
      );
    }
    const match =
      /^\/api\/workspaces\/([^/]+)\/channels\/([^/]+)\/messages(?:\/([^/]+)\/replies)?$/.exec(
        url.pathname,
      );
    if (match === null) {
      return answering(input, init);
    }
    const method = init?.method ?? "GET";
    const headers = Object.fromEntries(new Headers(init?.headers).entries());
    const body = typeof init?.body === "string" ? init.body : undefined;
    server.requests.push({ method, path: `${url.pathname}${url.search}`, headers, body });
    if (server.mode === "down") {
      throw new TypeError("fetch failed");
    }
    if (server.mode === "unavailable") {
      return json(503, { _tag: "WorkspacesUnavailable", message: "Not now." });
    }
    const bearer = headers["authorization"]?.replace(/^Bearer /, "");
    const user = bearer === undefined ? undefined : server.sessions.get(bearer);
    if (user === undefined) return json(401, { _tag: "NotSignedIn", message: "Sign in." });
    const workspace = server.workspaces.find(
      (candidate) => candidate.id === match[1] && isActiveMember(candidate, user.id),
    );
    if (workspace === undefined) return notFound("WorkspaceNotFound");
    const role = workspace.roles.get(user.id) ?? "guest";
    const channel = routes.channels.find(
      (candidate) =>
        candidate.id === decodeURIComponent(match[2] ?? "") &&
        candidate.workspaceId === workspace.id,
    );
    const isInChannel = channel?.members.has(user.id) ?? false;
    if (
      channel === undefined ||
      !canReadChannel({ role, visibility: channel.visibility, isInChannel })
    ) {
      return notFound("ChannelNotFound");
    }

    const threadOf = match[3];
    if (threadOf !== undefined) {
      if (method !== "GET") return new Response("Not found", { status: 404 });
      const before = wholeNumber(url.searchParams.get("before"));
      const limit = wholeNumber(url.searchParams.get("limit")) ?? 50;
      if (
        [...url.searchParams.keys()].some(
          (name) => name !== "before" && name !== "limit" && name !== "positions",
        ) ||
        (url.searchParams.has("before") && before === undefined) ||
        (url.searchParams.has("positions") && url.searchParams.get("positions") !== "1")
      ) {
        return json(400, { _tag: "InvalidWorkspaceRequest", message: "Bad." });
      }
      const byPosition = askedByPosition(url);
      // Read first: the page holds every reply up to it.
      const latestSequence = latestOf(channel.id);
      const latestPosition = latestPositionOf(channel.id);
      const latestChange = latestChangeOf(channel.id);
      const parent = messagesOf(channel.id).find(
        (message) =>
          message.id === decodeURIComponent(threadOf) &&
          message.parent === null &&
          message.event === null &&
          !isDropped(message),
      );
      if (parent === undefined) {
        return json(404, { _tag: "MessageNotFound", message: "No such message." });
      }
      const older = repliesOf(parent).filter(
        (message) =>
          message.sequence <= latestSequence && (before === undefined || message.sequence < before),
      );
      const page = older.slice(Math.max(0, older.length - limit));
      return json(200, {
        _tag: "ThreadPage",
        parent: messageJson(parent, user.id, byPosition),
        replies: page.map((message) => messageJson(message, user.id, byPosition)),
        latestSequence,
        latestChange,
        ...(byPosition ? { latestPosition } : {}),
        hasMore: older.length > page.length,
      });
    }

    if (method === "GET") {
      const names = [...url.searchParams.keys()];
      const positions = url.searchParams.get("positions");
      if (positions !== null && positions !== "1") {
        return json(400, { _tag: "InvalidWorkspaceRequest", message: "Bad." });
      }
      const byPosition = askedByPosition(url);
      const before = wholeNumber(url.searchParams.get("before"));
      const after = wholeNumber(url.searchParams.get("after"));
      const changedAfter = wholeNumber(url.searchParams.get("changedAfter"));
      const latestChange = latestChangeOf(channel.id);
      if (url.searchParams.has("changedAfter")) {
        const changesLimit = wholeNumber(url.searchParams.get("limit")) ?? messageChangesMaxLimit;
        if (
          changedAfter === undefined ||
          names.some(
            (name) => name !== "changedAfter" && name !== "limit" && name !== "positions",
          ) ||
          changesLimit > messageChangesMaxLimit
        ) {
          return json(400, { _tag: "InvalidWorkspaceRequest", message: "Bad." });
        }
        // The link's line never changes, so no page of changes has it.
        const changed = messagesOf(channel.id)
          .filter((message) => (message.change ?? 0) > changedAfter)
          .toSorted((left, right) => (left.change ?? 0) - (right.change ?? 0));
        const page = changed.slice(0, changesLimit);
        return json(200, {
          _tag: "MessageChanges",
          messages: page.map((message) => messageJson(message, user.id, byPosition)),
          latestChange,
          hasMore: changed.length > page.length,
        });
      }
      if (positions !== null) {
        return answerByPosition(channel, user.id, url, names, byPosition);
      }
      const limit = wholeNumber(url.searchParams.get("limit")) ?? 50;
      if (
        names.some((name) => name !== "before" && name !== "after" && name !== "limit") ||
        (url.searchParams.has("before") && before === undefined) ||
        (url.searchParams.has("after") && after === undefined) ||
        (before !== undefined && after !== undefined)
      ) {
        return json(400, { _tag: "InvalidWorkspaceRequest", message: "Bad." });
      }
      if (after !== undefined) {
        const newer = messagesOf(channel.id).filter(
          (message) => message.sequence > after && !isDropped(message),
        );
        const page = newer.slice(0, limit);
        return json(200, {
          _tag: "MessagePage",
          messages: page.map((message) => messageJson(message, user.id)),
          latestSequence: latestOf(channel.id),
          latestChange,
          hasMore: newer.length > page.length,
        });
      }
      // Read first: the newest page holds every main-list message up to it.
      const latestSequence = latestOf(channel.id);
      const older = messagesOf(channel.id).filter(
        (message) =>
          isMainList(message) &&
          !isDropped(message) &&
          message.sequence <= latestSequence &&
          (before === undefined || message.sequence < before),
      );
      const page = older.slice(Math.max(0, older.length - limit));
      return json(200, {
        _tag: "MessagePage",
        messages: page.map((message) => messageJson(message, user.id)),
        latestSequence,
        latestChange,
        hasMore: older.length > page.length,
      });
    }
    if (method !== "POST") return new Response("Not found", { status: 404 });
    const request =
      headers["content-type"] === "application/json" ? decodeSend(body) : Option.none();
    if (Option.isNone(request)) {
      return json(400, { _tag: "InvalidWorkspaceRequest", message: "Bad." });
    }
    if (!canPostInChannel({ isInChannel, isArchived: isArchivedFake(channel) })) {
      return json(403, { _tag: "WorkspaceActionNotAllowed", message: "No." });
    }
    // Sending once wins over everything: a retry is answered as it was
    // saved, whatever parent or flag it names.
    const known = messagesOf(channel.id).find(
      (message) =>
        message.author?.id === user.id && message.clientMessageId === request.value.clientMessageId,
    );
    if (known === undefined) {
      if (
        channel.kind === "conversation" &&
        !canPostInConversation({
          people: channel.people.map((person) => ({
            isInWorkspace: isActiveMember(workspace, person.id),
          })),
        })
      ) {
        return json(403, {
          _tag: "ConversationPersonGone",
          message: conversationSentences.personLeft,
        });
      }
      const { parentMessageId } = request.value;
      const parent =
        parentMessageId === undefined
          ? null
          : messagesOf(channel.id).find(
              (message) => message.id === parentMessageId && !isDropped(message),
            );
      if (parent === undefined) {
        return json(404, { _tag: "MessageNotFound", message: "No such message." });
      }
      if (parent !== null && (parent.parent !== null || parent.event !== null)) {
        return json(403, { _tag: "ReplyNotAllowed", message: "You cannot reply to this message." });
      }
    }
    // Files after everything else, as the real server attaches them in the
    // insert's transaction: a refusal saves nothing. A retry above names
    // the files the first send attached.
    const fileIds = request.value.fileIds ?? [];
    let attached: ReadonlyArray<FakeMessageFile> | undefined;
    if (known === undefined && fileIds.length > 0) {
      const answer =
        fileHooks.attach === undefined
          ? ({ status: 404, tag: "FileNotFound" } as const)
          : fileHooks.attach(channel.id, user.id, fileIds);
      if ("status" in answer) {
        return json(answer.status, { _tag: answer.tag, message: "No." });
      }
      attached = answer.files;
    }
    const saved =
      known ??
      post(
        channel,
        user,
        request.value.text,
        request.value.clientMessageId,
        null,
        messagesOf(channel.id).find((message) => message.id === request.value.parentMessageId) ??
          null,
        request.value.alsoInChannel === true,
      );
    if (attached !== undefined) {
      saved.files = attached;
    }
    if (known === undefined && request.value.sentByAgent !== undefined) {
      saved.sentByAgent = request.value.sentByAgent;
    }
    const sentByPosition = askedByPosition(url);
    return json(200, {
      _tag: "MessageSent",
      message: messageJson(saved, user.id, sentByPosition),
      latestSequence: latestOf(channel.id),
      ...(sentByPosition ? { latestPosition: latestPositionOf(channel.id) } : {}),
    });
  };

  /**
   * A page of the main list by position (`positions=1`), as the real
   * server answers it: the newest page, the page before `beforePosition`,
   * or every message after `afterPosition`, each in order of position,
   * with the channel's largest position read first; the link's line among
   * them. Never beside `before` or `after`. With `byPosition` false (an
   * older server, `byPositionDown`), the same rows with no position.
   */
  const answerByPosition = (
    channel: FakeChannel,
    readerId: string,
    url: URL,
    names: ReadonlyArray<string>,
    byPosition: boolean,
  ) => {
    const beforePosition = wholeNumber(url.searchParams.get("beforePosition"));
    const afterPosition = wholeNumber(url.searchParams.get("afterPosition"));
    const limit = wholeNumber(url.searchParams.get("limit")) ?? 50;
    if (
      names.some(
        (name) =>
          name !== "positions" &&
          name !== "beforePosition" &&
          name !== "afterPosition" &&
          name !== "limit",
      ) ||
      (url.searchParams.has("beforePosition") && beforePosition === undefined) ||
      (url.searchParams.has("afterPosition") && afterPosition === undefined) ||
      (beforePosition !== undefined && afterPosition !== undefined)
    ) {
      return json(400, { _tag: "InvalidWorkspaceRequest", message: "Bad." });
    }
    // Read first: the page holds every message of the channel's own up to it.
    const latestSequence = latestOf(channel.id);
    const latestPosition = latestPositionOf(channel.id);
    const latestChange = latestChangeOf(channel.id);
    const shown = messagesOf(channel.id)
      .filter((message) => message.slackLinked !== undefined || !isDropped(message))
      .toSorted((left, right) => left.position - right.position);
    const answer = (rows: ReadonlyArray<FakeMessage>, hasMore: boolean) =>
      json(200, {
        _tag: "MessagePage",
        messages: rows.map((message) => messageJson(message, readerId, byPosition)),
        latestSequence,
        latestChange,
        ...(byPosition ? { latestPosition } : {}),
        hasMore,
      });
    if (afterPosition !== undefined) {
      const newer = shown.filter((message) => message.position > afterPosition);
      const page = newer.slice(0, limit);
      return answer(page, newer.length > page.length);
    }
    const older = shown.filter(
      (message) =>
        isMainList(message) &&
        message.position <= latestPosition &&
        (beforePosition === undefined || message.position < beforePosition),
    );
    const page = older.slice(Math.max(0, older.length - limit));
    return answer(page, older.length > page.length);
  };

  return {
    messages,
    fileHooks,
    post,
    postMany,
    reserveBand,
    copyIntoBand,
    latestPositionOf,
    edit,
    remove,
    react,
    hooks,
    latestChangeOf,
    messagesOf,
    reply,
    replyMany,
    repliesOf,
    readPositionOf,
    setReadPosition,
    seenPositions,
    setSeen,
    notifyOf,
    setNotify,
    hereReachesNobody,
    slackRetry,
    markSlackNotSent,
    markSlackPending,
  };
};

/** The tag the real server sends with a refusal of a send, by its status (`refusalStatuses`). */
const sendRefusalTags: Readonly<Record<number, string>> = {
  [refusalStatuses.InvalidWorkspaceRequest]: "InvalidWorkspaceRequest",
  [refusalStatuses.WorkspaceActionNotAllowed]: "WorkspaceActionNotAllowed",
};

/**
 * Makes the server answer the next `count` sends (to `path`, or to any
 * channel) with `status`, saving nothing. Each is recorded in
 * `server.requests` like any other request. The answer is JSON with the
 * tag the real server sends with that status, or `body` as it is, such as
 * the page a proxy in front of the server would answer.
 */
export const answerSendsWith = (
  server: FakeServer,
  status: number,
  { count = 1, path, body }: { count?: number; path?: string; body?: string } = {},
) => {
  const answering = server.answer;
  let answered = 0;
  server.answer = async (input, init) => {
    const url = requestUrl(input);
    if (
      init?.method === "POST" &&
      url.pathname.endsWith("/messages") &&
      (path === undefined || url.pathname === path) &&
      answered < count
    ) {
      answered += 1;
      server.requests.push({
        method: "POST",
        path: url.pathname,
        headers: Object.fromEntries(new Headers(init.headers).entries()),
        body: typeof init.body === "string" ? init.body : undefined,
      });
      if (body !== undefined) {
        return new Response(body, { status, headers: { "content-type": "text/html" } });
      }
      return json(status, { _tag: sendRefusalTags[status] ?? "Refused", message: "No." });
    }
    return answering(input, init);
  };
};

/** Collects every messages view the window would have been sent. */
export const makeMessagesListener = () => {
  const views: Array<MessagesViewEncoded> = [];
  const layer = Layer.succeed(
    MessagesListener,
    MessagesListener.of({ changed: (view) => Effect.sync(() => views.push(view)) }),
  );
  return Object.assign(views, { layer });
};

export interface MessagesWorld {
  readonly messagesViews: ReturnType<typeof makeMessagesListener>;
}

export const makeMessagesWorld = (): MessagesWorld => ({
  messagesViews: makeMessagesListener(),
});

/** An unread listener that keeps nothing, for tests that do not look at the unread view. */
const ignoredUnreadViews = Layer.succeed(
  UnreadListener,
  UnreadListener.of({ changed: () => Effect.void }),
);

/**
 * `Messages` on top of `Unread`, `Channels`, `Members`, `Workspaces` and
 * `Accounts`, as the app builds them; every service is provided. Links
 * open in the test world's browser (`world.browser`). `Unread` starts as
 * if no window had focus, as no Electron tells it otherwise here: a test
 * gives focus with `Unread.windowFocusChanged`. Its views go to
 * `options.unreadViews`, or nowhere.
 */
export const messagesLayer = (
  world: TestWorld,
  workspacesWorld: WorkspacesWorld,
  membersWorld: MembersWorld,
  channelsWorld: ChannelsWorld,
  messagesWorld: MessagesWorld,
  options: {
    accounts?: AccountsOptions;
    unreadViews?: Layer.Layer<UnreadListener>;
  } = {},
) => {
  const server = ServerApi.layer({
    serverAddress: serverAddressOf(options.accounts),
    scheme,
    fetch: world.server.fetch,
  });
  const unread = Unread.layer.pipe(
    Layer.provide([server, options.unreadViews ?? ignoredUnreadViews]),
    Layer.provideMerge(channelsLayer(world, workspacesWorld, membersWorld, channelsWorld, options)),
  );
  return Messages.layer.pipe(
    Layer.provide([server, world.browser.layer, messagesWorld.messagesViews.layer]),
    Layer.provideMerge(unread),
  );
};

/** Waits until the messages view satisfies `done`, letting background work run. */
export const waitForMessages = (done: (view: MessagesViewEncoded) => boolean) =>
  Effect.gen(function* () {
    const messages = yield* Messages;
    for (let attempt = 0; attempt < 200; attempt += 1) {
      const view = yield* messages.view;
      if (done(view)) return view;
      yield* settle;
    }
    return yield* Effect.die(
      new Error(
        `The messages view never reached the expected state: ${JSON.stringify(yield* messages.view)}`,
      ),
    );
  });
