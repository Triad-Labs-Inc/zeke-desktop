import { Schema } from "effect";
import { docPath } from "./Docs.ts";
import {
  docBlockIdPattern,
  docCommentAnchorMaxBytes,
  docCommentTargetProblem,
} from "./docRules.ts";
import { isSafeDocumentId } from "./studioDocumentContracts.ts";
import { isSafeSheetId, parseA1Ref } from "./studioSheetsTypes.ts";
import { isWhiteboardCoordinate, isWhiteboardItemId } from "./whiteboard.ts";

/**
 * The wire contracts of a doc's comments. A comment's text, author,
 * mentions and replies live in Postgres only; the doc itself holds just a
 * `comment` mark with the comment's opaque id, which the doc's room adds
 * for the commenter (`applyCommentMarkToYDoc` in `@zeke/doc-format`).
 *
 * Only people with `comment` or `edit` on the doc see its comments. A
 * viewer syncs the doc, marks included, but is refused every comment
 * route with `DocActionNotAllowed`, hears no `DocCommentsChanged`, and is
 * shown no comment text, author, count or UI.
 */

/** `GET` lists the doc's comments ({@link DocCommentList}); `POST` creates one. */
export const docCommentsPath = (workspaceId: string, docId: string) =>
  `${docPath(workspaceId, docId)}/comments`;

/** `POST` with {@link CreateDocCommentReplyRequest} replies to one comment. */
export const docCommentRepliesPath = (workspaceId: string, docId: string, commentId: string) =>
  `${docCommentsPath(workspaceId, docId)}/${encodeURIComponent(commentId)}/replies`;

/** `POST` with {@link ResolveDocCommentRequest} resolves one comment, or reopens it. */
export const docCommentResolvePath = (workspaceId: string, docId: string, commentId: string) =>
  `${docCommentsPath(workspaceId, docId)}/${encodeURIComponent(commentId)}/resolve`;

export const DocCommentId = Schema.String.check(Schema.isUUID());

export type DocCommentId = typeof DocCommentId.Type;

/** The longest base64 text of {@link docCommentAnchorMaxBytes} bytes. */
const anchorMaxBase64Length = Math.ceil(docCommentAnchorMaxBytes / 3) * 4;

const AnchorEnd = Schema.String.check(
  Schema.isMinLength(1),
  Schema.isMaxLength(anchorMaxBase64Length),
  Schema.isPattern(/^[A-Za-z0-9+/]+={0,2}$/),
);

/**
 * Where a comment's text starts and ends: each an encoded Yjs relative
 * position (`Y.encodeRelativePosition`), in base64.
 */
export const DocCommentAnchor = Schema.Struct({ start: AnchorEnd, end: AnchorEnd });

export type DocCommentAnchor = typeof DocCommentAnchor.Type;

/** A slide's or an object's id: Studio's safe document ids, so the room never stores an essay. */
const DeckCommentTargetId = Schema.String.check(
  Schema.makeFilter((id) => isSafeDocumentId(id), { title: "DeckCommentTargetId" }),
);

/**
 * Where a comment on a deck stands: a slide, optionally one of its objects
 * (`elementId`), and optionally a range of that text box's text (`range`,
 * each end an encoded Yjs relative position in the box's `paragraphs`, as
 * {@link DocCommentAnchor}'s). The deck's room keeps only this, under the
 * comment's id, never its text (`deckCommentAnchors.ts` in
 * `@zeke/doc-format`).
 */
export const DocCommentSlideAnchor = Schema.Struct({
  kind: Schema.Literal("slide"),
  slideId: DeckCommentTargetId,
  elementId: Schema.optionalKey(DeckCommentTargetId),
  range: Schema.optionalKey(DocCommentAnchor),
}).check(
  Schema.makeFilter((anchor) =>
    anchor.range !== undefined && anchor.elementId === undefined
      ? "A range of text is in an object: name its elementId."
      : undefined,
  ),
);

export type DocCommentSlideAnchor = typeof DocCommentSlideAnchor.Type;

/** A workbook sheet's id: Studio Sheets' safe sheet ids, as the workbook's readers take them. */
const CellCommentSheetId = Schema.String.check(
  Schema.makeFilter((id) => isSafeSheetId(id), { title: "CellCommentSheetId" }),
);

/** A cell's address in canonical A1 (`B3`, never `b3` or `$B$3`), within Studio Sheets' grid. */
const CellCommentAddress = Schema.String.check(
  Schema.makeFilter((address) => parseA1Ref(address)?.canonical === address, {
    title: "CellCommentAddress",
  }),
);

/**
 * Where a comment on a workbook stands: one cell of a sheet (`start`), or
 * the range from `start` to `end`, either corner first. The sheet is named
 * by its id, so renaming it keeps the comment on it. The workbook's room
 * keeps only this, under the comment's id, never its text
 * (`workbookCommentAnchors.ts` in `@zeke/doc-format`).
 */
export const DocCommentCellAnchor = Schema.Struct({
  kind: Schema.Literal("cell"),
  sheetId: CellCommentSheetId,
  start: CellCommentAddress,
  end: Schema.optionalKey(CellCommentAddress),
});

export type DocCommentCellAnchor = typeof DocCommentCellAnchor.Type;

/** An item's id, as the board's readers take it. */
const BoardCommentItemId = Schema.String.check(
  Schema.makeFilter((id) => isWhiteboardItemId(id), { title: "BoardCommentItemId" }),
);

const BoardCommentCoordinate = Schema.Number.check(
  Schema.makeFilter((value) => isWhiteboardCoordinate(value), { title: "BoardCommentCoordinate" }),
);

/**
 * Where a comment on a whiteboard stands: an item, which it follows, or a
 * spot on the board; exactly one. The board's room keeps only this, under
 * the comment's id, never its text (`whiteboardCommentAnchors.ts` in
 * `@zeke/doc-format`).
 */
export const DocCommentBoardAnchor = Schema.Struct({
  kind: Schema.Literal("board"),
  itemId: Schema.optionalKey(BoardCommentItemId),
  point: Schema.optionalKey(
    Schema.Struct({ x: BoardCommentCoordinate, y: BoardCommentCoordinate }),
  ),
}).check(
  Schema.makeFilter((anchor) =>
    (anchor.itemId === undefined) === (anchor.point === undefined)
      ? "A comment on a whiteboard names an item or a point, exactly one."
      : undefined,
  ),
);

export type DocCommentBoardAnchor = typeof DocCommentBoardAnchor.Type;

/**
 * The anchor a new comment may name, by the kind of document: a range of
 * a prose doc's text ({@link DocCommentAnchor}, which names no `kind`), a
 * place on a deck ({@link DocCommentSlideAnchor}), a cell or range of a
 * workbook ({@link DocCommentCellAnchor}), or a place on a whiteboard
 * ({@link DocCommentBoardAnchor}). Another kind's anchor is one
 * more case with its own `kind`, listed before the prose one. The server
 * refuses an anchor of another kind than the document's.
 */
export const DocCommentRequestAnchor = Schema.Union([
  DocCommentSlideAnchor,
  DocCommentCellAnchor,
  DocCommentBoardAnchor,
  DocCommentAnchor,
]);

export type DocCommentRequestAnchor = typeof DocCommentRequestAnchor.Type;

/**
 * The block a comment stands on as a whole (an image, a link preview),
 * by its permanent `blockId`: `docBlockIdPattern`'s shape.
 */
export const DocBlockId = Schema.String.check(Schema.isPattern(docBlockIdPattern));

const MentionedUserIds = Schema.Array(Schema.String);

/** One reply to a comment. */
export const DocCommentReply = Schema.TaggedStruct("DocCommentReply", {
  id: DocCommentId,
  commentId: DocCommentId,
  authorId: Schema.String,
  authorName: Schema.String,
  authorImage: Schema.NullOr(Schema.String),
  body: Schema.String,
  mentionedUserIds: MentionedUserIds,
  createdAt: Schema.DateTimeUtcFromString,
});

export type DocCommentReply = typeof DocCommentReply.Type;

/** One comment with its replies, oldest first. */
export const DocComment = Schema.TaggedStruct("DocComment", {
  id: DocCommentId,
  docId: Schema.String,
  authorId: Schema.String,
  authorName: Schema.String,
  authorImage: Schema.NullOr(Schema.String),
  /** The commented text as it read when the comment was made. */
  quote: Schema.String,
  body: Schema.String,
  mentionedUserIds: MentionedUserIds,
  /**
   * The block the comment stands on as a whole (an image), or `null` for a
   * comment on text or on the doc. Missing from a server from before
   * block comments, which an app reads as `null`.
   */
  targetBlockId: Schema.optionalKey(Schema.NullOr(Schema.String)),
  resolvedAt: Schema.NullOr(Schema.DateTimeUtcFromString),
  resolvedByUserId: Schema.NullOr(Schema.String),
  resolvedByName: Schema.NullOr(Schema.String),
  createdAt: Schema.DateTimeUtcFromString,
  replies: Schema.Array(DocCommentReply),
});

export type DocComment = typeof DocComment.Type;

/** `GET` {@link docCommentsPath}: every comment, open and resolved, oldest first. */
export const DocCommentList = Schema.TaggedStruct("DocCommentList", {
  comments: Schema.Array(DocComment),
});

export type DocCommentList = typeof DocCommentList.Type;

/**
 * `POST` to {@link docCommentsPath}. With an `anchor`, the doc's room marks
 * that text (on a deck: keeps where the comment stands); with a
 * `targetBlockId`, the comment stands on that block (an image) as a whole;
 * with neither (or when the room cannot mark the text), on the doc as a
 * whole. Never both (`docCommentTargetProblem`).
 */
export const CreateDocCommentRequest = Schema.Struct({
  body: Schema.String,
  quote: Schema.String,
  anchor: Schema.optionalKey(Schema.NullOr(DocCommentRequestAnchor)),
  targetBlockId: Schema.optionalKey(Schema.NullOr(DocBlockId)),
  mentionedUserIds: Schema.optionalKey(MentionedUserIds),
}).check(
  Schema.makeFilter((request) =>
    docCommentTargetProblem(request) === "both"
      ? "A comment marks text or stands on a block, never both."
      : undefined,
  ),
);

/** `POST` to {@link docCommentRepliesPath}. */
export const CreateDocCommentReplyRequest = Schema.Struct({
  body: Schema.String,
  mentionedUserIds: Schema.optionalKey(MentionedUserIds),
});

/** `POST` to {@link docCommentResolvePath}: `false` reopens it. */
export const ResolveDocCommentRequest = Schema.Struct({ resolved: Schema.Boolean });

/** The comment does not exist on this doc: one answer for every case. */
export class DocCommentNotFound extends Schema.TaggedError<
  DocCommentNotFound,
  { readonly brand: unique symbol }
>()("DocCommentNotFound", { message: Schema.String }) {}
