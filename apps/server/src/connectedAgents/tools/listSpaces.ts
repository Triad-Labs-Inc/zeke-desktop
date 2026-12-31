import { spaceRow } from "@zeke/shared/agentSpaceReading";
import { pageOf, zekeWorkspacePageSize } from "@zeke/shared/agentWorkspaceReading";
import { Effect } from "effect";
import { z } from "zod";
import { defineAgentTool, givenText, refuseCall } from "../agentTool.ts";

export const listSpaces = defineAgentTool({
  name: "list_spaces",
  title: "List Spaces",
  description:
    "List the Spaces the person is in, where the team keeps shared docs, slides, sheets and whiteboards: each one's ID, name, description, the person's role, folders and how many items it holds. list_space_items gives the items.",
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
      const { spaces, items } = yield* reads.inSpaces(workspace);
      const page = pageOf(spaces, { limit, ...(cursor === undefined ? {} : { cursor }) });
      if (page === undefined) {
        return yield* refuseCall("Pass `cursor` as the answer before gave it, or start without.");
      }
      const held = Map.groupBy(items, ({ spaceId }) => spaceId);
      return {
        spaces: page.shown.map((space) => {
          // Its link opens only in Zeke's own windows.
          const { markdownLink: _markdownLink, ...row } = spaceRow(
            space,
            held.get(space.id)?.length ?? 0,
          );
          return row;
        }),
        ...page.next,
      };
    }),
});
