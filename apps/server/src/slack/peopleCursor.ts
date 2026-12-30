import type { SlackPeopleCursor } from "@zeke/db";
import { InvalidWorkspaceRequest, slackPeopleCursorMaxLength } from "@zeke/shared/Server";
import { Effect, Option } from "effect";
import { decodePageCursor, encodePageCursor } from "./pageCursor.ts";

/**
 * The People tab's cursor: where the next page starts (the last person's
 * sort key and id), in the tabs' format (`pageCursor.ts`).
 */

const invalidCursor = new InvalidWorkspaceRequest({
  message: "That page of people is not valid. Load the list again.",
});

/** The cursor of the page after `next`. */
export const encodePeopleCursor = (next: SlackPeopleCursor) => encodePageCursor(next);

/** `null` for the first page; a cursor that does not read back is a 400. */
export const decodePeopleCursor = (
  cursor: string | null,
): Effect.Effect<SlackPeopleCursor | null, InvalidWorkspaceRequest> => {
  if (cursor === null || cursor === "") {
    return Effect.succeed(null);
  }
  const decoded = decodePageCursor(cursor, slackPeopleCursorMaxLength);
  return Option.isSome(decoded) ? Effect.succeed(decoded.value) : Effect.fail(invalidCursor);
};
