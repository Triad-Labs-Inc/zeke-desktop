import { Schema } from "effect";
import { ChannelId } from "./Channels.ts";
import { DocId } from "./Docs.ts";
import { MessageAuthor, MessageId, SlackAuthor } from "./Messages.ts";
import { whiteboardCardPartMaxLength } from "./whiteboard.ts";
import { workspacePath } from "./Workspaces.ts";

/**
 * What a whiteboard's cards show. The board itself holds only where each
 * card points (`WhiteboardCardTarget` in `whiteboard.ts`), so a client
 * asks here for the content of the cards on its screen, and gets what the
 * person signed in may see, whoever placed the card.
 */

/** `POST` {@link WhiteboardCardsRequest}; answers {@link WhiteboardCardList}. */
export const whiteboardCardsPath = (workspaceId: string) =>
  `${workspacePath(workspaceId)}/whiteboard-cards`;

/** The kinds whose cards are drawn from the document itself ({@link WhiteboardCardState}). */
export const whiteboardCardStateKinds = ["slides", "sheets"] as const;

export type WhiteboardCardStateKind = (typeof whiteboardCardStateKinds)[number];

/**
 * `GET` {@link WhiteboardCardState}, what a deck's or workbook's card is
 * drawn from: one document to an answer, since each can be a few megabytes.
 * One the person may not open, of another kind, or that is gone, is the one
 * 404 `DocNotFound`.
 */
export const whiteboardCardStatePath = (
  workspaceId: string,
  kind: WhiteboardCardStateKind,
  docId: string,
) => `${whiteboardCardsPath(workspaceId)}/${kind}/${encodeURIComponent(docId)}`;

/** The most cards one request asks for; a client asks again for the rest. */
export const whiteboardCardsMaxTargets = 50;

/**
 * An id as a board holds it. Any short text is taken: the board is
 * whatever its editors' apps wrote, and one odd id must answer a locked
 * card, not refuse every card on the screen.
 */
const TargetId = Schema.String.check(Schema.isMaxLength(whiteboardCardPartMaxLength));

/**
 * Where a card points: the fields of a `WhiteboardCardTarget` the server
 * reads. The rest (a deck card's slide, a workbook card's range or chart) is
 * the client's to draw.
 */
export const WhiteboardCardRequestTarget = Schema.Union([
  Schema.Struct({ kind: Schema.Literal("doc"), docId: TargetId }),
  Schema.Struct({ kind: Schema.Literal("slides"), docId: TargetId }),
  Schema.Struct({
    kind: Schema.Literal("sheets"),
    docId: TargetId,
    sheetId: Schema.optionalKey(TargetId),
  }),
  Schema.Struct({ kind: Schema.Literal("message"), channelId: TargetId, messageId: TargetId }),
]);

export type WhiteboardCardRequestTarget = typeof WhiteboardCardRequestTarget.Type;

export const WhiteboardCardsRequest = Schema.Struct({
  targets: Schema.Array(WhiteboardCardRequestTarget).check(
    Schema.isMinLength(1),
    Schema.isMaxLength(whiteboardCardsMaxTargets),
  ),
});

export type WhiteboardCardsRequest = typeof WhiteboardCardsRequest.Type;

/** A doc, deck or workbook the person may open. */
export const WhiteboardDocCard = Schema.TaggedStruct("WhiteboardDocCard", {
  kind: Schema.Literals(["doc", "slides", "sheets"]),
  docId: DocId,
  title: Schema.String,
  editedAt: Schema.DateTimeUtcFromString,
  /**
   * The start of its text (of the sheet asked for, when named), as search
   * has it: a few seconds behind an edit, and empty with no text. A
   * workbook's holds typed text and numbers only, never a formula's value.
   * Always `null` for a deck, whose searched text holds its speaker notes:
   * its card is drawn from {@link WhiteboardCardState}.
   */
  preview: Schema.NullOr(Schema.String),
});

export type WhiteboardDocCard = typeof WhiteboardDocCard.Type;

/** A message the person may read. */
export const WhiteboardMessageCard = Schema.TaggedStruct("WhiteboardMessageCard", {
  channelId: ChannelId,
  channelKind: Schema.Literals(["channel", "conversation"]),
  /** `null` for a conversation: the client names it by its people. */
  channelName: Schema.NullOr(Schema.String),
  messageId: MessageId,
  parentMessageId: Schema.NullOr(MessageId),
  author: Schema.NullOr(MessageAuthor),
  slackAuthor: Schema.NullOr(SlackAuthor),
  /** The start of its text, each person only in Slack it names written by name. */
  excerpt: Schema.String,
  excerptCut: Schema.Boolean,
  fileCount: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  createdAt: Schema.DateTimeUtcFromString,
  editedAt: Schema.NullOr(Schema.DateTimeUtcFromString),
});

export type WhiteboardMessageCard = typeof WhiteboardMessageCard.Type;

/**
 * A card with nothing to show this person. It names no reason and nothing
 * of the target: whether that is gone, in another workspace, past what its
 * channel keeps, or one they may not see must not be told apart.
 */
export const WhiteboardCardLocked = Schema.TaggedStruct("WhiteboardCardLocked", {});

export type WhiteboardCardLocked = typeof WhiteboardCardLocked.Type;

export const WhiteboardCard = Schema.Union([
  WhiteboardDocCard,
  WhiteboardMessageCard,
  WhiteboardCardLocked,
]);

export type WhiteboardCard = typeof WhiteboardCard.Type;

/** One card for each target asked for, in the same order. */
export const WhiteboardCardList = Schema.TaggedStruct("WhiteboardCardList", {
  cards: Schema.Array(WhiteboardCard).check(Schema.isMaxLength(whiteboardCardsMaxTargets)),
});

export type WhiteboardCardList = typeof WhiteboardCardList.Type;

/**
 * A deck or workbook as its room holds it now, without its comment anchors:
 * the client draws the slide, or works out the values and draws the range
 * or chart, since the server never calculates a formula. A deck's state
 * holds its speaker notes, as opening the deck does: a card must not draw
 * them.
 */
export const WhiteboardCardState = Schema.TaggedStruct("WhiteboardCardState", {
  kind: Schema.Literals(whiteboardCardStateKinds),
  docId: DocId,
  formatVersion: Schema.Int.check(Schema.isGreaterThanOrEqualTo(1)),
  /** A whole `Y.encodeStateAsUpdate` in base64; `null` for a document nobody has opened yet. */
  snapshot: Schema.NullOr(Schema.String),
});

export type WhiteboardCardState = typeof WhiteboardCardState.Type;
