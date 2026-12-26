import type { StudioProject } from "@zeke/shared";
import { CheckIcon, ChevronsUpDownIcon, LayersIcon, PlusIcon } from "lucide-react";
import { useAfterMenuClose } from "../../lib/useAfterMenuClose.ts";
import { cn } from "../../lib/utils.ts";
import { Badge } from "../ui/badge.tsx";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "../ui/dropdown-menu.tsx";
import { StudioProjectBadge } from "./studio-project-badge.tsx";

const fileCountWords = (count: number): string => (count === 1 ? "1 file" : `${count} files`);

/**
 * The scope switcher at the top of the sidebar: All projects (every
 * project's threads as one tree), each active project (narrows the
 * sidebar to it and opens its home), and New project.
 */
export function StudioProjectSwitcher({
  projects,
  selectedProject,
  threadCount,
  fileCounts,
  onNewProject,
  onSelect,
}: {
  readonly projects: ReadonlyArray<StudioProject>;
  readonly selectedProject: StudioProject | undefined;
  readonly threadCount: number;
  readonly fileCounts: ReadonlyMap<string, number>;
  readonly onNewProject: () => void;
  readonly onSelect: (projectId: string | null) => void;
}) {
  const afterMenu = useAfterMenuClose();
  const label = selectedProject?.name ?? "All projects";
  return (
    <DropdownMenu
      onOpenChange={afterMenu.onOpenChange}
      onOpenChangeComplete={afterMenu.onOpenChangeComplete}
    >
      <DropdownMenuTrigger
        render={
          <button
            ref={afterMenu.trigger}
            type="button"
            aria-label={`Project: ${label}`}
            className={cn(
              "flex h-10 w-full min-w-0 shrink-0 items-center gap-2.5 rounded-lg border border-input bg-quiet-button px-2 text-left text-sm text-sidebar-foreground hover:bg-quiet-button-hover",
              "focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-ring",
            )}
          />
        }
      >
        {selectedProject !== undefined ? (
          <StudioProjectBadge
            name={selectedProject.name}
            tintIndex={selectedProject.tintIndex}
            size="md"
          />
        ) : (
          <span className="flex size-6 shrink-0 items-center justify-center rounded-md bg-sidebar-accent">
            <LayersIcon aria-hidden="true" className="size-3.5 text-muted-foreground" />
          </span>
        )}
        <span className="min-w-0 flex-1 truncate font-semibold">{label}</span>
        {selectedProject === undefined && threadCount > 0 ? (
          <span className="shrink-0 text-xs text-muted-foreground tabular-nums">{threadCount}</span>
        ) : null}
        <ChevronsUpDownIcon aria-hidden="true" className="size-4 shrink-0 text-muted-foreground" />
      </DropdownMenuTrigger>
      <DropdownMenuContent aria-label="Projects" align="start" className="w-64 p-1.5">
        <DropdownMenuItem label="All projects" onSelect={() => onSelect(null)}>
          <LayersIcon aria-hidden="true" className="text-muted-foreground" />
          <span className="min-w-0 flex-1 truncate">All projects</span>
          <Badge variant="muted" className="shrink-0">
            {threadCount}
          </Badge>
          {selectedProject === undefined ? (
            <CheckIcon aria-hidden="true" className="text-muted-foreground" />
          ) : null}
        </DropdownMenuItem>
        {projects.length > 0 ? <DropdownMenuSeparator /> : null}
        {projects.map((project) => (
          <DropdownMenuItem
            key={project.projectId}
            label={project.name}
            onSelect={() => onSelect(project.projectId)}
          >
            <StudioProjectBadge name={project.name} tintIndex={project.tintIndex} />
            <span className="min-w-0 flex-1 truncate">{project.name}</span>
            <span className="shrink-0 text-xs text-muted-foreground">
              {fileCountWords(fileCounts.get(project.projectId) ?? 0)}
            </span>
            {selectedProject?.projectId === project.projectId ? (
              <CheckIcon aria-hidden="true" className="text-muted-foreground" />
            ) : null}
          </DropdownMenuItem>
        ))}
        <DropdownMenuSeparator />
        <DropdownMenuItem onSelect={() => afterMenu.afterClose(onNewProject)}>
          <PlusIcon aria-hidden="true" className="text-muted-foreground" />
          New project
        </DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}
