import type { XlsxFidelityReport } from "../../office/inspectXlsxFidelity.ts";
import type { DocxLeftOut } from "../docFiles/readDocx.ts";

/**
 * What people read about a file added to Spaces: why one was not, naming
 * it, and what one held that its document does not.
 */

/** Why a file was not added. */
export interface FileRefusal {
  readonly why: string;
  readonly isUnsupported: boolean;
  /** Whether the same file may do better another time. */
  readonly canTryAgain: boolean;
}

const refusal = (why: string, canTryAgain = false): FileRefusal => ({
  why,
  isUnsupported: false,
  canTryAgain,
});

/** The line a refusal is said in has its own Try again. */
const withoutTryAgain = (sentence: string) => sentence.replace(/ Try again[^.]*\.$/, "");

const fileKindNouns = { word: "a Word file", excel: "an Excel file", text: "a text file" } as const;
export type FileKindNoun = keyof typeof fileKindNouns;

export const fileRefusals = {
  unsupported: (name: string): FileRefusal => ({
    why: `Spaces can't open ${name} yet.`,
    isUnsupported: true,
    canTryAgain: false,
  }),
  oldOffice: (name: string, saveAs: string) =>
    refusal(`Spaces can't open ${name}. Save it as ${saveAs} first.`),
  folder: (name: string) => refusal(`${name} is a folder. Add the files in it instead.`),
  alias: (name: string) => refusal(`${name} is an alias. Add the original file instead.`),
  noFile: (name: string) =>
    refusal(`Zeke could not read ${name}. Save it on this computer first, then add it.`),
  gone: (name: string) => refusal(`${name} is not there any more.`, true),
  notAllowed: (name: string) => refusal(`Zeke is not allowed to read ${name}.`, true),
  notRead: (name: string) => refusal(`Zeke could not read ${name}.`, true),
  changed: (name: string) => refusal(`${name} changed while Zeke read it.`, true),
  empty: (name: string) => refusal(`${name} is empty.`, true),
  overSize: (name: string, megabytes: number) =>
    refusal(`${name} is over ${megabytes} MB, the most Spaces can open.`),
  tooMuch: (name: string, noun: "doc" | "sheet") =>
    refusal(`${name} holds more than one ${noun} can.`),
  notReadable: (name: string, noun: FileKindNoun) =>
    refusal(`${name} could not be opened. It may be damaged, or not ${fileKindNouns[noun]}.`),
  onlyHidden: (name: string) => refusal(`${name} has only hidden sheets.`),
  onlyInside: (name: string) =>
    refusal(`${name} only holds another file. Open it in Word and save it again first.`),
  oldDates: (name: string) =>
    refusal(`${name} counts its dates from 1904, which sheets can't do yet.`),
  tooMany: (most: number) => refusal(`Only ${most} files can be added at once.`),
  /** The server was lost before it said whether it made the document, and still can't be asked. */
  notKnown: (name: string) =>
    refusal(
      `${name} may have been added: Zeke lost the server before it answered. Zeke looks for it first when you try again.`,
      true,
    ),
  /** The same, once Zeke looked and did not find it: `sentence` is why it could not be made again. */
  notFound: (name: string, sentence: string) =>
    refusal(`${name} may have been added. ${withoutTryAgain(sentence)}`, true),
  notSaved: (name: string, sentence: string) =>
    refusal(`${name} could not be added. ${withoutTryAgain(sentence)}`, true),
} as const;

const counted = (count: number, one: string, many = `${one}s`) =>
  count === 0 ? [] : [`${count} ${count === 1 ? one : many}`];

const listed = (parts: ReadonlyArray<string>) =>
  parts.length <= 1
    ? (parts[0] ?? "")
    : `${parts.slice(0, -1).join(", ")} and ${parts[parts.length - 1]}`;

const leftOutOf = (file: string, parts: ReadonlyArray<string>) =>
  parts.length === 0
    ? []
    : [`Some things in the ${file} could not be brought in: ${listed(parts)}.`];

const sentences = (all: ReadonlyArray<string>) => (all.length === 0 ? null : all.join(" "));

export const wordLeftOut = (leftOut: Readonly<DocxLeftOut>): string | null =>
  sentences([
    ...leftOutOf("Word file", [
      ...counted(leftOut.pictures, "picture"),
      ...counted(leftOut.drawings, "chart or drawing", "charts or drawings"),
      ...counted(leftOut.textBoxes, "text box", "text boxes"),
      ...counted(leftOut.equations, "equation"),
      ...counted(leftOut.comments, "comment"),
      ...counted(leftOut.notes, "footnote"),
      ...counted(leftOut.headersAndFooters, "header or footer", "headers and footers"),
      ...counted(leftOut.symbols, "symbol"),
      ...counted(leftOut.filesInside, "file inside it", "files inside it"),
      ...(leftOut.hiddenText ? ["hidden text"] : []),
      ...(leftOut.contents ? ["its table of contents"] : []),
      ...(leftOut.macros ? ["its macros"] : []),
    ]),
    ...(leftOut.raised > 0 ? ["Some superscripts and subscripts are shown as ordinary text."] : []),
    ...(leftOut.trackedChanges > 0 ? ["Its tracked changes are shown as accepted."] : []),
  ]);

export const markdownLeftOut = (leftOut: {
  readonly pictures: number;
  readonly links: boolean;
  readonly tables: boolean;
}): string | null =>
  sentences([
    ...leftOutOf("Markdown file", [
      ...counted(leftOut.pictures, "picture"),
      ...(leftOut.links ? ["links to other files"] : []),
    ]),
    ...(leftOut.tables ? ["A table too large for a doc is shown as text."] : []),
  ]);

/** A CSV file loses nothing: only what its numbers and dates mean may not be known. */
export const csvKeptAsText = (count: number): string | null =>
  count === 0
    ? null
    : count === 1
      ? "1 number or date is kept as text: Zeke could not tell how it is written."
      : `${count} numbers and dates are kept as text: Zeke could not tell how they are written.`;

export const excelLeftOut = (
  report: XlsxFidelityReport,
  hidden: { readonly sheets: number; readonly keptResults: number },
): string | null =>
  sentences([
    ...leftOutOf("Excel file", [
      ...counted(hidden.sheets, "hidden sheet"),
      ...counted(report.pictureCount, "picture"),
      ...counted(report.shapeCount, "text box or shape", "text boxes and shapes"),
      ...counted(report.chartCount, "chart"),
      ...counted(report.commentCount + report.threadedCommentCount, "comment"),
      ...counted(report.pivotTableCount, "pivot table"),
      ...(report.conditionalFormattingCount > 0 ? ["conditional formatting"] : []),
      ...(report.dataValidationCount > 0 ? ["rules for what a cell takes"] : []),
      ...(report.mergedCellCount > 0 ? ["merged cells"] : []),
      ...counted(report.hyperlinkCount, "link"),
      ...(report.externalLinkCount > 0 ? ["values from other files"] : []),
      ...(report.outOfBoundsRowCount + report.outOfBoundsColCount > 0
        ? ["cells past the end of a sheet"]
        : []),
      ...(report.hasVbaMacros ? ["its macros"] : []),
    ]),
    ...(hidden.keptResults === 0
      ? []
      : ["Formulas that used a hidden sheet are kept as their results."]),
    ...(report.hasHiddenRowsOrColumns ? ["Its hidden rows and columns are shown."] : []),
  ]);
