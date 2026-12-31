import { docMarkdownGuide, docOpsGuide } from "@zeke/shared/agentSpaceEditing";
import { defineAgentTool } from "../agentTool.ts";
import {
  alsoReadField,
  callIdField,
  docOpsField,
  editHints,
  editRules,
  giveIdsBack,
  renameField,
} from "./spaceEdits.ts";

export const editDoc = defineAgentTool({
  name: "edit_doc",
  title: "Edit a doc",
  description: `Change a doc in one of the person's Spaces: write, replace or delete blocks, or give it a new title. ${editRules} First read what you change with read_doc, and ${giveIdsBack}`,
  needs: "edit",
  hints: editHints,
  names: { doc: "doc" },
  input: {
    ops: docOpsField(
      `What to change, in order. ${docOpsGuide} ${docMarkdownGuide} Empty to change only the title.`,
    ),
    alsoRead: alsoReadField("of blocks this change needs beside those it names. Seldom needed."),
    rename: renameField,
    callId: callIdField,
  },
  run: ({ workspace, spaceWrites, doc }, input) =>
    spaceWrites.edit(workspace, doc, { ...input, input }),
});
