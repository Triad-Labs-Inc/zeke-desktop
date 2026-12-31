import { pageOf, zekeWorkspacePageSize } from "@zeke/shared/agentWorkspaceReading";
import { Effect } from "effect";
import { z } from "zod";
import { defineAgentTool, givenText, refuseCall } from "../agentTool.ts";

export const listSpaceItems = defineAgentTool({
  name: "list_space_items",
  title: "List what is in Spaces",
  description:
    "List the docs, slides, sheets and whiteboards in the person's Spaces, or in one of them, the last edited first: each one's ID, title, kind, Space and folder, and its `url`, which opens it in Zeke for those who may see it. What they say is not here: read_doc, read_slides, read_sheets and read_whiteboard read one of each `kind`. The person's private documents are never listed.",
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
      const { items } = yield* reads.inSpaces(workspace, space);
      const page = pageOf(items, { limit, ...(cursor === undefined ? {} : { cursor }) });
      return page === undefined
        ? yield* refuseCall("Pass `cursor` as the answer before gave it, or start without.")
        : { items: page.shown, ...page.next };
    }),
});
