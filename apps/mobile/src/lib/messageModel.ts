import { conversationTitleOf } from "@zeke/shared/conversationTitles";
import { plainMentionText } from "@zeke/shared/mentionClaims";
import type { MentionToken } from "@zeke/shared/mentionTokens";
import { isAgentName, sentByAgentLine } from "@zeke/shared/sentByAgent";
import { slackReplierPersonId } from "@zeke/shared/threadSummaries";
import { canDeleteMessage, deleteAsOf } from "@zeke/shared/workspacePermissions";
import type { QueuedMessage } from "./cacheDb.ts";
import type {
  ConversationSlackPerson,
  FollowedThreadItem,
  LinkPreview,
  Message,
  MessageAuthor,
  MessageEvent,
  MessageReaction,
  SlackAuthor,
  ThreadReplier,
  ThreadSummary,
  WorkspaceRole,
} from "./wire.ts";

/**
 * The rules of a message list as the phone draws it, in plain TypeScript
 * so Vitest checks every edge: which messages a list holds, which copy of
 * a message is the newer, the rows between them (days, the unread line,
 * runs of one author), how a mention token shows, and the words of an
 * unsent message's state. Nothing here imports React Native.
 */

/**
 * The quick reactions of the long-press sheet, each in the canonical form
 * the server stores (`reactionEmojiOf` in `reactionEmoji.ts`, which
 * `test/wire.test.ts` checks them against: its `v`-flag pattern is kept out
 * of the phone's bundle).
 */
export const quickReactions: ReadonlyArray<string> = ["👍", "❤️", "😂", "🎉", "👀", "🙏"];

/** Whether `message` shows in its channel's main list: everything but a plain reply. */
export const isMainListMessage = (message: Message) =>
  message.reply === null || message.reply.alsoInChannel;

export const isDeleted = (message: Pick<Message, "deletedAt">) =>
  message.deletedAt !== undefined && message.deletedAt !== null;

/**
 * The link preview cards a row draws: none when the message is deleted or
 * the workspace's "Show link previews" switch is off (matching `linkPreviewsOf`
 * in `@zeke/db`, including for messages already cached on the phone).
 */
export const visibleLinkPreviewsOf = (
  message: Pick<Message, "linkPreviews" | "deletedAt">,
  showLinkPreviews: boolean,
): ReadonlyArray<LinkPreview> =>
  showLinkPreviews && !isDeleted(message) ? (message.linkPreviews ?? []) : [];

/** The line under a message an agent sent as its author; none once it is deleted. */
export const agentLineOf = (
  message: Pick<Message, "sentByAgent" | "deletedAt">,
): string | undefined =>
  message.sentByAgent !== undefined && !isDeleted(message) && isAgentName(message.sentByAgent)
    ? sentByAgentLine(message.sentByAgent)
    : undefined;

/**
 * Whether a list drops `message` rather than show it: a deleted message
 * with no thread, every deleted reply among them (`isDroppedMessage` in
 * `Messages.ts`).
 */
export const isDroppedMessage = (message: Message) => isDeleted(message) && message.thread === null;

const changeOf = (message: Message) => message.change ?? 0;

const replySequenceOf = (thread: ThreadSummary | null) => thread?.lastReplySequence ?? 0;

/**
 * Of two summaries of one thread, the newer: the larger `lastReplySequence`
 * (`ThreadSummary` in `Messages.ts`), with the seen position moving forward
 * on its own from whichever carries the larger one.
 */
const newerThread = (
  first: ThreadSummary | null,
  second: ThreadSummary | null,
): ThreadSummary | null => {
  if (first === null || second === null) {
    return first ?? second;
  }
  const newer = replySequenceOf(second) > replySequenceOf(first) ? second : first;
  const seen = Math.max(first.lastSeenSequence ?? 0, second.lastSeenSequence ?? 0);
  return seen === (newer.lastSeenSequence ?? 0) ? newer : { ...newer, lastSeenSequence: seen };
};

/**
 * Of two copies of one message, the newer: the one with the larger
 * `change` (an edit, a reaction, a delete, or a reply deletion), or the
 * one just read when they tie. A strictly newer `change` is authoritative
 * for its thread summary (including lowered counts or a removed thread
 * after reply deletion); ties keep the summary with the later reply,
 * since adding a reply moves the summary without bumping parent `change`.
 */
export const newerCopy = (held: Message, incoming: Message): Message => {
  const incomingIsNewer = changeOf(incoming) >= changeOf(held);
  const base = incomingIsNewer ? incoming : held;
  const other = incomingIsNewer ? held : incoming;
  if (changeOf(base) > changeOf(other)) {
    if (base.thread === null || other.thread === null) {
      return base;
    }
    const seen = Math.min(
      base.thread.lastReplySequence,
      Math.max(base.thread.lastSeenSequence ?? 0, other.thread.lastSeenSequence ?? 0),
    );
    return seen === (base.thread.lastSeenSequence ?? 0)
      ? base
      : { ...base, thread: { ...base.thread, lastSeenSequence: seen } };
  }
  const thread = newerThread(base.thread, other.thread);
  return thread === base.thread ? base : { ...base, thread };
};

/** `parent` with the thread summary `reply` carries, when that summary is newer. */
const withReplySummary = (parent: Message, reply: Message): Message => {
  if (reply.reply === null || reply.reply.parentMessageId !== parent.id) {
    return parent;
  }
  const thread = newerThread(parent.thread, reply.reply.thread);
  return thread === parent.thread ? parent : { ...parent, thread };
};

const byPlace = (first: Message, second: Message) =>
  (first.position ?? first.sequence) - (second.position ?? second.sequence) ||
  first.sequence - second.sequence;

/**
 * `held` with `incoming` read into it: a dropped message leaves; a message
 * already dropped at the same or newer `change` never returns from a
 * delayed page; a message held already becomes its newer copy; a new one
 * joins when `admits` says it belongs. A reply also brings its parent's
 * summary up to date. In order of position.
 */
export const mergeMessages = (
  held: ReadonlyArray<Message>,
  incoming: ReadonlyArray<Message>,
  admits: (message: Message) => boolean,
  dropped?: ReadonlyMap<string, number>,
): ReadonlyArray<Message> => {
  if (incoming.length === 0) {
    return held;
  }
  const byId = new Map(held.map((message) => [message.id, message]));
  for (const message of incoming) {
    const known = byId.get(message.id);
    if (isDroppedMessage(message)) {
      byId.delete(message.id);
    } else {
      const droppedAt = dropped?.get(message.id);
      if (droppedAt !== undefined && changeOf(message) <= droppedAt) {
        continue;
      }
      if (known !== undefined) {
        byId.set(message.id, newerCopy(known, message));
      } else if (admits(message)) {
        byId.set(message.id, message);
      }
    }
    const parentId = message.reply?.parentMessageId;
    const parent = parentId === undefined ? undefined : byId.get(parentId);
    if (parent !== undefined) {
      byId.set(parent.id, withReplySummary(parent, message));
    }
  }
  return [...byId.values()].sort(byPlace);
};

/*
 * Dates and times, written out by hand so the words are the same on every
 * phone and in the tests, whatever `Intl` the runtime carries.
 */

const weekdays = [
  "Sunday",
  "Monday",
  "Tuesday",
  "Wednesday",
  "Thursday",
  "Friday",
  "Saturday",
] as const;

const months = [
  "January",
  "February",
  "March",
  "April",
  "May",
  "June",
  "July",
  "August",
  "September",
  "October",
  "November",
  "December",
] as const;

/** The local calendar day of `at`, as `yyyy-m-d`, for comparing days. */
const dayKeyOf = (at: number) => {
  const date = new Date(at);
  return `${date.getFullYear()}-${date.getMonth()}-${date.getDate()}`;
};

/** A day separator's words: "Today", "Yesterday", "Monday, December 7", with the year when not this year's. */
export const dayLabel = (at: number, now: number): string => {
  const date = new Date(at);
  const today = new Date(now);
  if (dayKeyOf(at) === dayKeyOf(now)) {
    return "Today";
  }
  const yesterday = new Date(today.getFullYear(), today.getMonth(), today.getDate() - 1);
  if (dayKeyOf(at) === dayKeyOf(yesterday.getTime())) {
    return "Yesterday";
  }
  const words = `${weekdays[date.getDay()] ?? ""}, ${months[date.getMonth()] ?? ""} ${date.getDate()}`;
  return date.getFullYear() === today.getFullYear() ? words : `${words}, ${date.getFullYear()}`;
};

/** A message's time: "9:41 AM". */
export const timeLabel = (at: number): string => {
  const date = new Date(at);
  const hours = date.getHours();
  const minutes = String(date.getMinutes()).padStart(2, "0");
  return `${hours % 12 === 0 ? 12 : hours % 12}:${minutes} ${hours < 12 ? "AM" : "PM"}`;
};

const timeOf = (iso: string) => Date.parse(iso);

/** How long apart two messages of one author may be and still read as one run. */
const groupWithinMillis = 5 * 60_000;

/** Who wrote `message`, as one key: a member's id, a Slack person's, or `null` when unknown. */
const authorKeyOf = (message: Message): string | null => {
  if (message.author !== null) {
    return message.author.userId;
  }
  const slack = message.slackAuthor;
  return slack === undefined || slack === null ? null : `slack:${slack.slackPersonId}`;
};

/** The name a message shows its author by. */
export const authorNameOf = (message: Message): string =>
  message.author?.name ?? message.slackAuthor?.name ?? "Unknown person";

/**
 * Whose tint the author's avatar takes (`ui/avatarTint.ts`), as Zeke Desktop
 * picks it: a member's user id, a Slack person's Slack id, and none for a
 * Slack app or an author whose account was deleted.
 */
export const authorTintKeyOf = (message: {
  readonly author?: MessageAuthor | null;
  readonly slackAuthor?: SlackAuthor | null;
}): string | null => {
  if (message.author !== undefined && message.author !== null) {
    return message.author.userId;
  }
  const slack = message.slackAuthor;
  return slack === undefined || slack === null || slack.kind === "app" ? null : slack.slackPersonId;
};

export type StreamRow =
  | { readonly kind: "day"; readonly key: string; readonly label: string }
  | { readonly kind: "unread"; readonly key: string }
  | {
      readonly kind: "message";
      readonly key: string;
      readonly message: Message;
      /** Drawn under the one before it, without a name and avatar. */
      readonly grouped: boolean;
    }
  | { readonly kind: "unsent"; readonly key: string; readonly entry: QueuedMessage };

export interface StreamOptions {
  readonly viewerId: string;
  /**
   * The read position when the list opened: the unread line goes above
   * the first message after it that someone else wrote. `null` for none.
   */
  readonly unreadAfterSequence: number | null;
  readonly now: number;
}

/** Whether `message` is the first the unread line goes above. */
const isFirstUnread = (message: Message, options: StreamOptions) =>
  options.unreadAfterSequence !== null &&
  message.sequence > options.unreadAfterSequence &&
  authorKeyOf(message) !== options.viewerId &&
  message.event === null &&
  // A doc card is never unread: the server counts only written messages.
  message.docShared === undefined;

/** Whether `message` may sit under `previous` as one run of its author. */
const continuesRun = (previous: Message | undefined, message: Message) => {
  if (previous === undefined || message.event !== null || previous.event !== null) {
    return false;
  }
  const key = authorKeyOf(message);
  if (key === null || key !== authorKeyOf(previous)) {
    return false;
  }
  if (isDeleted(message) || isDeleted(previous)) {
    return false;
  }
  // A reply also sent to the channel carries its own "replied to a thread" line.
  if (message.reply !== null || previous.reply !== null) {
    return false;
  }
  return timeOf(message.createdAt) - timeOf(previous.createdAt) <= groupWithinMillis;
};

/**
 * The rows of a list, oldest first: a day separator at each new day, the
 * unread line once, each message with whether it continues its author's
 * run, then the messages not sent yet, at the bottom.
 */
export const streamRows = (
  messages: ReadonlyArray<Message>,
  unsent: ReadonlyArray<QueuedMessage>,
  options: StreamOptions,
): ReadonlyArray<StreamRow> => {
  const rows: Array<StreamRow> = [];
  let day: string | null = null;
  let previous: Message | undefined;
  let unreadPlaced = false;
  const startDay = (at: number) => {
    const key = dayKeyOf(at);
    if (key === day) {
      return false;
    }
    day = key;
    rows.push({ kind: "day", key: `day:${key}`, label: dayLabel(at, options.now) });
    return true;
  };
  for (const message of messages) {
    const newDay = startDay(timeOf(message.createdAt));
    let lineBefore = newDay;
    if (!unreadPlaced && isFirstUnread(message, options)) {
      unreadPlaced = true;
      lineBefore = true;
      rows.push({ kind: "unread", key: "unread" });
    }
    rows.push({
      kind: "message",
      key: message.id,
      message,
      grouped: !lineBefore && continuesRun(previous, message),
    });
    previous = message;
  }
  for (const entry of unsent) {
    startDay(entry.createdAt);
    rows.push({ kind: "unsent", key: `unsent:${entry.clientMessageId}`, entry });
  }
  return rows;
};

/**
 * The message a screen was opened at (a search hit): `seeking` while older
 * pages load toward it, `found` once it is held, `missing` when the pages
 * were read back past it without it (deleted, or no longer here), `far`
 * when it is further back than the screen reads on its own, and `failed`
 * when a page could not be read (the screen's problem says why).
 */
export interface MessageTarget {
  readonly messageId: string;
  readonly status: "seeking" | "found" | "missing" | "far" | "failed";
}

/** What the screen says about a target it could not show, or `null`. */
export const targetNotice = (target: MessageTarget | null): string | null => {
  switch (target?.status) {
    case "missing":
      return "That message isn't here any more. It may have been deleted.";
    case "far":
      return "That message is further back. Scroll up to find it.";
    default:
      return null;
  }
};

/** The unsent messages still to show: those whose message has not come back from the server yet. */
export const stillUnsent = (
  unsent: ReadonlyArray<QueuedMessage>,
  messages: ReadonlyArray<Message>,
): ReadonlyArray<QueuedMessage> => {
  if (unsent.length === 0) {
    return unsent;
  }
  const arrived = new Set(messages.map(({ clientMessageId }) => clientMessageId.toLowerCase()));
  return unsent.filter(({ clientMessageId }) => !arrived.has(clientMessageId.toLowerCase()));
};

/** An unsent message's state in words: what the row says under it. */
export const unsentLabel = (entry: QueuedMessage, connected: boolean): string => {
  if (entry.status === "failed") {
    return "Not sent";
  }
  if (entry.status === "discarding") {
    return "Discarding…";
  }
  return entry.status === "sending" || connected ? "Sending…" : "Waiting to send";
};

/*
 * Mentions as a message shows them (`mentionLook` in the desktop window's
 * `lib/mentions.ts`).
 */

/** A person a mention may name: a member, or someone only in Slack with their company. */
export interface MentionPerson {
  readonly name: string;
  readonly slack: boolean;
  /** An external Slack Connect person's company, or `null`. */
  readonly company: string | null;
}

export interface MentionNames {
  readonly readerId: string;
  readonly people: ReadonlyMap<string, MentionPerson>;
  /** Whether `<!channel>` and `<!here>` are mentions here; in a conversation they are words. */
  readonly channelCounts: boolean;
  readonly hereCounts: boolean;
  /** Whether the message counts as a mention of the reader (`mentionsReader`). */
  readonly readerMentioned: boolean;
  /** Whether the reader's own name is among the people the message mentions. */
  readonly readerNamed: boolean;
}

/**
 * How a mention is drawn: `you`, the stronger chip, for the reader and a
 * broadcast that reached them; `other`, the tinted chip; `slack`, a quiet
 * chip with the Slack mark (and a company for someone of another
 * company); `plain`, words, for a broadcast that does not count here.
 */
export type MentionChip = "you" | "other" | "slack" | "plain";

export interface MentionLook {
  readonly label: string;
  readonly chip: MentionChip;
  readonly company: string | null;
}

/**
 * Whether a broadcast reached the reader, as far as the message says:
 * `<!channel>` whenever it mentions them; `<!here>` only when nothing else
 * in it could have (their own name, or `<!channel>`).
 */
const broadcastReachedReader = (kind: "channel" | "here", names: MentionNames) =>
  names.readerMentioned && (kind === "channel" || (!names.channelCounts && !names.readerNamed));

export const mentionLook = (token: MentionToken, names: MentionNames): MentionLook => {
  if (token.kind === "person") {
    const person = names.people.get(token.userId);
    if (person === undefined) {
      return { label: "@unknown", chip: "other", company: null };
    }
    const chip = person.slack ? "slack" : token.userId === names.readerId ? "you" : "other";
    return { label: `@${person.name}`, chip, company: person.slack ? person.company : null };
  }
  const counts = token.kind === "channel" ? names.channelCounts : names.hereCounts;
  const label = token.kind === "channel" ? "@channel" : "@here";
  if (!counts) {
    return { label, chip: "plain", company: null };
  }
  return {
    label,
    chip: broadcastReachedReader(token.kind, names) ? "you" : "other",
    company: null,
  };
};

/**
 * The names a saved message shows its mentions by: the people the server
 * says it mentions (anyone else's token shows as `@unknown`), with the
 * companies of the Slack people at hand (`known`), and the broadcasts as
 * the server counted them.
 */
export const mentionNamesOf = (
  message: Message,
  readerId: string,
  known: ReadonlyMap<string, MentionPerson>,
): MentionNames => {
  const mentions = message.mentions ?? null;
  const people = new Map<string, MentionPerson>();
  for (const person of mentions?.people ?? []) {
    const slack = person.slack === true;
    people.set(person.userId, {
      name: person.name,
      slack,
      company: slack ? (known.get(person.userId)?.company ?? null) : null,
    });
  }
  return {
    readerId,
    people,
    channelCounts: mentions?.channel === true,
    hereCounts: mentions?.here === true,
    readerMentioned: message.mentionsReader === true,
    readerNamed: people.has(readerId),
  };
};

/**
 * The names a message not sent yet shows its mentions by: the people at
 * hand, since the server has not said yet; the broadcasts count in a
 * channel, never in a conversation, as the server will decide.
 */
export const unsentMentionNames = (
  readerId: string,
  known: ReadonlyMap<string, MentionPerson>,
  inChannel: boolean,
): MentionNames => ({
  readerId,
  people: known,
  channelCounts: inChannel,
  hereCounts: inChannel,
  readerMentioned: false,
  readerNamed: false,
});

/**
 * What Copy text puts on the clipboard: the text as written, Markdown
 * and all, with each mention that counts written as the message shows it.
 */
export const copiedText = (text: string, names: MentionNames): string =>
  plainMentionText(text, (userId) => names.people.get(userId)?.name);

/**
 * The line the long-press sheet shows of the message it acts on: its text
 * as Copy writes it, on one line, or what it holds when it has no text.
 */
export const messagePreviewLine = (
  message: Pick<Message, "deletedAt" | "docShared"> & {
    readonly files?: ReadonlyArray<unknown>;
    readonly slackFiles?: ReadonlyArray<unknown>;
  },
  copyText: string,
): string => {
  if (isDeleted(message)) {
    return "This message was deleted.";
  }
  const text = copyText.replace(/\s+/g, " ").trim();
  if (text !== "") {
    return text;
  }
  if (message.docShared !== undefined) {
    return `Shared a doc: ${message.docShared.title}`;
  }
  const files = (message.files?.length ?? 0) + (message.slackFiles?.length ?? 0);
  return files === 0 ? "No text" : files === 1 ? "1 file" : `${String(files)} files`;
};

/*
 * Reactions, threads, history lines.
 */

/**
 * `reactions` after the reader adds (`add`) or takes back `emoji`, as the
 * server will answer it: shown at once, and put back if the server
 * refuses.
 */
export const toggledReactions = (
  reactions: ReadonlyArray<MessageReaction>,
  emoji: string,
  add: boolean,
): ReadonlyArray<MessageReaction> => {
  const index = reactions.findIndex((reaction) => reaction.emoji === emoji);
  const reaction = reactions[index];
  if (reaction === undefined) {
    return add ? [...reactions, { emoji, count: 1, reacted: true, people: [] }] : reactions;
  }
  if (reaction.reacted === add) {
    return reactions;
  }
  const count = reaction.count + (add ? 1 : -1);
  if (count <= 0) {
    return reactions.filter((_, itemIndex) => itemIndex !== index);
  }
  return reactions.map((item, itemIndex) =>
    itemIndex === index ? { ...reaction, count, reacted: add } : item,
  );
};

/** A reaction pill's spoken label: "👍 2, including you". */
export const reactionAccessibilityLabel = (reaction: MessageReaction) =>
  `${reaction.emoji} ${reaction.count}${reaction.reacted ? ", including you" : ""}`;

/** "1 reply", "4 replies". */
export const replyCountLabel = (count: number) => (count === 1 ? "1 reply" : `${count} replies`);

/**
 * A thread's recent repliers, newest first, as their stacked avatars show them: the initial's name
 * and the tint's key, as Zeke Desktop draws them (a Slack person by their
 * Slack id; a deleted account as the neutral "?").
 */
export const replierAvatars = (
  repliers: ReadonlyArray<ThreadReplier>,
): ReadonlyArray<{ readonly name: string; readonly tintKey: string | null }> =>
  repliers.map((replier) => {
    const slackPersonId = slackReplierPersonId(replier.userId);
    if (slackPersonId !== null) {
      return { name: replier.name ?? "Slack", tintKey: slackPersonId };
    }
    return replier.name === null
      ? { name: "?", tintKey: null }
      : { name: replier.name, tintKey: replier.userId };
  });

/** "Ada, Bram and Grace". */
const namesList = (names: ReadonlyArray<string>) => {
  if (names.length <= 1) {
    return names[0] ?? "";
  }
  return `${names.slice(0, -1).join(", ")} and ${names.at(-1) ?? ""}`;
};

/** A history line's words: "Ada added Bram and Grace", "Linked to Slack #design". */
export const eventText = (event: MessageEvent, authorName: string): string => {
  if (event["_tag"] === "SlackLinked") {
    const line = `Linked to Slack #${event.slackChannelName}`;
    return event.automatic === true ? `${line} automatically` : line;
  }
  const added = namesList(event.people.map(({ name }) => name));
  return added === "" ? `${authorName} added people` : `${authorName} added ${added}`;
};

/**
 * The people a list's mentions may name, from what the phone has: the
 * workspace's members and a conversation's or channel's people, then
 * the Slack-only people with their companies.
 */
export const knownPeople = (
  people: ReadonlyArray<{ readonly userId: string; readonly name: string }>,
  slackPeople: ReadonlyArray<ConversationSlackPerson>,
): ReadonlyMap<string, MentionPerson> => {
  const known = new Map<string, MentionPerson>();
  for (const person of slackPeople) {
    known.set(person.id, {
      name: person.name,
      slack: true,
      company: person.external ? person.company : null,
    });
  }
  for (const person of people) {
    known.set(person.userId, { name: person.name, slack: false, company: null });
  }
  return known;
};

/** The header's quiet line while people type: "Bram is typing…". */
export const typingLabel = (names: ReadonlyArray<string>): string | null => {
  if (names.length === 0) {
    return null;
  }
  if (names.length === 1) {
    return `${names[0] ?? ""} is typing…`;
  }
  return names.length === 2
    ? `${names[0] ?? ""} and ${names[1] ?? ""} are typing…`
    : "Several people are typing…";
};

/** What the long-press sheet offers for one message. */
export interface MessageMenu {
  readonly react: boolean;
  readonly reply: boolean;
  readonly copy: boolean;
  readonly edit: boolean;
  /** `own` for the reader's message, `moderator` for someone else's an owner or admin may delete. */
  readonly delete: "own" | "moderator" | null;
  readonly markUnread: boolean;
}

/**
 * The actions on `message` for the reader, as the desktop window offers
 * them (`canEditMessage`, `deleteAsOf` in `workspacePermissions.ts`); the
 * server still decides each.
 */
export const messageMenu = (
  message: Message,
  context: {
    readonly viewerId: string;
    readonly role: WorkspaceRole;
    /** A channel, not a conversation: owners and admins delete others' messages there. */
    readonly isChannel: boolean;
    readonly isMember: boolean;
    /**
     * Whether the person may post here (`canPostInChannel`: in it, and not
     * archived): React and Edit need it. Deleting their own message does not.
     */
    readonly canPost: boolean;
    /** The main list, not a thread: Reply and Mark unread are offered there. */
    readonly inMainList: boolean;
  },
): MessageMenu => {
  // A doc card is no written message: nobody edits, deletes, reacts to or replies to one.
  const written = message.event === null && message.docShared === undefined;
  const deleted = isDeleted(message);
  const isAuthor = message.author?.userId === context.viewerId;
  const isOwn = isAuthor && written && !deleted && context.isMember;
  const moderates = canDeleteMessage({
    isAuthor: false,
    role: context.role,
    kind: context.isChannel ? "channel" : "conversation",
  });
  return {
    react: written && !deleted && context.canPost,
    reply:
      context.inMainList &&
      written &&
      message.reply === null &&
      (!deleted || message.thread !== null),
    copy: written && !deleted && message.text.trim() !== "",
    edit: isOwn && context.canPost,
    delete: written
      ? deleteAsOf(
          { canEdit: isOwn, deleted, event: message.event, fromSlack: message.fromSlack },
          moderates,
        )
      : null,
    markUnread:
      context.inMainList && context.isMember && written && !deleted && isMainListMessage(message),
  };
};

/** Where a followed thread or an Inbox item is: "#design", or a conversation's title. */
export const threadPlaceLabel = (
  item: Pick<
    FollowedThreadItem,
    "channelKind" | "channelName" | "channelVisibility" | "people" | "slackPeople"
  >,
  viewerId: string,
): string =>
  item.channelKind === "channel"
    ? `#${item.channelName ?? ""}`
    : conversationTitleOf(item, viewerId);

/** An excerpt as one plain line, its tokens as names, "…" when the text went on. */
export const excerptLine = (
  excerpt: string,
  cut: boolean,
  fileCount: number,
  nameOf: (userId: string) => string | undefined,
) => {
  const plain = plainMentionText(excerpt, nameOf).replaceAll(/\s+/g, " ").trim();
  if (plain === "") {
    return fileCount > 0 ? "Shared a file" : "";
  }
  return cut ? `${plain}…` : plain;
};

/** The Threads row's lines: the parent's author and words, and its newest reply's. */
export const threadPreviewLines = (
  item: FollowedThreadItem,
  nameOf: (userId: string) => string | undefined,
) => {
  const parentAuthor = item.parentAuthor?.name ?? item.parentSlackAuthor?.name ?? "Unknown person";
  const reply = item.latestReply;
  return {
    parentAuthor,
    parent: excerptLine(item.parentExcerpt, item.parentExcerptCut, item.parentFileCount, nameOf),
    latest:
      reply === null
        ? null
        : `${reply.author?.name ?? reply.slackAuthor?.name ?? "Unknown person"}: ${excerptLine(reply.excerpt, reply.excerptCut, reply.fileCount, nameOf)}`,
  };
};
