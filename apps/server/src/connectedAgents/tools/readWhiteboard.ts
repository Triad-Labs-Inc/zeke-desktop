import { studioMaxBoardItemsRead } from "@zeke/shared/studioDocumentContracts";
import { z } from "zod";
import { defineAgentTool, givenText } from "../agentTool.ts";
import { pageField, readInSpace } from "./spaceDocs.ts";

export const readWhiteboard = defineAgentTool({
  name: "read_whiteboard",
  title: "Read a whiteboard",
  description:
    "Read a whiteboard in one of the person's Spaces or in their Personal as it is now: one line for each item, with its ID, in pages. An ID says which version of the item you read, after a `~`: give it back as it is. A card only says which message, doc or file it shows; what that holds is not here.",
  needs: "read",
  names: { doc: "whiteboard" },
  input: {
    page: pageField,
    itemIds: z
      .array(givenText(200))
      .min(1)
      .max(studioMaxBoardItemsRead)
      .optional()
      .describe("Only the items with these IDs, with their whole text."),
  },
  run: (call, asked) =>
    readInSpace(call, asked.page, ({ readSpaceWhiteboardPage }, state) =>
      readSpaceWhiteboardPage(state, { ...asked, marks: false, isVersioned: true }),
    ),
});
