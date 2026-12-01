import type { SlackPeopleCursor } from "@zeke/db";
import { InvalidWorkspaceRequest, slackPeopleCursorMaxLength } from "@zeke/shared";
import { Effect, Option, Schema } from "effect";

/**
 * The People tab's cursor: where the next page starts (the last person's
 * sort key and id), as base64url of JSON. It holds nothing the page did
 * not already show (a name in lower case and Zeke's own id), and the
 * server reads it back strictly.
 */

const CursorJson = Schema.fromJsonString(Schema.Tuple([Schema.String, Schema.String]));
const decodeCursorJson = Schema.decodeUnknownOption(CursorJson);

const invalidCursor = new InvalidWorkspaceRequest({
  message: "That page of people is not valid. Load the list again.",
});

const toBase64Url = (text: string) => {
  let binary = "";
  for (const byte of new TextEncoder().encode(text)) {
    binary += String.fromCharCode(byte);
  }
  return btoa(binary).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, "");
};

const fromBase64Url = (text: string) => {
  try {
    const binary = atob(text.replaceAll("-", "+").replaceAll("_", "/"));
    const bytes = Uint8Array.from(binary, (char) => char.charCodeAt(0));
    return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    return undefined;
  }
};

/** The cursor of the page after `next`. */
export const encodePeopleCursor = (next: SlackPeopleCursor) =>
  toBase64Url(JSON.stringify([next.sortKey, next.id]));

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
