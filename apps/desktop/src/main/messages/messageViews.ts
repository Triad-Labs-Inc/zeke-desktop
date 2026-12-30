import { excerptOfParent, type ParentText, parentTextOf } from "@zeke/shared/mentionClaims";
import {
  isDroppedMessage,
  type LinkPreview,
  type Message,
  type MessageFile,
  type MessageFileMediaView,
  type MessageFileView,
  MessageView,
  type MessageViewEncoded,
  type SlackAuthor,
  type SlackAuthorView,
  type SlackFile,
  ThreadSummaryView,
  type ThreadSummary,
} from "@zeke/shared";
import {
  isMediaKind,
  maxMediaDurationMillis,
  maxPdfPages,
  mediaFamilies,
} from "@zeke/shared/messageFileRules";
import { slackFileLinkOf } from "@zeke/shared/slackFiles";
import { threadHasNewReplies } from "@zeke/shared/threadSummaries";
import { Predicate, Schema } from "effect";
import { summaryGoesWhole } from "../cache/messageRuns.ts";

/**
 * Messages as the window gets them, built once when they enter the state
 * (`addMessages` in `messageLists.ts`, `addThreadPage` in
 * `threadLists.ts`), so telling the window after a change copies nothing;
 * and the two ways a list of them changes: merged with newer ones, and
 * given a thread's newer summary or a seen position.
 *
 * A message changes after it is saved in three ways. Its author can edit
 * it, it can be deleted, and people react to it: of two copies of one
 * message, the one with the larger `change` is the newer, wherever and
 * whenever it arrived ({@link newerMessage}), and its text, `editedAt`,
 * mentions, reactions, whether it is deleted and its thread's summary
 * come with it. And its thread's
 * summary (the reply count, the last reply and the recent repliers on a
 * parent) and what the person has seen of the thread move apart from
 * that, with each reply. Two rules decide which summary of a thread is
 * the newer:
 *
 * - The one with the larger `lastReplySequence` is the newer, so a late
 *   answer never puts back an older count; but never one whose last reply
 *   is a message the state knows was deleted (`ChannelMessages.dropped`,
 *   through {@link summariesIn}), which only a page read before the
 *   delete can carry.
 * - A summary goes back (fewer replies, an earlier last reply) only after
 *   a delete of a reply, which always gives the parent the next change: a
 *   copy of the parent brings its summary whole only as
 *   `summaryGoesWhole` in `messageRuns.ts` says, the rule the cache
 *   follows too. A larger `change` alone is not enough: an edit stamps
 *   one, and a reply read since can be newer than the copy.
 *
 * Either way the person's seen position (and whether they follow it)
 * moves forward on its own, from whichever summary says more, so an answer
 * read before they opened the thread never brings its "New" back. Whether
 * a thread shows "New" (`hasNew`) is worked out from the merged summary by
 * `threadHasNewReplies`, the one rule, every time a summary changes
 * ({@link mergeSummaries}).
 *
 * Whether the person may delete a message is not here: the view says
 * whether they may delete others' messages in the channel
 * (`ChannelMessagesView.moderates`), since the role can change while the
 * row stays, and `deleteAsOf` works it out from that and `canEdit`.
 */

const encodeMessageView = Schema.encodeSync(MessageView);
const encodeSummary = Schema.encodeSync(ThreadSummaryView);

/** A thread's summary as the window sees it, for the account `accountId` (its person's user id). */
const summaryViewOf = (summary: ThreadSummary, accountId: string): ThreadSummaryView => ({
  replyCount: summary.replyCount,
  lastReplyAt: summary.lastReplyAt,
  lastReplySequence: summary.lastReplySequence,
  recentRepliers: summary.recentRepliers,
  following: summary.following,
  lastSeenSequence: summary.lastSeenSequence,
  hasNew: threadHasNewReplies(summary, accountId),
});

/** {@link summaryViewOf}, encoded as the window gets it. */
const toSummaryView = (summary: ThreadSummary, accountId: string) =>
  encodeSummary(summaryViewOf(summary, accountId));

type SummaryViewEncoded = ReturnType<typeof toSummaryView>;

/**
 * One summary of a thread from two (see the top of this file): the
 * thread's state from the one with the larger `lastReplySequence`, and the
 * larger seen position and following of the two, with `hasNew` worked out
 * again. `known` itself when `incoming` says nothing it lacks, so callers
 * can tell "unchanged" by identity.
 */
export const mergeSummaries = (
  known: SummaryViewEncoded | null,
  incoming: SummaryViewEncoded | null,
  accountId: string,
): SummaryViewEncoded | null => {
  if (incoming === null) {
    return known;
  }
  if (known === null) {
    return incoming;
  }
  const base = incoming.lastReplySequence > known.lastReplySequence ? incoming : known;
  const following = known.following || incoming.following;
  const lastSeenSequence = Math.max(known.lastSeenSequence, incoming.lastSeenSequence);
  if (
    base === known &&
    following === known.following &&
    lastSeenSequence === known.lastSeenSequence
  ) {
    return known;
  }
  const merged = { ...base, following, lastSeenSequence };
  return { ...merged, hasNew: threadHasNewReplies(merged, accountId) };
};

/**
 * The messages the state knows were deleted, by sequence
 * (`ChannelMessages.dropped`): a summary whose last reply is one of them
 * is out of date.
 */
export type DroppedMessages = ReadonlyMap<number, string>;

/**
 * `dropped` with `messages` (deleted, and dropped from the lists) added,
 * by sequence; `dropped` itself when there are none.
 */
export const withDropped = (
  dropped: DroppedMessages,
  messages: ReadonlyArray<{ readonly sequence: number; readonly id: string }>,
): DroppedMessages =>
  messages.length === 0
    ? dropped
    : new Map([...dropped, ...messages.map((message) => [message.sequence, message.id] as const)]);

/**
 * `incoming`, the summary of a copy that brings it whole (see the top of
 * this file), with the person's seen position and following moved forward
 * from `known` all the same.
 */
const outrightSummary = (
  incoming: SummaryViewEncoded | null,
  known: SummaryViewEncoded | null,
  accountId: string,
): SummaryViewEncoded | null => {
  if (incoming === null || known === null) {
    return incoming;
  }
  const following = known.following || incoming.following;
  const lastSeenSequence = Math.max(known.lastSeenSequence, incoming.lastSeenSequence);
  if (following === incoming.following && lastSeenSequence === incoming.lastSeenSequence) {
    return incoming;
  }
  const merged = { ...incoming, following, lastSeenSequence };
  return { ...merged, hasNew: threadHasNewReplies(merged, accountId) };
};

/**
 * `summary` with the person's seen position moved forward to `sequence`,
 * as marking it seen does (the mark's answer, the live notice, or a mark
 * shown before its answer); only for a thread they follow. An unfollowed
 * summary stays as it is, as on the server: a mark never follows again,
 * so a mark answered after an unfollow leaves it unfollowed.
 */
export const summarySeenTo = (
  summary: SummaryViewEncoded,
  sequence: number,
  accountId: string,
): SummaryViewEncoded =>
  summary.following
    ? (mergeSummaries(summary, { ...summary, lastSeenSequence: sequence }, accountId) ?? summary)
    : summary;

/**
 * A message as the window gets it, from the account `accountId`'s point of
 * view. The author's picture is left out: the window cannot load it.
 */
export const toMessageView = (message: Message, accountId: string): MessageViewEncoded => {
  const deleted = message.deletedAt !== undefined && message.deletedAt !== null;
  const fromSlack = !deleted && message.fromSlack === true;
  // A message from Slack is the person's own when its Slack author is
  // matched to them: Zeke changes it in Slack as them (the server checks
  // that their connected Slack account is its author).
  const own =
    message.author?.userId === accountId &&
    message.event === null &&
    message.docShared === undefined &&
    !deleted;
  return encodeMessageView({
    id: message.id,
    sequence: message.sequence,
    // A copy read with no position (an edit's, a delete's or a reaction's
    // answer) only ever stands for a message held, whose position it
    // takes ({@link newerMessage}).
    position: message.position ?? 0,
    author:
      message.author === null ? null : { userId: message.author.userId, name: message.author.name },
    isOwn: message.author?.userId === accountId,
    text: message.text,
    sentAt: message.createdAt,
    event:
      message.event === null
        ? null
        : Predicate.isTagged(message.event, "SlackLinked")
          ? {
              slackChannelName: message.event.slackChannelName,
              ...(message.event.automatic === true ? { automatic: true as const } : {}),
            }
          : {
              people: message.event.people.map((person) => ({
                userId: person.userId,
                name: person.name,
              })),
              sharedHistory: message.event.sharedHistory,
            },
    thread: message.thread === null ? null : summaryViewOf(message.thread, accountId),
    reply:
      message.reply === null
        ? null
        : {
            parentMessageId: message.reply.parentMessageId,
            parentSequence: message.reply.parentSequence,
            // A plain reply draws no excerpt, so it holds none: the
            // parent's text may be edited, and nothing keeps the earlier one.
            parentExcerpt: message.reply.alsoInChannel ? message.reply.parentExcerpt : "",
            parentExcerptCut: message.reply.alsoInChannel && message.reply.parentExcerptCut,
            alsoInChannel: message.reply.alsoInChannel,
          },
    mentions:
      message.mentions === null
        ? null
        : {
            people: message.mentions.people.map((person) => ({
              userId: person.userId,
              name: person.name,
              // Someone only in Slack: the chip with the Slack mark.
              ...(person.slack === true ? { slack: true as const } : {}),
            })),
            channel: message.mentions.channel,
            here: message.mentions.here,
          },
    mentionsReader: message.mentionsReader,
    editedAt: message.editedAt ?? null,
    change: message.change ?? 0,
    canEdit: own,
    deleted,
    // A deleted message has none (its delete deleted them); a server from
    // before reactions sends none.
    reactions: deleted
      ? []
      : (message.reactions ?? []).map((reaction) => ({
          emoji: reaction.emoji,
          count: reaction.count,
          reacted: reaction.reacted,
          people: reaction.people.map((person) => ({ userId: person.userId, name: person.name })),
        })),
    // Missing for none, as the view says; a deleted message has none.
    ...(deleted || message.files === undefined || message.files.length === 0
      ? {}
      : {
          files: message.files.map(fileViewOf),
        }),
    // Missing for none, as the view says; a deleted message carried none.
    ...(deleted || message.filesNotCopied === undefined || message.filesNotCopied === 0
      ? {}
      : { filesNotCopied: message.filesNotCopied }),
    // Missing for none, as the view says: a member's message, or a deleted one.
    ...(deleted ||
    message.author !== null ||
    message.slackAuthor === undefined ||
    message.slackAuthor === null
      ? {}
      : {
          slackAuthor: slackAuthorViewOf(message.slackAuthor),
        }),
    ...(deleted || message.openInSlack === undefined || message.openInSlack === null
      ? {}
      : { openInSlack: message.openInSlack }),
    ...(fromSlack ? { fromSlack: true } : {}),
    ...(!deleted && message.slackNotSent === true ? { slackNotSent: true as const } : {}),
    ...(!deleted && message.slackNotSent === true && message.slackNotSentReason !== undefined
      ? { slackNotSentReason: message.slackNotSentReason }
      : {}),
    ...(!deleted && message.onlyInZeke === true ? { onlyInZeke: true as const } : {}),
    ...(deleted || message.sentByAgent === undefined ? {} : { sentByAgent: message.sentByAgent }),
    // Missing for none, as the view says; a deleted message has none.
    ...(deleted || message.slackFiles === undefined || message.slackFiles.length === 0
      ? {}
      : { slackFiles: message.slackFiles.map(slackFileViewOf) }),
    ...(message.slackHistory === true ? { slackHistory: true } : {}),
    ...(message.copiedFromSlack === true ? { copiedFromSlack: true } : {}),
    ...(deleted || message.docShared === undefined ? {} : { docShared: message.docShared }),
    // Missing for none, as the view says; a deleted message has none.
    ...(deleted || message.linkPreviews === undefined || message.linkPreviews.length === 0
      ? {}
      : { linkPreviews: message.linkPreviews.map(linkPreviewViewOf) }),
    ...(!deleted && !fromSlack && message.linkPreviewsRemoved === true
      ? { linkPreviewsRemoved: true as const }
      : {}),
    // Never its pinner's id: the window shows a name.
    ...(deleted || message.pinned === undefined || message.pinned === null
      ? {}
      : {
          pinned: {
            pinnedByName: message.pinned.pinnedByName,
            pinnedAt: message.pinned.pinnedAt,
          },
        }),
    ...(!deleted && message.isSaved === true ? { isSaved: true as const } : {}),
  });
};

/** A link preview as the window gets it: the server's own values, never a picture's address. */
const linkPreviewViewOf = (preview: LinkPreview) => ({
  position: preview.position,
  url: preview.url,
  state: preview.state,
  source: preview.source,
  ...(preview.siteName === undefined ? {} : { siteName: preview.siteName }),
  ...(preview.title === undefined ? {} : { title: preview.title }),
  ...(preview.description === undefined ? {} : { description: preview.description }),
  hasImage: preview.hasImage,
  hasIcon: preview.hasIcon,
  ...(preview.imageWidth === undefined ? {} : { imageWidth: preview.imageWidth }),
  ...(preview.imageHeight === undefined ? {} : { imageHeight: preview.imageHeight }),
});

/**
 * A Slack file as the window gets it: its Slack address only when it opens
 * Slack (`slackFileLinkOf`), which `openSlackFile` checks again before
 * opening it, and whether its card downloads it (left in Slack, and the
 * server said so; a server from before downloads says nothing, so not).
 */
const slackFileViewOf = (file: SlackFile) => ({
  position: file.position,
  name: file.name,
  size: file.size,
  state: file.state,
  link: file.link === null ? null : slackFileLinkOf(file.link),
  downloadable: file.state === "in-slack" && file.downloadable === true,
  ...(file.state === "in-slack" && file.reason !== undefined ? { reason: file.reason } : {}),
});

/**
 * The name a Slack author shows by: their Slack name, or, when Slack gave
 * none (or only spaces), "Slack user" for a person and "Slack app" for an
 * app, so the row, the profile card, the initial and a notification's
 * title never read empty.
 */
export const slackAuthorNameOf = (author: Pick<SlackAuthor, "name" | "kind">): string =>
  author.name.trim() !== "" ? author.name : author.kind === "app" ? "Slack app" : "Slack user";

/** A message's Slack author as the window gets it (`SlackAuthorView`), named by {@link slackAuthorNameOf}. */
export const slackAuthorViewOf = (author: SlackAuthor): SlackAuthorView => ({
  slackPersonId: author.slackPersonId,
  name: slackAuthorNameOf(author),
  kind: author.kind,
  company: author.company,
  hasPicture: author.hasPicture,
});

/** A file of a message, saved or queued, as the window gets it: its plain values, never bytes. */
export const fileViewOf = (file: MessageFile): MessageFileView => {
  const media = mediaViewOf(file.media);
  return {
    id: file.id,
    name: file.name,
    size: file.size,
    kind: file.kind,
    width: file.width,
    height: file.height,
    hasPreview: file.hasPreview,
    ...(media === undefined ? {} : { media }),
  };
};

/** A whole number from 1 to `max`, else `null`: the server's claims are only shown. */
const boundedOrNull = (value: number | undefined, max: number) =>
  value !== undefined && Number.isSafeInteger(value) && value >= 1 && value <= max ? value : null;

/**
 * A file's media as the window shows it: one of the media kinds this app
 * knows, read loosely from the wire (a kind a later server adds is no
 * media here, a download), its length only for a video or a sound and its
 * pages only for a PDF, each bounded.
 */
export const mediaViewOf = (media: MessageFile["media"]): MessageFileMediaView | undefined => {
  if (media === undefined || !isMediaKind(media.kind)) {
    return undefined;
  }
  const family = mediaFamilies[media.kind];
  return {
    kind: media.kind,
    durationMillis:
      family === "pdf" ? null : boundedOrNull(media.durationMillis, maxMediaDurationMillis),
    pages: family === "pdf" ? boundedOrNull(media.pages, maxPdfPages) : null,
  };
};

/**
 * Whether `copy`, a copy of the message `held`, brings its thread's
 * summary whole (`summaryGoesWhole`, see the top of this file), with
 * `dropped` saying which messages were deleted.
 */
const bringsSummaryWhole = (
  held: MessageViewEncoded,
  copy: MessageViewEncoded,
  dropped: DroppedMessages,
) =>
  summaryGoesWhole(
    { change: held.change, lastReply: held.thread?.lastReplySequence },
    { change: copy.change, lastReply: copy.thread?.lastReplySequence },
    held.thread !== null && dropped.has(held.thread.lastReplySequence),
  );

/**
 * The summary of `held`'s thread after `copy`, a copy of the same
 * message: the copy's whole when it brings it whole, else the newer of
 * the two (see the top of this file).
 */
const summaryAfterCopy = (
  held: MessageViewEncoded,
  copy: MessageViewEncoded,
  accountId: string,
  dropped: DroppedMessages,
) =>
  bringsSummaryWhole(held, copy, dropped)
    ? outrightSummary(copy.thread, held.thread, accountId)
    : mergeSummaries(copy.thread, held.thread, accountId);

/**
 * Of two copies of one message, the newer: `incoming` when its `change` is
 * larger (an edit, a delete), at `known`'s position (a position never
 * changes, and an edit's answer carries none), with the newer summary of
 * its thread (see the top of this file: `dropped` names the messages known
 * deleted); else
 * `known` itself, so callers can tell "unchanged" by identity, but with
 * `incoming`'s summary when that one comes whole (the last reply `known`
 * names was deleted). Never the one that arrived later for that alone.
 * The one exception is a reply's excerpt of its parent's text, which the
 * reply's `change` does not count: `known` takes the excerpt `incoming`
 * was read with, as the cache's `insert` does (an excerpt read before an
 * edit or a delete of the parent is written again by the catch-up of
 * changes, which the page that brought it starts). Likewise, `onlyInZeke`
 * is derived at read time from live DM sync state without bumping `change`,
 * so at equal `change` a non-deleted `known` takes `incoming`'s
 * `onlyInZeke`.
 */
export const newerMessage = (
  known: MessageViewEncoded,
  incoming: MessageViewEncoded,
  accountId: string,
  dropped: DroppedMessages,
  preferIncomingOnlyInZeke = true,
): MessageViewEncoded => {
  if (incoming.change > known.change) {
    const thread = summaryAfterCopy(known, incoming, accountId, dropped);
    return thread === incoming.thread && incoming.position === known.position
      ? incoming
      : { ...incoming, thread, position: known.position };
  }
  const excerpted =
    incoming.reply === null || known.reply === null ? known : withExcerptOf(known, incoming.reply);
  const withMedia =
    incoming.files !== undefined && bringsMedia(excerpted, incoming)
      ? { ...excerpted, files: incoming.files }
      : excerpted;
  const withSlackFiles =
    incoming.slackFiles !== undefined && bringsSlackReasons(withMedia, incoming)
      ? { ...withMedia, slackFiles: incoming.slackFiles }
      : withMedia;
  const onlyInZekeTaken =
    preferIncomingOnlyInZeke && incoming.change === known.change && !withSlackFiles.deleted
      ? withOnlyInZeke(withSlackFiles, incoming.onlyInZeke)
      : withSlackFiles;
  // Only a copy an older app saved lacks the agent's name.
  const named =
    onlyInZekeTaken.sentByAgent === undefined &&
    incoming.sentByAgent !== undefined &&
    !onlyInZekeTaken.deleted
      ? { ...onlyInZekeTaken, sentByAgent: incoming.sentByAgent }
      : onlyInZekeTaken;
  // Saving takes no `change`: the newest read says it.
  const base =
    incoming.change === known.change && !named.deleted
      ? withSavedFlag(named, incoming.isSaved === true)
      : named;
  if (!bringsSummaryWhole(known, incoming, dropped)) {
    return base;
  }
  const thread = outrightSummary(incoming.thread, known.thread, accountId);
  return thread === base.thread ? base : { ...base, thread };
};

/**
 * `message` saved for later (`saved`) or not, as the person's own save or
 * the newest read says; `message` itself when it already says so.
 */
export const withSavedFlag = (message: MessageViewEncoded, saved: boolean): MessageViewEncoded => {
  if ((message.isSaved === true) === saved) {
    return message;
  }
  if (saved) {
    return { ...message, isSaved: true };
  }
  const { isSaved: _dropped, ...rest } = message;
  return rest;
};

/** Reconciles `onlyInZeke` without allocating when unchanged, omitting the key when absent. */
const withOnlyInZeke = (
  message: MessageViewEncoded,
  onlyInZeke: true | undefined,
): MessageViewEncoded => {
  if ((message.onlyInZeke === true) === (onlyInZeke === true)) {
    return message;
  }
  if (onlyInZeke === true) {
    return { ...message, onlyInZeke: true };
  }
  const { onlyInZeke: _dropped, ...rest } = message;
  return rest;
};

/** How many of a message's files say what media they are. */
const mediaCountOf = (message: MessageViewEncoded) =>
  (message.files ?? []).reduce(
    (count, file) => (file.media === null || file.media === undefined ? count : count + 1),
    0,
  );

/**
 * Whether `incoming`, of the same `change`, says more of its files' media
 * than `known`: a copy an app before media saved (0.1.13 kept the message
 * and dropped the key it did not know) is the same message with less said,
 * and a message's files never change, so the read that says more wins.
 */
const bringsMedia = (known: MessageViewEncoded, incoming: MessageViewEncoded) =>
  mediaCountOf(incoming) > mediaCountOf(known);

/** How many of a message's Slack files say why they stay in Slack. */
const slackReasonCountOf = (message: MessageViewEncoded) =>
  (message.slackFiles ?? []).filter((file) => file.reason !== undefined).length;

/**
 * Whether `incoming`, of the same `change`, says why more of its Slack
 * files stay in Slack than `known`: a copy an app before `reason` saved
 * (it kept the message and dropped the key), or one read by sequence. A
 * file's reason moves only with the message's `change`, so the read that
 * says more wins, as {@link bringsMedia} does for files.
 */
const bringsSlackReasons = (known: MessageViewEncoded, incoming: MessageViewEncoded) =>
  slackReasonCountOf(incoming) > slackReasonCountOf(known);

/** `message`, a reply, with the excerpt of `reply`; `message` itself when it has it already. */
const withExcerptOf = (
  message: MessageViewEncoded,
  reply: { readonly parentExcerpt: string; readonly parentExcerptCut: boolean },
): MessageViewEncoded =>
  message.reply === null ||
  (message.reply.parentExcerpt === reply.parentExcerpt &&
    message.reply.parentExcerptCut === reply.parentExcerptCut)
    ? message
    : {
        ...message,
        reply: {
          ...message.reply,
          parentExcerpt: reply.parentExcerpt,
          parentExcerptCut: reply.parentExcerptCut,
        },
      };

/**
 * A reply's mark with its parent's excerpt taken from `parent`, the
 * parent's newer text after an edit (`writtenExcerptOf`); `message` itself
 * when nothing changes.
 */
const withParentText = (message: MessageViewEncoded, parent: ParentText): MessageViewEncoded => {
  const { excerpt, cut } = excerptOfParent(parent);
  return withExcerptOf(message, { parentExcerpt: excerpt, parentExcerptCut: cut });
};

/**
 * `messages`, ordered by position, with the newer copies `changed` holds
 * (messages read again after a change, by id: the answer to an edit or a
 * delete, the catch-up of changes), each taken by {@link newerMessage};
 * and each reply shown in the main list whose parent is among them showing
 * the parent's newer text in its excerpt, none for a deleted parent (a
 * plain reply holds none: {@link toMessageView}). Each changed message is
 * found by its position, or by its id for a copy read with none (an
 * edit's, a delete's or a reaction's answer: one message, one walk); the
 * replies' excerpts take one walk of the list. The very same list when
 * nothing changes.
 */
export const withChangedMessages = (
  messages: ReadonlyArray<MessageViewEncoded>,
  changed: ReadonlyMap<string, MessageViewEncoded>,
  accountId: string,
  dropped: DroppedMessages,
): ReadonlyArray<MessageViewEncoded> => {
  if (changed.size === 0) {
    return messages;
  }
  let next: Array<MessageViewEncoded> | undefined;
  // The text each changed parent has now: the newer copy's, held or not
  // (empty for a deleted one).
  const texts = new Map<string, ParentText>();
  for (const incoming of changed.values()) {
    const index =
      incoming.position > 0
        ? indexOfPosition(messages, incoming.position)
        : messages.findIndex((message) => message.id === incoming.id);
    const known = messages[index];
    const held = known?.id === incoming.id ? known : undefined;
    const newer = held === undefined ? incoming : newerMessage(held, incoming, accountId, dropped);
    if (incoming.reply === null && incoming.event === null) {
      texts.set(incoming.id, parentTextOf(newer));
    }
    if (held !== undefined && newer !== held) {
      next ??= [...messages];
      next[index] = newer;
    }
  }
  if (texts.size > 0) {
    const list = next ?? messages;
    list.forEach((message, index) => {
      // Only a reply in the main list draws its excerpt.
      const text =
        message.reply === null || !message.reply.alsoInChannel
          ? undefined
          : texts.get(message.reply.parentMessageId);
      if (text === undefined) {
        return;
      }
      const updated = withParentText(message, text);
      if (updated !== message) {
        next ??= [...messages];
        next[index] = updated;
      }
    });
  }
  return next ?? messages;
};

/**
 * `messages` without those `ids` names (dropped: deleted with no reply
 * left, or a deleted reply). The very same list when it holds none.
 */
export const withoutMessages = (
  messages: ReadonlyArray<MessageViewEncoded>,
  ids: ReadonlySet<string>,
): ReadonlyArray<MessageViewEncoded> => {
  if (ids.size === 0 || !messages.some((message) => ids.has(message.id))) {
    return messages;
  }
  return messages.filter((message) => !ids.has(message.id));
};

/**
 * A thread's newest summary that some messages tell of, with where its
 * parent is: its position, when the message that told it knew it (a
 * parent's own, a reply read by position), else `undefined`, and the
 * parent is found by its id.
 */
export interface ToldSummary {
  readonly parentPosition: number | undefined;
  readonly summary: SummaryViewEncoded;
}

/** The newest summary of each thread that some messages tell of, by its parent's id. */
export type ThreadSummaries = ReadonlyMap<string, ToldSummary>;

/**
 * The newest summary of each thread `messages` tell of, for the account
 * `accountId`: a parent's own, and the one every reply carries of its
 * parent, merged ({@link mergeSummaries}). A summary whose last reply
 * `dropped` names (deleted: see the top of this file) is left out, as are
 * the dropped messages themselves (`isDroppedMessage`), which tell of no
 * thread.
 */
export const summariesIn = (
  messages: ReadonlyArray<Message>,
  accountId: string,
  dropped: DroppedMessages = new Map(),
): ThreadSummaries => {
  const summaries = new Map<string, ToldSummary>();
  const note = (parentId: string, parentPosition: number | undefined, summary: ThreadSummary) => {
    if (dropped.has(summary.lastReplySequence)) {
      return;
    }
    const view = toSummaryView(summary, accountId);
    const merged = mergeSummaries(summaries.get(parentId)?.summary ?? null, view, accountId);
    if (merged !== null) {
      summaries.set(parentId, { parentPosition, summary: merged });
    }
  };
  for (const message of messages) {
    if (isDroppedMessage(message)) {
      continue;
    }
    if (message.thread !== null) {
      note(message.id, message.position, message.thread);
    }
    if (message.reply !== null) {
      note(message.reply.parentMessageId, message.reply.parentPosition, message.reply.thread);
    }
  }
  return summaries;
};

/** `message` merged with the summary `summaries` hold for it; `message` itself when that says nothing new. */
export const withNewerSummary = (
  message: MessageViewEncoded,
  summaries: ThreadSummaries,
  accountId: string,
): MessageViewEncoded => {
  const merged = mergeSummaries(
    message.thread,
    summaries.get(message.id)?.summary ?? null,
    accountId,
  );
  return merged === message.thread ? message : { ...message, thread: merged };
};

/** The index of the message at `position` in `messages`, ordered by position; -1 when none is. */
const indexOfPosition = (messages: ReadonlyArray<MessageViewEncoded>, position: number) => {
  let low = 0;
  let high = messages.length - 1;
  while (low <= high) {
    const middle = (low + high) >> 1;
    const found = messages[middle]?.position ?? position;
    if (found === position) {
      return middle;
    }
    if (found < position) {
      low = middle + 1;
    } else {
      high = middle - 1;
    }
  }
  return -1;
};

/**
 * Whether `messages`, ordered by position, hold the parent `parentId`:
 * found by its position when known (a binary search), else by its id.
 */
export const holdsMessage = (
  messages: ReadonlyArray<MessageViewEncoded>,
  parentId: string,
  parentPosition: number | undefined,
) =>
  parentPosition === undefined
    ? messages.some((message) => message.id === parentId)
    : messages[indexOfPosition(messages, parentPosition)]?.id === parentId;

/**
 * `messages`, ordered by position, with the newer summaries of `summaries`:
 * each parent is found by its position, so the work grows with the
 * summaries, not with the list (by its id when the summary came without
 * it: a reply of the cache, which keeps its parent's sequence alone). The
 * very same list when none is newer.
 */
export const withNewerSummaries = (
  messages: ReadonlyArray<MessageViewEncoded>,
  summaries: ThreadSummaries,
  accountId: string,
): ReadonlyArray<MessageViewEncoded> => {
  let next: Array<MessageViewEncoded> | undefined;
  for (const [parentId, { parentPosition, summary }] of summaries) {
    const index =
      parentPosition === undefined
        ? messages.findIndex((message) => message.id === parentId)
        : indexOfPosition(messages, parentPosition);
    const parent = messages[index];
    if (parent?.id !== parentId) {
      continue;
    }
    const merged = mergeSummaries(parent.thread, summary, accountId);
    if (merged !== parent.thread) {
      next ??= [...messages];
      next[index] = { ...parent, thread: merged };
    }
  }
  return next ?? messages;
};

/**
 * `messages` with the person's seen position in the thread of
 * `parentMessageId` moved forward to `sequence` ({@link summarySeenTo}),
 * found by its id; the very same list when that changes nothing or the
 * parent has no summary here. A walk of the list, done only for a mark's
 * answer or a live notice, never per message.
 */
export const withThreadSeen = (
  messages: ReadonlyArray<MessageViewEncoded>,
  parentMessageId: string,
  sequence: number,
  accountId: string,
): ReadonlyArray<MessageViewEncoded> => {
  const index = messages.findIndex((message) => message.id === parentMessageId);
  const parent = messages[index];
  if (parent === undefined || parent.thread === null) {
    return messages;
  }
  const thread = summarySeenTo(parent.thread, sequence, accountId);
  if (thread === parent.thread) {
    return messages;
  }
  const next = [...messages];
  next[index] = { ...parent, thread };
  return next;
};

/**
 * `summary` as the person followed or unfollowed its thread: following as
 * said, which no merge of answers can say (it only ever turns on), and
 * for a follow the seen position moved forward to `lastSeenSequence`.
 * `summary` itself when nothing changes.
 */
export const summaryFollowed = (
  summary: SummaryViewEncoded,
  following: boolean,
  lastSeenSequence: number,
  accountId: string,
): SummaryViewEncoded => {
  const seen = following
    ? Math.max(summary.lastSeenSequence, lastSeenSequence)
    : summary.lastSeenSequence;
  if (summary.following === following && summary.lastSeenSequence === seen) {
    return summary;
  }
  const followed = { ...summary, following, lastSeenSequence: seen };
  return { ...followed, hasNew: threadHasNewReplies(followed, accountId) };
};

/**
 * `messages` with the summary of `parentMessageId`'s thread followed or
 * unfollowed ({@link summaryFollowed}); the very same array when it holds
 * no such parent with a summary, or nothing changes.
 */
export const withThreadFollowed = (
  messages: ReadonlyArray<MessageViewEncoded>,
  parentMessageId: string,
  following: boolean,
  lastSeenSequence: number,
  accountId: string,
): ReadonlyArray<MessageViewEncoded> => {
  const index = messages.findIndex((message) => message.id === parentMessageId);
  const parent = messages[index];
  if (parent === undefined || parent.thread === null) {
    return messages;
  }
  const thread = summaryFollowed(parent.thread, following, lastSeenSequence, accountId);
  if (thread === parent.thread) {
    return messages;
  }
  const next = [...messages];
  next[index] = { ...parent, thread };
  return next;
};

/**
 * `incoming`, ordered by position and about to replace `known`, with the
 * newer summary of each message `known` holds too, and the newer copy of
 * one `known` holds edited since (a larger `change`): `incoming` may have
 * been read before either. Each is looked up by its position, so the work
 * grows with `incoming`, a page, not with `known`.
 */
export const withSummariesKeptFrom = (
  incoming: ReadonlyArray<MessageViewEncoded>,
  known: ReadonlyArray<MessageViewEncoded>,
  accountId: string,
  dropped: DroppedMessages,
): ReadonlyArray<MessageViewEncoded> => {
  let next: Array<MessageViewEncoded> | undefined;
  incoming.forEach((message, index) => {
    const kept = known[indexOfPosition(known, message.position)];
    if (kept?.id !== message.id) {
      return;
    }
    // `message` is the fresher read when both have the same `change`, so its
    // read-time `onlyInZeke` flag wins over `kept`'s (`preferIncomingOnlyInZeke = false`).
    const base = newerMessage(message, kept, accountId, dropped, false);
    // The kept copy, newer, decided the summary in `newerMessage`; else
    // the page's copy is the one that may bring it whole over the kept.
    const merged =
      kept.change > message.change
        ? base.thread
        : summaryAfterCopy(kept, message, accountId, dropped);
    const result = merged === base.thread ? base : { ...base, thread: merged };
    if (result !== message) {
      next ??= [...incoming];
      next[index] = result;
    }
  });
  return next ?? incoming;
};

/**
 * Two lists ordered by position merged into one, each position once. For
 * a position in both, the newer copy is kept ({@link newerMessage}: the
 * one already loaded, unless the other was edited since); its summary is
 * brought up to date apart ({@link withNewerSummaries}). The main list
 * and a thread's replies alike: within a thread, positions are in the
 * order of sequences.
 */
export const mergeByPosition = (
  loaded: ReadonlyArray<MessageViewEncoded>,
  incoming: ReadonlyArray<MessageViewEncoded>,
  accountId: string,
  dropped: DroppedMessages,
): ReadonlyArray<MessageViewEncoded> => {
  const loadedFirst = loaded[0]?.position ?? 0;
  const loadedLast = loaded.at(-1)?.position ?? 0;
  const incomingFirst = incoming[0]?.position ?? 0;
  const incomingLast = incoming.at(-1)?.position ?? 0;
  // The common cases, without walking the whole list: a page that only
  // adds newer messages, or only older ones.
  if (incoming.length === 0) {
    return loaded;
  }
  if (incomingFirst > loadedLast) {
    return [...loaded, ...incoming];
  }
  if (incomingLast < loadedFirst) {
    return [...incoming, ...loaded];
  }
  const merged: Array<MessageViewEncoded> = [];
  let left = 0;
  let right = 0;
  for (;;) {
    const fromLoaded = loaded[left];
    const fromIncoming = incoming[right];
    if (fromLoaded === undefined) {
      return [...merged, ...incoming.slice(right)];
    }
    if (fromIncoming === undefined) {
      return [...merged, ...loaded.slice(left)];
    }
    if (fromLoaded.position === fromIncoming.position) {
      merged.push(
        fromLoaded.id === fromIncoming.id
          ? newerMessage(fromLoaded, fromIncoming, accountId, dropped)
          : fromLoaded,
      );
      left += 1;
      right += 1;
    } else if (fromLoaded.position < fromIncoming.position) {
      merged.push(fromLoaded);
      left += 1;
    } else {
      merged.push(fromIncoming);
      right += 1;
    }
  }
};
