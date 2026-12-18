import { workbookToYjsUpdate } from "@zeke/doc-format/workbookEditing";
import type { CreateSpaceDocRequest } from "@zeke/shared";
import { studioSheetsSchemaVersion } from "@zeke/shared/studioSheets";
import { randomUUID } from "node:crypto";

/** The kinds a Space's New menu makes in this build. */
export type NewSpaceDocKind = "doc" | "sheets";

/** What a new workbook in a Space is called until someone renames it (board A2). */
export const newSheetTitle = "Untitled sheet";

/**
 * The create request of a new document of `kind` in a Space. A prose doc
 * starts empty and untitled, as before kinds. A workbook starts with one
 * empty sheet, sent as its seed: an empty Yjs state reads as a workbook
 * with no sheets, which the grid cannot show. Its sheet id is random, as
 * every Space workbook's new sheet's is (`applyWorkbookPatchOpsToYDoc`).
 */
export const newSpaceDocRequest = (
  kind: NewSpaceDocKind,
  sheetId: string = randomUUID(),
): typeof CreateSpaceDocRequest.Type =>
  kind === "doc"
    ? { title: "", kind: "doc" }
    : {
        title: newSheetTitle,
        kind: "sheets",
        seed: {
          snapshot: Buffer.from(
            workbookToYjsUpdate({
              schemaVersion: studioSheetsSchemaVersion,
              sheets: [{ sheetId, name: "Sheet1", index: 0, cells: {} }],
              charts: [],
            }),
          ).toString("base64"),
        },
      };
