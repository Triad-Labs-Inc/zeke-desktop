import { type KeyboardEvent, useState } from "react";

/**
 * The active row of a search field's list (`role="combobox"` over a
 * `listbox`), as Share (`doc-share-menu.tsx`) and Create a Space
 * (`create-space-dialog.tsx`) pick from one: the first row until the
 * person moves; the arrow keys move round the rows, Enter picks the
 * active one while the list is open, and Escape clears the words before
 * it closes anything. `keyOf` names a row; only `pickable` rows can be
 * active.
 */
export function useComboboxActive<A>(pickable: ReadonlyArray<A>, keyOf: (row: A) => string) {
  const [activeKey, setActiveKey] = useState<string | null>(null);
  const active = pickable.find((row) => keyOf(row) === activeKey) ?? pickable[0] ?? null;
  const move = (step: number) => {
    if (pickable.length === 0) {
      return;
    }
    const index = active === null ? -1 : pickable.indexOf(active);
    const next = pickable[(index + step + pickable.length) % pickable.length];
    setActiveKey(next === undefined ? null : keyOf(next));
  };
  /** Handles the field's key, and answers whether it did. */
  const onKey = (
    event: KeyboardEvent<HTMLInputElement>,
    field: {
      readonly open: boolean;
      readonly query: string;
      readonly onPick: (row: A) => void;
      readonly onQuery: (query: string) => void;
    },
  ): boolean => {
    if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      event.preventDefault();
      move(event.key === "ArrowDown" ? 1 : -1);
      return true;
    }
    if (event.key === "Enter" && field.open && active !== null) {
      // Picks the row; a form around the field is sent only once the list is closed.
      event.preventDefault();
      field.onPick(active);
      return true;
    }
    if (event.key === "Escape" && field.query !== "") {
      event.preventDefault();
      event.stopPropagation();
      field.onQuery("");
      return true;
    }
    return false;
  };
  return { active, setActiveKey, onKey };
}
