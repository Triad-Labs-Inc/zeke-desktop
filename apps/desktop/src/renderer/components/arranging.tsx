import type { LiveViewEncoded } from "@zeke/shared";
import { FolderIcon } from "lucide-react";
import {
  createContext,
  type DragEvent,
  type KeyboardEvent,
  type ReactNode,
  type Ref,
  use,
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import { docOf, type DocPlace, placeOfItem, sameHome } from "../lib/arrangedPlaces.ts";
import { docKindOf, docsListViewOf, spacesListViewOf } from "../lib/spaces.ts";
import {
  canArrange,
  canDrag,
  type Dragged,
  draggedName,
  type DropContext,
  dropOn,
  type DropRow,
  dropSentences,
  type DropSpot,
  movedSentence,
  rowsBeside,
  type RowZone,
  rowZone,
  sameSpot,
  spotOnRow,
  stepSpot,
  takesIn,
} from "../lib/dropRules.ts";
import type { DocsController } from "../lib/useDocs.ts";
import { liveOf } from "../lib/useLive.ts";
import { cn } from "../lib/utils.ts";
import type { AccountWorkspace } from "../lib/workspaces.ts";
import { KindIcon, SpaceIcon } from "./doc-kind-mark.tsx";
import { DocPlaceDialogs, type DocPlaceRequest } from "./doc-place-dialogs.tsx";
import { DropdownMenuItem, DropdownMenuShortcut } from "./ui/dropdown-menu.tsx";

/**
 * Dragging docs, folders and Spaces (boards 6 to 8), shared by the Spaces
 * sidebar and the homes, so a row of a home drops on the sidebar too. What
 * can go where is `dropRules.ts`'s; here is only the pointer: native drag
 * and drop, which cancels on Escape and scrolls a list at its edges by
 * itself, as the Slides list uses.
 *
 * A row is something to pick up ({@link useDragItem}) and a target
 * ({@link useDropTarget}). Only the target under the pointer is marked: a
 * line where it lands, a filled row for "into", a grey one that takes
 * nothing. The label by the pointer names what is dragged and says why a
 * place takes nothing (the system's drag image cannot change, so it is an
 * empty one). A drop that changes who can open a doc asks first, with the
 * menus' own dialogs.
 */

/** Marks a drag that began in this window. */
const placeDragType = "application/x-zeke-place";

/** How long a closed folder or Space is held over before it opens. */
export const openOnHoldMillis = 600;

interface Over {
  /** The target under the pointer, by its own id. */
  readonly target: string;
  readonly zone: RowZone;
  readonly spot: DropSpot;
}

/**
 * The target under the pointer, apart from React's state: it changes with
 * every row passed, and only the rows it leaves and enters draw again.
 */
function makeOverStore() {
  let over: Over | null = null;
  const listeners = new Set<() => void>();
  return {
    get: () => over,
    set: (next: Over | null) => {
      if (next === over) return;
      over = next;
      for (const listener of listeners) listener();
    },
    subscribe: (listener: () => void) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  };
}
type OverStore = ReturnType<typeof makeOverStore>;

interface ArrangingState {
  readonly context: DropContext;
  readonly dragged: Dragged | null;
  readonly over: OverStore;
  /** What was moved last, for a list that folds its end behind "N more" to show it. */
  readonly lastMoved: { readonly item: Dragged; readonly to: DocPlace | null } | null;
  readonly start: (event: DragEvent<HTMLElement>, dragged: Dragged) => void;
  readonly hover: (event: DragEvent<HTMLElement>, over: Over) => void;
  readonly step: (dragged: Dragged, step: -1 | 1) => void;
  readonly move: (dragged: Dragged, spot: DropSpot) => void;
}

const ArrangingContext = createContext<ArrangingState | null>(null);

/** What the rows read; `null` where nothing is arranged (a page shown on its own). */
export const useArrangingState = () => use(ArrangingContext);

/** Why nothing can be moved now, or `null`: the connection is gone, or the lists are not the server's yet. */
function blockedReason(
  docs: DocsController,
  live: LiveViewEncoded | undefined,
  entry: AccountWorkspace | undefined,
): string | null {
  if (entry === undefined || docs.workspace === undefined) return dropSentences.loading;
  if (liveOf(live, entry)?.connection === "reconnecting") return dropSentences.offline;
  if (docs.workspace.fromCache || docs.spaces.workspace?.fromCache === true) {
    return docs.workspace.error === null && (docs.spaces.workspace?.error ?? null) === null
      ? dropSentences.loading
      : dropSentences.offline;
  }
  return null;
}

/** An empty picture, so the system draws nothing by the pointer beside the label. */
const emptyPicture =
  "data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7";

export function ArrangingProvider({
  entry,
  docs,
  live,
  children,
}: {
  entry: AccountWorkspace | undefined;
  docs: DocsController;
  live: LiveViewEncoded | undefined;
  children: ReactNode;
}) {
  const [dragged, setDragged] = useState<Dragged | null>(null);
  const [over] = useState(makeOverStore);
  const [lastMoved, setLastMoved] = useState<ArrangingState["lastMoved"]>(null);
  const [asking, setAsking] = useState<DocPlaceRequest | null>(null);
  const [announcement, setAnnouncement] = useState("");
  const [picture] = useState(() => {
    const image = new Image();
    image.src = emptyPicture;
    return image;
  });
  const label = useRef<HTMLDivElement>(null);
  const refocus = useRef<HTMLElement | null>(null);
  const { lists } = docs;
  const context: DropContext = {
    lists,
    blocked: blockedReason(docs, live, entry),
    known:
      docsListViewOf(docs.workspace).known &&
      spacesListViewOf(docs.spaces.workspace).known &&
      (entry === undefined || liveOf(live, entry)?.connection !== "connecting"),
  };

  // Moving a row's element drops the focus inside it: the draw after a move
  // by key gives it back.
  useLayoutEffect(() => {
    const element = refocus.current;
    if (element !== null && element.isConnected && document.activeElement !== element) {
      element.focus();
    }
    refocus.current = null;
  });

  const move = (item: Dragged, spot: DropSpot) => {
    const answer = dropOn(context, item, spot);
    if (answer.kind === "refused") {
      docs.showNotice(answer.reason);
      return;
    }
    if (answer.kind === "stays") return;
    const to = spot.kind === "after-space" ? null : spot.place;
    const after = spot.kind === "after" ? spot.after : null;
    if (answer.kind === "asks") {
      setAsking(
        answer.to.kind === "personal"
          ? { kind: "make-private", docId: item.id, folderId: answer.to.folderId, after }
          : {
              kind: "move-to-space",
              docId: item.id,
              spaceId: answer.to.spaceId,
              dropped: { folderId: answer.to.folderId, after },
            },
      );
      return;
    }
    setLastMoved({ item, to });
    setAnnouncement(movedSentence(lists, item, spot));
    const from = item.kind === "space" ? null : placeOfItem(lists, item);
    if (to !== null && from !== null && !sameHome(from, to)) {
      void docs.moveDocHome(item.id, to, after, { atOnce: true }).then((error) => {
        if (error !== null) docs.showNotice(error);
      });
    } else {
      void docs.arrange(item, spot);
    }
  };

  const step = (item: Dragged, by: -1 | 1) => {
    if (context.blocked !== null) {
      docs.showNotice(context.blocked);
      return;
    }
    const spot = stepSpot(lists, item, by);
    if (spot === null) {
      const name = draggedName(lists, item) ?? "It";
      setAnnouncement(`${name} is already ${by === -1 ? "first" : "last"}.`);
      return;
    }
    refocus.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    move(item, spot);
  };

  const end = () => {
    setDragged(null);
    over.set(null);
  };
  const drop = () => {
    const [item, landed] = [dragged, over.get()];
    end();
    if (item !== null && landed !== null) move(item, landed.spot);
  };

  // While something is dragged, the window moves the label before anything
  // else hears the event, and unmarks the target last, when no other took it.
  const listeners = useRef({ drop, end });
  useLayoutEffect(() => {
    listeners.current = { drop, end };
  });
  const dragging = dragged !== null;
  useEffect(() => {
    if (!dragging) return undefined;
    const onAnyDragOver = (event: globalThis.DragEvent) => {
      if (label.current !== null) {
        label.current.style.transform = `translate(${event.clientX + 12}px, ${event.clientY - 8}px)`;
        label.current.style.visibility = "visible";
      }
    };
    const onDragOver = (event: globalThis.DragEvent) => {
      // The hairline between two rows keeps the row it was on.
      const inList = event.target instanceof Element && event.target.matches("[data-drop-list]");
      if (!inList) over.set(null);
    };
    // There is no `relatedTarget` as the pointer leaves the window, and as Escape cancels.
    const onDragLeave = (event: globalThis.DragEvent) => {
      if (event.relatedTarget instanceof Node) return;
      if (label.current !== null) label.current.style.visibility = "hidden";
      over.set(null);
    };
    const onDrop = (event: globalThis.DragEvent) => {
      event.preventDefault();
      listeners.current.drop();
    };
    // A row taken off the list while it was dragged gets no `dragend`: the
    // pointer's next own move says the drag is over.
    const onEnd = () => listeners.current.end();
    window.addEventListener("dragover", onAnyDragOver, true);
    window.addEventListener("dragover", onDragOver);
    window.addEventListener("dragleave", onDragLeave);
    window.addEventListener("drop", onDrop);
    window.addEventListener("dragend", onEnd);
    window.addEventListener("pointermove", onEnd);
    return () => {
      window.removeEventListener("dragover", onAnyDragOver, true);
      window.removeEventListener("dragover", onDragOver);
      window.removeEventListener("dragleave", onDragLeave);
      window.removeEventListener("drop", onDrop);
      window.removeEventListener("dragend", onEnd);
      window.removeEventListener("pointermove", onEnd);
    };
  }, [dragging, over]);

  const state: ArrangingState = {
    context,
    dragged,
    over,
    lastMoved,
    start: (event, item) => {
      event.stopPropagation();
      // React bubbles a drag out of a menu or popover the row opened, which is elsewhere on screen.
      if (!(event.target instanceof Node) || !event.currentTarget.contains(event.target)) return;
      event.dataTransfer.setData(placeDragType, item.id);
      event.dataTransfer.effectAllowed = "move";
      event.dataTransfer.setDragImage(picture, 0, 0);
      setDragged(item);
      over.set(null);
    },
    hover: (event, next) => {
      if (dragged === null) return;
      event.preventDefault();
      const answer = dropOn(context, dragged, next.spot);
      event.dataTransfer.dropEffect = answer.kind === "refused" ? "none" : "move";
      const now = over.get();
      if (now?.target !== next.target || !sameSpot(now.spot, next.spot)) over.set(next);
    },
    step,
    move,
  };

  return (
    <ArrangingContext value={state}>
      {children}
      {dragged === null ? null : (
        <DragLabel ref={label} docs={docs} context={context} dragged={dragged} over={over} />
      )}
      <p aria-live="polite" className="sr-only" data-testid="arranging-status">
        {announcement}
      </p>
      <DocPlaceDialogs request={asking} docs={docs} onClose={() => setAsking(null)} />
    </ArrangingContext>
  );
}

/** What is dragged, by the pointer (board 6), and why the place under it takes nothing. */
function DragLabel({
  ref,
  docs,
  context,
  dragged,
  over,
}: {
  ref: Ref<HTMLDivElement>;
  docs: DocsController;
  context: DropContext;
  dragged: Dragged;
  over: OverStore;
}) {
  const now = useSyncExternalStore(over.subscribe, over.get);
  const verdict = now === null ? null : dropOn(context, dragged, now.spot);
  const doc = dragged.kind === "doc" ? docOf(docs.lists, dragged.id) : undefined;
  return (
    <div
      ref={ref}
      aria-hidden="true"
      data-testid="drag-label"
      // Shown by the first move: until then there is nowhere to put it.
      style={{ visibility: "hidden" }}
      className="pointer-events-none fixed top-0 left-0 z-50 flex max-w-72 flex-col rounded-sm border border-border bg-popover px-2.5 py-1 text-popover-foreground shadow-drag"
    >
      <span className="flex min-w-0 items-center gap-1.5 text-sm font-medium [&_svg]:size-[15px] [&_svg]:shrink-0 [&_svg]:text-muted-foreground">
        {dragged.kind === "space" ? (
          <SpaceIcon />
        ) : doc === undefined ? (
          <FolderIcon strokeWidth={1.9} />
        ) : (
          <KindIcon kind={docKindOf(doc)} strokeWidth={1.9} />
        )}
        <span className="truncate">{draggedName(docs.lists, dragged) ?? dropSentences.gone}</span>
      </span>
      {verdict?.kind === "refused" ? (
        <span className="text-xs text-muted-foreground">{verdict.reason}</span>
      ) : null}
    </div>
  );
}

/** A row that can be picked up, and moved by the keys; its props are empty when it cannot. */
export function useDragItem(item: Dragged) {
  const state = useArrangingState();
  const movable = state !== null && canDrag(state.context, item);
  // By key it is offered while offline too, to say why it does not move.
  const known = state !== null && canDrag({ ...state.context, blocked: null }, item);
  const place =
    state === null || item.kind === "space" ? null : placeOfItem(state.context.lists, item);
  // A doc's owner who can only view its Space may take it out, not arrange it there.
  const steps =
    known && (item.kind === "space" || (place !== null && canArrange(state.context.lists, place)));
  return {
    dragging: state?.dragged?.kind === item.kind && state.dragged.id === item.id,
    /** For the row's element. */
    drag: movable
      ? {
          draggable: true,
          onDragStart: (event: DragEvent<HTMLElement>) => state.start(event, item),
        }
      : {},
    /** For the row's button: ⌥↑ and ⌥↓ move it. */
    keys: steps
      ? {
          "aria-keyshortcuts": "Alt+ArrowUp Alt+ArrowDown",
          onKeyDown: (event: KeyboardEvent<HTMLElement>) => {
            const by = event.key === "ArrowUp" ? -1 : event.key === "ArrowDown" ? 1 : null;
            if (by === null || !event.altKey || event.metaKey || event.ctrlKey || event.shiftKey) {
              return;
            }
            event.preventDefault();
            event.stopPropagation();
            state.step(item, by);
          },
        }
      : {},
  };
}

const neverChanges = () => () => {};

/** How the target under the pointer is marked: a line at its edge, filled, or grey. */
export type DropMark = RowZone | "refused";

/**
 * A place to drop on: `find` answers where a drop at `ratio` of its height
 * lands, or `null` when it takes nothing of that kind (its container may).
 * Held over while `closed`, it opens (`onOpen`) when something can go in.
 */
export function useDropTarget(
  find: (dragged: Dragged, ratio: number) => { spot: DropSpot; zone: RowZone } | null,
  { closed = false, onOpen }: { closed?: boolean; onOpen?: () => void } = {},
) {
  const state = useArrangingState();
  const target = useId();
  const store = state?.over;
  const over = useSyncExternalStore(store?.subscribe ?? neverChanges, () => {
    const now = store?.get() ?? null;
    return now?.target === target ? now : null;
  });
  const verdict =
    over === null || state === null || state.dragged === null
      ? null
      : dropOn(state.context, state.dragged, over.spot);
  const mark: DropMark | null =
    over === null || verdict === null || verdict.kind === "stays"
      ? null
      : verdict.kind === "refused"
        ? "refused"
        : over.zone;
  const opens = closed && over?.zone === "on" && verdict !== null && verdict.kind !== "refused";
  const open = useRef(onOpen);
  useLayoutEffect(() => {
    open.current = onOpen;
  });
  useEffect(() => {
    if (!opens) return undefined;
    const timer = setTimeout(() => open.current?.(), openOnHoldMillis);
    return () => clearTimeout(timer);
  }, [opens]);
  return {
    mark,
    /** For the target's element. */
    drop: {
      onDragOver: (event: DragEvent<HTMLElement>) => {
        if (state === null || state.dragged === null) return;
        const { top, height } = event.currentTarget.getBoundingClientRect();
        const found = find(state.dragged, height === 0 ? 0 : (event.clientY - top) / height);
        if (found === null) return;
        event.stopPropagation();
        state.hover(event, { target, ...found });
      },
    },
  };
}

/** {@link useDropTarget} for a row of a place: before it, after it, or into a folder. */
export function useDropRow(
  row: DropRow | null,
  options?: { closed?: boolean; onOpen?: () => void },
) {
  return useDropTarget((dragged, ratio) => {
    if (row === null || dragged.kind === "space") return null;
    const zone = rowZone(ratio, takesIn(row, dragged));
    return { spot: spotOnRow(row, zone), zone };
  }, options);
}

/** Whether a drop into `place` would be refused, while something is dragged: its row is grey (board 7). */
export function useRefuses(place: DocPlace) {
  const state = useArrangingState();
  return (
    state !== null &&
    state.dragged !== null &&
    state.dragged.kind !== "space" &&
    dropOn(state.context, state.dragged, { kind: "into", place }).kind === "refused"
  );
}

/** The line where a drop lands (board 6), at a row's edge; `inset` is where the row's text starts. */
export function DropLine({ mark, inset = "left-0" }: { mark: DropMark | null; inset?: string }) {
  if (mark !== "before" && mark !== "after") return null;
  return (
    <span
      aria-hidden="true"
      data-drop-line={mark}
      className={cn(
        "pointer-events-none absolute right-0 z-10 h-0.5 rounded-full bg-drop",
        inset,
        // Centred on the hairline between two rows, from either side of it.
        mark === "before" ? "-top-[1.5px]" : "-bottom-[1.5px]",
      )}
    />
  );
}

/** The look of a row that takes what is dragged in, and of one that takes nothing or is dragged. */
export const dropRowClass = (mark: DropMark | null, faded: boolean) =>
  cn(
    mark === "on" &&
      "bg-drop-fill! outline-[1.5px]! -outline-offset-1! outline-drop! outline-solid!",
    (faded || mark === "refused") && "opacity-40",
  );

/** Move up and Move down, in the menu of anything that is arranged; nothing where it is not. */
export function StepMenuItems({ item, then }: { item: Dragged; then: (run: () => void) => void }) {
  const state = useArrangingState();
  if (!canStep(state, item)) return null;
  const { lists } = state.context;
  return (
    <>
      {([-1, 1] as const).map((by) => {
        const words = by === -1 ? "Move up" : "Move down";
        return (
          <DropdownMenuItem
            key={by}
            label={words}
            disabled={stepSpot(lists, item, by) === null}
            onSelect={() => then(() => state.step(item, by))}
          >
            {words}
            <DropdownMenuShortcut>{by === -1 ? "⌥↑" : "⌥↓"}</DropdownMenuShortcut>
          </DropdownMenuItem>
        );
      })}
    </>
  );
}

/** Whether {@link StepMenuItems} has anything for `item`: it is arranged, beside something else. */
export function canStep(state: ArrangingState | null, item: Dragged): state is ArrangingState {
  if (state === null || !canDrag({ ...state.context, blocked: null }, item)) return false;
  const { lists } = state.context;
  if (item.kind !== "space") {
    const place = placeOfItem(lists, item);
    if (place === null || !canArrange(lists, place)) return false;
  }
  return rowsBeside(lists, item).length > 1;
}
