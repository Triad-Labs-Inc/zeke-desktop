import type { StudioExecutionMode, StudioProjectCodebase } from "@zeke/shared";
import { CheckIcon, ChevronDownIcon } from "lucide-react";
import { useMemo, useState } from "react";
import {
  activeProjectIdOf,
  studioCodebasesIn,
  studioExecutionModeLabel,
  studioModesFor,
  studioPersonalCodebases,
} from "../../lib/studioProjects.ts";
import { useStudioStore } from "../../lib/studioStore.ts";
import type { StudioExecutionTarget } from "../../lib/studioStoreTypes.ts";
import { cn } from "../../lib/utils.ts";
import { Popover, PopoverContent, PopoverTrigger } from "../ui/popover.tsx";

const pillClass = cn(
  "inline-flex h-7 max-w-full min-w-0 items-center gap-1 rounded-md border border-border bg-background px-2 text-[12px]/4 text-foreground transition-colors",
  "hover:bg-muted focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring",
  "disabled:pointer-events-none disabled:opacity-50",
);

const codebaseDetail = (codebase: StudioProjectCodebase): string =>
  codebase.isGitRepo
    ? `Git · ${codebase.defaultMode === "main" ? "Main folder" : "Isolated worktree"}`
    : "Folder";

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
  return { isPersonal, project, codebases, target };
};

/**
 * The composer's codebase pill and, for a Git codebase, its mode pill. Shown
 * when the open project (or Personal) has codebases attached; anywhere else the
 * composer has no folder controls at all.
 */
export function StudioCodebasePicker({ disabled }: { readonly disabled: boolean }) {
  const actions = useStudioStore((s) => s.actions);
  const { isPersonal, project, codebases, target } = useExecutionContext();
  const [codebaseOpen, setCodebaseOpen] = useState(false);
  const [modeOpen, setModeOpen] = useState(false);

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
    setModeOpen(false);
    if (next.codebaseId === target.codebaseId && next.executionMode === target.executionMode) {
      return;
    }
    void actions.setExecutionTarget(next);
  };
  const modes: ReadonlyArray<StudioExecutionMode> =
    selected === undefined ? [] : studioModesFor(selected);

  return (
    <>
      <Popover open={codebaseOpen} onOpenChange={setCodebaseOpen}>
        <PopoverTrigger
          render={
            <button
              type="button"
              disabled={disabled}
              aria-label={`Thread codebase: ${selected?.name ?? noCodebaseLabel}`}
              className={pillClass}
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
          <p className="truncate px-2 pt-1 pb-1.5 font-mono text-[10px]/4 font-medium tracking-wide text-muted-foreground uppercase">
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
                  <span className="truncate text-[13px]/5 text-foreground">{codebase.name}</span>
                  <span className="truncate font-mono text-[11px]/4 text-muted-foreground">
                    {codebaseDetail(codebase)}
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
              <span className="truncate text-[13px]/5 text-foreground">
                {isPersonal ? "Personal only (no codebase)" : "Project only (no codebase)"}
              </span>
              <span className="truncate text-[11px]/4 text-muted-foreground">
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

      {selected !== undefined && selected.isGitRepo ? (
        <Popover open={modeOpen} onOpenChange={setModeOpen}>
          <PopoverTrigger
            render={
              <button
                type="button"
                disabled={disabled}
                aria-label={`Thread works in: ${studioExecutionModeLabel(target.executionMode)}`}
                className={cn(
                  pillClass,
                  target.executionMode === "worktree" &&
                    "border-transparent bg-pill-connected text-pill-connected-foreground hover:bg-pill-connected",
                )}
              />
            }
          >
            {studioExecutionModeLabel(target.executionMode)}
            <ChevronDownIcon aria-hidden="true" className="size-3.5 opacity-70" />
          </PopoverTrigger>
          <PopoverContent
            aria-label="Thread works in"
            side="top"
            align="start"
            className="flex w-56 flex-col gap-0.5 p-1.5"
          >
            {modes.map((mode) => (
              <button
                key={mode}
                type="button"
                aria-pressed={mode === target.executionMode}
                onClick={() => choose({ codebaseId: selected.codebaseId, executionMode: mode })}
                className={cn(
                  "flex items-center gap-2 rounded-sm px-2 py-1.5 text-left text-[13px]/5 hover:bg-accent focus-visible:outline-2 focus-visible:outline-ring",
                  mode === target.executionMode && "bg-accent",
                )}
              >
                <span className="flex-1">{studioExecutionModeLabel(mode)}</span>
                {mode === target.executionMode ? (
                  <CheckIcon aria-hidden="true" className="size-3.5 text-foreground" />
                ) : null}
              </button>
            ))}
          </PopoverContent>
        </Popover>
      ) : null}
    </>
  );
}
