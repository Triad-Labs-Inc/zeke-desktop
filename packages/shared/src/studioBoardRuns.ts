import type { WhiteboardItemType } from "./whiteboard.ts";

/**
 * What one agent run changed on a private whiteboard, as the window shows
 * it: `studioBoardRunChanges.ts` in `@zeke/doc-format` keeps the record and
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

/** The most items a board outlines for one agent at once. */
export const studioBoardRunShownItems = 60;

const itemWords: Readonly<
  Record<WhiteboardItemType | "item", readonly [one: string, many: string]>
> = {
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

type ItemKind = keyof typeof itemWords;
// oxlint-disable-next-line typescript/no-unsafe-type-assertion -- a constant's own keys
const itemOrder = Object.keys(itemWords) as ReadonlyArray<ItemKind>;

const listed = (parts: ReadonlyArray<string>): string =>
  parts.length < 2
    ? (parts[0] ?? "")
    : `${parts.slice(0, -1).join(", ")} and ${parts[parts.length - 1]}`;

/** The most kinds of item one part of the sentence names; more are counted together. */
const maxKindsNamed = 2;

const words = (kind: ItemKind, count: number) =>
  `${count.toLocaleString("en")} ${itemWords[kind][count === 1 ? 0 : 1]}`;

/** "10 stickies", or "2 groups and 3 stickies"; empty for none. */
export const studioBoardItemWords = (counts: StudioBoardItemCounts): string => {
  const kinds = itemOrder.filter((kind) => (counts[kind] ?? 0) > 0);
  if (kinds.length <= maxKindsNamed) {
    return listed(kinds.map((kind) => words(kind, counts[kind] ?? 0)));
  }
  return words(
    "item",
    kinds.reduce((sum, kind) => sum + (counts[kind] ?? 0), 0),
  );
};

/** "added 3 groups and moved 10 stickies"; empty when nothing of it is left. */
export const studioBoardRunWords = (summary: StudioBoardRunSummary): string => {
  const parts = (["added", "moved", "changed", "deleted"] as const).flatMap((verb) => {
    const what = studioBoardItemWords(summary[verb]);
    return what === "" ? [] : [`${verb} ${what}`];
  });
  return listed(summary.renamed ? [...parts, "renamed the board"] : parts);
};
