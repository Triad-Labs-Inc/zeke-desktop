import type { SlackChannelsCursor } from "@zeke/db";
import { InvalidWorkspaceRequest, slackChannelsCursorMaxLength } from "@zeke/shared/Server";
import { Effect, Option } from "effect";
import { decodePageCursor, encodePageCursor } from "./pageCursor.ts";

/**
 * The Channels tab's cursor: where the next page starts (the last
 * channel's name and Zeke's own id), in the tabs' format
 * (`pageCursor.ts`).
 */

const invalidCursor = new InvalidWorkspaceRequest({
  message: "That page of channels is not valid. Load the list again.",
});

/** The cursor of the page after `next`. */
export const encodeChannelsCursor = (next: SlackChannelsCursor) =>
  encodePageCursor({ sortKey: next.name, id: next.id });

/** `null` for the first page; a cursor that does not read back is a 400. */
export const decodeChannelsCursor = (
  cursor: string | null,
): Effect.Effect<SlackChannelsCursor | null, InvalidWorkspaceRequest> => {
  if (cursor === null || cursor === "") {
    return Effect.succeed(null);
  }
  const decoded = decodePageCursor(cursor, slackChannelsCursorMaxLength);
  return Option.isSome(decoded)
    ? Effect.succeed({ name: decoded.value.sortKey, id: decoded.value.id })
    : Effect.fail(invalidCursor);
};
