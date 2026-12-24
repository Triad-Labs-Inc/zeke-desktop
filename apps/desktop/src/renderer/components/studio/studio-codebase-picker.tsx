import type { StudioProjectCodebase } from "@zeke/shared";
import { studioWorktreeBoundMessage } from "@zeke/shared/studioState";
import { CheckIcon, ChevronDownIcon } from "lucide-react";
import { useMemo, useState } from "react";
import {
  activeProjectIdOf,
  studioCodebasesIn,
  studioExecutionModeLabel,
  studioPersonalCodebases,
} from "../../lib/studioProjects.ts";
import { useStudioStore } from "../../lib/studioStore.ts";
import type { StudioExecutionTarget } from "../../lib/studioStoreTypes.ts";
import { cn } from "../../lib/utils.ts";
import { Popover, PopoverContent, PopoverTrigger } from "../ui/popover.tsx";
import { Tooltip, TooltipContent, TooltipTrigger } from "../ui/tooltip.tsx";

const pillShape =
  "inline-flex h-7 max-w-full min-w-0 items-center gap-1 rounded-md border border-input bg-quiet-button px-2 text-xs text-foreground";
const pillButtonClass = cn(
  pillShape,
  "transition-colors hover:bg-muted dark:hover:bg-quiet-button-hover focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring",
  "disabled:pointer-events-none disabled:opacity-50",
);

const codebaseDetail = (codebase: StudioProjectCodebase, inMainFolder: boolean): string =>
  codebase.isGitRepo ? `Git · ${inMainFolder ? "Main folder" : "Isolated worktree"}` : "Folder";

/** Where the open thread works (or the new-thread draft): its project, codebase and mode. */
const useExecutionContext = () => {
  const projects = useStudioStore((s) => s.projects);
  const allCodebases = useStudioStore((s) => s.codebases);
  const selectedChat = useStudioStore((s) =>
    s.selectedChatId === null
      ? null
      : (s.chats.find((entry) => entry.chat.chatId === s.selectedChatId)?.chat ??
        s.chatPages[s.selectedChatId]?.chat ??
        null),
  );
  const selectedChatId = useStudioStore((s) => s.selectedChatId);
  const newChatProjectId = useStudioStore((s) => s.newChatProjectId);
  const newChatCodebaseId = useStudioStore((s) => s.newChatCodebaseId);
  const newChatExecutionMode = useStudioStore((s) => s.newChatExecutionMode);

  const rawProjectId =
    selectedChatId === null ? newChatProjectId : (selectedChat?.projectId ?? null);
  const isPersonal = rawProjectId === null;
  const projectId = activeProjectIdOf(rawProjectId, projects);
  const project = projects.find((entry) => entry.projectId === projectId) ?? null;
  const codebases = useMemo(
    () =>
      isPersonal
        ? studioPersonalCodebases(allCodebases)
        : projectId !== null
          ? studioCodebasesIn(allCodebases, projectId)
          : [],
    [allCodebases, isPersonal, projectId],
  );
  const target: StudioExecutionTarget =
    selectedChatId === null
      ? { codebaseId: newChatCodebaseId, executionMode: newChatExecutionMode }
      : {
          codebaseId: selectedChat?.codebaseId ?? null,
          executionMode: selectedChat?.executionMode ?? "project_only",
        };
  // A thread stays in the worktree it was given; Main refuses any other target.
  const hasWorktree = (selectedChat?.worktreePath ?? null) !== null;
  return { isPersonal, project, codebases, target, hasWorktree };
};

/**
 * The composer's codebase pill and, for a Git codebase, where in it the thread
 * works. Shown when the open project (or Personal) has codebases attached;
 * anywhere else the composer has no folder controls at all.
 */
export function StudioCodebasePicker({ disabled }: { readonly disabled: boolean }) {
  const actions = useStudioStore((s) => s.actions);
  const { isPersonal, project, codebases, target, hasWorktree } = useExecutionContext();
  const [codebaseOpen, setCodebaseOpen] = useState(false);

  if ((!isPersonal && project === null) || codebases.length === 0) {
    return null;
  }

  const noCodebaseLabel = isPersonal ? "Personal only" : "Project only";
  const selected =
    target.codebaseId === null
      ? undefined
      : codebases.find((codebase) => codebase.codebaseId === target.codebaseId);
  const choose = (next: StudioExecutionTarget) => {
    setCodebaseOpen(false);
    // Picking the same codebase never moves an older thread out of its main folder.
    if (next.codebaseId === target.codebaseId) {
      return;
    }
    void actions.setExecutionTarget(next);
  };

  const codebasePill =
    selected !== undefined && hasWorktree ? (
      <Tooltip>
        <TooltipTrigger
          type="button"
          aria-label={`Thread codebase: ${selected.name}`}
          className={cn(
            pillShape,
            "cursor-default focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring",
          )}
        >
          <span className="max-w-40 truncate">{selected.name}</span>
        </TooltipTrigger>
        <TooltipContent className="max-w-64">{studioWorktreeBoundMessage}</TooltipContent>
      </Tooltip>
    ) : (
      <Popover open={codebaseOpen} onOpenChange={setCodebaseOpen}>
        <PopoverTrigger
          render={
            <button
              type="button"
              disabled={disabled}
              aria-label={`Thread codebase: ${selected?.name ?? noCodebaseLabel}`}
              className={pillButtonClass}
            />
          }
        >
          <span className="max-w-40 truncate">{selected?.name ?? noCodebaseLabel}</span>
          <ChevronDownIcon aria-hidden="true" className="size-3.5 text-muted-foreground" />
        </PopoverTrigger>
        <PopoverContent
          aria-label="Thread codebase"
          side="top"
          align="start"
          className="flex w-72 flex-col gap-0.5 p-1.5"
        >
          <p className="truncate px-2 pt-1 pb-1.5 text-xs font-medium text-muted-foreground">
            Thread codebase · {project !== null ? project.name : "Personal"}
          </p>
          {codebases.map((codebase) => {
            const isSelected = codebase.codebaseId === selected?.codebaseId;
            return (
              <button
                key={codebase.codebaseId}
                type="button"
                aria-pressed={isSelected}
                onClick={() =>
                  choose({ codebaseId: codebase.codebaseId, executionMode: codebase.defaultMode })
                }
                className={cn(
                  "flex items-center gap-2 rounded-sm px-2 py-1.5 text-left hover:bg-accent focus-visible:outline-2 focus-visible:outline-ring",
                  isSelected && "bg-accent",
                )}
              >
                <span className="flex min-w-0 flex-1 flex-col">
                  <span className="truncate text-detail text-foreground">{codebase.name}</span>
                  <span className="truncate text-xs text-muted-foreground">
                    {codebaseDetail(codebase, isSelected && target.executionMode === "main")}
                  </span>
                </span>
                {isSelected ? (
                  <CheckIcon aria-hidden="true" className="size-3.5 shrink-0 text-foreground" />
                ) : null}
              </button>
            );
          })}
          <div role="separator" className="my-1 h-px bg-border" />
          <button
            type="button"
            aria-pressed={selected === undefined}
            onClick={() => choose({ codebaseId: null, executionMode: "project_only" })}
            className={cn(
              "flex items-center gap-2 rounded-sm px-2 py-1.5 text-left hover:bg-accent focus-visible:outline-2 focus-visible:outline-ring",
              selected === undefined && "bg-accent",
            )}
          >
            <span className="flex min-w-0 flex-1 flex-col">
              <span className="truncate text-detail text-foreground">
                {isPersonal ? "Personal only (no codebase)" : "Project only (no codebase)"}
              </span>
              <span className="truncate text-xs text-muted-foreground">
                {isPersonal
                  ? "Docs, Slides & Sheets · general thread"
                  : "Docs, Slides & Sheets · reads project repos"}
              </span>
            </span>
            {selected === undefined ? (
              <CheckIcon aria-hidden="true" className="size-3.5 shrink-0 text-foreground" />
            ) : null}
          </button>
        </PopoverContent>
      </Popover>
    );

  return (
    <>
      {codebasePill}
      {selected !== undefined && selected.isGitRepo ? (
        <span
          className={cn(
            pillShape,
            target.executionMode === "worktree" &&
              "border-transparent bg-pill-connected text-pill-connected-foreground",
          )}
        >
          <span className="sr-only">Thread works in: </span>
          {studioExecutionModeLabel(target.executionMode)}
        </span>
      ) : null}
    </>
  );
}
