import { listedWords } from "./listedWords.ts";

/**
 * What one agent run changed on a prose doc, and the words the window says it
 * with for a private one (`docAgentRunWords.ts` has a Space's). The record is
 * never in the doc: a private one's is in Studio's database
 * (`studioDocRunOps.ts` in the desktop app), a Space's on the server. Pure
 * and Effect-free.
 */

export const studioDocBlockNouns = [
  "paragraph",
  "heading",
  "list",
  "quote",
  "code block",
  "table",
  "picture",
  "divider",
  "block",
] as const;

export type StudioDocBlockNoun = (typeof studioDocBlockNouns)[number];

const nounOfNode: Readonly<Record<string, StudioDocBlockNoun>> = {
  paragraph: "paragraph",
  heading: "heading",
  bulletList: "list",
  orderedList: "list",
  taskList: "list",
  blockquote: "quote",
  codeBlock: "code block",
  table: "table",
  docImage: "picture",
  horizontalRule: "divider",
};

/** What to call blocks of these ProseMirror kinds together: "block" when they are not all one thing. */
export const studioDocBlockNoun = (nodeNames: Iterable<string>): StudioDocBlockNoun => {
  const nouns = new Set([...nodeNames].map((name) => nounOfNode[name] ?? "block"));
  const [noun] = nouns;
  return nouns.size === 1 && noun !== undefined ? noun : "block";
};

const nounFor = (count: number, noun: StudioDocBlockNoun): string =>
  `${noun}${count === 1 ? "" : "s"}`;

/** "1 paragraph", "3 lists". */
export const studioDocBlockWords = (count: number, noun: StudioDocBlockNoun): string =>
  `${count.toLocaleString("en")} ${nounFor(count, noun)}`;

/** "1 paragraph removed", where it was. */
export const studioDocRemovedWords = (nodeNames: ReadonlyArray<string>): string =>
  `${studioDocBlockWords(nodeNames.length, studioDocBlockNoun(nodeNames))} removed`;

/** One block of a doc that an agent's run changed. */
export interface StudioDocMark {
  /** The same as long as the run is listed. */
  readonly key: string;
  readonly kind: "added" | "changed" | "moved" | "removed";
  /** The block's id in the doc (`docElementIds.ts`); `null` for one that is gone. */
  readonly blockId: string | null;
  /** In a deck, where `blockId` is the slide: the object on it, when it is about one. */
  readonly elementId?: string;
  /** In a workbook, where `blockId` is the sheet: the cell's address, or the chart's id. */
  readonly cell?: string;
  readonly chartId?: string;
  /** The block before the run, as ProseMirror JSON; `null` for one the run added. */
  readonly before: unknown;
  /**
   * Where a block that is gone was: the ids that stood above it, nearest first,
   * and below it. Empty above means the start of the doc.
   */
  readonly above: ReadonlyArray<string>;
  readonly below: ReadonlyArray<string>;
}

export interface StudioDocRunSummary {
  readonly added: number;
  readonly changed: number;
  readonly moved: number;
  readonly removed: number;
  /** Of all of them together. */
  readonly noun: StudioDocBlockNoun;
  readonly renamed: boolean;
}

/** Why what a run did to a doc cannot be taken back block by block. */
export type StudioDocRunLimit =
  /** It brought back an earlier version of the whole doc. */
  | "restored"
  /** It changed more than is kept. */
  | "too-much";

/** "changed 2 paragraphs and removed 1"; empty when nothing of it is left. */
export const studioDocRunWords = (
  summary: StudioDocRunSummary,
  limit: StudioDocRunLimit | null = null,
): string => {
  if (limit === "too-much") return "changed much of this doc";
  const parts = limit === "restored" ? ["restored an earlier version"] : [];
  let isNamed = false;
  for (const verb of ["added", "changed", "moved", "removed"] as const) {
    const count = summary[verb];
    if (count === 0) continue;
    const what = isNamed ? count.toLocaleString("en") : studioDocBlockWords(count, summary.noun);
    parts.push(`${verb} ${what}`);
    isNamed = true;
  }
  return listedWords(summary.renamed ? [...parts, "renamed the doc"] : parts);
};

/** What Undo did with a run's changes. */
export interface StudioDocUndoSummary {
  /** How many blocks are as they were before the run. */
  readonly restored: number;
  /** How many blocks the run had added are gone again. */
  readonly removed: number;
  /** How many stay because the person edited or deleted them since. */
  readonly edited: number;
  /** How many stay because another agent changed them since. */
  readonly byOthers: number;
  /** How many stay because someone changed them since, when it is not known who. */
  readonly unknown: number;
  /** How many stay because they share a picture or such with a block that stays. */
  readonly tied: number;
  /** How many stay because they alone still have a sentence of a block that stays. */
  readonly onlyCopy: number;
  /** How many the run removed or rewrote are not put back, as what they lost is in a block that stays. */
  readonly stillThere: number;
  /** Of all of them together. */
  readonly noun: StudioDocBlockNoun;
  /** Whether the run had renamed the doc, and whether that was taken back. */
  readonly title: "restored" | "kept" | null;
}

/** "Put back 2 paragraphs and removed 1 that was added. You edited 1 since, so it stays as you left it." */
export const studioDocUndoWords = ({
  restored,
  removed,
  edited,
  byOthers,
  unknown,
  tied,
  onlyCopy,
  stillThere,
  noun,
  title,
}: StudioDocUndoSummary): string => {
  let isNamed = false;
  const count = (many: number) => {
    const words = isNamed ? many.toLocaleString("en") : studioDocBlockWords(many, noun);
    isNamed = true;
    return words;
  };
  const back = [
    ...(restored > 0 ? [count(restored)] : []),
    ...(title === "restored" ? ["the doc’s name"] : []),
  ];
  const sentences: Array<string> = [];
  if (removed === 0) {
    if (back.length > 0) sentences.push(`Put back ${listedWords(back)}.`);
  } else if (back.length === 0) {
    const added = nounFor(removed, noun);
    isNamed = true;
    sentences.push(`Removed ${removed.toLocaleString("en")} added ${added}.`);
  } else {
    const gone = `${count(removed)} that ${removed === 1 ? "was" : "were"} added`;
    sentences.push(
      `Put back ${listedWords(back)}${back.length > 1 ? "," : ""} and removed ${gone}.`,
    );
  }
  if (edited > 0) {
    sentences.push(
      `You edited ${count(edited)} since, so ${edited === 1 ? "it stays as you left it" : "they stay as you left them"}.`,
    );
  }
  if (byOthers > 0) {
    const stay = byOthers === 1 ? "it stays" : "they stay";
    sentences.push(`Another agent changed ${count(byOthers)} since, so ${stay}.`);
  }
  if (unknown > 0) {
    const stay = unknown === 1 ? "it stays" : "they stay";
    sentences.push(`${count(unknown)} changed since, so ${stay}.`);
  }
  /** "1 more", or "1 paragraph" where none was named before. */
  const others = (many: number) => (isNamed ? `${count(many)} more` : count(many));
  if (tied > 0) {
    const stay = tied === 1 ? "stays, because it belongs" : "stay, because they belong";
    sentences.push(`${others(tied)} ${stay} with one that stays.`);
  }
  if (onlyCopy > 0) {
    const stay = onlyCopy === 1 ? "stays, because it holds" : "stay, because they hold";
    sentences.push(`${others(onlyCopy)} ${stay} something that is nowhere else now.`);
  }
  if (stillThere > 0) {
    // True of one that was removed, and of one that was rewritten and stays so.
    const [are, their] = stillThere === 1 ? ["is", "its"] : ["are", "their"];
    sentences.push(
      `${others(stillThere)} ${are} not put back, because ${their} earlier words are still in the doc.`,
    );
  }
  if (title === "kept") sentences.push("The doc’s name changed since, so it stays.");
  return sentences.length === 0 ? "Nothing was left to put back." : sentences.join(" ");
};
