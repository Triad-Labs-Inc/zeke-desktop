import type { WhiteboardColor, WhiteboardItem } from "@zeke/shared/whiteboard";
import type { BoardModel } from "./boardModel.ts";

/** What the selection has in common, for the bar over it. */
export interface SelectionSummary {
  readonly count: number;
  /** The colours to offer: fills for stickies and shapes, lines for text, pens and arrows. */
  readonly colors: "fills" | "lines" | null;
  /** The colour they share; `null` for several. */
  readonly color: WhiteboardColor | null;
  /** The size of the selected text; `null` when none is selected, or several sizes. */
  readonly fontSize: number | null;
  readonly hasText: boolean;
}

const colorKind = (item: WhiteboardItem): SelectionSummary["colors"] => {
  switch (item.type) {
    case "sticky":
    case "shape":
    case "frame":
      return "fills";
    case "text":
    case "pen":
    case "arrow":
      return "lines";
    default:
      return null;
  }
};

/** What the items `selected` have in common; `null` when none is selected. */
export const summaryOf = (
  model: BoardModel,
  selected: ReadonlySet<string>,
): SelectionSummary | null => {
  if (selected.size === 0) return null;
  let colors: SelectionSummary["colors"] | undefined;
  const shared = new Set<WhiteboardColor>();
  const sizes = new Set<number>();
  for (const id of selected) {
    const item = model.item(id);
    if (item === null) continue;
    const kind = colorKind(item);
    colors = colors === undefined || colors === kind ? kind : null;
    if ("color" in item) shared.add(item.color);
    if (item.type === "text") sizes.add(item.fontSize);
  }
  const [color] = shared;
  const [fontSize] = sizes;
  return {
    count: selected.size,
    colors: colors ?? null,
    color: shared.size === 1 ? (color ?? null) : null,
    fontSize: sizes.size === 1 ? (fontSize ?? null) : null,
    hasText: sizes.size > 0,
  };
};
