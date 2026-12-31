import { pageOf, zekeWorkspacePageSize } from "@zeke/shared/agentWorkspaceReading";
import { Effect } from "effect";
import { z } from "zod";
import { defineAgentTool, givenText, refuseCall } from "../agentTool.ts";

export const listSpaces = defineAgentTool({
  name: "list_spaces",
  title: "List Spaces",
  description:
    "List the Spaces the person is in, where the team keeps shared docs, slides, sheets and whiteboards: each one's ID, name, description, the person's role, folders and how many items it holds. The first is `personal`, which is no Space: the person's own items that are in none, whether or not they shared some of them. list_space_items gives the items.",
  needs: "read",
  input: {
    limit: z
      .int()
      .min(1)
      .max(zekeWorkspacePageSize.max)
      .default(zekeWorkspacePageSize.usual)
      .describe("How many to give at most."),
    cursor: givenText(100).optional().describe("The `next` of the answer before."),
  },
  run: ({ workspace, reads }, { limit, cursor }) =>
    Effect.gen(function* () {
      const spaces = yield* reads.spaces(workspace);
      const page = pageOf(spaces, { limit, ...(cursor === undefined ? {} : { cursor }) });
      return page === undefined
        ? yield* refuseCall("Pass `cursor` as the answer before gave it, or start without.")
        : { spaces: page.shown, ...page.next };
    }),
});
