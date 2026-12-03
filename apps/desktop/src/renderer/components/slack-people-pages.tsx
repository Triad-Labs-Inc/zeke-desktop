import { type RefObject, useLayoutEffect, useRef } from "react";
import { Button } from "./ui/button.tsx";

/**
 * What Settings › Slack's Members and Apps tabs share: Show more, and the
 * focus moving to the first new row once its page is in.
 */

/**
 * What a tab says when the server refused the people for the person's
 * role (`refused`): the window owns the words, the view carries the fact.
 */
export const notAllowedToSeePeople =
  "Only owners, admins and members can see the people from Slack.";

/**
 * The focus after Show more: the first row past the `rowCount` shown when
 * it was pressed (`from`), once its page is in; nothing when the page
 * failed or added no one (the focus stays on Show more). Rows are the
 * table's `tbody tr[data-person]`.
 */
export const useFocusAfterMore = (
  tableRef: RefObject<HTMLTableElement | null>,
  rowCount: number,
  loadingMore: boolean,
) => {
  const focusFrom = useRef<number | null>(null);
  useLayoutEffect(() => {
    const from = focusFrom.current;
    if (from === null) {
      return;
    }
    if (rowCount > from) {
      focusFrom.current = null;
      tableRef.current?.querySelectorAll<HTMLElement>("tbody tr[data-person]")[from]?.focus();
    } else if (!loadingMore) {
      focusFrom.current = null;
    }
  }, [tableRef, rowCount, loadingMore]);
  return (from: number) => {
    focusFrom.current = from;
  };
};

/** Show more, with what is loading said beside it while the next page loads. */
export function ShowMore({
  loadingMore,
  loadingWords,
  onMore,
}: {
  loadingMore: boolean;
  /** "Loading more members…" */
  loadingWords: string;
  onMore: () => void;
}) {
  return (
    <div className="flex items-center gap-3">
      <Button
        variant="outline"
        // Not `disabled` while the page loads: the button keeps the focus.
        aria-disabled={loadingMore ? true : undefined}
        onClick={() => {
          if (!loadingMore) onMore();
        }}
      >
        Show more
      </Button>
      {loadingMore ? (
        <p role="status" className="text-[13px]/[18px] text-muted-foreground">
          {loadingWords}
        </p>
      ) : null}
    </div>
  );
}
