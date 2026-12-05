import { Schema } from "effect";

const documentId = Schema.String.check(Schema.isUUID());
const version = Schema.Int.check(Schema.isGreaterThanOrEqualTo(1));
const title = Schema.String.check(
  Schema.isMaxLength(160),
  Schema.isPattern(/\S/),
  Schema.isPattern(/^[^\r\n\0]+$/),
);
const body = Schema.String.check(Schema.isMaxLength(100000), Schema.isPattern(/^[^\0]*$/));
const summary = {
  documentId,
  version,
  title,
  author: Schema.NullOr(Schema.String),
  createdAt: Schema.String,
};
export const DocumentRequest = Schema.Union([
  Schema.Struct({ kind: Schema.Literal("List") }),
  Schema.Struct({ kind: Schema.Literal("Read"), documentId, version: Schema.NullOr(version) }),
  Schema.Struct({
    kind: Schema.Literal("Save"),
    documentId,
    base: Schema.NullOr(version),
    title,
    body,
  }),
]);
export type DocumentRequest = typeof DocumentRequest.Type;

export const DocumentAnswer = Schema.Union([
  Schema.Struct({ kind: Schema.Literal("Documents"), items: Schema.Array(Schema.Struct(summary)) }),
  Schema.Struct({ kind: Schema.Literal("Document"), ...summary, body, latest: version }),
  Schema.Struct({ kind: Schema.Literal("Conflict") }),
  Schema.Struct({ kind: Schema.Literal("Missing") }),
]);
export type DocumentAnswer = typeof DocumentAnswer.Type;
