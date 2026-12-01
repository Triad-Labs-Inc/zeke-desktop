import { Option, Result, Schema } from "effect";
import { Base64Url } from "effect/encoding";

/**
 * The format of the Slack tabs' cursors (`peopleCursor.ts`,
 * `channelsCursor.ts`): where the next page starts, the last row's sort
 * key and Zeke's own id, as base64url of JSON. It holds nothing the page
 * did not already show, and the server reads it back strictly.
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

/** Where a page starts: after the row of this sort key and id. */
export interface PageCursor {
  readonly sortKey: string;
  readonly id: string;
}

/** The cursor of the page after `next`. */
export const encodePageCursor = (next: PageCursor) =>
  Base64Url.encode(JSON.stringify([next.sortKey, next.id]));

/**
 * The place `cursor` names, or none when it does not read back: longer
 * than `maxLength`, not base64url, or not the format above.
 */
export const decodePageCursor = (cursor: string, maxLength: number): Option.Option<PageCursor> => {
  if (cursor.length > maxLength || !/^[A-Za-z0-9_-]+$/.test(cursor)) {
    return Option.none();
  }
  const json = fromBase64Url(cursor);
  const decoded = json === undefined ? Option.none() : decodeCursorJson(json);
  return Option.map(decoded, ([sortKey, id]) => ({ sortKey, id }));
};
