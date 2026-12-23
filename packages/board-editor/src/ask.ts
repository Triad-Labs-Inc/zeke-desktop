import type { WhiteboardItemType } from "@zeke/shared/whiteboard";
import type { BoardModel } from "./boardModel.ts";

/** What is selected, for a host that asks for work on it. */
export interface BoardSelected {
  readonly ids: ReadonlyArray<string>;
  readonly counts: Partial<Record<WhiteboardItemType, number>>;
}

/** Asking an agent for work: the board has the buttons and the key, the host the box they open. */
export interface BoardAsk {
  readonly isOpen: boolean;
  /** Opens the box, or closes it. */
  readonly onToggle: () => void;
  /** What is selected, now and whenever it changes. */
  readonly onSelect: (selected: BoardSelected) => void;
}

export const askKey = "Q";

export const selectedOf = (model: BoardModel, selected: ReadonlySet<string>): BoardSelected => {
  const ids: Array<string> = [];
  const counts: BoardSelected["counts"] = {};
  for (const id of selected) {
    const item = model.item(id);
    if (item === null) continue;
    ids.push(id);
    counts[item.type] = (counts[item.type] ?? 0) + 1;
  }
  return { ids, counts };
};
