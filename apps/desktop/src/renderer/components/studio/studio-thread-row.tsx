import type { RunnerProviderCapability, StudioProject, StudioProjectCodebase } from "@zeke/shared";
import {
  studioThreadInsideStaysMessage,
  studioWorktreeBoundMessage,
} from "@zeke/shared/studioState";
import { CheckIcon, ChevronRightIcon, GitBranchIcon, LoaderCircleIcon } from "lucide-react";
import { memo, useEffect, useId, useMemo, useRef } from "react";
import { compactRelativeTime } from "../../lib/relativeTime.ts";
import { studioTimeMs } from "../../lib/studioActivityBursts.ts";
import { modelLabelFor } from "../../lib/studioModels.ts";
import {
  activeProjectIdOf,
  studioNeedsAnything,
  studioThreadDetail,
  studioThreadTitle,
} from "../../lib/studioProjects.ts";
import { useStudioStore } from "../../lib/studioStore.ts";
import { setStudioThreadFold } from "../../lib/studioThreadFolds.ts";
import { moveStudioThread, studioThreadMoveOf } from "../../lib/studioThreadMove.ts";
import {
  isStudioRunAtWork,
  studioThreadLine,
  type StudioThreadLine,
  type StudioThreadNode,
  studioThreadSpokenWords,
} from "../../lib/studioThreadTree.ts";
import { cn } from "../../lib/utils.ts";
import { RowMenu } from "../docs-sidebar-rows.tsx";
import {
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuSub,
  DropdownMenuSubContent,
  DropdownMenuSubTrigger,
} from "../ui/dropdown-menu.tsx";
import { StudioThreadDiffCounts } from "./studio-changes-chrome.tsx";
import { StudioCopyIdItem } from "./studio-copy-id.tsx";
import { StudioElapsedTimer } from "./studio-elapsed-timer.tsx";
import { StudioInlineTitleInput } from "./studio-inline-title.tsx";
import { StudioProjectBadge } from "./studio-project-badge.tsx";
import { StudioNeedsYouMark, studioRowClass } from "./studio-sidebar-parts.tsx";

/** What every row of the sidebar shares. Keep it the same object, or every row redraws. */
export interface StudioThreadRowContext {
  readonly projects: ReadonlyArray<StudioProject>;
  /** The folders a thread of that project could work in; for `null`, the personal ones. */
  readonly codebasesOf: (projectId: string | null) => ReadonlyArray<StudioProjectCodebase>;
  readonly capabilities: ReadonlyArray<RunnerProviderCapability>;
  readonly onOpen: (chatId: string) => void;
  readonly onDelete: (chatId: string, title: string) => void;
  /** The thread whose title is being edited, or `null` once it is not. */
  readonly onRename: (chatId: string | null) => void;
}

/**
 * How long a working thread has been at it. It reads the run from
 * `activeRuns` itself, so a run starting re-renders this row only, and the
 * once-a-second tick stays inside `StudioElapsedTimer`.
 */
export function StudioThreadRunTimer({ chatId }: { readonly chatId: string }) {
  const startedAt = useStudioStore((s) => {
    const run = s.activeRuns.find((item) => item.chatId === chatId);
    return run === undefined ? null : (run.startedAt ?? run.createdAt);
  });
  const sinceMs = studioTimeMs(startedAt);
  return sinceMs === null ? null : <StudioElapsedTimer sinceMs={sinceMs} />;
}

export const studioLineToneClass: Readonly<Record<StudioThreadLine["tone"], string>> = {
  working: "text-working",
  approval: "text-mention",
  answer: "text-needs-answer",
  interrupted: "text-mention",
  failed: "text-pill-danger-foreground",
  messages: "text-mention",
  quiet: "",
};

/** An agent at work in a thread. */
export function StudioWorkingRing() {
  return (
    <LoaderCircleIcon
      aria-hidden="true"
      data-studio-thread-working=""
      className="size-3.5 animate-spin text-working motion-reduce:animate-none"
    />
  );
}

/** The slot before the title: what it needs from the person, else that it is at work. */
function StudioThreadStatus({ node }: { readonly node: StudioThreadNode }) {
  return (
    <span aria-hidden="true" className="flex w-3.5 shrink-0 items-center justify-center">
      {studioNeedsAnything(node.needs) ? (
        <StudioNeedsYouMark needs={node.needs} />
      ) : node.isWorking ? (
        <StudioWorkingRing />
      ) : null}
    </span>
  );
}

/** Opens and folds what is inside a main thread, over the slot its status would take. */
function StudioThreadFoldButton({
  chatId,
  title,
  open,
}: {
  readonly chatId: string;
  readonly title: string;
  readonly open: boolean;
}) {
  return (
    <button
      type="button"
      data-studio-thread-fold=""
      aria-expanded={open}
      aria-label={`${open ? "Hide" : "Show"} threads inside ${title}`}
      onClick={() => setStudioThreadFold("threads", chatId, !open)}
      className={cn(
        "absolute top-1/2 left-[5px] flex size-6 -translate-y-1/2 items-center justify-center rounded-sm text-muted-foreground hover:bg-foreground/10 hover:text-foreground",
        "focus-visible:outline-2 focus-visible:outline-ring",
      )}
    >
      <ChevronRightIcon
        aria-hidden="true"
        className={cn("size-3.5 transition-transform", open && "rotate-90")}
      />
    </button>
  );
}

/** Shown under the pointer, on keyboard focus, and while its menu is open. */
const menuShownClass =
  "group-hover/row:opacity-100 group-has-[:focus-visible]/row:opacity-100 aria-expanded:opacity-100";
/** What the menu button takes the place of, hidden at those same times; it keeps its room. */
const menuHidesClass =
  "group-hover/row:opacity-0 group-has-[:focus-visible]/row:opacity-0 group-has-[[aria-haspopup][aria-expanded=true]]/row:opacity-0";

const rowButtonOf = (chatId: string): HTMLElement | null =>
  document.querySelector(`button[data-studio-thread-row="${CSS.escape(chatId)}"]`);

/** Its row goes elsewhere in the list, and the keyboard with it. */
const moveAndFollow = async (chatId: string, to: string | null): Promise<void> => {
  await moveStudioThread(chatId, to);
  requestAnimationFrame(() => {
    // The row it left may have handed the focus to another one; anything else is the person's doing.
    const active = document.activeElement;
    const isInList = active?.matches("[data-studio-thread-row], [data-studio-done]") === true;
    if (active !== null && active !== document.body && !isInList) return;
    // A thread that is done may be folded away where it went.
    (rowButtonOf(chatId) ?? (to === null ? null : rowButtonOf(to)))?.focus();
  });
};

/** A thread's ⋯ menu. Settle and Move say what they mean for the threads around it. */
function StudioThreadMenuItems({
  node,
  projects,
  onRename,
  onMove,
  onDelete,
}: {
  readonly node: StudioThreadNode;
  readonly projects: ReadonlyArray<StudioProject>;
  readonly onRename: () => void;
  /** Under that thread, or out of the one it is in. */
  readonly onMove: (to: string | null) => void;
  readonly onDelete: () => void;
}) {
  const actions = useStudioStore((s) => s.actions);
  const busyAction = useStudioStore((s) => s.busyAction);
  const { chat } = node.summary;
  const currentProjectId = activeProjectIdOf(chat.projectId, projects);
  const insideCount = node.inside.total;
  // The menu is open for a moment only, so it may look through the list.
  const chats = useStudioStore((s) => s.chats);
  const move = studioThreadMoveOf(node.summary, chats);
  const staysWhy =
    chat.parentChatId !== null
      ? studioThreadInsideStaysMessage
      : chat.worktreePath !== null
        ? studioWorktreeBoundMessage
        : null;
  return (
    <>
      <DropdownMenuItem onSelect={onRename}>Rename</DropdownMenuItem>
      <StudioCopyIdItem id={chat.chatId} />
      <DropdownMenuItem
        disabled={busyAction}
        onSelect={() => {
          void actions.archiveChat(chat.chatId);
        }}
        {...(insideCount === 0
          ? {}
          : {
              description:
                insideCount === 1
                  ? "The thread inside it stays in the list."
                  : `The ${insideCount} threads inside it stay in the list.`,
            })}
      >
        Settle
      </DropdownMenuItem>
      {staysWhy !== null ? (
        <DropdownMenuItem disabled description={staysWhy}>
          Move to project
        </DropdownMenuItem>
      ) : (
        <DropdownMenuSub>
          <DropdownMenuSubTrigger>Move to project</DropdownMenuSubTrigger>
          <DropdownMenuSubContent aria-label="Move to project" className="w-56">
            {projects.map((project) => (
              <DropdownMenuItem
                key={project.projectId}
                label={project.name}
                disabled={project.projectId === currentProjectId}
                onSelect={() => {
                  void actions.moveChatToProject(chat.chatId, project.projectId);
                }}
              >
                <StudioProjectBadge name={project.name} tintIndex={project.tintIndex} />
                <span className="min-w-0 flex-1 truncate">{project.name}</span>
                {project.projectId === currentProjectId ? (
                  <CheckIcon aria-hidden="true" className="text-muted-foreground" />
                ) : null}
              </DropdownMenuItem>
            ))}
            {projects.length > 0 ? <DropdownMenuSeparator /> : null}
            <DropdownMenuItem
              label="No project"
              disabled={currentProjectId === null}
              onSelect={() => {
                void actions.moveChatToProject(chat.chatId, null);
              }}
            >
              <span className="min-w-0 flex-1 truncate">No project</span>
              {currentProjectId === null ? (
                <CheckIcon aria-hidden="true" className="text-muted-foreground" />
              ) : null}
            </DropdownMenuItem>
          </DropdownMenuSubContent>
        </DropdownMenuSub>
      )}
      {move === null ? null : (
        <DropdownMenuItem
          label={move.label}
          disabled={busyAction}
          description={move.description}
          onSelect={() => onMove(move.to)}
        >
          <span className="truncate" title={move.label}>
            {move.label}
          </span>
        </DropdownMenuItem>
      )}
      <DropdownMenuSeparator />
      <DropdownMenuItem variant="destructive" disabled={busyAction} onSelect={onDelete}>
        Delete
      </DropdownMenuItem>
    </>
  );
}

/**
 * How a thread's row is drawn: a main thread's two lines, the smaller two of
 * one inside it, or the single quiet line of one that is done.
 */
export type StudioThreadRowShape = "main" | "inside" | "done";

const shapes: Readonly<
  Record<
    StudioThreadRowShape,
    { readonly row: string; readonly title: string; readonly menu: string }
  >
> = {
  main: { row: "h-14 px-2.5", title: "text-sm tracking-[-0.015em]", menu: "top-[7px]" },
  inside: {
    row: "h-[50px] px-[9px]",
    title: "text-detail font-medium tracking-[-0.015em]",
    menu: "top-1",
  },
  done: { row: "h-8 px-[9px]", title: "text-detail text-muted-foreground", menu: "top-1" },
};

/**
 * One thread in the sidebar: opens it, and its ⋯ menu offers Rename (in
 * place), Settle, Move to project, and Delete (after a confirmation the
 * sidebar shows). Two lines: its status, title and age, then its state and
 * detail (`studioThreadLine`, `studioThreadDetail`) with the lines it changed.
 * The age's room is never narrower than the menu button that takes its place,
 * so nothing moves under the pointer. Screen readers get the detail as the
 * row's description, which keeps its name to the title, what needs the person
 * and what is at work inside.
 */
export const StudioThreadRow = memo(function StudioThreadRow({
  node,
  shape,
  current,
  strong,
  fold,
  renaming,
  now,
  context,
}: {
  readonly node: StudioThreadNode;
  readonly shape: StudioThreadRowShape;
  /** `page` when this thread is open, `true` when it stands for a deeper one that is. */
  readonly current: "page" | "true" | undefined;
  /** The open thread is this one or inside it. */
  readonly strong: boolean;
  /** Whether what is inside it shows; missing for a thread that folds nothing. */
  readonly fold?: boolean | undefined;
  /** Its title is a field for now. */
  readonly renaming: boolean;
  /** The time its age is told at, in epoch milliseconds. */
  readonly now: number;
  readonly context: StudioThreadRowContext;
}) {
  const actions = useStudioStore((s) => s.actions);
  const wrapper = useRef<HTMLDivElement>(null);
  const { summary } = node;
  const { chat } = summary;
  const { capabilities, codebasesOf } = context;
  const title = studioThreadTitle(chat);
  const modelLabel = useMemo(
    () =>
      chat.lastTarget === null
        ? null
        : modelLabelFor(chat.lastTarget.provider, chat.lastTarget.model, capabilities),
    [chat.lastTarget, capabilities],
  );
  const line = studioThreadLine(node, shape === "main" ? "main" : "inside");
  const known =
    line?.isOwn === false
      ? null
      : studioThreadDetail(chat, codebasesOf(chat.projectId), modelLabel);
  // A row inside another has less room: after its state, only the repo is worth it.
  const detail = shape === "inside" && line !== null && known?.kind === "model" ? null : known;
  const oneLine = shape === "done" || (line === null && detail === null);
  const changedMs = studioTimeMs(node.changedAt);
  const ageId = useId();
  const detailId = useId();
  const isCurrent = current !== undefined;

  // Opened from elsewhere, its row may be out of sight.
  useEffect(() => {
    if (isCurrent) {
      wrapper.current?.scrollIntoView?.({ block: "nearest" });
    }
  }, [isCurrent]);

  const showsBranch = line === null && detail?.kind === "branch";
  const detailWords =
    detail === null ? null : (
      <>
        {showsBranch ? <GitBranchIcon aria-hidden="true" className="mr-1 size-3 shrink-0" /> : null}
        <span
          title={detail.kind === "branch" ? `${detail.short} · ${detail.text}` : undefined}
          className={cn("truncate", showsBranch && "font-mono")}
        >
          {line === null ? detail.text : detail.short}
        </span>
      </>
    );

  const look = shapes[shape];
  const titleClass = cn(
    look.title,
    strong && shape === "main" && "font-semibold",
    isCurrent && "text-sidebar-foreground",
  );
  // The dot beside a thread already says it was interrupted; a fold button takes the dot's place.
  const lineClass =
    line === null || (line.tone === "interrupted" && fold === undefined)
      ? ""
      : studioLineToneClass[line.tone];
  const lineTitle =
    line === null
      ? undefined
      : (line.title ?? (line.more === null ? undefined : `${line.words} · ${line.more.words}`));
  const secondLine = oneLine ? null : (
    <span className="flex min-w-0 items-center gap-2 text-xs">
      <span
        id={detailId}
        aria-hidden="true"
        className="flex min-w-0 flex-1 items-center text-muted-foreground"
      >
        {line === null ? null : (
          <span
            title={lineTitle}
            className={cn(line.isOwn || line.more !== null ? "shrink-0" : "truncate", lineClass)}
          >
            {line.words}
          </span>
        )}
        {line?.more == null ? null : (
          <>
            <span className="shrink-0 whitespace-pre"> · </span>
            <span title={lineTitle} className={cn("truncate", studioLineToneClass[line.more.tone])}>
              {line.more.words}
            </span>
          </>
        )}
        {line !== null && line.more === null && detail !== null ? (
          <span className="shrink-0 whitespace-pre"> · </span>
        ) : null}
        {line?.more == null ? detailWords : null}
      </span>
      <StudioThreadDiffCounts chatId={chat.chatId} />
    </span>
  );
  const slot =
    fold === undefined && shape !== "done" ? (
      <StudioThreadStatus node={node} />
    ) : (
      <span aria-hidden="true" className="w-3.5 shrink-0" />
    );
  const foldButton =
    fold === undefined ? null : (
      <StudioThreadFoldButton chatId={chat.chatId} title={title} open={fold} />
    );

  if (renaming) {
    return (
      <div
        className={cn(
          "relative flex items-center gap-2 rounded-lg",
          look.row,
          isCurrent && "bg-sidebar-accent",
        )}
      >
        {foldButton}
        {slot}
        <span className="flex min-w-0 flex-1 flex-col gap-0.5">
          {/* The title's own line: the field's edge and ring stay clear of the line below. */}
          <span className="flex h-5 items-center">
            <StudioInlineTitleInput
              initial={title}
              label={`Rename ${title}`}
              className={cn(
                "-mr-1 -ml-[9px] h-6 w-auto flex-1 focus-visible:ring-1 focus-visible:ring-inset",
                titleClass,
              )}
              onCommit={(next) => actions.renameChat(chat.chatId, next)}
              onDone={() => context.onRename(null)}
            />
          </span>
          {secondLine}
        </span>
      </div>
    );
  }

  const spoken = studioThreadSpokenWords(node);
  return (
    <div ref={wrapper} className="group/row relative">
      {foldButton}
      <button
        type="button"
        data-studio-thread-row={chat.chatId}
        aria-current={current}
        aria-describedby={`${detailId} ${ageId}`}
        onClick={(event) => {
          context.onOpen(chat.chatId);
          if (
            event.target instanceof Element &&
            event.target.closest("[data-studio-diff-counts]") !== null
          ) {
            actions.openDiffPane(chat.chatId);
          }
        }}
        className={cn(studioRowClass, "gap-2", look.row)}
      >
        {slot}
        <span className="flex min-w-0 flex-1 flex-col gap-0.5">
          <span className="flex min-w-0 items-center gap-2">
            <span dir="auto" className={cn("min-w-0 flex-1 truncate", titleClass)}>
              {title}
            </span>
            {spoken.length === 0 ? null : <span className="sr-only">, {spoken.join(", ")}</span>}
            <span
              aria-hidden="true"
              className={cn(
                "flex min-w-6 shrink-0 justify-end text-xs text-muted-foreground tabular-nums",
                menuHidesClass,
              )}
            >
              {isStudioRunAtWork(summary.activeRunStatus) ? (
                <StudioThreadRunTimer chatId={chat.chatId} />
              ) : changedMs !== null ? (
                <span id={ageId}>
                  {shape === "main" && node.inside.running > 0
                    ? "now"
                    : compactRelativeTime(changedMs, now)}
                </span>
              ) : null}
            </span>
          </span>
          {secondLine}
        </span>
      </button>
      <RowMenu
        label={`Actions for ${title}`}
        align="end"
        // Level with the title, over the age, which it takes the place of.
        className={cn(
          "absolute right-1.5 text-muted-foreground opacity-0 hover:bg-foreground/10",
          oneLine && shape === "main" ? "top-4" : look.menu,
          menuShownClass,
        )}
      >
        {(then) => (
          <StudioThreadMenuItems
            node={node}
            projects={context.projects}
            onRename={() => then(() => context.onRename(chat.chatId))}
            onMove={(to) => then(() => void moveAndFollow(chat.chatId, to))}
            onDelete={() => then(() => context.onDelete(chat.chatId, title))}
          />
        )}
      </RowMenu>
    </div>
  );
});
