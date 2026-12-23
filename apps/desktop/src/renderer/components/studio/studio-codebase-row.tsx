import type { StudioProject, StudioProjectCodebase } from "@zeke/shared";
import { formatFileSize } from "@zeke/shared/fileSizes";
import { isManagedStudioCodebaseOrigin } from "@zeke/shared/studioState";
import { CheckIcon, FolderIcon, GitBranchIcon } from "lucide-react";
import { useStudioStore } from "../../lib/studioStore.ts";
import { RowMenu } from "../docs-sidebar-rows.tsx";
import { Button } from "../ui/button.tsx";
import {
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuSub,
  DropdownMenuSubContent,
  DropdownMenuSubTrigger,
} from "../ui/dropdown-menu.tsx";
import { StudioProjectBadge } from "./studio-project-badge.tsx";

const originBadgeLabel = (origin: StudioProjectCodebase["origin"]): string | null =>
  origin === "cloned" ? "Cloned by Studio" : origin === "created" ? "Created by Studio" : null;

/**
 * One codebase row shared by Project Home and the All-projects Codebases view
 * (board 04, R6): shows Attached vs. Managed origin badge, Git branch, path,
 * New thread, and a `⋯` menu with Configure, Show in Finder, Move to project,
 * and Detach (attached) or Remove… (managed).
 */
export function StudioCodebaseRow({
  codebase,
  projects,
  sizeBytes,
  onConfigure,
  onRemove,
  onMoveError,
}: {
  readonly codebase: StudioProjectCodebase;
  readonly projects: ReadonlyArray<StudioProject>;
  readonly sizeBytes?: number | undefined;
  readonly onConfigure: () => void;
  readonly onRemove: () => void;
  readonly onMoveError?: ((message: string | null) => void) | undefined;
}) {
  const actions = useStudioStore((s) => s.actions);
  const Icon = codebase.isGitRepo ? GitBranchIcon : FolderIcon;
  const originLabel = originBadgeLabel(codebase.origin);
  const managed = isManagedStudioCodebaseOrigin(codebase.origin);

  const moveTo = async (projectId: string | null) => {
    onMoveError?.(null);
    const result = await actions.moveCodebaseToProject(codebase.codebaseId, projectId);
    if (!result.ok) {
      onMoveError?.(result.message);
    }
  };

  return (
    <li
      data-studio-codebase-row={codebase.codebaseId}
      className="group/row relative flex items-center gap-3 rounded-md border border-border bg-card px-3 py-2.5"
    >
      <span
        aria-hidden="true"
        className="flex size-8 shrink-0 items-center justify-center rounded-md bg-muted text-muted-foreground"
      >
        <Icon className="size-4" />
      </span>
      <div className="flex min-w-0 flex-1 flex-col gap-0.5">
        <div className="flex min-w-0 flex-wrap items-center gap-1.5">
          <span className="truncate text-[14px]/5 font-semibold text-foreground">
            {codebase.name}
          </span>
          {originLabel !== null ? (
            <span className="rounded-sm border border-border bg-muted/60 px-1.5 text-[11px]/4 text-muted-foreground">
              {originLabel}
            </span>
          ) : null}
          {codebase.isGitRepo ? (
            <span className="rounded-sm bg-pill-connected px-1.5 font-mono text-[11px]/4 text-pill-connected-foreground">
              Git{codebase.defaultBranch !== null ? ` · ${codebase.defaultBranch}` : ""}
            </span>
          ) : null}
          {codebase.setupCommand !== null && codebase.setupApprovedAt !== null ? (
            <span className="rounded-sm border border-border px-1.5 font-mono text-[11px]/4 text-muted-foreground">
              Setup approved
            </span>
          ) : null}
          {sizeBytes !== undefined && sizeBytes > 0 ? (
            <span className="font-mono text-[11px]/4 text-muted-foreground">
              {formatFileSize(sizeBytes)}
            </span>
          ) : null}
        </div>
        <span
          title={codebase.rootPath}
          className="truncate font-mono text-[11px]/4 text-muted-foreground"
        >
          {codebase.rootPath}
        </span>
      </div>
      <Button
        type="button"
        variant="outline"
        size="md"
        onClick={onConfigure}
        className="shrink-0 text-[12px]/4"
      >
        Configure
      </Button>
      <Button
        type="button"
        size="md"
        aria-label={`New thread in ${codebase.name}`}
        onClick={() =>
          actions.startNewChat(codebase.projectId, {
            codebaseId: codebase.codebaseId,
            executionMode: codebase.defaultMode,
          })
        }
        className="shrink-0 text-[12px]/4"
      >
        New thread
      </Button>
      <RowMenu
        label={`Actions for ${codebase.name}`}
        align="end"
        contentClassName="w-56"
        className="size-7 text-muted-foreground [&_svg]:size-4"
      >
        {(then) => (
          <>
            <DropdownMenuItem onSelect={() => then(onConfigure)}>Configure</DropdownMenuItem>
            <DropdownMenuItem
              onSelect={() => {
                onMoveError?.(null);
                void actions.revealCodebaseFolder(codebase.codebaseId).then((result) => {
                  if (!result.ok) {
                    onMoveError?.(result.message);
                  }
                });
              }}
            >
              Show in Finder
            </DropdownMenuItem>
            <DropdownMenuItem
              onSelect={() => {
                onMoveError?.(null);
                void actions.openCodebaseInTerminal(codebase.codebaseId).then((result) => {
                  if (!result.ok) {
                    onMoveError?.(result.message);
                  }
                });
              }}
            >
              Open in Terminal
            </DropdownMenuItem>
            <DropdownMenuSub>
              <DropdownMenuSubTrigger>Move to project</DropdownMenuSubTrigger>
              <DropdownMenuSubContent aria-label="Move codebase to project" className="w-56">
                {projects.map((project) => (
                  <DropdownMenuItem
                    key={project.projectId}
                    label={project.name}
                    disabled={project.projectId === codebase.projectId}
                    onSelect={() => {
                      void moveTo(project.projectId);
                    }}
                  >
                    <StudioProjectBadge name={project.name} tintIndex={project.tintIndex} />
                    <span className="min-w-0 flex-1 truncate">{project.name}</span>
                    {project.projectId === codebase.projectId ? (
                      <CheckIcon aria-hidden="true" className="text-muted-foreground" />
                    ) : null}
                  </DropdownMenuItem>
                ))}
                {projects.length > 0 ? <DropdownMenuSeparator /> : null}
                <DropdownMenuItem
                  label="Personal (No project)"
                  disabled={codebase.projectId === null}
                  onSelect={() => {
                    void moveTo(null);
                  }}
                >
                  <span className="min-w-0 flex-1 truncate">Personal (No project)</span>
                  {codebase.projectId === null ? (
                    <CheckIcon aria-hidden="true" className="text-muted-foreground" />
                  ) : null}
                </DropdownMenuItem>
              </DropdownMenuSubContent>
            </DropdownMenuSub>
            <DropdownMenuSeparator />
            <DropdownMenuItem variant="destructive" onSelect={() => then(onRemove)}>
              {managed ? "Remove…" : "Detach"}
            </DropdownMenuItem>
          </>
        )}
      </RowMenu>
    </li>
  );
}
