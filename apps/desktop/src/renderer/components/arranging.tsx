import type { LiveViewEncoded } from "@zeke/shared";
import { FolderIcon } from "lucide-react";
import {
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
import {
  docOf,
  type DocPlace,
  placeName,
  type PlacedRef,
  placeOfItem,
} from "../lib/arrangedPlaces.ts";
import { docKindOf } from "../lib/spaces.ts";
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
  type Held,
  movedSentence,
  rowsBeside,
  landingOnRow,
  type RowZone,
  sameSpot,
  spotBelow,
  stepSpot,
} from "../lib/dropRules.ts";
import { arrangeSentences } from "../lib/useArranging.ts";
import { isOutsideFileDrag } from "../lib/fileDrags.ts";
import { addingFilesSentence } from "../lib/fileDrops.ts";
import { onlyYouAcross } from "../lib/onlyYouAcross.ts";
import type { DocsController } from "../lib/useDocs.ts";
import { liveOf } from "../lib/useLive.ts";
import { cn } from "../lib/utils.ts";
import { type AccountWorkspace, entryKey } from "../lib/workspaces.ts";
import {
  ArrangingContext,
  type ArrangingState,
  DropListContext,
  makeOverStore,
  type OverStore,
  useArrangingState,
} from "./arranging-context.ts";
import { KindIcon } from "./doc-kind-mark.tsx";
import { DocPlaceDialogs, type DocPlaceRequest } from "./doc-place-dialogs.tsx";
import { FileDropLabel } from "./file-drop-page.tsx";
import { SpaceTile } from "./space-tile.tsx";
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
 *
 * Files of the computer over the window are held the same way (boards 11
 * and 12), while Spaces is on screen; `file-drop-page.tsx` has their words
 * and the page as one target.
 */

/** Marks a drag that began in this window. */
const placeDragType = "application/x-zeke-place";

/** How long a closed folder or Space is held over before it opens. */
export const openOnHoldMillis = 600;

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

/** The question a doc's move into `to` asks, with the menus' own dialogs. */
const askAbout = (docId: string, to: DocPlace, after: PlacedRef | null): DocPlaceRequest =>
  to.kind === "personal"
    ? { kind: "make-private", docId, folderId: to.folderId, after }
    : {
        kind: "move-to-space",
        docId,
        spaceId: to.spaceId,
        dropped: { folderId: to.folderId, after },
      };

interface Checking {
  readonly number: number;
  readonly docId: string;
  readonly name: string;
}

/** What a screen reader hears of a move that was said to be made and was refused. */
const notMoved = (name: string, error: string) =>
  error === arrangeSentences.movedNotPlaced ? "" : `${name} did not move.`;

/** An empty picture, so the system draws nothing by the pointer beside the label. */
const emptyPicture =
  "data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7";

export function ArrangingProvider({
  entry,
  docs,
  live,
  takesFiles = false,
  children,
}: {
  entry: AccountWorkspace | undefined;
  docs: DocsController;
  live: LiveViewEncoded | undefined;
  /** Whether Spaces is on screen, so files of the computer may be dropped. */
  takesFiles?: boolean;
  children: ReactNode;
}) {
  const [dragged, setDragged] = useState<Held | null>(null);
  const [over] = useState(makeOverStore);
  const [lastMoved, setLastMoved] = useState<ArrangingState["lastMoved"]>(null);
  const [asking, setAsking] = useState<DocPlaceRequest | null>(null);
  const [announcement, setAnnouncement] = useState("");
  const [picture] = useState(() => {
    const image = new Image();
    image.src = emptyPicture;
    return image;
  });
  // The doc whose move waits to hear who can open it: until then nothing else is moved, so
  // its question never opens over another drop, and is never lost to one.
  const [checking, setChecking] = useState<Checking | null>(null);
  const checks = useRef(0);
  const key = entry === undefined ? null : entryKey(entry);
  const [shownKey, setShownKey] = useState(key);
  // Another workspace: an open question or a drag was about the last one.
  if (shownKey !== key) {
    setShownKey(key);
    setDragged(null);
    setLastMoved(null);
    setAsking(null);
    setChecking(null);
    setAnnouncement("");
  }
  const label = useRef<HTMLDivElement>(null);
  const refocus = useRef<HTMLElement | null>(null);
  const { lists } = docs;
  const context: DropContext = {
    lists,
    blocked:
      blockedReason(docs, live, entry) ??
      (checking === null ? null : `Checking who can open ${checking.name}. Try again in a moment.`),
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
      setAsking(askAbout(item.id, answer.to, after));
      return;
    }
    if (answer.kind === "checks") {
      void checkThenMove(item.id, answer.to, after);
      return;
    }
    setLastMoved({ item, to });
    setAnnouncement(movedSentence(lists, item, spot));
    const name = draggedName(lists, item) ?? "It";
    void docs.arrange(item, spot).then((error) => {
      // Said to have moved, and it went back.
      if (error !== null && latest.current.key === key) {
        setAnnouncement(notMoved(name, error));
      }
    });
  };

  /** Moves a doc into another home if the server agrees only the person can open it, else asks. */
  const checkThenMove = async (docId: string, to: DocPlace, after: PlacedRef | null) => {
    const from = placeOfItem(lists, { kind: "doc", id: docId });
    if (entry === undefined || from === null) return;
    const name = draggedName(lists, { kind: "doc", id: docId }) ?? "the doc";
    checks.current += 1;
    const number = checks.current;
    setChecking({ number, docId, name });
    setAnnouncement(`Checking who can open ${name}.`);
    const answer = await onlyYouAcross(entry, docId, from, to);
    const { docs: docsNow, checking: checkingNow, moved: tell } = latest.current;
    // Another workspace came on screen, whatever is there now: nothing moves behind the person's back.
    if (checkingNow?.number !== number) return;
    setChecking(null);
    // A key pressed meanwhile may have said to wait.
    docsNow.showNotice(null);
    setAnnouncement("");
    if (answer.kind === "failed") {
      docsNow.showNotice(answer.error);
      return;
    }
    if (answer.kind === "others") {
      setAsking(askAbout(docId, to, after));
      return;
    }
    tell(docId, to);
    const error = await docsNow.moveDocHome(docId, to, after, { atOnce: true });
    if (error === null || latest.current.key !== key) return;
    latest.current.docs.showNotice(error);
    setAnnouncement(notMoved(name, error));
  };

  /** A doc is in its new home: said, and shown past "N more". */
  const moved = (docId: string, to: DocPlace) => {
    // Its dialog may outlive the workspace it was opened in.
    if (latest.current.key !== key) return;
    const item = { kind: "doc", id: docId } as const;
    setLastMoved({ item, to });
    setAnnouncement(`Moved ${draggedName(lists, item) ?? "It"} to ${placeName(lists, to)}.`);
  };
  const latest = useRef({ docs, key, checking, moved });
  useLayoutEffect(() => {
    latest.current = { docs, key, checking, moved };
  });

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
  const drop = (files: ReadonlyArray<File>) => {
    const [item, landed] = [dragged, over.get()];
    end();
    if (item === null || landed === null) return;
    if (item.kind !== "files") move(item, landed.spot);
    else if (landed.takes && landed.spot.kind !== "after-space" && files.length > 0) {
      const { place } = landed.spot;
      docs.added.add(place, landed.spot.kind === "after" ? landed.spot.after : null, files);
      setAnnouncement(addingFilesSentence(lists, place, files.length));
      // The Spaces page has no list for them to show up in.
      if (landed.list === "page" && docs.spacesPage === null) {
        docs.showSpaces({ kind: "personal" });
      }
    }
  };

  // A drag from outside starts nowhere in the window: its first move over it does.
  useEffect(() => {
    if (!takesFiles) return undefined;
    const onFilesOver = (event: globalThis.DragEvent) => {
      const { dataTransfer } = event;
      if (dataTransfer === null || !isOutsideFileDrag(dataTransfer.types)) return;
      const count = [...dataTransfer.items].filter((item) => item.kind === "file").length;
      setDragged((held) =>
        held?.kind === "files" && held.count === count ? held : { kind: "files", count },
      );
    };
    window.addEventListener("dragenter", onFilesOver, true);
    window.addEventListener("dragover", onFilesOver, true);
    return () => {
      window.removeEventListener("dragenter", onFilesOver, true);
      window.removeEventListener("dragover", onFilesOver, true);
      setDragged((held) => (held?.kind === "files" ? null : held));
    };
  }, [takesFiles]);

  // While something is dragged, the window moves the label before anything
  // else hears the event, and unmarks the target last, when no other took it.
  const listeners = useRef({ drop, end });
  useLayoutEffect(() => {
    listeners.current = { drop, end };
  });
  const dragging = dragged !== null;
  const holdsFiles = dragged?.kind === "files";
  const effect = holdsFiles ? "copy" : "move";
  useEffect(() => {
    if (!dragging) return undefined;
    const onAnyDragOver = (event: globalThis.DragEvent) => {
      if (label.current !== null) {
        label.current.style.transform = `translate(${event.clientX + 12}px, ${event.clientY - 8}px)`;
        label.current.style.visibility = "visible";
      }
    };
    const onDragOver = (event: globalThis.DragEvent) => {
      const inList = event.target instanceof Element && event.target.matches("[data-drop-list]");
      const kept = over.get();
      if (!inList || kept === null) {
        over.set(null);
        return;
      }
      // The hairline between two rows is the row's it was on: it takes the drop too.
      event.preventDefault();
      if (event.dataTransfer !== null) event.dataTransfer.dropEffect = kept.takes ? effect : "none";
    };
    // There is no `relatedTarget` as the pointer leaves the window, and as Escape cancels.
    const onDragLeave = (event: globalThis.DragEvent) => {
      if (event.relatedTarget instanceof Node) return;
      if (label.current !== null) label.current.style.visibility = "hidden";
      // Files dragged out again may never come back, and nothing says so.
      if (holdsFiles) listeners.current.end();
      else over.set(null);
    };
    const onDrop = (event: globalThis.DragEvent) => {
      event.preventDefault();
      listeners.current.drop([...(event.dataTransfer?.files ?? [])]);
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
  }, [dragging, holdsFiles, effect, over]);

  const state: ArrangingState = {
    context,
    dragged,
    over,
    lastMoved,
    checking: checking?.docId ?? null,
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
      const takes = dropOn(context, dragged, next.spot).kind !== "refused";
      event.dataTransfer.dropEffect = takes ? effect : "none";
      const now = over.get();
      if (now?.target !== next.target || now.takes !== takes || !sameSpot(now.spot, next.spot)) {
        over.set({ ...next, takes });
      }
    },
    step,
    move,
    moved,
  };

  return (
    <ArrangingContext value={state}>
      {children}
      {dragged === null || entry === undefined ? null : dragged.kind === "files" ? (
        <FileDropLabel ref={label} entry={entry} held={dragged} over={over} />
      ) : (
        <DragLabel ref={label} docs={docs} context={context} dragged={dragged} over={over} />
      )}
      <p aria-live="polite" className="sr-only" data-testid="arranging-status">
        {announcement}
      </p>
      <DocPlaceDialogs
        key={key}
        request={asking}
        docs={docs}
        onClose={() => setAsking((now) => (now === asking ? null : now))}
      />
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
  const name = draggedName(docs.lists, dragged) ?? "";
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
          <SpaceTile name={name} />
        ) : doc === undefined ? (
          <FolderIcon strokeWidth={1.9} />
        ) : (
          <KindIcon kind={docKindOf(doc)} strokeWidth={1.9} />
        )}
        <span className="truncate">{name === "" ? dropSentences.gone : name}</span>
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
  const held = state?.dragged ?? null;
  const movable = state !== null && canDrag(state.context, item);
  // By key it is offered while offline too, to say why it does not move.
  const known = state !== null && canDrag({ ...state.context, blocked: null }, item);
  const place =
    state === null || item.kind === "space" ? null : placeOfItem(state.context.lists, item);
  // A doc's owner who can only view its Space may take it out, not arrange it there.
  const steps =
    known && (item.kind === "space" || (place !== null && canArrange(state.context.lists, place)));
  return {
    /** Faded: it is being dragged, or its move waits to hear who can open it. */
    dragging:
      (held !== null && held.kind !== "files" && held.kind === item.kind && held.id === item.id) ||
      (item.kind === "doc" && state?.checking === item.id),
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
  find: (dragged: Held, ratio: number) => { spot: DropSpot; zone: RowZone } | null,
  { closed = false, onOpen }: { closed?: boolean; onOpen?: () => void } = {},
) {
  const state = useArrangingState();
  const target = useId();
  const list = use(DropListContext);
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
    /** The folder's own place when the line is inside the open folder whose row this is. */
    inFolder: over?.spot.kind === "after" && over.spot.place.folderId !== null,
    /** For the target's element. */
    drop: {
      onDragOver: (event: DragEvent<HTMLElement>) => {
        if (state === null || state.dragged === null) return;
        const { top, height } = event.currentTarget.getBoundingClientRect();
        const found = find(state.dragged, height === 0 ? 0 : (event.clientY - top) / height);
        if (found === null) return;
        event.stopPropagation();
        state.hover(event, { target, list, ...found });
      },
    },
  };
}

/** {@link useDropTarget} for a row of a place: before it, after it, or into a folder. */
export function useDropRow(
  row: DropRow | null,
  options?: { closed?: boolean; onOpen?: () => void },
) {
  return useDropTarget(
    (dragged, ratio) => (row === null ? null : landingOnRow(row, dragged, ratio)),
    options,
  );
}

/**
 * Whether the drop lands below the open folder `row`, whichever of its rows
 * the pointer is over: the last of them draws the line.
 */
export function useLandsBelow(row: DropRow | null): boolean {
  const store = useArrangingState()?.over;
  const list = use(DropListContext);
  return useSyncExternalStore(store?.subscribe ?? neverChanges, () => {
    const now = store?.get() ?? null;
    return (
      row !== null &&
      now?.zone === "below" &&
      now.takes &&
      now.list === list &&
      sameSpot(now.spot, spotBelow(row))
    );
  });
}

/**
 * The end of a list whose last row is in the open folder `row`: a strip over
 * the foot of that row, for a doc to land below the folder. Between two rows
 * the next one's upper half does it.
 */
export function BelowFolderTarget({ row }: { row: DropRow }) {
  const dragged = useArrangingState()?.dragged ?? null;
  const { drop } = useDropTarget((each) =>
    each.kind === "doc" ? { spot: spotBelow(row), zone: "below" } : null,
  );
  return dragged?.kind === "doc" ? (
    <span
      {...drop}
      aria-hidden="true"
      data-below-folder=""
      className="absolute inset-x-0 bottom-0 z-10 h-2.5"
    />
  ) : null;
}

/**
 * Whether a drop into `place` would be refused, while something is dragged:
 * its row is grey (board 7). A folder goes beside another, not into it, so
 * only a doc, or files that become one, grey one.
 */
export function useRefuses(place: DocPlace) {
  const state = useArrangingState();
  return (
    state !== null &&
    state.dragged !== null &&
    state.dragged.kind !== "space" &&
    (place.folderId === null || state.dragged.kind !== "folder") &&
    dropOn(state.context, state.dragged, { kind: "into", place }).kind === "refused"
  );
}

/** The line where a drop lands (board 6), at a row's edge; `inset` is where the row's text starts. */
export function DropLine({ mark, inset = "left-0" }: { mark: DropMark | null; inset?: string }) {
  // "below" is drawn by the last row of the folder ({@link useLandsBelow}).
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
      "bg-primary-soft! outline-[1.5px]! -outline-offset-1! outline-drop! outline-solid!",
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
