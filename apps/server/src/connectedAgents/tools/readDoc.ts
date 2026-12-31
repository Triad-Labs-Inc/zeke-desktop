import { z } from "zod";
import { defineAgentTool, givenText } from "../agentTool.ts";
import { pageField, readInSpace } from "./spaceDocs.ts";

export const readDoc = defineAgentTool({
  name: "read_doc",
  title: "Read a doc",
  description:
    "Read a doc in one of the person's Spaces as it is now: its blocks as Markdown, each with its ID, in pages. An ID says which version of the block it is of, after a `~`: give it back as it is. `comments` is how many comments a block has. A picture is only named, as ![Picture: …](zeke:<id>). Only for the kind `doc`: read_slides, read_sheets and read_whiteboard read the others.",
  needs: "read",
  names: { doc: "doc" },
  input: {
    page: pageField,
    blocks: z
      .array(givenText(200))
      .min(1)
      .max(20)
      .optional()
      .describe(
        "Only the blocks with these IDs, such as one an earlier answer gave only the start of.",
      ),
  },
  run: (call, { page, blocks }) =>
    readInSpace(call, page, ({ readSpaceDocPage }, state) =>
      // Zeke shows no comments to those who can only view.
      readSpaceDocPage(state, {
        page,
        blocks,
        hidesComments: call.doc.docRole === "view",
        isVersioned: true,
      }),
    ),
});
