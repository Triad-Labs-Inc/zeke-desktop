import { listedWords } from "./listedWords.ts";

/**
 * What an agent's run changed in a Space's deck, as the apps show it:
 * `spaceDeckAgents.ts` in `@zeke/doc-format` keeps the record and takes it
 * back. Pure and Effect-free.
 */

/** How many slides a run added, changed, only moved and deleted, told from other kinds' by its `kind`. */
export interface SpaceDeckRunSummary {
  readonly kind: "slides";
  readonly added: number;
  readonly changed: number;
  readonly moved: number;
  readonly removed: number;
  readonly renamed: boolean;
}

/** The words a slide or an object on it had before a run, for those who may edit the deck. */
export interface SpaceDeckBefore {
  /** Of an object, or of a deleted slide all of them. */
  readonly text?: string;
  /** Of a slide. */
  readonly title?: string;
  readonly notes?: string;
}

const slides = (verb: string, count: number) =>
  count === 0 ? [] : [`${verb} ${count.toLocaleString("en")} ${count === 1 ? "slide" : "slides"}`];

/** "added 1 slide and changed 2 slides"; empty for nothing. */
export const spaceDeckRunWords = (summary: SpaceDeckRunSummary): string => {
  return listedWords([
    ...slides("added", summary.added),
    ...slides("moved", summary.moved),
    ...slides("changed", summary.changed),
    ...slides("deleted", summary.removed),
    ...(summary.renamed ? ["renamed the deck"] : []),
  ]);
};
