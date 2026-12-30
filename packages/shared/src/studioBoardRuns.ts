import type { WhiteboardItemType } from "./whiteboard.ts";

/**
 * What one agent run changed on a whiteboard, as the apps show it:
 * `studioBoardRunChanges.ts` in `@zeke/doc-format` keeps the record and
 * takes it back. Pure and Effect-free.
 */

export type StudioBoardItemCounts = Partial<Record<WhiteboardItemType | "item", number>>;

export interface StudioBoardRunSummary {
  readonly added: StudioBoardItemCounts;
  readonly moved: StudioBoardItemCounts;
  readonly changed: StudioBoardItemCounts;
  readonly deleted: StudioBoardItemCounts;
  readonly renamed: boolean;
}

/** The same of a Space's whiteboard, told from a prose doc's by its `kind`. */
export interface SpaceBoardRunSummary extends StudioBoardRunSummary {
  readonly kind: "whiteboard";
}

/** The most items a board outlines for one agent at once. */
export const studioBoardRunShownItems = 60;

type ItemWords = Readonly<
  Record<WhiteboardItemType | "item", readonly [one: string, many: string]>
>;

const itemWords: ItemWords = {
  frame: ["group", "groups"],
  sticky: ["sticky", "stickies"],
  text: ["text", "texts"],
  shape: ["shape", "shapes"],
  arrow: ["arrow", "arrows"],
  card: ["card", "cards"],
  picture: ["picture", "pictures"],
  pen: ["drawing", "drawings"],
  item: ["item", "items"],
};

/** On a Space's board, where everyone reads the line. */
const spaceItemWords: ItemWords = { ...itemWords, sticky: ["note", "notes"] };

type ItemKind = keyof ItemWords;
// oxlint-disable-next-line typescript/no-unsafe-type-assertion -- a constant's own keys
const itemOrder = Object.keys(itemWords) as ReadonlyArray<ItemKind>;

/** Each kind that {@link StudioBoardItemCounts} counts. */
export const studioBoardItemKinds: ReadonlyArray<keyof StudioBoardItemCounts> = itemOrder;

const listed = (parts: ReadonlyArray<string>): string =>
  parts.length < 2
    ? (parts[0] ?? "")
    : `${parts.slice(0, -1).join(", ")} and ${parts[parts.length - 1]}`;

/** The most kinds of item one part of the sentence names; more are counted together. */
const maxKindsNamed = 2;

/** How many items `counts` holds, of every kind. */
export const studioBoardItemCount = (counts: StudioBoardItemCounts): number =>
  itemOrder.reduce((sum, kind) => sum + (counts[kind] ?? 0), 0);

const itemsIn = (counts: StudioBoardItemCounts, words: ItemWords): string => {
  const said = (kind: ItemKind, count: number) =>
    `${count.toLocaleString("en")} ${words[kind][count === 1 ? 0 : 1]}`;
  const kinds = itemOrder.filter((kind) => (counts[kind] ?? 0) > 0);
  return kinds.length <= maxKindsNamed
    ? listed(kinds.map((kind) => said(kind, counts[kind] ?? 0)))
    : said("item", studioBoardItemCount(counts));
};

const runWords = (summary: StudioBoardRunSummary, words: ItemWords): string => {
  const parts = (["added", "moved", "changed", "deleted"] as const).flatMap((verb) => {
    const what = itemsIn(summary[verb], words);
    return what === "" ? [] : [`${verb} ${what}`];
  });
  return listed(summary.renamed ? [...parts, "renamed the board"] : parts);
};

/** "10 stickies", or "2 groups and 3 stickies"; empty for none. */
export const studioBoardItemWords = (counts: StudioBoardItemCounts): string =>
  itemsIn(counts, itemWords);

/** "added 3 groups and moved 10 stickies"; empty when nothing of it is left. */
export const studioBoardRunWords = (summary: StudioBoardRunSummary): string =>
  runWords(summary, itemWords);

/** The same of a Space's whiteboard, where a sticky is a note: "added 1 note". */
export const spaceBoardRunWords = (summary: StudioBoardRunSummary): string =>
  runWords(summary, spaceItemWords);
