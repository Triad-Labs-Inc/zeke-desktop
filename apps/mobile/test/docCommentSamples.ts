import type { DocComment, DocCommentList, DocCommentReply } from "../src/lib/wire.ts";

/** Comment ids as the server issues them: UUIDs. */
export const firstCommentId = "7a1d2c3e-4b5f-4a6b-8c7d-9e0f1a2b3c4d";
export const secondCommentId = "8b2e3d4f-5c6a-4b7c-9d8e-0f1a2b3c4d5e";
export const thirdCommentId = "9c3f4e5a-6d7b-4c8d-8e9f-1a2b3c4d5e6f";
export const replyId = "0d4a5f6b-7e8c-4d9e-9fa0-2b3c4d5e6f7a";

export const commentOf = (id: string, changes: Partial<DocComment> = {}): DocComment => ({
  _tag: "DocComment",
  id,
  docId: "2f6c1d5e-8a3b-4c7d-9e0f-1a2b3c4d5e6f",
  authorId: "brams",
  authorName: "Bram",
  authorImage: null,
  quote: "Kestrel Freight ships on Friday",
  body: "Is Friday still right?",
  mentionedUserIds: [],
  targetBlockId: null,
  resolvedAt: null,
  resolvedByUserId: null,
  resolvedByName: null,
  createdAt: "2026-12-12T09:00:00.000Z",
  replies: [],
  ...changes,
});

export const replyOf = (changes: Partial<DocCommentReply> = {}): DocCommentReply => ({
  _tag: "DocCommentReply",
  id: replyId,
  commentId: firstCommentId,
  authorId: "ada",
  authorName: "Ada",
  authorImage: null,
  body: "Yes, Friday.",
  mentionedUserIds: [],
  createdAt: "2026-12-12T09:05:00.000Z",
  ...changes,
});

export const listOf = (...comments: ReadonlyArray<DocComment>): DocCommentList => ({
  _tag: "DocCommentList",
  comments,
});
