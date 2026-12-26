import { UploadIcon } from "lucide-react";
import { type ReactNode, type Ref, useId, useSyncExternalStore } from "react";
import type { DocPlace } from "../lib/arrangedPlaces.ts";
import { dropOn, type HeldFiles } from "../lib/dropRules.ts";
import { addFilesTitle, seenByWords, spaceToAsk } from "../lib/fileDrops.ts";
import { useSeenBy } from "../lib/useSeenBy.ts";
import type { AccountWorkspace } from "../lib/workspaces.ts";
import { type OverStore, useArrangingState } from "./arranging-context.ts";

/**
 * Files of the computer over Spaces (boards 11 and 12): the page they are
 * over is one target, `place`, whatever row is under the pointer, and says
 * where they will go and who will see them; over the sidebar, the label by
 * the pointer says it of the row. `arranging.tsx` follows the drag and
 * makes the drop.
 */

const neverChanges = () => () => {};

export function FileDropPage({
  entry,
  place,
  children,
}: {
  entry: AccountWorkspace;
  /** Where files dropped on the page go. */
  place: DocPlace;
  children: ReactNode;
}) {
  const state = useArrangingState();
  const target = useId();
  const store = state?.over;
  const isOver = useSyncExternalStore(store?.subscribe ?? neverChanges, () => {
    const now = store?.get() ?? null;
    return now?.target === target && now.takes;
  });
  const held = state?.dragged?.kind === "files" ? state.dragged : null;
  return (
    <div
      className="relative flex min-w-0 flex-1"
      // Before the rows hear it: over a page, none of them is a target.
      onDragOverCapture={(event) => {
        if (state === null || held === null) return;
        // A dialog the page opened is elsewhere on screen.
        if (!(event.target instanceof Node) || !event.currentTarget.contains(event.target)) return;
        event.stopPropagation();
        state.hover(event, { target, list: "page", spot: { kind: "into", place }, zone: "on" });
      }}
    >
      {children}
      {held !== null && isOver ? <FileDropCover entry={entry} place={place} held={held} /> : null}
    </div>
  );
}

function FileDropCover({
  entry,
  place,
  held,
}: {
  entry: AccountWorkspace;
  place: DocPlace;
  held: HeldFiles;
}) {
  const lists = useArrangingState()?.context.lists;
  const seenBy = useSeenBy(entry, lists === undefined ? null : spaceToAsk(lists, place));
  if (lists === undefined) return null;
  return (
    <div
      role="status"
      data-testid="file-drop-cover"
      className="pointer-events-none absolute inset-2 z-30 flex flex-col items-center justify-center gap-1.5 rounded-xl border-2 border-dashed border-drop bg-drop-tint/94 px-6 text-center"
    >
      <UploadIcon aria-hidden="true" strokeWidth={1.8} className="size-7 text-drop" />
      <p className="pt-2 font-display text-2xl/[30px] font-bold tracking-[-0.01em] text-foreground wrap-anywhere">
        {addFilesTitle(lists, place, held.count)}
      </p>
      <p className="text-message text-foreground/85">
        {seenByWords(lists, place, held.count, seenBy)}.
      </p>
    </div>
  );
}

/** By the pointer over the sidebar: what a drop on the row does; over any place that takes none, why. */
export function FileDropLabel({
  ref,
  entry,
  held,
  over,
}: {
  ref: Ref<HTMLDivElement>;
  entry: AccountWorkspace;
  held: HeldFiles;
  over: OverStore;
}) {
  const context = useArrangingState()?.context;
  const now = useSyncExternalStore(over.subscribe, over.get);
  const spot = now === null || now.spot.kind === "after-space" ? null : now.spot;
  const isShown = spot !== null && !(now?.list === "page" && now.takes);
  const seenBy = useSeenBy(
    entry,
    context === undefined || !isShown ? null : spaceToAsk(context.lists, spot.place),
  );
  const verdict =
    context === undefined || spot === null || !isShown ? null : dropOn(context, held, spot);
  return (
    // Placed by the pointer's own moves; inside, it is there only over a row.
    <div
      ref={ref}
      aria-hidden="true"
      style={{ visibility: "hidden" }}
      className="pointer-events-none fixed top-0 left-0 z-50 pt-4"
    >
      {context === undefined || spot === null || verdict === null ? null : (
        <div
          data-testid="file-drop-label"
          className="flex max-w-72 flex-col gap-px rounded-lg border border-border bg-popover px-3 py-[7px] text-popover-foreground shadow-drag"
        >
          {verdict.kind === "refused" ? (
            <span className="text-sm font-medium">{verdict.reason}</span>
          ) : (
            <>
              <span className="truncate text-sm font-medium">
                {addFilesTitle(context.lists, spot.place, held.count)}
              </span>
              <span className="text-xs text-muted-foreground">
                {seenByWords(context.lists, spot.place, held.count, seenBy)}
              </span>
            </>
          )}
        </div>
      )}
    </div>
  );
}
