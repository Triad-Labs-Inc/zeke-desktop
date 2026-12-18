import { workbookFromYjsUpdate } from "@zeke/doc-format/workbookEditing";
import { validateStudioSheetsWorkbook } from "@zeke/shared/studioSheets";
import { type DocKind, isDocKind } from "@zeke/shared/docRules";
import {
  type StudioPrivateCopyKind,
  studioPrivateCopyKindOf,
} from "../../studioPrivateCopyKinds.ts";

/**
 * A Space document's Yjs state as the body of a new Studio document: the
 * one place that decides what of a Space document a private copy holds.
 *
 * Each kind's converter reads only the parts its Studio kind stores, with
 * that kind's Yjs reader. A workbook keeps its sheets, cell inputs and
 * formulas, formats, column widths, row heights, merges, named ranges and
 * chart bindings (`workbookFromYjsUpdate`); the Space's comments and
 * version history are not in its Yjs state and so never come along, and
 * its values are calculated afresh by Studio's engine when it is saved.
 */

export type StudioPrivateCopyBody =
  | {
      readonly ok: true;
      readonly kind: StudioPrivateCopyKind;
      readonly initialBody: Readonly<Record<string, unknown>>;
    }
  | { readonly ok: false };

type Converter = (state: Uint8Array) => Readonly<Record<string, unknown>> | null;

const converters: Partial<Record<DocKind, Converter>> = {
  sheets: (state) => {
    let workbook;
    try {
      workbook = workbookFromYjsUpdate(state);
    } catch {
      // Bytes Yjs cannot apply.
      return null;
    }
    // A workbook nobody has written, or whose last sheets were deleted at
    // once, reads with no sheet: there is nothing to copy.
    if (workbook.sheets.length === 0 || !validateStudioSheetsWorkbook(workbook).ok) {
      return null;
    }
    return { workbook };
  },
};

/** The Studio body of `state`, a document of `docKind`, or that it cannot be copied. */
export const convertForPrivateCopy = (
  docKind: string,
  state: Uint8Array,
): StudioPrivateCopyBody => {
  if (!isDocKind(docKind)) {
    return { ok: false };
  }
  const kind = studioPrivateCopyKindOf(docKind);
  const convert = converters[docKind];
  if (kind === undefined || convert === undefined) {
    return { ok: false };
  }
  const initialBody = convert(state);
  return initialBody === null ? { ok: false } : { ok: true, kind, initialBody };
};
