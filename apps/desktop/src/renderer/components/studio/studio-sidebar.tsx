import type { StudioLibraryFile, StudioProject, StudioProjectCodebase } from "@zeke/shared";
import { studioDisplayTitle } from "@zeke/shared/studioDisplayNames";
import {
  CheckIcon,
  ChevronDownIcon,
  ChevronRightIcon,
  FileIcon,
  FolderIcon,
  HomeIcon,
  LayersIcon,
  PlusIcon,
} from "lucide-react";
import { useMemo, useState } from "react";
import type { StudioChatSummary } from "../../../studioIpc.ts";
import { studioFilesIn, studioRepoCountLabel, studioThreadsIn } from "../../lib/studioProjects.ts";
import { useStudioStore } from "../../lib/studioStore.ts";
import { useAfterMenuClose } from "../../lib/useAfterMenuClose.ts";
import type { WorkspacePageController } from "../../lib/useWorkspacePage.ts";
import { cn } from "../../lib/utils.ts";
import { RowMenu } from "../docs-sidebar-rows.tsx";
import { pageButtonClass, sectionHeadingClass } from "../sidebar.tsx";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "../ui/alert-dialog.tsx";
import { Badge } from "../ui/badge.tsx";
import { Button } from "../ui/button.tsx";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuSub,
  DropdownMenuSubContent,
  DropdownMenuSubTrigger,
  DropdownMenuTrigger,
} from "../ui/dropdown-menu.tsx";
import { SegmentedControl, SegmentedControlItem } from "../ui/segmented-control.tsx";
import { StudioNewProjectDialog } from "./studio-new-project-dialog.tsx";
import { StudioProjectBadge } from "./studio-project-badge.tsx";
import { StudioSettledDrawer } from "./studio-settled-drawer.tsx";
import { StudioThreadRow } from "./studio-thread-row.tsx";

const fileCountWords = (count: number): string => (count === 1 ? "1 file" : `${count} files`);

/**
 * The scope switcher at the top of the sidebar: All projects (every
 * project's threads as one tree), each active project (narrows the
 * sidebar to it and opens its home), and New project.
 */
function StudioProjectSwitcher({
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
          <Button
            ref={afterMenu.trigger}
            type="button"
            variant="ghost"
            size="row"
            aria-label={`Project: ${label}`}
            className="h-8 w-full justify-start gap-2 px-1.5 text-sidebar-foreground hover:bg-sidebar-accent"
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
          <span className="flex size-6 shrink-0 items-center justify-center rounded-md bg-muted">
            <LayersIcon aria-hidden="true" className="size-3.5 text-muted-foreground" />
          </span>
        )}
        <span className="min-w-0 flex-1 truncate text-left font-display text-[14px]/5 font-semibold">
          {label}
        </span>
        <ChevronDownIcon aria-hidden="true" className="size-3.5 text-muted-foreground" />
      </DropdownMenuTrigger>
      <DropdownMenuContent aria-label="Projects" align="start" className="w-64 p-1.5">
        <DropdownMenuItem label="All projects" onSelect={() => onSelect(null)}>
          <LayersIcon aria-hidden="true" className="text-muted-foreground" />
          <span className="min-w-0 flex-1 truncate">All projects</span>
          <Badge variant="muted" className="shrink-0 text-[10.5px]/4">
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
            <span className="shrink-0 text-[11px]/4 text-muted-foreground">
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

/** A project's file in the sidebar's Files list: opens its preview; ⋯ moves it. */
function StudioProjectFileRow({
  file,
  projects,
  selected,
  onOpen,
}: {
  readonly file: StudioLibraryFile;
  readonly projects: ReadonlyArray<StudioProject>;
  readonly selected: boolean;
  readonly onOpen: () => void;
}) {
  const actions = useStudioStore((s) => s.actions);
  return (
    <li className="group/row relative">
      <button
        type="button"
        aria-current={selected ? "page" : undefined}
        onClick={onOpen}
        className={cn(pageButtonClass, "pr-8")}
      >
        <FileIcon aria-hidden="true" className="size-3.5 shrink-0" />
        <span className="min-w-0 flex-1 truncate">{studioDisplayTitle(file)}</span>
      </button>
      <RowMenu label={`Actions for ${studioDisplayTitle(file)}`} align="end">
        {() => (
          <DropdownMenuSub>
            <DropdownMenuSubTrigger>Move to project</DropdownMenuSubTrigger>
            <DropdownMenuSubContent aria-label="Move to project" className="w-56">
              {projects.map((project) => (
                <DropdownMenuItem
                  key={project.projectId}
                  label={project.name}
                  disabled={project.projectId === file.projectId}
                  onSelect={() => {
                    void actions.moveFileToProject(file.fileId, project.projectId);
                  }}
                >
                  <StudioProjectBadge name={project.name} tintIndex={project.tintIndex} />
                  <span className="min-w-0 flex-1 truncate">{project.name}</span>
                </DropdownMenuItem>
              ))}
              <DropdownMenuSeparator />
              <DropdownMenuItem
                label="No project"
                onSelect={() => {
                  void actions.moveFileToProject(file.fileId, null);
                }}
              >
                No project
              </DropdownMenuItem>
            </DropdownMenuSubContent>
          </DropdownMenuSub>
        )}
      </RowMenu>
    </li>
  );
}

const noCodebases: ReadonlyArray<StudioProjectCodebase> = [];

/**
 * Studio's left sidebar. All projects shows every project as a group of its
 * threads, then threads in no project; a single project shows its threads or
 * files and its home. Settled sits pinned at the bottom. Narrow selectors keep
 * streaming text in the open thread from re-rendering it.
 */
export function StudioSidebar({
  pages,
}: {
  readonly pages?: Pick<WorkspacePageController, "page" | "closeSearch">;
}) {
  const chats = useStudioStore((s) => s.chats);
  const projects = useStudioStore((s) => s.projects);
  const codebases = useStudioStore((s) => s.codebases);
  const libraryFiles = useStudioStore((s) => s.libraryFiles);
  const selectedChatId = useStudioStore((s) => s.selectedChatId);
  const selectedProjectId = useStudioStore((s) => s.selectedProjectId);
  const sidebarPane = useStudioStore((s) => s.sidebarPane);
  const sidebarMode = useStudioStore((s) => s.sidebarMode);
  const archivedChatCount = useStudioStore((s) => s.archivedChatCount);
  const activeView = useStudioStore((s) => s.activeView);
  const previewFileId = useStudioStore((s) => s.previewTarget?.fileId ?? null);
  const busyAction = useStudioStore((s) => s.busyAction);
  const loadingSnapshot = useStudioStore((s) => s.loadingSnapshot);
  const snapshotLoaded = useStudioStore((s) => s.snapshotLoaded);
  const actions = useStudioStore((s) => s.actions);

  const studioOnScreen = pages === undefined || pages.page === "studio";
  const [newProjectOpen, setNewProjectOpen] = useState(false);
  const [collapsed, setCollapsed] = useState<ReadonlySet<string>>(() => new Set());
  const [deleteOpen, setDeleteOpen] = useState(false);
  const [confirmDelete, setConfirmDelete] = useState<{
    readonly chatId: string;
    readonly title: string;
  } | null>(null);

  const selectedProject = projects.find((project) => project.projectId === selectedProjectId);
  const fileCounts = useMemo(() => {
    const counts = new Map<string, number>();
    for (const file of libraryFiles) {
      if (file.deletedAt === null && file.projectId !== null) {
        counts.set(file.projectId, (counts.get(file.projectId) ?? 0) + 1);
      }
    }
    return counts;
  }, [libraryFiles]);
  const allFileCount = useMemo(
    () => libraryFiles.filter((file) => file.deletedAt === null).length,
    [libraryFiles],
  );
  const codebasesByProject = useMemo(() => {
    const byProject = new Map<string, Array<StudioProjectCodebase>>();
    for (const codebase of codebases) {
      const list = byProject.get(codebase.projectId) ?? [];
      list.push(codebase);
      byProject.set(codebase.projectId, list);
    }
    return byProject;
  }, [codebases]);
  const looseThreads = useMemo(() => studioThreadsIn(chats, null, projects), [chats, projects]);

  const askDelete = (chatId: string, title: string) => {
    setConfirmDelete({ chatId, title });
    setDeleteOpen(true);
  };

  const openThread = (chatId: string) => {
    pages?.closeSearch();
    void actions.selectChat(chatId);
  };

  const threadRows = (rows: ReadonlyArray<StudioChatSummary>, label: string) => (
    <ul aria-label={label} className="flex flex-col gap-0.5">
      {rows.map((summary) => (
        <StudioThreadRow
          key={summary.chat.chatId}
          summary={summary}
          projects={projects}
          projectCodebases={
            summary.chat.projectId === null
              ? noCodebases
              : (codebasesByProject.get(summary.chat.projectId) ?? noCodebases)
          }
          selected={
            studioOnScreen && activeView === "chats" && selectedChatId === summary.chat.chatId
          }
          onOpen={() => openThread(summary.chat.chatId)}
          onDelete={askDelete}
        />
      ))}
    </ul>
  );

  const toggleGroup = (projectId: string) => {
    setCollapsed((prev) => {
      const next = new Set(prev);
      if (next.has(projectId)) {
        next.delete(projectId);
      } else {
        next.add(projectId);
      }
      return next;
    });
  };

  const newProjectButton = (
    <button
      type="button"
      onClick={() => setNewProjectOpen(true)}
      className={cn(pageButtonClass, "text-muted-foreground")}
    >
      <PlusIcon aria-hidden="true" className="size-3.5" />
      New project
    </button>
  );

  const allProjectsTree = (
    <div className="flex flex-col gap-3">
      {projects.map((project) => {
        const open = !collapsed.has(project.projectId);
        const rows = studioThreadsIn(chats, project.projectId, projects);
        return (
          <div key={project.projectId} className="flex flex-col gap-0.5">
            <div className="flex items-center gap-0.5">
              <button
                type="button"
                aria-expanded={open}
                aria-label={`${open ? "Hide" : "Show"} ${project.name} threads`}
                onClick={() => toggleGroup(project.projectId)}
                className="flex size-6 shrink-0 items-center justify-center rounded-sm text-muted-foreground hover:bg-accent focus-visible:outline-2 focus-visible:outline-ring"
              >
                <ChevronRightIcon
                  aria-hidden="true"
                  className={cn("size-3.5 transition-transform", open && "rotate-90")}
                />
              </button>
              <button
                type="button"
                onClick={() => {
                  pages?.closeSearch();
                  actions.selectProject(project.projectId);
                }}
                className={cn(pageButtonClass, "min-w-0 flex-1 px-1 font-medium")}
              >
                <StudioProjectBadge name={project.name} tintIndex={project.tintIndex} />
                <span className="min-w-0 flex-1 truncate">{project.name}</span>
                <span className="shrink-0 text-[11px]/4 font-normal text-muted-foreground">
                  {codebasesByProject.has(project.projectId)
                    ? studioRepoCountLabel(codebasesByProject.get(project.projectId)?.length ?? 0)
                    : rows.length}
                </span>
              </button>
            </div>
            {open ? (
              rows.length > 0 ? (
                <div className="pl-5">{threadRows(rows, `${project.name} threads`)}</div>
              ) : (
                <p className="py-0.5 pl-7 text-[12px]/4 text-muted-foreground">No threads yet</p>
              )
            ) : null}
          </div>
        );
      })}
      {looseThreads.length > 0 ? (
        <div className="flex flex-col gap-0.5">
          <h3 className={cn(sectionHeadingClass, "px-2 pb-1")}>
            {projects.length > 0 ? "Quick threads" : "Recent"}
          </h3>
          {threadRows(looseThreads, "Recent Studio conversations")}
        </div>
      ) : null}
      {newProjectButton}
    </div>
  );

  const projectView = (project: StudioProject) => {
    const rows = studioThreadsIn(chats, project.projectId, projects);
    const files = studioFilesIn(libraryFiles, project.projectId);
    return (
      <div className="flex flex-col gap-2">
        <SegmentedControl<"threads" | "files">
          aria-label="Project view"
          value={sidebarPane}
          onValueChange={(value) => {
            if (value !== null) {
              actions.setSidebarPane(value);
            }
          }}
          className="mx-1"
        >
          <SegmentedControlItem value="threads">Threads</SegmentedControlItem>
          <SegmentedControlItem value="files">Files</SegmentedControlItem>
        </SegmentedControl>
        <button
          type="button"
          aria-current={studioOnScreen && activeView === "project" ? "page" : undefined}
          onClick={() => {
            pages?.closeSearch();
            actions.openProjectHome(project.projectId);
          }}
          className={pageButtonClass}
        >
          <HomeIcon aria-hidden="true" className="size-3.5 shrink-0" />
          <span className="min-w-0 flex-1 truncate">Project home</span>
        </button>
        {sidebarPane === "threads" ? (
          rows.length > 0 ? (
            threadRows(rows, `${project.name} threads`)
          ) : (
            <p className="px-2 py-1 text-[13px]/5 text-muted-foreground">
              No threads yet. Start one with New thread.
            </p>
          )
        ) : files.length > 0 ? (
          <ul aria-label={`${project.name} files`} className="flex flex-col gap-0.5">
            {files.map((file) => (
              <StudioProjectFileRow
                key={file.fileId}
                file={file}
                projects={projects}
                selected={previewFileId === file.fileId}
                onOpen={() => {
                  pages?.closeSearch();
                  void actions.openFilePreview(file.fileId, null);
                }}
              />
            ))}
          </ul>
        ) : (
          <p className="px-2 py-1 text-[13px]/5 text-muted-foreground">
            Files made in this project's threads show here.
          </p>
        )}
      </div>
    );
  };

  return (
    <div className="flex min-h-0 flex-1 flex-col gap-2">
      <div className="flex flex-col gap-1.5 px-1">
        <h2 className="px-1 font-display text-[15px]/5 font-bold text-sidebar-foreground">
          Studio
        </h2>
        <StudioProjectSwitcher
          projects={projects}
          selectedProject={selectedProject}
          threadCount={chats.length}
          fileCounts={fileCounts}
          onNewProject={() => setNewProjectOpen(true)}
          onSelect={(projectId) => {
            pages?.closeSearch();
            actions.selectProject(projectId);
          }}
        />
      </div>

      {sidebarMode === "settled" ? (
        <StudioSettledDrawer onDelete={askDelete} />
      ) : (
        <>
          <div className="flex flex-col gap-1 px-1">
            <Button
              type="button"
              variant="outline"
              size="md"
              disabled={busyAction}
              onClick={() => {
                pages?.closeSearch();
                actions.startNewChat();
              }}
              className="w-full justify-start gap-2 font-medium"
            >
              <PlusIcon aria-hidden="true" className="size-4" />
              New thread
            </Button>
            {selectedProject === undefined ? (
              <nav aria-label="Studio views" className="flex flex-col gap-0.5 pt-0.5">
                <button
                  type="button"
                  aria-current={studioOnScreen && activeView === "files" ? "page" : undefined}
                  onClick={() => {
                    pages?.closeSearch();
                    actions.setActiveView("files");
                  }}
                  className={pageButtonClass}
                >
                  <FolderIcon aria-hidden="true" className="size-3.5 shrink-0" />
                  <span className="min-w-0 flex-1 truncate">All files</span>
                  {allFileCount > 0 ? (
                    <Badge variant="muted" className="shrink-0 text-[10.5px]/4">
                      {allFileCount}
                    </Badge>
                  ) : null}
                </button>
              </nav>
            ) : null}
          </div>

          <div className="flex min-h-0 flex-1 flex-col overflow-y-auto px-1 [scrollbar-gutter:stable]">
            {loadingSnapshot && !snapshotLoaded ? (
              <p className="px-2 py-2 text-[13px]/5 text-muted-foreground">Loading…</p>
            ) : selectedProject !== undefined ? (
              projectView(selectedProject)
            ) : chats.length === 0 && projects.length === 0 ? (
              <div className="flex flex-col gap-1">
                <p className="px-2 py-2 text-[13px]/5 text-muted-foreground">
                  Start a private thread. Studio manages a private folder automatically.
                </p>
                {newProjectButton}
              </div>
            ) : (
              allProjectsTree
            )}
          </div>
        </>
      )}

      <div className="shrink-0 border-t border-sidebar-border px-1 pt-1.5">
        <button
          type="button"
          aria-current={sidebarMode === "settled" ? "page" : undefined}
          onClick={() => {
            if (sidebarMode === "settled") {
              actions.closeSettled();
            } else {
              void actions.openSettled();
            }
          }}
          className={cn(pageButtonClass, archivedChatCount === 0 && "text-muted-foreground")}
        >
          <span className="min-w-0 flex-1 truncate">Settled</span>
          <span className="shrink-0 text-[11px]/4 text-muted-foreground tabular-nums">
            {archivedChatCount}
          </span>
          <ChevronRightIcon aria-hidden="true" className="size-3.5" />
        </button>
      </div>

      <StudioNewProjectDialog
        open={newProjectOpen}
        onOpenChange={setNewProjectOpen}
        defaultTintIndex={projects.length % 6}
      />

      <AlertDialog open={deleteOpen} onOpenChange={setDeleteOpen}>
        {confirmDelete !== null ? (
          <AlertDialogContent>
            <AlertDialogHeader>
              <AlertDialogTitle>
                Move &ldquo;{confirmDelete.title}&rdquo; to Trash?
              </AlertDialogTitle>
              <AlertDialogDescription>
                This removes the thread from Studio and moves its working folder to Trash. Saved
                library files and other threads stay untouched.
              </AlertDialogDescription>
            </AlertDialogHeader>
            <AlertDialogFooter>
              <AlertDialogCancel>Cancel</AlertDialogCancel>
              <AlertDialogAction
                variant="destructive"
                action={() =>
                  sidebarMode === "settled"
                    ? actions.deleteSettledChat(confirmDelete.chatId)
                    : actions.deleteChat(confirmDelete.chatId)
                }
              >
                Move to Trash
              </AlertDialogAction>
            </AlertDialogFooter>
          </AlertDialogContent>
        ) : null}
      </AlertDialog>
    </div>
  );
}
