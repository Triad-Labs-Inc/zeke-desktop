import type { StudioProject, StudioProjectCodebase } from "@zeke/shared";
import { isManagedStudioCodebaseOrigin } from "@zeke/shared/studioState";
import { CheckIcon, FolderIcon, GitBranchIcon } from "lucide-react";
import { memo, useMemo, useState } from "react";
import { activeProjectIdOf } from "../../lib/studioProjects.ts";
import { useStudioStore } from "../../lib/studioStore.ts";
import { cn } from "../../lib/utils.ts";
import { RowMenu } from "../docs-sidebar-rows.tsx";
import { buttonVariants } from "../ui/button.tsx";
import {
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuSub,
  DropdownMenuSubContent,
  DropdownMenuSubTrigger,
} from "../ui/dropdown-menu.tsx";
import { StudioCardIcon, StudioCardRow, studioCardClass } from "./studio-card.tsx";
import { StudioProjectBadge } from "./studio-project-badge.tsx";
import { StudioRemoveCodebaseDialog } from "./studio-remove-codebase-dialog.tsx";

const oldestFirst = (a: StudioProjectCodebase, b: StudioProjectCodebase): number => {
  const cmp = a.createdAt.localeCompare(b.createdAt);
  return cmp !== 0 ? cmp : a.codebaseId.localeCompare(b.codebaseId);
};

const addedToLabel = (
  codebase: StudioProjectCodebase,
  activeProjects: ReadonlyArray<StudioProject>,
): string => {
  if (codebase.projectId === null) {
    return "Added to Personal codebases";
  }
  const project = activeProjects.find((entry) => entry.projectId === codebase.projectId);
  return project !== undefined ? `Added to ${project.name} codebases` : "Added to Codebases";
};

/**
 * Quiet in-stream receipt cards under a turn that cloned or created one or more
 * Studio-managed codebases (board 02). Reads `s.codebases` and `s.projects`,
 * which stay reference-stable during text streaming so live tokens never
 * re-render receipt cards.
 */
export const StudioRunCodebaseReceipts = memo(function StudioRunCodebaseReceipts({
  chatId,
  runId,
}: {
  readonly chatId: string;
  readonly runId: string;
}) {
  const codebases = useStudioStore((s) => s.codebases);
  const projects = useStudioStore((s) => s.projects);
  const actions = useStudioStore((s) => s.actions);
  const [removingId, setRemovingId] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);

  const matching = useMemo(
    () =>
      codebases
        .filter((cb) => cb.sourceChatId === chatId && cb.sourceRunId === runId)
        .toSorted(oldestFirst),
    [codebases, chatId, runId],
  );
  const activeProjects = useMemo(
    () => projects.filter((project) => project.archivedAt === null),
    [projects],
  );
  const removing = useMemo(
    () =>
      removingId === null ? null : (matching.find((cb) => cb.codebaseId === removingId) ?? null),
    [matching, removingId],
  );

  if (matching.length === 0) {
    return null;
  }

  const runAction = async (
    work: () => Promise<{ readonly ok: boolean; readonly message?: string }>,
  ) => {
    setActionError(null);
    const result = await work();
    if (!result.ok && result.message !== undefined) {
      setActionError(result.message);
    }
  };

  return (
    <div className="flex flex-col gap-1.5">
      <ul aria-label="Codebases from this turn" className="flex flex-col gap-2">
        {matching.map((codebase) => {
          const Icon = codebase.isGitRepo ? GitBranchIcon : FolderIcon;
          const managed = isManagedStudioCodebaseOrigin(codebase.origin);
          const subtitle = addedToLabel(codebase, activeProjects);
          return (
            <li
              key={codebase.codebaseId}
              data-studio-codebase-receipt={codebase.codebaseId}
              className={cn(studioCardClass, "flex w-full items-center gap-2 py-3 pr-3 pl-4")}
            >
              <button
                type="button"
                aria-label={`Open folder, ${codebase.name}`}
                onClick={() => {
                  void runAction(() => actions.revealCodebaseFolder(codebase.codebaseId));
                }}
                className="group/receipt flex min-w-0 flex-1 rounded-sm text-left focus-visible:outline-2 focus-visible:outline-offset-4 focus-visible:outline-ring"
              >
                <StudioCardRow
                  mark={
                    <StudioCardIcon>
                      <Icon />
                    </StudioCardIcon>
                  }
                  title={codebase.name}
                  detail={subtitle}
                  action={
                    <span
                      aria-hidden="true"
                      className={cn(
                        buttonVariants({ variant: "outline" }),
                        "group-hover/receipt:bg-quiet-button-hover",
                      )}
                    >
                      Open folder
                    </span>
                  }
                />
              </button>
              <RowMenu
                label={`Actions for ${codebase.name}`}
                align="end"
                contentClassName="w-56"
                className="size-7 text-muted-foreground [&_svg]:size-4"
              >
                {(then) => (
                  <>
                    <DropdownMenuItem
                      onSelect={() => {
                        void runAction(() => actions.revealCodebaseFolder(codebase.codebaseId));
                      }}
                    >
                      Open folder
                    </DropdownMenuItem>
                    <DropdownMenuItem
                      onSelect={() => {
                        void runAction(() => actions.openCodebaseInTerminal(codebase.codebaseId));
                      }}
                    >
                      Open in Terminal
                    </DropdownMenuItem>
                    <DropdownMenuItem
                      onSelect={() => {
                        actions.startNewChat(activeProjectIdOf(codebase.projectId, projects), {
                          codebaseId: codebase.codebaseId,
                          executionMode: codebase.defaultMode,
                        });
                      }}
                    >
                      Start coding thread
                    </DropdownMenuItem>
                    <DropdownMenuSub>
                      <DropdownMenuSubTrigger>Move to project</DropdownMenuSubTrigger>
                      <DropdownMenuSubContent
                        aria-label="Move codebase to project"
                        className="w-56"
                      >
                        {activeProjects.map((project) => (
                          <DropdownMenuItem
                            key={project.projectId}
                            label={project.name}
                            disabled={project.projectId === codebase.projectId}
                            onSelect={() => {
                              void runAction(() =>
                                actions.moveCodebaseToProject(
                                  codebase.codebaseId,
                                  project.projectId,
                                ),
                              );
                            }}
                          >
                            <StudioProjectBadge name={project.name} tintIndex={project.tintIndex} />
                            <span className="min-w-0 flex-1 truncate">{project.name}</span>
                            {project.projectId === codebase.projectId ? (
                              <CheckIcon aria-hidden="true" className="text-muted-foreground" />
                            ) : null}
                          </DropdownMenuItem>
                        ))}
                        {activeProjects.length > 0 ? <DropdownMenuSeparator /> : null}
                        <DropdownMenuItem
                          label="Personal (No project)"
                          disabled={codebase.projectId === null}
                          onSelect={() => {
                            void runAction(() =>
                              actions.moveCodebaseToProject(codebase.codebaseId, null),
                            );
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
                    <DropdownMenuItem
                      variant="destructive"
                      onSelect={() => then(() => setRemovingId(codebase.codebaseId))}
                    >
                      {managed ? "Remove…" : "Detach"}
                    </DropdownMenuItem>
                  </>
                )}
              </RowMenu>
            </li>
          );
        })}
      </ul>
      {actionError !== null ? (
        <p role="alert" className="text-xs text-destructive">
          {actionError}
        </p>
      ) : null}
      <StudioRemoveCodebaseDialog
        open={removing !== null}
        onOpenChange={(open) => {
          if (!open) {
            setRemovingId(null);
          }
        }}
        codebase={removing}
        onCompleted={() => setRemovingId(null)}
      />
    </div>
  );
});
