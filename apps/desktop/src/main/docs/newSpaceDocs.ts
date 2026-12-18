import { deckToYjsUpdate } from "@zeke/doc-format/deckEditing";
import { workbookToYjsUpdate } from "@zeke/doc-format/workbookEditing";
import type { CreateSpaceDocRequest } from "@zeke/shared";
import {
  defaultStudioSlideTheme,
  studioSlideHeight,
  studioSlidesSchemaVersion,
  studioSlideWidth,
} from "@zeke/shared/studioSlides";
import { newStudioSlideFromLayout } from "@zeke/shared/studioSlidesLayouts";
import { studioSheetsSchemaVersion } from "@zeke/shared/studioSheets";
import { randomUUID } from "node:crypto";
import type { CreatableDocKind } from "../../desktopDocKinds.ts";

/** What a new prose doc in a Space is called until someone renames it (board A2). */
export const newDocTitle = "Untitled doc";

/** What a new deck in a Space is called until someone renames it (board A2). */
export const newDeckTitle = "Untitled deck";

/** What a new workbook in a Space is called until someone renames it (board A2). */
export const newSheetTitle = "Untitled sheet";

/** A Space deck's slide id: random, so two people adding a slide at once never pick the same. */
export const newSpaceSlideId = (): string => `slide-${randomUUID()}`;

const seedOf = (update: Uint8Array) => ({ snapshot: Buffer.from(update).toString("base64") });

/**
 * The create request of a new document of `kind` in a Space. A prose doc
 * starts empty, as "Untitled doc". A deck and a workbook start with one
 * slide or one empty sheet, sent as their seed: an empty Yjs state reads
 * as a deck with no slides or a workbook with no sheets, which their
 * editors cannot show. A deck's first slide is Studio's Title layout (an
 * empty title and subtitle) in the default theme, as a new slide is.
 * Its ids are random, as every Space slide's and sheet's are.
 */
export const newSpaceDocRequest = (
  kind: CreatableDocKind,
  firstId?: string,
): typeof CreateSpaceDocRequest.Type => {
  if (kind === "doc") {
    return { title: newDocTitle, kind: "doc" };
  }
  if (kind === "slides") {
    return {
      title: newDeckTitle,
      kind: "slides",
      seed: seedOf(
        deckToYjsUpdate({
          schemaVersion: studioSlidesSchemaVersion,
          width: studioSlideWidth,
          height: studioSlideHeight,
          theme: { ...defaultStudioSlideTheme },
          slides: [
            newStudioSlideFromLayout(
              "title",
              firstId ?? newSpaceSlideId(),
              defaultStudioSlideTheme,
            ),
          ],
        }),
      ),
    };
  }
  return {
    title: newSheetTitle,
    kind: "sheets",
    seed: seedOf(
      workbookToYjsUpdate({
        schemaVersion: studioSheetsSchemaVersion,
        sheets: [{ sheetId: firstId ?? randomUUID(), name: "Sheet1", index: 0, cells: {} }],
        charts: [],
      }),
    ),
  };
};
