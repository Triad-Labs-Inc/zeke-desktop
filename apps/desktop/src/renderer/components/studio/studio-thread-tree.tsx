import type { RunnerProviderCapability, StudioProjectCodebase } from "@zeke/shared";
import { CheckIcon, ChevronRightIcon, MessageSquareIcon, SquareIcon } from "lucide-react";
import {
  type KeyboardEvent,
  memo,
  type RefObject,
  useCallback,
  useId,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import { compactRelativeTime } from "../../lib/relativeTime.ts";
import { studioTimeMs } from "../../lib/studioActivityBursts.ts";
import { studioTargetLabel } from "../../lib/studioModelSwitch.ts";
import {
  studioNeedsAnything,
  studioNeedsYou,
  studioThreadDetail,
  studioThreadTitle,
} from "../../lib/studioProjects.ts";
import { useStudioStore } from "../../lib/studioStore.ts";
import {
  canStopStudioThread,
  isRightAfterStudioStop,
  stopStudioThread,
  studioStopThreadLabel,
} from "../../lib/studioThreadStop.ts";
import { setStudioThreadFold, useStudioPaneDoneFolds } from "../../lib/studioThreadFolds.ts";
import { moveInStudioThreads } from "../../lib/studioThreadKeys.ts";
import {
  studioThreadPaneFocusAfter,
  type StudioThreadPaneRow,
  studioThreadPaneRows,
  studioThreadRowKey,
} from "../../lib/studioThreadPaneRows.ts";
import { isStudioLimitWait, sameStudioRunWait } from "../../lib/studioRunWaitWords.ts";
import {
  isStudioRunAtWork,
  type StudioThreadNode,
  studioThreadOwnLine,
  studioThreadSpokenWords,
} from "../../lib/studioThreadTree.ts";
import {
  leaveStudioWorkPane,
  openStudioTree,
  openThreadFromStudioPane,
} from "../../lib/studioThreadsPane.ts";
import { useNow } from "../../lib/useNow.ts";
import { cn } from "../../lib/utils.ts";
import { Button } from "../ui/button.tsx";
import { StudioNeedsYouMark } from "./studio-sidebar-parts.tsx";
import {
  StudioThreadRunTimer,
  StudioWorkingRing,
  studioLineToneClass,
} from "./studio-thread-row.tsx";

/** Past this many steps in, a row stays where it is and names the thread it is under. */
const deepestIndent = 3;

const rowBoxClass = cn(
  "flex min-w-0 flex-1 items-center gap-2.5 rounded-lg px-2.5 text-detail text-foreground",
  "group-focus-visible/row:outline-2 group-focus-visible/row:-outline-offset-2 group-focus-visible/row:outline-ring",
);

/** The lines that tie a row to the threads it is inside of, one for each step in. */
function Indent({ level }: { readonly level: number }) {
  const steps = Math.min(level - 1, deepestIndent);
  return Array.from({ length: steps }, (_, step) => (
    <span
      key={step}
      aria-hidden="true"
      data-studio-tree-step=""
      className="mr-2.5 ml-4 w-[1.5px] shrink-0 bg-pane-border"
    />
  ));
}

/** The row's own status: what is inside it, at work or not, has rows of its own. */
function RowStatus({
  node,
  isMain,
  isDone,
}: {
  readonly node: StudioThreadNode;
  readonly isMain: boolean;
  readonly isDone: boolean;
}) {
  const needs = studioNeedsYou(node.summary, node.heldMail, node.isPaused);
  return (
    <span aria-hidden="true" className="flex w-3.5 shrink-0 items-center justify-center">
      {studioNeedsAnything(needs) ? (
        <StudioNeedsYouMark needs={needs} />
      ) : node.state === "running" ? (
        <StudioWorkingRing />
      ) : isMain ? (
        <MessageSquareIcon className="size-3.5 text-muted-foreground" />
      ) : isDone ? (
        <CheckIcon className="size-3.5 text-muted-foreground" />
      ) : null}
    </span>
  );
}

interface ThreadRowProps {
  readonly node: StudioThreadNode;
  readonly level: number;
  readonly position: number;
  readonly setSize: number;
  readonly parentTitle: string | null;
  readonly isDone: boolean;
  /** The open thread. */
  readonly isHere: boolean;
  /** The one row the Tab key stops at. */
  readonly isTabStop: boolean;
  /** The time its age is told at, in epoch milliseconds. */
  readonly now: number;
  readonly codebases: ReadonlyArray<StudioProjectCodebase>;
  readonly capabilities: ReadonlyArray<RunnerProviderCapability>;
  readonly onOpen: (chatId: string, row: HTMLElement) => void;
}

/**
 * Whether two states of a thread draw the same row. A change deep inside
 * remakes the node of every thread above it, and most of those rows look the
 * same after it.
 */
const looksTheSame = (one: StudioThreadNode, other: StudioThreadNode): boolean =>
  one === other ||
  (one.summary === other.summary &&
    sameStudioRunWait(one.wait, other.wait) &&
    one.heldMail === other.heldMail &&
    one.isPaused === other.isPaused &&
    one.inside.open === other.inside.open &&
    one.inside.running === other.inside.running &&
    one.needs.approvals === other.needs.approvals &&
    one.needs.questions === other.needs.questions &&
    one.needs.interrupted === other.needs.interrupted &&
    one.needs.failed === other.needs.failed &&
    one.needs.messages === other.needs.messages &&
    one.needs.paused === other.needs.paused);

const drawTheSame = (
  { node: one, ...before }: ThreadRowProps,
  { node: other, ...after }: ThreadRowProps,
): boolean => {
  const rest = new Map<string, unknown>(Object.entries(before));
  return (
    looksTheSame(one, other) &&
    Object.entries(after).every(([name, value]) => rest.get(name) === value)
  );
};

/**
 * One thread of the tree: its status, title and time, then where the person
 * is, what the thread needs or waits for, and its repo or model.
 */
const ThreadRow = memo(function ThreadRow({
  node,
  level,
  position,
  setSize,
  parentTitle,
  isDone,
  isHere,
  isTabStop,
  now,
  codebases,
  capabilities,
  onOpen,
}: ThreadRowProps) {
  const ageId = useId();
  const { summary } = node;
  const { chat } = summary;
  const title = studioThreadTitle(chat);
  const isMain = level === 1;
  const line = studioThreadOwnLine(node);
  // The header counts what is at work in the main thread's tree, and a turning ring says "Working".
  const isSaidElsewhere = isMain
    ? line?.isOwn === false && !isStudioLimitWait(node.wait)
    : line?.tone === "working";
  const stateLine = isSaidElsewhere ? null : line;
  const detail = isMain
    ? null
    : (studioThreadDetail(
        chat,
        codebases.filter((codebase) => codebase.codebaseId === chat.codebaseId),
        chat.lastTarget === null ? null : studioTargetLabel(chat.lastTarget, capabilities),
      )?.short ?? null);
  const place = isHere ? "You are here" : isMain ? "Main thread" : null;
  const under = level - 1 > deepestIndent && parentTitle !== null ? `under ${parentTitle}` : null;
  // The line has room for two things: with "under …", what is quiet gives way.
  const shownLine =
    place !== null && under !== null && stateLine?.tone === "quiet" ? null : stateLine;
  /** Too long to keep whole beside anything: it says which AI, and until when. */
  const isLimitWait = shownLine !== null && isStudioLimitWait(node.wait) && !shownLine.isOwn;
  const saidCount = [place, shownLine, under].filter((part) => part !== null).length;
  const words = [
    ...(place === null ? [] : [{ text: place, className: "shrink-0" }]),
    ...(shownLine === null
      ? []
      : [
          {
            text: shownLine.words,
            title: shownLine.title ?? undefined,
            className: cn(
              isLimitWait ? "truncate" : "shrink-0",
              studioLineToneClass[shownLine.tone],
            ),
          },
        ]),
    ...(detail === null || saidCount > 1 || isLimitWait
      ? []
      : [
          {
            text: detail,
            title: detail,
            className: under === null ? "truncate" : "max-w-3/5 shrink-0",
          },
        ]),
    ...(under === null ? [] : [{ text: under, title: under, className: "truncate" }]),
  ];
  const isOneLine = isDone && !isHere;
  const changedMs = studioTimeMs(chat.updatedAt);
  const isTicking = isStudioRunAtWork(summary.activeRunStatus);
  const canStop = canStopStudioThread(node);
  // What it needs, and what its run waits for, `studioThreadSpokenWords` says in full.
  const isSaid =
    node.wait !== null ||
    studioNeedsAnything(studioNeedsYou(summary, node.heldMail, node.isPaused));
  const spoken = [
    title,
    isMain ? "main thread" : null,
    isSaid ? null : (line?.words.toLowerCase() ?? (isDone ? "done" : null)),
    ...studioThreadSpokenWords(node),
    detail,
    under,
  ].filter((part) => part !== null);
  return (
    <div
      role="treeitem"
      tabIndex={isTabStop ? 0 : -1}
      data-studio-thread-row=""
      data-studio-thread-item={studioThreadRowKey(chat.chatId)}
      aria-level={level}
      aria-posinset={position}
      aria-setsize={setSize}
      aria-current={isHere ? "page" : undefined}
      aria-label={spoken.join(", ")}
      aria-describedby={isTicking || isMain ? undefined : ageId}
      onClick={(event) => onOpen(chat.chatId, event.currentTarget)}
      className="group/row flex outline-none"
    >
      <Indent level={level} />
      <div
        className={cn(
          rowBoxClass,
          isOneLine ? "h-8" : "h-13",
          isHere ? "bg-sidebar-accent" : "group-hover/row:bg-accent",
        )}
      >
        <RowStatus node={node} isMain={isMain} isDone={isDone} />
        <span className="flex min-w-0 flex-1 flex-col gap-0.5">
          <span
            className={cn("truncate", isOneLine ? "text-muted-foreground" : "font-medium")}
            title={title}
          >
            {title}
          </span>
          {isOneLine || words.length === 0 ? null : (
            <span className="flex min-w-0 text-xs text-muted-foreground">
              {words.map((part, index) => (
                <span key={part.text} className={cn("flex min-w-0", part.className)}>
                  {index === 0 ? null : <span className="shrink-0 whitespace-pre"> · </span>}
                  <span className="truncate" title={part.title}>
                    {part.text}
                  </span>
                </span>
              ))}
            </span>
          )}
        </span>
        <span className="relative flex min-w-6 shrink-0 items-center justify-end text-xs text-muted-foreground tabular-nums">
          <span
            className={cn(
              canStop &&
                "group-hover/row:opacity-0 group-has-[:focus-visible]/row:opacity-0 group-focus-visible/row:opacity-0",
            )}
          >
            {isTicking ? (
              <StudioThreadRunTimer chatId={chat.chatId} />
            ) : isMain || changedMs === null ? null : (
              <span id={ageId}>{compactRelativeTime(changedMs, now)}</span>
            )}
          </span>
          {canStop ? (
            <Button
              type="button"
              variant="ghost"
              size="icon-xs"
              tabIndex={isTabStop ? 0 : -1}
              aria-label={studioStopThreadLabel(node)}
              title="Stop"
              onClick={(event) => {
                event.stopPropagation();
                stopStudioThread(chat.chatId);
              }}
              className="absolute right-0 opacity-0 group-hover/row:opacity-100 group-focus-visible/row:opacity-100 hover:bg-foreground/10 focus-visible:opacity-100"
            >
              <SquareIcon aria-hidden="true" className="fill-current" />
            </Button>
          ) : null}
        </span>
      </div>
    </div>
  );
}, drawTheSame);

/** "3 done": opens the finished threads in place, under it. */
function DoneLine({
  row,
  isTabStop,
}: {
  readonly row: StudioThreadPaneRow & { readonly kind: "done_line" };
  readonly isTabStop: boolean;
}) {
  const { parent, done, isOpen } = row;
  if (parent === null) return null;
  return (
    <div
      role="treeitem"
      tabIndex={isTabStop ? 0 : -1}
      data-studio-thread-row=""
      data-studio-thread-item={row.key}
      aria-level={row.level}
      aria-posinset={row.position}
      aria-setsize={row.setSize}
      aria-expanded={isOpen}
      aria-label={`${done.length} done, ${done.length === 1 ? "thread" : "threads"} inside ${parent.title}`}
      onClick={() => setStudioThreadFold("pane_done", parent.chatId, !isOpen)}
      className="group/row flex outline-none"
    >
      <Indent level={row.level} />
      <div className={cn(rowBoxClass, "h-10 group-hover/row:bg-accent")}>
        <CheckIcon aria-hidden="true" className="size-3.5 shrink-0 text-connected" />
        <span className="min-w-0 flex-1 truncate">{done.length} done</span>
        <ChevronRightIcon
          aria-hidden="true"
          className={cn(
            "size-3.5 shrink-0 text-muted-foreground transition-transform motion-reduce:transition-none",
            isOpen && "rotate-90",
          )}
        />
      </div>
    </div>
  );
}

const itemOf = (tree: HTMLElement | null, key: string): HTMLElement | null =>
  tree?.querySelector<HTMLElement>(`[data-studio-thread-item="${CSS.escape(key)}"]`) ?? null;

/** Keeps the keyboard's place when the row it is on goes (`studioThreadPaneFocusAfter`). */
const useKeptRowFocus = (
  tree: RefObject<HTMLElement | null>,
  rows: ReadonlyArray<StudioThreadPaneRow>,
) => {
  const focusedKeyRef = useRef<string | null>(null);
  const before = useRef(rows);
  useLayoutEffect(() => {
    const rowsBefore = before.current;
    before.current = rows;
    const key = focusedKeyRef.current;
    const active = document.activeElement;
    if (key === null || (active !== null && active !== document.body)) return;
    focusedKeyRef.current = null;
    const next = studioThreadPaneFocusAfter(rowsBefore, rows, key);
    if (next !== null) itemOf(tree.current, next)?.focus();
  });
  return focusedKeyRef;
};

/** Where a tree was scrolled to, and with which thread open. */
export interface StudioTreePlace {
  readonly mainId: string;
  readonly openChatId: string;
  readonly top: number;
}

/**
 * Every thread of the open thread's tree, the main one at the top, at every
 * depth (`studioThreadPaneRows`). For the keyboard and a screen reader it is
 * a tree with one tab stop; a row's level is its real depth, also where the
 * indent no longer grows.
 */
export const StudioThreadTree = memo(function StudioThreadTree({
  placeRef,
}: {
  readonly placeRef: RefObject<StudioTreePlace | null>;
}) {
  const main = useStudioStore(openStudioTree);
  const openChatId = useStudioStore((s) => s.selectedChatId);
  return main === null || openChatId === null ? null : (
    <TreeRows main={main} openChatId={openChatId} placeRef={placeRef} />
  );
});

/** Enter and Space open the row with the focus; the rest walks the tree. */
const moveOrOpen = (event: KeyboardEvent<HTMLElement>): void => {
  const { target } = event;
  const isRow = target instanceof HTMLElement && target.matches("[data-studio-thread-row]");
  if (isRow && (event.key === "Enter" || event.key === " ")) {
    event.preventDefault();
    target.click();
    return;
  }
  moveInStudioThreads(event);
};

function TreeRows({
  main,
  openChatId,
  placeRef,
}: {
  readonly main: StudioThreadNode;
  readonly openChatId: string;
  /** Kept by the caller, so that the tree comes back where it was. */
  readonly placeRef: RefObject<StudioTreePlace | null>;
}) {
  const mainId = main.summary.chat.chatId;
  const codebases = useStudioStore((s) => s.codebases);
  const capabilities = useStudioStore((s) => s.capabilities);
  const isDoneOpen = useStudioPaneDoneFolds();
  const now = useNow(60_000);
  const scroller = useRef<HTMLDivElement>(null);
  const rows = studioThreadPaneRows(main, openChatId, isDoneOpen);
  const focusedKeyRef = useKeptRowFocus(scroller, rows);
  const [lastFocused, setLastFocused] = useState<string | null>(null);
  const tabStop = rows.some((row) => row.key === lastFocused)
    ? lastFocused
    : studioThreadRowKey(openChatId);

  // Only this list scrolls: `scrollIntoView` would also shift the pane while it slides in.
  useLayoutEffect(() => {
    const box = scroller.current;
    if (box === null) return;
    const place = placeRef.current?.mainId === mainId ? placeRef.current : null;
    placeRef.current = { mainId, openChatId, top: place?.top ?? 0 };
    if (place !== null) box.scrollTop = place.top;
    if (place?.openChatId === openChatId) return;
    const row = itemOf(box, studioThreadRowKey(openChatId));
    if (row === null) return;
    const seen = box.getBoundingClientRect();
    const { top, bottom } = row.getBoundingClientRect();
    if (top < seen.top) box.scrollTop -= seen.top - top;
    else if (bottom > seen.bottom) box.scrollTop += bottom - seen.bottom;
  }, [mainId, openChatId, placeRef]);

  const open = useCallback((chatId: string, row: HTMLElement) => {
    if (isRightAfterStudioStop(chatId)) return;
    // Too narrow for both, the pane lies over the thread it would open.
    const coversThread = row.closest('[data-preview-layout="compact"]') !== null;
    if (coversThread) leaveStudioWorkPane();
    openThreadFromStudioPane(chatId, !coversThread);
  }, []);

  return (
    <div
      ref={scroller}
      onScroll={(event) => {
        placeRef.current = { mainId, openChatId, top: event.currentTarget.scrollTop };
      }}
      className="min-h-0 flex-1 overflow-y-auto px-3 py-3.5"
    >
      <div
        role="tree"
        aria-label={`Threads in ${studioThreadTitle(main.summary.chat)}`}
        onKeyDown={moveOrOpen}
        onFocus={(event) => {
          const key =
            event.target
              .closest("[data-studio-thread-item]")
              ?.getAttribute("data-studio-thread-item") ?? null;
          focusedKeyRef.current = key;
          setLastFocused(key);
        }}
        onBlur={(event) => {
          focusedKeyRef.current = null;
          // Back in with Tab, it starts at the open thread again.
          if (!event.currentTarget.contains(event.relatedTarget)) setLastFocused(null);
        }}
      >
        {rows.map((row) =>
          row.kind === "done_line" ? (
            <DoneLine key={row.key} row={row} isTabStop={row.key === tabStop} />
          ) : (
            <ThreadRow
              key={row.key}
              node={row.node}
              level={row.level}
              position={row.position}
              setSize={row.setSize}
              parentTitle={row.parent?.title ?? null}
              isDone={row.isDone}
              isHere={row.node.summary.chat.chatId === openChatId}
              isTabStop={row.key === tabStop}
              now={now}
              codebases={codebases}
              capabilities={capabilities}
              onOpen={open}
            />
          ),
        )}
      </div>
    </div>
  );
}
