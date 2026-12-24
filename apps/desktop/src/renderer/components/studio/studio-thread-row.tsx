import type { StudioProject, StudioProjectCodebase } from "@zeke/shared";
import { studioWorktreeBoundMessage } from "@zeke/shared/studioState";
import { unreadCountWords } from "@zeke/shared/unreadCounts";
import { CheckIcon } from "lucide-react";
import { useState } from "react";
import type { StudioChatSummary } from "../../../studioIpc.ts";
import { studioTimeMs } from "../../lib/studioActivityBursts.ts";
import {
  activeProjectIdOf,
  studioThreadCodebaseCaption,
  studioThreadTitle,
} from "../../lib/studioProjects.ts";
import { useStudioStore } from "../../lib/studioStore.ts";
import { cn } from "../../lib/utils.ts";
import { RowMenu } from "../docs-sidebar-rows.tsx";
import { pageButtonClass } from "../sidebar.tsx";
import { Badge } from "../ui/badge.tsx";
import {
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuSub,
  DropdownMenuSubContent,
  DropdownMenuSubTrigger,
} from "../ui/dropdown-menu.tsx";
import { StudioThreadDiffCounts } from "./studio-changes-chrome.tsx";
import { StudioClayScanner } from "./studio-clay-scanner.tsx";
import { StudioElapsedTimer } from "./studio-elapsed-timer.tsx";
import { StudioInlineTitleInput } from "./studio-inline-title.tsx";
import { StudioProjectBadge } from "./studio-project-badge.tsx";

/**
 * A working thread's scanner and live timer. It reads the run from
 * `activeRuns` itself, so a run starting re-renders this row only, and the
 * once-a-second tick stays inside `StudioElapsedTimer`.
 */
function StudioThreadRunIndicator({ chatId }: { readonly chatId: string }) {
  const startedAt = useStudioStore((s) => {
    const run = s.activeRuns.find((item) => item.chatId === chatId);
    return run === undefined ? null : (run.startedAt ?? run.createdAt);
  });
  const sinceMs = studioTimeMs(startedAt);
  return (
    <span aria-hidden="true" className="flex shrink-0 items-center gap-1.5">
      <StudioClayScanner size="sm" bars={5} />
      {sinceMs !== null ? (
        <StudioElapsedTimer sinceMs={sinceMs} className="text-xs text-muted-foreground" />
      ) : null}
    </span>
  );
}

/**
 * The end of a row: as wide as its status marks, nothing without any, and
 * under the pointer or the focus at least as wide as the menu button that
 * takes their place (`RowMenu`, 24 pixels from 4 inside the row's end).
 */
const trailingSlotClass = cn(
  "flex shrink-0 items-center justify-end gap-2 empty:hidden",
  "group-focus-within/row:min-w-5 group-focus-within/row:empty:flex",
  "group-hover/row:min-w-5 group-hover/row:empty:flex",
);

/**
 * One thread in the sidebar: opens it, and its ⋯ menu offers Rename (in
 * place), Settle, Move to project, and Delete (after a confirmation the
 * sidebar shows). The status marks and the menu button share one slot at
 * the row's end, so the title keeps the room neither needs.
 */
export function StudioThreadRow({
  summary,
  selected,
  projects,
  projectCodebases,
  onOpen,
  onDelete,
}: {
  readonly summary: StudioChatSummary;
  readonly selected: boolean;
  readonly projects: ReadonlyArray<StudioProject>;
  /** The folders attached to this thread's project; with any, the row says where it works. */
  readonly projectCodebases?: ReadonlyArray<StudioProjectCodebase> | undefined;
  readonly onOpen: () => void;
  readonly onDelete: (chatId: string, title: string) => void;
}) {
  const actions = useStudioStore((s) => s.actions);
  const busyAction = useStudioStore((s) => s.busyAction);
  const [renaming, setRenaming] = useState(false);
  const { chat } = summary;
  const title = studioThreadTitle(chat);
  const currentProjectId = activeProjectIdOf(chat.projectId, projects);
  const isWorking = summary.activeRunStatus !== null;
  const hidesOnHover = "group-focus-within/row:opacity-0 group-hover/row:opacity-0";
  const caption =
    projectCodebases !== undefined && projectCodebases.length > 0
      ? studioThreadCodebaseCaption(chat, projectCodebases)
      : null;

  if (renaming) {
    return (
      <li className="px-0.5">
        <StudioInlineTitleInput
          initial={title}
          label={`Rename ${title}`}
          onCommit={(next) => actions.renameChat(chat.chatId, next)}
          onDone={() => setRenaming(false)}
        />
      </li>
    );
  }

  return (
    <li className="group/row relative">
      <button
        type="button"
        aria-current={selected ? "page" : undefined}
        onClick={(event) => {
          onOpen();
          if (
            event.target instanceof Element &&
            event.target.closest("[data-studio-diff-counts]") !== null
          ) {
            actions.openDiffPane(chat.chatId);
          }
        }}
        className={cn(pageButtonClass, "text-sm", caption !== null && "h-auto min-h-7 py-1")}
      >
        {caption === null ? (
          <>
            <span className="min-w-0 flex-1 truncate">{title}</span>
            <StudioThreadDiffCounts chatId={chat.chatId} />
          </>
        ) : (
          <span className="flex min-w-0 flex-1 flex-col">
            <span className="truncate">{title}</span>
            <span className="flex min-w-0 items-center gap-2">
              <span className="truncate font-mono text-xs font-normal text-muted-foreground">
                {caption}
              </span>
              <StudioThreadDiffCounts chatId={chat.chatId} />
            </span>
          </span>
        )}
        <span className={trailingSlotClass}>
          {isWorking ? (
            <span className={cn("flex shrink-0", hidesOnHover)}>
              <StudioThreadRunIndicator chatId={chat.chatId} />
            </span>
          ) : null}
          {summary.pendingApprovalCount > 0 ? (
            <>
              <Badge variant="count" aria-hidden="true" className={hidesOnHover}>
                {summary.pendingApprovalCount}
              </Badge>
              <span className="sr-only">
                ,{" "}
                {unreadCountWords(
                  summary.pendingApprovalCount,
                  "pending approval",
                  "pending approvals",
                )}
              </span>
            </>
          ) : summary.hasInterruptedRun ? (
            <>
              <span
                aria-hidden="true"
                title="Interrupted — click to continue or retry"
                className={cn("size-1.5 shrink-0 rounded-full bg-clay", hidesOnHover)}
              />
              <span className="sr-only">, interrupted</span>
            </>
          ) : null}
        </span>
      </button>
      <RowMenu label={`Actions for ${title}`} align="end">
        {(then) => (
          <>
            <DropdownMenuItem onSelect={() => then(() => setRenaming(true))}>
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
