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
  /**
   * What the bar's reaction tooltips add while reacting works, or `null`
   * (`ListReacting.note`: the reactions stay in Zeke).
   */
  readonly reactNote: string | null;
}

/**
 * {@link RowsBlocked} of a list, provided by `MessageRows` and read only
 * by what is not a memoised row: the bar (`RowBar`, mounted on one row at
 * a time). A context, not a row prop, so the connection dropping or
 * returning renders the bar alone, never a row
 * (`test/messageListMemo.test.tsx`). The reaction pills read nothing of
 * it: the list's `data-reacting-blocked` dims them, and a press reads the
 * list's reason when it happens (`message-reactions.tsx`).
 */
export const RowsBlockedContext = createContext<RowsBlocked>({
  edit: null,
  delete: null,
  react: null,
  reactNote: null,
});

/** The list's {@link RowsBlocked}. */
export const useRowsBlocked = (): RowsBlocked => useContext(RowsBlockedContext);
