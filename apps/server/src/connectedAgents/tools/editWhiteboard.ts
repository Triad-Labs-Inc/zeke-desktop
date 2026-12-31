import { studioBoardOpFields } from "@zeke/shared/studioBoardOpRules";
import { defineAgentTool } from "../agentTool.ts";
import {
  alsoReadField,
  callIdField,
  editHints,
  editRules,
  giveIdsBack,
  opsField,
  renameField,
} from "./spaceEdits.ts";

const operations = JSON.stringify(studioBoardOpFields);

export const editWhiteboard = defineAgentTool({
  name: "edit_whiteboard",
  title: "Edit a whiteboard",
  description: `Change a whiteboard in one of the person's Spaces: add, move, reword or delete items, or give it a new title. ${editRules} First read what you change with read_whiteboard, and for each item ${giveIdsBack} Leave people's words and items as they are unless the person asks otherwise.`,
  needs: "edit",
  hints: editHints,
  names: { doc: "whiteboard" },
  input: {
    boardOps: opsField(
      `What to change, in order, such as { op: "add_sticky", id: "a", text: "App review takes a week" }. The operations and what each takes: ${operations}. An \`id\` you make up is good for the later operations of the same call; the answer has the real one. Empty to change only the title.`,
    ),
    alsoRead: alsoReadField(
      "of items that move without being named, such as those `tidy` pushes apart.",
    ),
    rename: renameField,
    callId: callIdField,
  },
  run: ({ workspace, spaceWrites, doc }, input) =>
    spaceWrites.edit(workspace, doc, { ...input, ops: input.boardOps, input }),
});
