import type { WhiteboardCard, WhiteboardItem } from "@zeke/shared/whiteboard";
import type { BoardModel } from "./boardModel.ts";
import { type BoardCard, cardLabel } from "./cards.ts";
import type { Bounds } from "./geometry.ts";
import { shapeNames, toolNames } from "./tools.ts";

/** Something with a place on the board. */
export interface Readable {
  readonly id: string;
  readonly bounds: Bounds;
  readonly rank: number;
  /** Nothing for a spot on the board itself. */
  readonly item?: Pick<WhiteboardItem, "type">;
}

/**
 * The board's items as they are read: row by row from the top, each row
 * from the left. Items whose tops are within half the height of a row's
 * first item are in that row.
 */
export const inReadingOrder = (entries: ReadonlyArray<Readable>): ReadonlyArray<string> => {
  const byTop = entries.toSorted(
    (a, b) => a.bounds.top - b.bounds.top || a.bounds.left - b.bounds.left || a.rank - b.rank,
  );
  const rows: Array<Array<Readable>> = [];
  let rowEnds = Number.NEGATIVE_INFINITY;
  for (const entry of byTop) {
    const row = rows.at(-1);
    if (row !== undefined && entry.bounds.top < rowEnds) {
      row.push(entry);
      continue;
    }
    rows.push([entry]);
    // A tall frame would otherwise take the whole board for its row.
    const height = entry.item?.type === "frame" ? 0 : entry.bounds.bottom - entry.bounds.top;
    rowEnds = entry.bounds.top + Math.min(height, 400) / 2;
  }
  return rows.flatMap((row) =>
    row.toSorted((a, b) => a.bounds.left - b.bounds.left || a.rank - b.rank).map(({ id }) => id),
  );
};

const longestSpoken = 160;

const words = (text: string) => {
  const line = text.replaceAll(/\s+/g, " ").trim();
  return line.length > longestSpoken ? `${line.slice(0, longestSpoken).trimEnd()}…` : line;
};

const named = (name: string, text: string) => {
  const said = words(text);
  return said === "" ? `${name}, empty` : `${name}, ${said}`;
};

/** What a screen reader says for an item: its type and its text. */
export const describeItem = (
  model: BoardModel,
  item: WhiteboardItem,
  cardOf: (card: WhiteboardCard) => BoardCard,
): string => {
  switch (item.type) {
    case "sticky":
    case "text":
    case "frame":
      return named(toolNames[item.type], item.text);
    case "shape":
      return named(shapeNames[item.shape], item.text);
    case "arrow": {
      const end = (itemId: string | null) => {
        const target = itemId === null ? null : model.item(itemId);
        return target === null || target.type === "arrow"
          ? null
          : describeItem(model, target, cardOf);
      };
      const [from, to] = [end(item.from.itemId), end(item.to.itemId)];
      return `Arrow${from === null ? "" : ` from ${from}`}${to === null ? "" : ` to ${to}`}`;
    }
    case "pen":
      return "Drawing";
    case "picture":
      return "Picture";
    default:
      return cardLabel(cardOf(item));
  }
};

/** What is said when the selection changes. */
export const describeSelection = (
  model: BoardModel,
  selected: ReadonlySet<string>,
  cardOf: (card: WhiteboardCard) => BoardCard,
): string => {
  if (selected.size === 0) return "Nothing selected";
  if (selected.size > 1) return `${selected.size.toLocaleString("en")} items selected`;
  const [id] = selected;
  const item = id === undefined ? null : model.item(id);
  return item === null ? "Nothing selected" : `${describeItem(model, item, cardOf)}, selected`;
};
