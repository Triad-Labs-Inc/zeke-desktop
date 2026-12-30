import type { ChannelMessage, ThreadSummaryDetails } from "@zeke/db";
import {
  InvalidWorkspaceRequest,
  type Message,
  type SlackFile,
  type ThreadSummary,
} from "@zeke/shared/Server";
import { DateTime, Effect } from "effect";
import * as HttpServerRequest from "effect/http/HttpServerRequest";
import { toMessageFile } from "./MessageFiles.ts";

/**
 * A message as the routes answer it (`toMessage`), and how an answer is
 * asked by position: for `messageRoutes.ts` and `linkPreviewRoutes.ts`.
 */

/**
 * The names `query` holds, each once and each one of `allowed`, and its
 * `positions`, which may only say `1`: `undefined` when it breaks a rule.
 */
export const readQueryNames = (query: URLSearchParams, allowed: ReadonlyArray<string>) => {
  const names = [...query.keys()];
  if (names.some((name) => !allowed.includes(name)) || new Set(names).size !== names.length) {
    return undefined;
  }
  const positions = query.get("positions");
  if (positions !== null && positions !== "1") {
    return undefined;
  }
  return { positions: positions !== null };
};

const invalidAnswerQuery = new InvalidWorkspaceRequest({
  message: "Ask with no query, or with positions=1 alone for the message by position.",
});

/**
 * Whether an edit, a delete or a reaction asks its answer by position:
 * `positions=1` alone in its query, so an app that replaces its row with
 * the answer keeps the row's place. With no query the answer is by
 * sequence, exactly as before positions; anything else is refused, as a
 * page refuses it.
 */
export const readAnswerByPosition = Effect.gen(function* () {
  const request = yield* HttpServerRequest.HttpServerRequest;
  const names = readQueryNames(new URL(request.originalUrl).searchParams, ["positions"]);
  if (names === undefined) {
    return yield* invalidAnswerQuery;
  }
  return names.positions;
});

const toThreadSummary = (summary: ThreadSummaryDetails): ThreadSummary => ({
  replyCount: summary.replyCount,
  lastReplyAt: DateTime.fromDateUnsafe(summary.lastReplyAt),
  lastReplySequence: summary.lastReplySequence,
  recentRepliers: summary.recentRepliers,
  following: summary.following,
  lastSeenSequence: summary.lastSeenSequence,
});

/**
 * A message as the wire carries it. By sequence (`byPosition` false, the
 * answers every app reads, the desktop 0.1.6's among them) it is exactly
 * what it was before positions: no `position`, no `parentPosition`, and
 * the line of a Slack link (which no page by sequence holds, nor any
 * change) reads as the hidden row it is there, a deleted message with no
 * event. By position it carries both positions, and the link's line is
 * the `SlackLinked` event, not deleted.
 */
export const toMessage = (message: ChannelMessage, byPosition: boolean): Message => {
  const isLinkLine = message.event?.kind === "slack-linked";
  const docCard = message.event?.kind === "doc-shared" ? message.event : null;
  const deletedAt = byPosition && isLinkLine ? null : message.deletedAt;
  return {
    _tag: "Message",
    id: message.id,
    channelId: message.channelId,
    sequence: message.sequence,
    ...(byPosition ? { position: message.position } : {}),
    clientMessageId: message.clientMessageId,
    author: message.author === null ? null : { _tag: "Person", ...message.author },
    text: docCard === null ? message.text : docCardLine(docCard.title),
    createdAt: DateTime.fromDateUnsafe(message.createdAt),
    event: toEvent(message, byPosition),
    thread: message.thread === null ? null : toThreadSummary(message.thread),
    reply:
      message.reply === null
        ? null
        : {
            parentMessageId: message.reply.parentMessageId,
            parentSequence: message.reply.parentSequence,
            ...(byPosition ? { parentPosition: message.reply.parentPosition } : {}),
            parentExcerpt: message.reply.parentExcerpt,
            parentExcerptCut: message.reply.parentExcerptCut,
            alsoInChannel: message.reply.alsoInChannel,
            thread: toThreadSummary(message.reply.thread),
          },
    mentions: toMentions(message.mentions, byPosition),
    mentionsReader: message.mentionsReader,
    mentionChange: message.mentionChange,
    editedAt: message.editedAt === null ? null : DateTime.fromDateUnsafe(message.editedAt),
    change: message.change,
    deletedAt: deletedAt === null ? null : DateTime.fromDateUnsafe(deletedAt),
    reactions: message.reactions,
    files: message.files.map((file) => toMessageFile(file, byPosition)),
    ...(message.filesNotCopied > 0 ? { filesNotCopied: message.filesNotCopied } : {}),
    ...(message.slackAuthor === null ? {} : { slackAuthor: message.slackAuthor }),
    ...(message.openInSlackUrl === null ? {} : { openInSlack: message.openInSlackUrl }),
    ...(message.fromSlack ? { fromSlack: true } : {}),
    ...(message.slackFiles.length === 0
      ? {}
      : { slackFiles: message.slackFiles.map((file) => toSlackFile(file, byPosition)) }),
    ...(message.slackHistory ? { slackHistory: true } : {}),
    ...(message.copiedFromSlack ? { copiedFromSlack: true } : {}),
    // What the reader wrote about it that did not reach Slack, a tombstone's
    // failed delete included.
    ...(message.slackNotSent ? { slackNotSent: true } : {}),
    ...(message.slackNotSentReason === null
      ? {}
      : { slackNotSentReason: message.slackNotSentReason }),
    ...(message.slackPending ? { slackPending: true } : {}),
    ...(message.onlyInZeke ? { onlyInZeke: true } : {}),
    ...(message.sentByAgent === null ? {} : { sentByAgent: message.sentByAgent }),
    // Only by position: an answer by sequence stays exactly as it was.
    ...(byPosition && message.linkPreviews.length > 0
      ? { linkPreviews: message.linkPreviews }
      : {}),
    ...(byPosition && message.linkPreviewsRemoved ? { linkPreviewsRemoved: true } : {}),
    ...(byPosition && docCard !== null
      ? { docShared: { docId: docCard.docId, title: docCard.title, role: docCard.role } }
      : {}),
    // Only by position, as previews: an answer by sequence stays exactly as it was.
    ...(byPosition && message.pinned !== null
      ? {
          pinned: {
            pinnedByUserId: message.pinned.pinnedByUserId,
            pinnedByName: message.pinned.pinnedByName,
            pinnedAt: DateTime.fromDateUnsafe(message.pinned.pinnedAt),
          },
        }
      : {}),
    ...(byPosition && message.isSaved ? { isSaved: true } : {}),
  };
};

/**
 * A doc card's text on the wire: the line an app from before cards shows
 * in its place, which is all an answer by sequence carries of it.
 */
const docCardLine = (title: string) => `Shared a doc: ${title.trim() === "" ? "Untitled" : title}`;

/**
 * A Slack file on the wire: why it stays in Slack (`reason`) only by
 * position, so an answer by sequence stays exactly what it was.
 */
const toSlackFile = (
  file: ChannelMessage["slackFiles"][number],
  byPosition: boolean,
): SlackFile => {
  const { reason, ...rest } = file;
  return byPosition && reason !== undefined ? { ...rest, reason } : rest;
};

/**
 * A message's mentions on the wire. Someone only in Slack it names is a
 * person like any other by sequence, exactly the shape it always had (an
 * app from before shows them by name); only by position do they say
 * `slack`, which the window draws as a chip with the Slack mark.
 */
const toMentions = (
  mentions: ChannelMessage["mentions"],
  byPosition: boolean,
): Message["mentions"] =>
  mentions === null || byPosition
    ? mentions
    : {
        ...mentions,
        people: mentions.people.map((person) => ({ userId: person.userId, name: person.name })),
      };

/** A message's event on the wire; see {@link toMessage} for the link's line. */
const toEvent = (message: ChannelMessage, byPosition: boolean): Message["event"] => {
  const event = message.event;
  if (event === null) {
    return null;
  }
  if (event.kind === "doc-shared") {
    // `docShared` carries it: an app from before refuses an event it does not know.
    return null;
  }
  if (event.kind === "slack-linked") {
    // An app from before it refuses an event it does not know.
    return byPosition
      ? {
          _tag: "SlackLinked",
          slackChannelName: event.slackChannelName,
          ...(event.automatic ? { automatic: true as const } : {}),
        }
      : null;
  }
  return { _tag: "PeopleAdded", people: event.people, sharedHistory: event.sharedHistory };
};
