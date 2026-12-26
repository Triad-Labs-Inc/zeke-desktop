import { deckToYjsUpdate, newSpaceSlideId } from "@zeke/doc-format/deckEditing";
import { whiteboardToYjsUpdate } from "@zeke/doc-format/whiteboardEditing";
import { workbookToYjsUpdate } from "@zeke/doc-format/workbookEditing";
import type { CreateSpaceDocRequest, DocSeed } from "@zeke/shared";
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

/** What a new whiteboard in a Space is called until someone renames it. */
export const newWhiteboardTitle = "Untitled whiteboard";

const seedOf = (update: Uint8Array) => ({ snapshot: Buffer.from(update).toString("base64") });

/**
 * The create request of a new document of `kind` in a Space, and of every
 * kind but a prose doc in Personal (`Docs.createDoc`). A prose doc starts
 * empty, as "Untitled doc". A deck and a workbook start with one
 * slide or one empty sheet, sent as their seed: an empty Yjs state reads
 * as a deck with no slides or a workbook with no sheets, which their
 * editors cannot show. A deck's first slide is Studio's Title layout (an
 * empty title and subtitle) in the default theme, as a new slide is.
 * Its ids are random, as every Space slide's and sheet's are. A whiteboard
 * starts with its look alone: a copy holding nothing reads as one still on
 * its way, so the seed is what lets an untouched board open offline.
 */
export const newSpaceDocRequest = (
  kind: CreatableDocKind,
  firstId?: string,
  options?: { readonly title?: string; readonly seed?: DocSeed },
): typeof CreateSpaceDocRequest.Type => {
  if (kind === "doc") {
    const title = options?.title?.trim() ? options.title.trim() : newDocTitle;
    return {
      title,
      kind: "doc",
      ...(options?.seed === undefined ? {} : { seed: options.seed }),
    };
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
  if (kind === "whiteboard") {
    return {
      title: newWhiteboardTitle,
      kind: "whiteboard",
      seed: seedOf(whiteboardToYjsUpdate({ look: "clean", items: [] })),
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
