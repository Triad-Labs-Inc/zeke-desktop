import type { SlackChannelsCursor } from "@zeke/db";
import { InvalidWorkspaceRequest } from "@zeke/shared";
import { Effect } from "effect";
import { decodePeopleCursor, encodePeopleCursor } from "./peopleCursor.ts";

/**
 * The Channels tab's cursor: where the next page starts (the last
 * channel's name and Zeke's own id), in the People tab's format
 * (`peopleCursor.ts`): it holds nothing the page did not already show,
 * and the server reads it back strictly.
 */

const invalidCursor = new InvalidWorkspaceRequest({
  message: "That page of channels is not valid. Load the list again.",
});

/** The cursor of the page after `next`. */
export const encodeChannelsCursor = (next: SlackChannelsCursor) =>
  encodePeopleCursor({ sortKey: next.name, id: next.id });

/** `null` for the first page; a cursor that does not read back is a 400. */
export const decodeChannelsCursor = (
  cursor: string | null,
): Effect.Effect<SlackChannelsCursor | null, InvalidWorkspaceRequest> =>
  decodePeopleCursor(cursor).pipe(
    Effect.map((decoded) => (decoded === null ? null : { name: decoded.sortKey, id: decoded.id })),
    Effect.mapError(() => invalidCursor),
  );
