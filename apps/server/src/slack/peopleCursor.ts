import type { SlackPeopleCursor } from "@zeke/db";
import { InvalidWorkspaceRequest, slackPeopleCursorMaxLength } from "@zeke/shared";
import { Effect, Option, Result, Schema } from "effect";
import { Base64Url } from "effect/encoding";

/**
 * The People tab's cursor: where the next page starts (the last person's
 * sort key and id), as base64url of JSON. It holds nothing the page did
 * not already show (a name in lower case and Zeke's own id), and the
 * server reads it back strictly.
 */

/**
 * The sort key holds no NUL (Postgres refuses one in text), and the id is
 * a row's UUID: anything else is refused, never read as the first page.
 */
const CursorJson = Schema.fromJsonString(
  Schema.Tuple([
    Schema.String.check(
      Schema.makeFilter((value: string) => (value.includes("\u0000") ? "No NUL." : undefined)),
    ),
    Schema.String.check(Schema.isUUID()),
  ]),
);
const decodeCursorJson = Schema.decodeUnknownOption(CursorJson);

const invalidCursor = new InvalidWorkspaceRequest({
  message: "That page of people is not valid. Load the list again.",
});

/** The text a cursor holds, or `undefined` when it is not base64url of UTF-8. */
const fromBase64Url = (text: string) => {
  const bytes = Base64Url.decode(text);
  if (Result.isFailure(bytes)) {
    return undefined;
  }
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(bytes.success);
  } catch {
    return undefined;
  }
};

/** The cursor of the page after `next`. */
export const encodePeopleCursor = (next: SlackPeopleCursor) =>
  Base64Url.encode(JSON.stringify([next.sortKey, next.id]));

/** `null` for the first page; a cursor that does not read back is a 400. */
export const decodePeopleCursor = (
  cursor: string | null,
): Effect.Effect<SlackPeopleCursor | null, InvalidWorkspaceRequest> => {
  if (cursor === null || cursor === "") {
    return Effect.succeed(null);
  }
  if (cursor.length > slackPeopleCursorMaxLength || !/^[A-Za-z0-9_-]+$/.test(cursor)) {
    return Effect.fail(invalidCursor);
  }
  const json = fromBase64Url(cursor);
  const decoded = json === undefined ? Option.none() : decodeCursorJson(json);
  return Option.isSome(decoded)
    ? Effect.succeed({ sortKey: decoded.value[0], id: decoded.value[1] })
    : Effect.fail(invalidCursor);
};
