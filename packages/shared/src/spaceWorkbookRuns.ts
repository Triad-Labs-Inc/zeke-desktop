import { listedWords } from "./listedWords.ts";

/**
 * What an agent's run changed in a Space's workbook, as the apps show it:
 * `spaceWorkbookAgents.ts` in `@zeke/doc-format` keeps the record and takes it
 * back. Pure and Effect-free.
 */

/** How much of each thing a run changed, told from other kinds' by its `kind`. */
export interface SpaceWorkbookRunSummary {
  readonly kind: "sheets";
  /** Cells it changed, cleared ones included, but not those of a sheet it added or deleted. */
  readonly cells: number;
  /** Sheets it added, renamed or gave other sizes, only moved, and deleted. */
  readonly added: number;
  readonly changed: number;
  readonly moved: number;
  readonly removed: number;
  readonly charts: number;
  readonly namedRanges: number;
  readonly renamed: boolean;
}

/** What a cell, a sheet or a chart was before a run, for those who may edit the workbook. */
export interface SpaceWorkbookBefore {
  /** What was typed in a cell, its formula with the sheets' names of then; empty for nothing. */
  readonly input?: string;
  /** What a sheet was called. */
  readonly name?: string;
}

const said = (count: number, what: string) =>
  count === 0 ? [] : [`${count.toLocaleString("en")} ${what}${count === 1 ? "" : "s"}`];
const verb = (word: string, what: ReadonlyArray<string>) =>
  what.length === 0 ? [] : [`${word} ${listedWords(what)}`];

/** "added 1 sheet and changed 2 cells"; empty for nothing. */
export const spaceWorkbookRunWords = (summary: SpaceWorkbookRunSummary): string => {
  return listedWords([
    ...verb("added", said(summary.added, "sheet")),
    ...verb("moved", said(summary.moved, "sheet")),
    ...verb("changed", [
      ...said(summary.cells, "cell"),
      ...said(summary.changed, "sheet"),
      ...said(summary.charts, "chart"),
      ...said(summary.namedRanges, "named range"),
    ]),
    ...verb("deleted", said(summary.removed, "sheet")),
    ...(summary.renamed ? ["renamed the workbook"] : []),
  ]);
};
