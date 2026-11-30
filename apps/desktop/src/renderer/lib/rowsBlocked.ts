import { createContext, useContext } from "react";

/**
 * Why Edit, Delete and reacting are off in a list now ("You are
 * offline"), or `null` for each that is not: `ListEditing.blocked`,
 * `ListDeleting.blocked`, and `ListReacting.blocked` where the person may
 * react (`null` elsewhere).
 */
export interface RowsBlocked {
  readonly edit: string | null;
  readonly delete: string | null;
  readonly react: string | null;
}

/**
 * {@link RowsBlocked} of a list, provided by `MessageRows` and read only
 * by what is not a memoised row: the bar (`RowBar`, mounted on one row at
 * a time) and the reaction pills of the rows that show some. A context,
 * not a row prop, so the connection dropping or returning renders those
 * alone, never a row (`test/messageListMemo.test.tsx`).
 */
export const RowsBlockedContext = createContext<RowsBlocked>({
  edit: null,
  delete: null,
  react: null,
});

/** The list's {@link RowsBlocked}. */
export const useRowsBlocked = (): RowsBlocked => useContext(RowsBlockedContext);
