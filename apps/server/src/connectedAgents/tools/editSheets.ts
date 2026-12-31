import { studioSheetChartFields, studioSheetOpFields } from "@zeke/shared/studioSheetOpRules";
import { z } from "zod";
import { defineAgentTool, givenText } from "../agentTool.ts";
import { callIdField, editHints, editRules, opsField, renameField } from "./spaceEdits.ts";

const operations = studioSheetOpFields.map(({ op, fields }) => `${op} ${fields}`).join("; ");
const chart = JSON.stringify(studioSheetChartFields);

/** To delete a sheet takes the version of each of its pages, and no workbook has more. */
const maxSheetPages = 500;

export const editSheets = defineAgentTool({
  name: "edit_sheets",
  title: "Edit sheets",
  description: `Change a workbook in one of the person's Spaces: its cells, sheets, charts, named ranges, or its title. ${editRules} First read what you change with read_sheets, and all pages of a sheet before you delete it. Rows and columns can't be inserted or deleted.`,
  needs: "edit",
  hints: editHints,
  names: { doc: "sheets" },
  input: {
    sheetOps: opsField(
      `What to change, in order, such as { op: "set_cells", sheetId: "…", cells: { B2: { input: "=SUM(B3:B9)" } } }. The operations: ${operations}. The chart of upsert_sheet_chart: ${chart}. An ID you make up for a sheet or chart you add is good for the later operations of the same call; the answer has the real one. Empty to change only the title.`,
    ),
    versions: z
      .array(givenText(300))
      .max(maxSheetPages)
      .optional()
      .describe(
        "The `version` of each answer of read_sheets that showed what you write over. A cell someone changed since is refused: read it again, and keep what they wrote. Reading only the `range` you change keeps others' work elsewhere out of the way. They can be of at most 20 ranges.",
      ),
    rename: renameField,
    callId: callIdField,
  },
  run: ({ workspace, spaceWrites, doc }, input) =>
    spaceWrites.edit(workspace, doc, { ...input, ops: input.sheetOps, input }),
});
