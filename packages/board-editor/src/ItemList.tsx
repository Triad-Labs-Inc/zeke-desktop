import { useId, useState } from "react";
import type { BoardController, BoardSnapshot } from "./boardController.ts";
import { describeItem } from "./readingOrder.ts";

/** How many items before and after the current one are in the page. */
const around = 5;

/**
 * The board's items for the keyboard and screen readers, off the screen:
 * one stop for Tab, then the arrow keys go from item to item in reading
 * order, select each and bring it into view. Only the items around the
 * current one are in the page, so a board of thousands costs no more.
 */
export function ItemList({
  controller,
  snapshot,
  takesTaps,
}: {
  readonly controller: BoardController;
  readonly snapshot: BoardSnapshot;
  /** For a phone's screen reader, whose double tap clicks where a keyboard would press a key. */
  readonly takesTaps: boolean;
}) {
  const listId = useId();
  const [isFocused, setIsFocused] = useState(false);
  const [last, setLast] = useState<string | null>(null);
  const { selected } = snapshot;
  // Sorting the board for nobody would cost at each edit.
  const order = isFocused ? controller.readingOrder() : [];
  const [only] = selected;
  const current = selected.size === 1 && only !== undefined ? only : last;
  const found = current === null ? -1 : order.indexOf(current);
  const at = Math.max(0, found);
  const start = Math.max(0, at - around);
  const near = order.slice(start, at + around + 1);
  const optionId = (id: string) => `${listId}-${id}`;

  const goTo = (index: number) => {
    const id = order[Math.max(0, Math.min(order.length - 1, index))];
    if (id === undefined) return;
    setLast(id);
    controller.select([id]);
    controller.reveal(id);
  };

  return (
    <div
      className="zeke-board-list"
      role="listbox"
      aria-label={`Items on this board, ${snapshot.itemCount.toLocaleString("en")}`}
      aria-multiselectable="true"
      aria-activedescendant={
        isFocused && found !== -1 && current !== null ? optionId(current) : undefined
      }
      tabIndex={snapshot.itemCount === 0 ? -1 : 0}
      data-board-keys="own"
      // The selection drawn on the item says where the keyboard is; a frame round the board would say it twice.
      data-item-marked={selected.size === 1 ? "" : undefined}
      onFocus={() => {
        setIsFocused(true);
        // Nothing is announced for an empty selection, so the first item is taken.
        if (controller.selected.size === 0) {
          const isLastThere = last !== null && controller.model.get(last) !== undefined;
          const first = isLastThere ? last : controller.readingOrder()[0];
          if (first !== undefined) {
            setLast(first);
            controller.select([first]);
            controller.reveal(first);
          }
        }
      }}
      onBlur={() => setIsFocused(false)}
      onClick={(event) => {
        if (takesTaps) event.currentTarget.focus({ preventScroll: true });
      }}
      onKeyDown={(event) => {
        if (event.metaKey || event.ctrlKey || event.altKey) return;
        const steps: Readonly<Record<string, number>> = {
          ArrowDown: at + 1,
          ArrowRight: at + 1,
          ArrowUp: at - 1,
          ArrowLeft: at - 1,
          PageDown: at + 10,
          PageUp: at - 10,
          Home: 0,
          End: order.length - 1,
        };
        const next = steps[event.key];
        if (next !== undefined) {
          event.preventDefault();
          goTo(found === -1 ? 0 : next);
          return;
        }
        const id = order[at];
        if (id === undefined) return;
        if (event.key === "Enter") {
          event.preventDefault();
          controller.activate(id);
        } else if (event.key === " ") {
          event.preventDefault();
          controller.select(selected.has(id) ? [] : [id]);
          setLast(id);
        }
      }}
    >
      {near.map((id, index) => {
        const item = controller.model.item(id);
        return item === null ? null : (
          <div
            key={id}
            id={optionId(id)}
            role="option"
            aria-selected={selected.has(id)}
            aria-setsize={order.length}
            aria-posinset={start + index + 1}
            onClick={
              takesTaps
                ? () => {
                    if (selected.size === 1 && selected.has(id)) controller.activate(id);
                    else goTo(start + index);
                  }
                : undefined
            }
          >
            {describeItem(controller.model, item, controller.cardOf)}
          </div>
        );
      })}
    </div>
  );
}
