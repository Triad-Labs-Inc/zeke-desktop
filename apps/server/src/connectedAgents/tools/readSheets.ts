import { parseA1Range } from "@zeke/shared/studioSheets";
import { defineAgentTool, givenText } from "../agentTool.ts";
import { pageField, readInSpace } from "./spaceDocs.ts";

export const readSheets = defineAgentTool({
  name: "read_sheets",
  title: "Read sheets",
  description:
    "Read a workbook in one of the person's Spaces as it is now: its sheets, charts and named ranges, and the cells of one sheet, row by row, with how they are formatted, in pages. A cell gives what was typed in it: a formula is there as its formula, not what it comes to. A cell that is not in the answer is blank. `version` is of this very page: edit_sheets takes it.",
  needs: "read",
  names: { doc: "sheets" },
  input: {
    sheet: givenText(200)
      .optional()
      .describe("Which sheet, by ID or name: the first unless given. `sheets` lists them all."),
    range: givenText(36)
      .refine((range) => parseA1Range(range) !== null, "This is no range of cells, such as B2:D20.")
      .optional()
      .describe("Only the cells of this range, such as B2:D20."),
    page: pageField,
  },
  run: (call, { page, ...asked }) =>
    readInSpace(call, page, ({ readSpaceSheetsPage }, { update }) =>
      readSpaceSheetsPage(update, {
        ...asked,
        isVersioned: true,
        ...(page === undefined ? {} : { page }),
      }),
    ),
});
