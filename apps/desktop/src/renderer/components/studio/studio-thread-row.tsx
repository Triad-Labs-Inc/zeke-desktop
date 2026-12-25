import type { StudioProject, StudioProjectCodebase } from "@zeke/shared";
import { studioWorktreeBoundMessage } from "@zeke/shared/studioState";
import { unreadCountWords } from "@zeke/shared/unreadCounts";
import { CheckIcon, GitBranchIcon, LoaderCircleIcon } from "lucide-react";
import { useId } from "react";
import type { StudioChatSummary } from "../../../studioIpc.ts";
import { compactRelativeTime } from "../../lib/relativeTime.ts";
import { studioTimeMs } from "../../lib/studioActivityBursts.ts";
import {
  activeProjectIdOf,
  studioNeedsYou,
  studioThreadDetail,
  studioThreadTitle,
} from "../../lib/studioProjects.ts";
import { studioRunWaitWords } from "../../lib/studioRunWaits.ts";
import { useStudioStore } from "../../lib/studioStore.ts";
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
import { StudioElapsedTimer } from "./studio-elapsed-timer.tsx";
import { StudioInlineTitleInput } from "./studio-inline-title.tsx";
import { StudioProjectBadge } from "./studio-project-badge.tsx";
import { StudioNeedsYouMark, studioRowClass } from "./studio-sidebar-parts.tsx";

/**
 * How long a working thread has been at it. It reads the run from
 * `activeRuns` itself, so a run starting re-renders this row only, and the
 * once-a-second tick stays inside `StudioElapsedTimer`.
 */
function StudioThreadRunTimer({ chatId }: { readonly chatId: string }) {
  const startedAt = useStudioStore((s) => {
    const run = s.activeRuns.find((item) => item.chatId === chatId);
    return run === undefined ? null : (run.startedAt ?? run.createdAt);
  });
  const sinceMs = studioTimeMs(startedAt);
  return sinceMs === null ? null : <StudioElapsedTimer sinceMs={sinceMs} />;
}

/** What a thread is doing, in the words before its detail; `null` at rest. */
const stateOf = (
  summary: StudioChatSummary,
  hasHeldMail: boolean,
  waitWords: string | null,
): { readonly words: string; readonly title?: string; readonly className: string } | null => {
  if (summary.pendingApprovalCount > 0 || summary.activeRunStatus === "waiting_approval") {
    return { words: "Needs approval", className: "text-mention" };
  }
  switch (summary.activeRunStatus) {
    case null:
      if (summary.hasInterruptedRun) {
        return { words: "Interrupted", className: "" };
      }
      return hasHeldMail ? { words: "Message waiting", className: "text-mention" } : null;
    case "queued":
      return waitWords === null
        ? { words: "Queued", className: "" }
        : { words: "Waiting", title: waitWords, className: "" };
    case "cancelling":
      return { words: "Stopping…", className: "" };
    default:
      return { words: "Working", className: "text-working" };
  }
};

/** The slot before the title: what needs the person (`StudioNeedsYouMark`), else at work. */
function StudioThreadStatus({
  summary,
  hasHeldMail,
  isWaiting,
}: {
  readonly summary: StudioChatSummary;
  readonly hasHeldMail: boolean;
  /** It waits its turn, so nothing works yet. */
  readonly isWaiting: boolean;
}) {
  return (
    <span aria-hidden="true" className="flex w-3.5 shrink-0 items-center justify-center">
      {summary.pendingApprovalCount === 0 && summary.activeRunStatus !== null && !isWaiting ? (
        <LoaderCircleIcon
          data-studio-thread-working=""
          className="size-3.5 animate-spin text-working motion-reduce:animate-none"
        />
      ) : hasHeldMail &&
        !isWaiting &&
        summary.pendingApprovalCount === 0 &&
        !summary.hasInterruptedRun ? (
        <span
          title="Messages from other threads are waiting for you"
          className="size-1.5 rounded-full bg-clay"
        />
      ) : (
        <StudioNeedsYouMark needs={studioNeedsYou([summary])} />
      )}
    </span>
  );
}

/** Shown under the pointer, on keyboard focus, and while its menu is open. */
const menuShownClass =
  "group-hover/row:opacity-100 group-has-[:focus-visible]/row:opacity-100 aria-expanded:opacity-100";
/** What the menu button takes the place of, hidden at those same times; it keeps its room. */
const menuHidesClass =
  "group-hover/row:opacity-0 group-has-[:focus-visible]/row:opacity-0 group-has-[[aria-expanded=true]]/row:opacity-0";

/**
 * One thread in the sidebar: opens it, and its ⋯ menu offers Rename (in
 * place), Settle, Move to project, and Delete (after a confirmation the
 * sidebar shows). Two lines: its status, title and age, then its state and
 * detail (`studioThreadDetail`) with the lines it changed. The age's room is
 * never narrower than the menu button that takes its place, so nothing moves
 * under the pointer. Screen readers get the detail as the row's description,
 * which keeps its name to the title and what needs the person.
 */
export function StudioThreadRow({
  summary,
  selected,
  projects,
  codebases,
  modelLabel,
  now,
  onOpen,
  onDelete,
  renaming,
  onRename,
}: {
  readonly summary: StudioChatSummary;
  readonly selected: boolean;
  readonly projects: ReadonlyArray<StudioProject>;
  /** The folders this thread could work in: its project's, or without one the personal ones. */
  readonly codebases: ReadonlyArray<StudioProjectCodebase>;
  /** The model it last ran on, or `null` before its first. */
  readonly modelLabel: string | null;
  /** The time its age is told at, in epoch milliseconds. */
  readonly now: number;
  readonly onOpen: () => void;
  readonly onDelete: (chatId: string, title: string) => void;
  /** Its title is a field now. The sidebar holds which row's is, to keep that row in sight. */
  readonly renaming: boolean;
  readonly onRename: (chatId: string | null) => void;
}) {
  const actions = useStudioStore((s) => s.actions);
  const busyAction = useStudioStore((s) => s.busyAction);
  const hasHeldMail = useStudioStore((s) => (s.heldMailByChat[summary.chat.chatId] ?? 0) > 0);
  const waitWords = useStudioStore((s) =>
    studioRunWaitWords(
      s,
      s.activeRuns.find((item) => item.chatId === summary.chat.chatId),
    ),
  );
  const { chat } = summary;
  const title = studioThreadTitle(chat);
  const currentProjectId = activeProjectIdOf(chat.projectId, projects);
  const state = stateOf(summary, hasHeldMail, waitWords);
  const detail = studioThreadDetail(chat, codebases, modelLabel);
  const oneLine = state === null && detail === null;
  const changedMs = studioTimeMs(chat.updatedAt);
  const ageId = useId();
  const detailId = useId();

  const showsBranch = state === null && detail?.kind === "branch";
  const detailWords =
    detail === null ? null : (
      <>
        {showsBranch ? <GitBranchIcon aria-hidden="true" className="mr-1 size-3 shrink-0" /> : null}
        <span
          title={detail.kind === "branch" ? `${detail.short} · ${detail.text}` : undefined}
          className={cn("truncate", showsBranch && "font-mono")}
        >
          {state === null ? detail.text : detail.short}
        </span>
      </>
    );

  const titleClass = cn("text-sm tracking-[-0.015em]", selected && "font-semibold");
  const secondLine = oneLine ? null : (
    <span className="flex min-w-0 items-center gap-2 text-xs">
      <span
        id={detailId}
        aria-hidden="true"
        className="flex min-w-0 flex-1 items-center text-muted-foreground"
      >
        {state === null ? null : (
          <span title={state.title} className={cn("shrink-0", state.className)}>
            {state.words}
          </span>
        )}
        {state !== null && detail !== null ? (
          <span className="shrink-0 whitespace-pre"> · </span>
        ) : null}
        {detailWords}
      </span>
      <StudioThreadDiffCounts chatId={chat.chatId} />
    </span>
  );

  if (renaming) {
    return (
      <li
        className={cn(
          "flex h-14 items-center gap-2 rounded-lg px-2.5",
          selected && "bg-sidebar-accent",
        )}
      >
        <StudioThreadStatus
          summary={summary}
          hasHeldMail={hasHeldMail}
          isWaiting={waitWords !== null}
        />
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
              onDone={() => onRename(null)}
            />
          </span>
          {secondLine}
        </span>
      </li>
    );
  }

  return (
    <li className="group/row relative">
      <button
        type="button"
        aria-current={selected ? "page" : undefined}
        aria-describedby={`${detailId} ${ageId}`}
        onClick={(event) => {
          onOpen();
          if (
            event.target instanceof Element &&
            event.target.closest("[data-studio-diff-counts]") !== null
          ) {
            actions.openDiffPane(chat.chatId);
          }
        }}
        className={cn(studioRowClass, "h-14 gap-2 px-2.5")}
      >
        <StudioThreadStatus
          summary={summary}
          hasHeldMail={hasHeldMail}
          isWaiting={waitWords !== null}
        />
        <span className="flex min-w-0 flex-1 flex-col gap-0.5">
          <span className="flex min-w-0 items-center gap-2">
            <span className={cn("min-w-0 flex-1 truncate", titleClass)}>{title}</span>
            {summary.pendingApprovalCount > 0 ? (
              <span className="sr-only">
                ,{" "}
                {unreadCountWords(
                  summary.pendingApprovalCount,
                  "pending approval",
                  "pending approvals",
                )}
              </span>
            ) : summary.activeRunStatus === null && summary.hasInterruptedRun ? (
              <span className="sr-only">, interrupted</span>
            ) : waitWords !== null ? (
              <span className="sr-only">, {waitWords.toLowerCase()}</span>
            ) : hasHeldMail ? (
              <span className="sr-only">, messages waiting for you</span>
            ) : null}
            <span
              aria-hidden="true"
              className={cn(
                "flex min-w-6 shrink-0 justify-end text-xs text-muted-foreground tabular-nums",
                menuHidesClass,
              )}
            >
              {summary.activeRunStatus !== null ? (
                <StudioThreadRunTimer chatId={chat.chatId} />
              ) : changedMs !== null ? (
                <span id={ageId}>{compactRelativeTime(changedMs, now)}</span>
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
          oneLine ? "top-4" : "top-[7px]",
          menuShownClass,
        )}
      >
        {(then) => (
          <>
            <DropdownMenuItem onSelect={() => then(() => onRename(chat.chatId))}>
              Rename
            </DropdownMenuItem>
            <DropdownMenuItem
              disabled={busyAction}
              onSelect={() => {
                void actions.archiveChat(chat.chatId);
              }}
            >
              Settle
            </DropdownMenuItem>
            {chat.worktreePath !== null ? (
              <DropdownMenuItem disabled description={studioWorktreeBoundMessage}>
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
            <DropdownMenuSeparator />
            <DropdownMenuItem
              variant="destructive"
              disabled={busyAction}
              onSelect={() => then(() => onDelete(chat.chatId, title))}
            >
              Delete
            </DropdownMenuItem>
          </>
        )}
      </RowMenu>
    </li>
  );
}
