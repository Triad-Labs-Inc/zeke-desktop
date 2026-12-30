import { Schema } from "effect";

/**
 * A place of a workspace the main process asks the window to show: a doc whose link was clicked, or
 * the Studio thread a notification is about. The workspace is selected already. The window opens
 * the place as a press of it there does, so a doc the person may not open shows what it always does.
 */
export const OpenedPlace = Schema.Struct({
  accountId: Schema.String,
  workspaceId: Schema.String,
  place: Schema.Union([
    Schema.Struct({ kind: Schema.Literal("doc"), docId: Schema.String }),
    Schema.Struct({ kind: Schema.Literal("thread"), chatId: Schema.String }),
  ]),
});

export type OpenedPlace = typeof OpenedPlace.Type;
