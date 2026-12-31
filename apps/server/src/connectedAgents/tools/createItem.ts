import { spaceNounOf } from "@zeke/shared/agentSpaceReading";
import { docKinds } from "@zeke/shared/docRules";
import { Effect } from "effect";
import { z } from "zod";
import { defineAgentTool, givenText } from "../agentTool.ts";
import { callIdField } from "./spaceEdits.ts";

const editToolOf = {
  doc: "edit_doc",
  slides: "edit_slides",
  sheets: "edit_sheets",
  whiteboard: "edit_whiteboard",
} as const;

export const createItem = defineAgentTool({
  name: "create_item",
  title: "Create in a Space",
  description:
    "Create an empty doc, deck, workbook or whiteboard in one of the person's Spaces, where everyone in the Space sees it, as the person's. Only when the person asked for it. The answer has its ID and `url`; then edit_doc, edit_slides, edit_sheets or edit_whiteboard fills it. You can't delete it: the person can.",
  needs: "edit",
  hints: { destructiveHint: false, idempotentHint: true, openWorldHint: false },
  names: { space: "required" },
  input: {
    kind: z
      .enum(docKinds)
      .describe("`doc` is text, `slides` a deck, `sheets` a workbook, `whiteboard` a board."),
    title: givenText(1_000).describe("What it is called."),
    folder: givenText(100)
      .optional()
      .describe("The ID of a folder of the Space, from list_spaces; else it is in none."),
    callId: callIdField,
  },
  run: ({ workspace, spaceWrites, space }, { kind, title, folder, callId }) =>
    spaceWrites.create(workspace, space, { callId, kind, title, folderId: folder ?? null }).pipe(
      Effect.map((item) => ({
        [spaceNounOf[kind]]: item,
        notes: [`It is empty: ${editToolOf[kind]} fills it, and needs no reading first.`],
      })),
    ),
});
