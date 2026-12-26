import type { Node as ProseMirrorNode } from "@tiptap/pm/model";
import { docToYjsUpdate, docWithoutImages, plainTextToDoc } from "@zeke/doc-format/docSeed";
import { markdownToDoc, maxMarkdownFileChars } from "@zeke/doc-format/markdown";
import { workbookToYjsUpdate } from "@zeke/doc-format/workbookEditing";
import { docMaxEncodedBytes } from "@zeke/shared/docSyncProtocol";
import { Effect, Result } from "effect";
import { isOfficeLimit, OfficeParseError } from "../../office/ooxmlZip.ts";
import { type DocxLeftOut, DocxNotRead, readDocx } from "../docFiles/readDocx.ts";
import type { WorkbookCalc } from "../docs/WorkbookCalc.ts";
import {
  csvKeptAsText,
  excelLeftOut,
  type FileRefusal,
  fileRefusals,
  markdownLeftOut,
  wordLeftOut,
} from "./addedFileWords.ts";
import {
  keepingLostResults,
  type WithoutHiddenSheets,
  withoutHiddenSheets,
} from "./hiddenSheets.ts";
import type { AddedFileFormat } from "./readAddedFile.ts";
import { readCsv } from "./readCsv.ts";

/**
 * A file's bytes as one of Zeke's own documents, all on this computer:
 * Word, Markdown and plain text become a doc, CSV and Excel a sheet. What
 * comes out is what a new document in a Space starts from (its seed), so
 * nothing of the file itself is ever sent.
 */
export interface ConvertedFile {
  readonly kind: "doc" | "sheets";
  /** The document's own title; `null` when the file has none but its name. */
  readonly title: string | null;
  /** Its whole Yjs state, without its pictures. */
  readonly update: Uint8Array;
  /** A doc with pictures, which are uploaded once it is there. */
  readonly pictured: {
    readonly doc: ProseMirrorNode;
    readonly pictures: ReadonlyMap<string, Uint8Array>;
  } | null;
  /** What was left out, in plain words, with `morePictures` that could not be uploaded. */
  readonly leftOut: (morePictures: number) => string | null;
}

export type Conversion = { readonly converted: ConvertedFile } | { readonly refusal: FileRefusal };

const refused = (refusal: FileRefusal): Conversion => ({ refusal });

/** The document, unless it is larger than one can be. */
const fitting = (name: string, converted: ConvertedFile): Conversion =>
  converted.update.byteLength > docMaxEncodedBytes
    ? refused(fileRefusals.tooMuch(name, converted.kind === "doc" ? "doc" : "sheet"))
    : { converted };

/**
 * A text file's words: UTF-8, UTF-16 when it says so, else the encoding
 * older programs write. `null` for a file that is no text.
 */
export const textOfFile = (bytes: Uint8Array): string | null => {
  const [first, second] = bytes;
  const wide =
    first === 0xff && second === 0xfe
      ? "utf-16le"
      : first === 0xfe && second === 0xff
        ? "utf-16be"
        : null;
  if (wide !== null) return new TextDecoder(wide).decode(bytes);
  if (bytes.includes(0) || Buffer.from(bytes.subarray(0, 5)).toString("latin1") === "%PDF-") {
    return null;
  }
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    return new TextDecoder("windows-1252").decode(bytes);
  }
};

const convertText = (name: string, format: "markdown" | "text", bytes: Uint8Array): Conversion => {
  const text = textOfFile(bytes);
  if (text === null) return refused(fileRefusals.notReadable(name, "text"));
  if (text.trim() === "") return refused(fileRefusals.empty(name));
  if (text.length > maxMarkdownFileChars) return refused(fileRefusals.tooMuch(name, "doc"));
  if (format === "markdown") {
    const doc = markdownToDoc(text);
    return doc === null
      ? refused(fileRefusals.tooMuch(name, "doc"))
      : fitting(name, {
          kind: "doc",
          title: doc.title,
          update: doc.update,
          pictured: null,
          leftOut: () => markdownLeftOut(doc.leftOut),
        });
  }
  try {
    const update = docToYjsUpdate(plainTextToDoc(text));
    return fitting(name, { kind: "doc", title: null, update, pictured: null, leftOut: () => null });
  } catch {
    // Yjs overflows the stack on a paragraph of some hundred thousand lines.
    return refused(fileRefusals.tooMuch(name, "doc"));
  }
};

const convertWord = async (name: string, bytes: Uint8Array): Promise<Conversion> => {
  try {
    const { title, doc, pictures, leftOut } = await readDocx(bytes);
    return fitting(name, {
      kind: "doc",
      title,
      update: docToYjsUpdate(docWithoutImages(doc)),
      pictured: pictures.size === 0 ? null : { doc, pictures },
      leftOut: (morePictures) => {
        const all: DocxLeftOut = { ...leftOut, pictures: leftOut.pictures + morePictures };
        return wordLeftOut(all);
      },
    });
  } catch (error) {
    if (error instanceof DocxNotRead && error.reason === "only-inside") {
      return refused(fileRefusals.onlyInside(name));
    }
    const isTooMuch =
      (error instanceof DocxNotRead && error.reason === "too-long") ||
      (error instanceof OfficeParseError && isOfficeLimit(error)) ||
      error instanceof RangeError;
    return refused(
      isTooMuch ? fileRefusals.tooMuch(name, "doc") : fileRefusals.notReadable(name, "word"),
    );
  }
};

const convertSheet = (
  calc: WorkbookCalc["Service"],
  name: string,
  format: "csv" | "excel",
  bytes: Uint8Array,
): Effect.Effect<Conversion> =>
  Effect.gen(function* () {
    const text = format === "csv" ? textOfFile(bytes) : null;
    if (format === "csv" && text === null) return refused(fileRefusals.notReadable(name, "text"));
    if (text?.trim() === "") return refused(fileRefusals.empty(name));
    const csv = text === null ? null : readCsv(text);
    const answer = yield* calc.importSpreadsheet(
      csv === null
        ? { name, format: "xlsx", bytes }
        : { name, format: "csv", bytes: new TextEncoder().encode(csv.text), csv },
    );
    if (!answer.ok) {
      switch (answer.reason) {
        case "too-large":
          return refused(fileRefusals.tooMuch(name, "sheet"));
        case "old-dates":
          return refused(fileRefusals.oldDates(name));
        case "unreadable":
          return refused(fileRefusals.notReadable(name, csv === null ? "excel" : "text"));
        case "engine":
          return refused(fileRefusals.notRead(name));
      }
    }
    const { workbook, fidelity, hiddenSheetIds } = answer.data;
    const hidden = new Set(hiddenSheetIds);
    if (hidden.size === workbook.sheets.length) return refused(fileRefusals.onlyHidden(name));
    let shown: WithoutHiddenSheets = { workbook, keptResults: 0 };
    if (hidden.size > 0) {
      shown = withoutHiddenSheets(workbook, hidden);
      const calculated = yield* calc.evaluate(shown.workbook).pipe(Effect.result);
      // Nothing is shared that may show what the file hides as an error, or not at all.
      if (Result.isFailure(calculated)) return refused(fileRefusals.notRead(name));
      shown = keepingLostResults(shown, workbook, calculated.success);
    }
    return yield* Effect.sync(() =>
      fitting(name, {
        kind: "sheets",
        title: null,
        update: workbookToYjsUpdate(shown.workbook),
        pictured: null,
        leftOut: () =>
          fidelity === null
            ? csvKeptAsText(csv?.keptAsText() ?? 0)
            : excelLeftOut(fidelity, { sheets: hidden.size, keptResults: shown.keptResults }),
      }),
    );
  }).pipe(
    // A workbook its own format refuses.
    Effect.catchDefect(() => Effect.succeed(refused(fileRefusals.notReadable(name, "excel")))),
  );

/** The file `name` (as people read it) as a document, or why it is none. */
export const convertAddedFile = (
  calc: WorkbookCalc["Service"],
  name: string,
  format: AddedFileFormat,
  bytes: Uint8Array,
): Effect.Effect<Conversion> => {
  if (format === "word") return Effect.promise(() => convertWord(name, bytes));
  return format === "markdown" || format === "text"
    ? Effect.sync(() => convertText(name, format, bytes))
    : convertSheet(calc, name, format, bytes);
};
