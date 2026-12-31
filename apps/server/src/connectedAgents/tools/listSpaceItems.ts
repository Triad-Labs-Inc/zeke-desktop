import { zekeWorkspacePageSize } from "@zeke/shared/agentWorkspaceReading";
import { Effect } from "effect";
import { z } from "zod";
import { defineAgentTool, givenText, refuseCall } from "../agentTool.ts";

/** The place a cursor names: the time of an edit, and which doc. It opens nothing by itself. */
const placeIn = (cursor: string) => {
  const [, editedAt, id] =
    /^(\d{1,13})_([\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12})$/.exec(cursor) ?? [];
  return editedAt === undefined || id === undefined
    ? null
    : { editedAt: new Date(Number(editedAt)), id };
};

export const listSpaceItems = defineAgentTool({
  name: "list_space_items",
  title: "List what is in Spaces and Personal",
  description:
    "List the docs, slides, sheets and whiteboards in the person's Spaces and in their Personal, or in one of these, the last edited first: each one's ID, title, kind, Space and folder, and its `url`, which opens it in Zeke for those who may see it. What they say is not here: read_doc, read_slides, read_sheets and read_whiteboard read one of each `kind`. `spaceId` is `personal` for one in Personal. What others shared with the person outside of Spaces is never listed.",
  needs: "read",
  names: { space: "optional" },
  input: {
    limit: z
      .int()
      .min(1)
      .max(zekeWorkspacePageSize.max)
      .default(zekeWorkspacePageSize.usual)
      .describe("How many to give at most."),
    cursor: givenText(100).optional().describe("The `next` of the answer before."),
  },
  run: ({ workspace, reads, space }, { limit, cursor }) =>
    Effect.gen(function* () {
      const after = cursor === undefined ? undefined : placeIn(cursor);
      if (after === null) {
        return yield* refuseCall("Pass `cursor` as the answer before gave it, or start without.");
      }
      const { items, last } = yield* reads.spaceItems(workspace, {
        place: space,
        limit,
        after,
      });
      return {
        items,
        ...(last === undefined ? {} : { next: `${last.editedAt.getTime()}_${last.id}` }),
      };
    }),
});
