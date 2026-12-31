import { cleanThreadLabel } from "@zeke/shared/agentText";
import {
  decodeSearchCursor,
  encodeSearchCursor,
  zekeWorkspacePageSize,
} from "@zeke/shared/agentWorkspaceReading";
import { searchMaxQueryLength } from "@zeke/shared/searchQuery";
import { Effect } from "effect";
import { z } from "zod";
import { defineAgentTool, givenText, refuseCall } from "../agentTool.ts";

const maxPage = 50;

export const listMembers = defineAgentTool({
  name: "list_members",
  title: "List members",
  description:
    "List the people of a workspace by name, with their IDs, to tell who wrote something or whom to mention. `isYourPerson` marks the one you work for. Give `name` to find someone.",
  needs: "read",
  input: {
    name: givenText(searchMaxQueryLength)
      .optional()
      .describe("Only people whose name holds these words."),
    limit: z
      .int()
      .min(1)
      .max(maxPage)
      .default(zekeWorkspacePageSize.usual)
      .describe("How many to give at most."),
    cursor: givenText(2_000).optional().describe("The `next` of the answer before."),
  },
  run: ({ workspace, reads }, { name = "", limit, cursor }) =>
    Effect.gen(function* () {
      const from = cursor === undefined ? undefined : decodeSearchCursor(cursor);
      if (from === null || (from !== undefined && !reads.isCursorOf("people", from))) {
        return yield* refuseCall("Pass `cursor` as the answer before gave it, or start without.");
      }
      const { people, nextCursor } = yield* reads.people(workspace, {
        name,
        limit,
        ...(from === undefined ? {} : { cursor: from }),
      });
      return {
        members: people.map((person) => ({
          id: person.userId,
          name: cleanThreadLabel(person.name, "Someone"),
          role: person.role,
          ...(person.isSelf ? { isYourPerson: true } : {}),
        })),
        ...(nextCursor === null ? {} : { next: encodeSearchCursor(nextCursor) }),
      };
    }),
});
