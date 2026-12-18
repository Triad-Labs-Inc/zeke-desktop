import type { DocCommentReplyRow, DocCommentRow } from "@zeke/db";
import {
  CreateDocCommentReplyRequest,
  CreateDocCommentRequest,
  DocComment,
  type DocCommentRequestAnchor,
  DocCommentList,
  DocCommentReply,
  InvalidWorkspaceRequest,
  ResolveDocCommentRequest,
} from "@zeke/shared";
import { docCommentAnchorMaxBytes } from "@zeke/shared/docRules";
import { ByteSize, DateTime, Effect } from "effect";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import { DocRooms } from "./DocRooms.ts";
import { Docs } from "./Docs.ts";
import type { DocCommentMarkAnchor } from "./docs/docCommentAnchors.ts";
import { type DocKindFormat, docKindFormatOf } from "./docs/docKindFormats.ts";
import { answerFailures, decodeJsonBody, decodeSegment, privateResponse } from "./jsonRoutes.ts";
import { Push } from "./Push.ts";
import { Rooms } from "./Rooms.ts";
import { signedInDocAccess } from "./signedInRequests.ts";

/**
 * The routes of one doc's comments, under `/api/workspaces/<id>/docs/<docId>`
 * (the paths are in `DocComments.ts` of `@zeke/shared`):
 *
 * - `GET comments`, `POST comments`: every comment with its replies; a new
 *   comment. With an anchor, the doc's room marks the commented text
 *   itself (`DocRooms.addCommentMark`), so a commenter never sends an
 *   update of their own: the room refuses those from anyone without `edit`.
 *   The anchor is read by the doc's kind (`readCommentAnchor` of
 *   `docKindFormats.ts`): a prose range on a prose doc, a slide anchor on a
 *   deck, none on a workbook; any other is refused.
 * - `POST comments/<commentId>/replies`: a reply.
 * - `POST comments/<commentId>/resolve`: resolving, or reopening.
 *
 * They check in the order of `docRoutes.ts`: sign-in, membership, the doc
 * check, then the body. A viewer gets 403 `DocActionNotAllowed` on every
 * one: comments are for people with `comment` or `edit`. Each write tells
 * the workspace's room `DocCommentsChanged` for exactly the people with
 * `comment` or `edit` now, never a viewer. A new comment or reply also
 * tells `InboxChanged` to each person whose Inbox it reached
 * (`inboxUserIds`), never its author or a viewer, and queues their push
 * (`Push.docCommented`), which reads their roles again before it is sent.
 */

const encodeDocComment = HttpServerResponse.schemaJson(DocComment);
const encodeDocCommentList = HttpServerResponse.schemaJson(DocCommentList);
const encodeDocCommentReply = HttpServerResponse.schemaJson(DocCommentReply);

/** A body of the longest comment, quote, anchor and mentions, with room to spare. */
const commentBodyMaxSize = ByteSize.kibibytes(32);

const invalidCreateRequest = new InvalidWorkspaceRequest({
  message:
    'Send JSON like { "body": "…", "quote": "…", "anchor": { "start": "<base64>", "end": "<base64>" }, "targetBlockId": "<blockId>", "mentionedUserIds": [] }; anchor, targetBlockId and mentionedUserIds are optional and anchor cannot be combined with targetBlockId. On a deck, anchor is { "kind": "slide", "slideId": "…", "elementId": "…", "range": { "start": "<base64>", "end": "<base64>" } }, with elementId and range optional.',
});

const invalidReplyRequest = new InvalidWorkspaceRequest({
  message: 'Send JSON like { "body": "…", "mentionedUserIds": [] }; mentionedUserIds is optional.',
});

const invalidResolveRequest = new InvalidWorkspaceRequest({
  message: 'Send JSON like { "resolved": true }, or { "resolved": false } to reopen.',
});

const invalidAnchor = new InvalidWorkspaceRequest({
  message: `Each end of a comment's anchor must be base64 of 1 to ${docCommentAnchorMaxBytes} bytes.`,
});

const anchorNotMarked = new InvalidWorkspaceRequest({
  message: "Comments on this kind of document are on the document as a whole: send no anchor.",
});

const anchorOfOtherKind = new InvalidWorkspaceRequest({
  message:
    'This anchor is for another kind of document: a doc takes { "start", "end" }, a deck { "kind": "slide", "slideId", "elementId", "range" }.',
});

const blockNotTaken = new InvalidWorkspaceRequest({
  message: "Comments on this kind of document stand on no block: send no targetBlockId.",
});

const toReply = (reply: DocCommentReplyRow): DocCommentReply => ({
  _tag: "DocCommentReply",
  id: reply.id,
  commentId: reply.commentId,
  authorId: reply.authorId,
  authorName: reply.authorName,
  authorImage: reply.authorImage,
  body: reply.body,
  mentionedUserIds: [...reply.mentionedUserIds],
  createdAt: DateTime.fromDateUnsafe(reply.createdAt),
});

const toComment = (comment: DocCommentRow): DocComment => ({
  _tag: "DocComment",
  id: comment.id,
  docId: comment.docId,
  authorId: comment.authorId,
  authorName: comment.authorName,
  authorImage: comment.authorImage,
  quote: comment.quote,
  body: comment.body,
  targetBlockId: comment.targetBlockId,
  mentionedUserIds: [...comment.mentionedUserIds],
  resolvedAt: comment.resolvedAt === null ? null : DateTime.fromDateUnsafe(comment.resolvedAt),
  resolvedByUserId: comment.resolvedByUserId,
  resolvedByName: comment.resolvedByName,
  createdAt: DateTime.fromDateUnsafe(comment.createdAt),
  replies: comment.replies.map(toReply),
});

/**
 * Tells the workspace's room that the comments of doc `docId` changed:
 * only the connections of `userIds` hear `DocCommentsChanged`. Name only
 * people with `comment` or `edit` on the doc (`notifyUserIds` of a comment
 * write), never a viewer. No one named: nothing is told. In the background.
 */
const tellDocCommentsChanged = (
  workspaceId: string,
  docId: string,
  userIds: ReadonlyArray<string>,
) =>
  Effect.gen(function* () {
    if (userIds.length === 0) {
      return;
    }
    const rooms = yield* Rooms;
    yield* rooms.inBackground(
      rooms.tell(workspaceId, { kind: "DocCommentsChanged", docId, userIds }),
    );
  });

/**
 * Tells each of `userIds` (the `inboxUserIds` of a new comment or reply:
 * never a viewer, never its author) that their Inbox changed
 * (`InboxChanged`), so their badge and open Inbox read it again.
 * `Rooms.tell` runs in the background and never fails the write.
 */
const tellDocCommentInboxChanged = (workspaceId: string, userIds: ReadonlyArray<string>) =>
  Effect.gen(function* () {
    const rooms = yield* Rooms;
    yield* Effect.forEach(
      userIds,
      (userId) => rooms.tell(workspaceId, { kind: "InboxChanged", userId }),
      { discard: true },
    );
  });

/** The request's anchor as `format`'s room takes it, `null` for none, or the request's failure. */
const readAnchor = (format: DocKindFormat, anchor: DocCommentRequestAnchor | null | undefined) =>
  Effect.gen(function* () {
    if (anchor === undefined || anchor === null) {
      return null;
    }
    const read = format.readCommentAnchor(anchor);
    if (read === "invalid") return yield* invalidAnchor;
    if (read === "other-kind") return yield* anchorOfOtherKind;
    if (read === "not-anchored") return yield* anchorNotMarked;
    return read satisfies DocCommentMarkAnchor;
  });

/** `GET /api/workspaces/<id>/docs/<docId>/comments`. */
const listComments = (rawWorkspaceId: string, rawDocId: string) =>
  Effect.gen(function* () {
    const access = yield* signedInDocAccess(rawWorkspaceId, rawDocId);
    const comments = yield* (yield* Docs).listComments(access);
    return yield* encodeDocCommentList(
      { _tag: "DocCommentList", comments: comments.map(toComment) },
      privateResponse,
    );
  });

/** `POST /api/workspaces/<id>/docs/<docId>/comments`. */
const createComment = (rawWorkspaceId: string, rawDocId: string) =>
  Effect.gen(function* () {
    const access = yield* signedInDocAccess(rawWorkspaceId, rawDocId);
    const body = yield* decodeJsonBody(CreateDocCommentRequest, invalidCreateRequest, {
      maxBodySize: commentBodyMaxSize,
    });
    const format = docKindFormatOf(access.docKind);
    const anchor = yield* readAnchor(format, body.anchor);
    if (
      body.targetBlockId !== undefined &&
      body.targetBlockId !== null &&
      !format.commentsOnBlocks
    ) {
      return yield* blockNotTaken;
    }
    const created = yield* (yield* Docs).createComment(access, {
      body: body.body,
      quote: body.quote,
      ...(body.mentionedUserIds === undefined ? {} : { mentionedUserIds: body.mentionedUserIds }),
      ...(body.targetBlockId === undefined ? {} : { targetBlockId: body.targetBlockId }),
      ...(anchor === null ? {} : { anchored: true }),
    });
    if (anchor !== null) {
      // An anchor the room cannot mark leaves the comment on the doc as a whole.
      yield* (yield* DocRooms).addCommentMark({
        workspaceId: access.workspaceId,
        docId: access.docId,
        commentId: created.comment.id,
        ...anchor,
      });
    }
    yield* tellDocCommentsChanged(access.workspaceId, access.docId, created.notifyUserIds);
    yield* tellDocCommentInboxChanged(access.workspaceId, created.inboxUserIds);
    yield* (yield* Push).docCommented(access, {
      commentId: created.comment.id,
      replyId: null,
      inboxUserIds: created.inboxUserIds,
    });
    return yield* encodeDocComment(toComment(created.comment), privateResponse);
  });

/** `POST /api/workspaces/<id>/docs/<docId>/comments/<commentId>/replies`. */
const replyToComment = (rawWorkspaceId: string, rawDocId: string, rawCommentId: string) =>
  Effect.gen(function* () {
    const access = yield* signedInDocAccess(rawWorkspaceId, rawDocId);
    const body = yield* decodeJsonBody(CreateDocCommentReplyRequest, invalidReplyRequest, {
      maxBodySize: commentBodyMaxSize,
    });
    const replied = yield* (yield* Docs).replyToComment(access, rawCommentId, {
      body: body.body,
      ...(body.mentionedUserIds === undefined ? {} : { mentionedUserIds: body.mentionedUserIds }),
    });
    yield* tellDocCommentsChanged(access.workspaceId, access.docId, replied.notifyUserIds);
    yield* tellDocCommentInboxChanged(access.workspaceId, replied.inboxUserIds);
    yield* (yield* Push).docCommented(access, {
      commentId: replied.reply.commentId,
      replyId: replied.reply.id,
      inboxUserIds: replied.inboxUserIds,
    });
    return yield* encodeDocCommentReply(toReply(replied.reply), privateResponse);
  });

/** `POST /api/workspaces/<id>/docs/<docId>/comments/<commentId>/resolve`. */
const resolveComment = (rawWorkspaceId: string, rawDocId: string, rawCommentId: string) =>
  Effect.gen(function* () {
    const access = yield* signedInDocAccess(rawWorkspaceId, rawDocId);
    const body = yield* decodeJsonBody(ResolveDocCommentRequest, invalidResolveRequest);
    const changed = yield* (yield* Docs).setCommentResolved(access, rawCommentId, body.resolved);
    yield* tellDocCommentsChanged(access.workspaceId, access.docId, changed.notifyUserIds);
    return yield* encodeDocComment(toComment(changed.comment), privateResponse);
  });

/**
 * The route for `rest`, the segments after `docs/<docId>/comments`, with
 * its failures answered, or `undefined` when there is none.
 */
export const routeDocComments = (
  method: string,
  workspaceId: string,
  docId: string,
  rest: ReadonlyArray<string>,
) => {
  const [rawCommentId, action, ...more] = rest;
  if (rawCommentId === undefined) {
    if (method === "GET") return answerFailures(listComments(workspaceId, docId));
    if (method === "POST") return answerFailures(createComment(workspaceId, docId));
    return undefined;
  }
  if (more.length > 0 || method !== "POST") {
    return undefined;
  }
  const commentId = decodeSegment(rawCommentId);
  if (action === "replies") {
    return answerFailures(replyToComment(workspaceId, docId, commentId));
  }
  if (action === "resolve") {
    return answerFailures(resolveComment(workspaceId, docId, commentId));
  }
  return undefined;
};
