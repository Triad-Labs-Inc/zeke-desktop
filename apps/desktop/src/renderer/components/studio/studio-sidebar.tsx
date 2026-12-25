import type { StudioLibraryFile, StudioProject, StudioProjectCodebase } from "@zeke/shared";
import { studioDisplayTitle } from "@zeke/shared/studioDisplayNames";
import {
  ArchiveIcon,
  ChevronRightIcon,
  FileIcon,
  FilesIcon,
  FolderGit2Icon,
  HomeIcon,
  MessagesSquareIcon,
  PlusIcon,
  SquarePenIcon,
} from "lucide-react";
import { type ReactNode, useEffect, useMemo, useState } from "react";
import type { StudioChatSummary } from "../../../studioIpc.ts";
import { modelLabelFor } from "../../lib/studioModels.ts";
import {
  studioFilesIn,
  studioPersonalCodebases,
  studioRepoCountLabel,
  studioThreadsIn,
} from "../../lib/studioProjects.ts";
import { useStudioStore } from "../../lib/studioStore.ts";
import { useNow } from "../../lib/useNow.ts";
import type { WorkspacePageController } from "../../lib/useWorkspacePage.ts";
import { cn } from "../../lib/utils.ts";
import { RowMenu } from "../docs-sidebar-rows.tsx";
import { Button } from "../ui/button.tsx";
import {
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuSub,
  DropdownMenuSubContent,
  DropdownMenuSubTrigger,
} from "../ui/dropdown-menu.tsx";
import { SegmentedControl, SegmentedControlItem } from "../ui/segmented-control.tsx";
import { StudioDeleteChatDialog } from "./studio-delete-chat-dialog.tsx";
import { StudioNewProjectDialog } from "./studio-new-project-dialog.tsx";
import { StudioProjectBadge } from "./studio-project-badge.tsx";
import { StudioProjectSwitcher } from "./studio-project-switcher.tsx";
import { StudioSettledDrawer } from "./studio-settled-drawer.tsx";
import {
  StudioSectionHeading,
  StudioSidebarPane,
  StudioSidebarScroll,
  StudioThreadGroup,
  StudioThreadList,
  studioNavRowClass,
  studioRowClass,
} from "./studio-sidebar-parts.tsx";
import { StudioThreadRow } from "./studio-thread-row.tsx";

/** How many threads show before "Show N more": in one project, and in each group of All projects. */
const projectThreadLimit = 10;
const groupThreadLimit = 5;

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
        className={cn(studioNavRowClass, "pr-8")}
      >
        <FileIcon aria-hidden="true" />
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
/** Quick threads' place among the collapsed groups, where a project has its id. */
const quickThreadsKey = "quick-threads";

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
  const capabilities = useStudioStore((s) => s.capabilities);
  const previewFileId = useStudioStore((s) => s.previewTarget?.fileId ?? null);
  const busyAction = useStudioStore((s) => s.busyAction);
  const loadingSnapshot = useStudioStore((s) => s.loadingSnapshot);
  const snapshotLoaded = useStudioStore((s) => s.snapshotLoaded);
  const actions = useStudioStore((s) => s.actions);
  const now = useNow(60_000);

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
      if (codebase.projectId === null) {
        continue;
      }
      const list = byProject.get(codebase.projectId) ?? [];
      list.push(codebase);
      byProject.set(codebase.projectId, list);
    }
    return byProject;
  }, [codebases]);
  const personalCodebases = useMemo(() => studioPersonalCodebases(codebases), [codebases]);
  const modelLabels = useMemo(() => {
    const labels = new Map<string, string>();
    for (const { chat } of chats) {
      if (chat.lastTarget !== null) {
        const { provider, model } = chat.lastTarget;
        const key = `${provider}\0${model}`;
        if (!labels.has(key)) {
          labels.set(key, modelLabelFor(provider, model, capabilities));
        }
      }
    }
    return labels;
  }, [chats, capabilities]);
  // The window knows how many threads are settled, not in which project: with
  // one chosen, its own count is read, again whenever the total changes.
  const selectedId = selectedProject?.projectId ?? null;
  const [settledInProject, setSettledInProject] = useState<{
    readonly projectId: string;
    readonly count: number | null;
  } | null>(null);
  const settledCount =
    selectedId === null
      ? archivedChatCount
      : archivedChatCount === 0
        ? 0
        : settledInProject?.projectId === selectedId
          ? settledInProject.count
          : null;
  useEffect(() => {
    if (selectedId === null || archivedChatCount === 0) {
      return undefined;
    }
    let isCurrent = true;
    void actions.countSettled(selectedId).then((count) => {
      if (isCurrent) {
        setSettledInProject({ projectId: selectedId, count });
      }
    });
    return () => {
      isCurrent = false;
    };
  }, [actions, selectedId, archivedChatCount]);
  const looseThreads = useMemo(() => studioThreadsIn(chats, null, projects), [chats, projects]);

  const [renaming, setRenaming] = useState<string | null>(null);
  if (renaming !== null && !chats.some(({ chat }) => chat.chatId === renaming)) {
    setRenaming(null);
  }
  const keptChatIds = new Set([selectedChatId, renaming].filter((id) => id !== null));

  const askDelete = (chatId: string, title: string) => {
    setConfirmDelete({ chatId, title });
    setDeleteOpen(true);
  };

  const newThread = (projectId?: string | null) => {
    pages?.closeSearch();
    actions.startNewChat(projectId);
  };

  // Keyed by what it lists, so one project's "Show N more" never carries over to the next.
  const threadList = (
    key: string,
    rows: ReadonlyArray<StudioChatSummary>,
    label: string,
    limit: number,
  ) => (
    <StudioThreadList
      key={key}
      threads={rows}
      label={label}
      limit={limit}
      keptChatIds={keptChatIds}
    >
      {(summary) => {
        const { chatId, projectId, lastTarget } = summary.chat;
        return (
          <StudioThreadRow
            summary={summary}
            projects={projects}
            codebases={
              projectId === null
                ? personalCodebases
                : (codebasesByProject.get(projectId) ?? noCodebases)
            }
            modelLabel={
              lastTarget === null
                ? null
                : (modelLabels.get(`${lastTarget.provider}\0${lastTarget.model}`) ?? null)
            }
            now={now}
            selected={studioOnScreen && activeView === "chats" && selectedChatId === chatId}
            onOpen={() => {
              pages?.closeSearch();
              void actions.selectChat(chatId);
            }}
            onDelete={askDelete}
            renaming={renaming === chatId}
            onRename={setRenaming}
          />
        );
      }}
    </StudioThreadList>
  );

  const toggleGroup = (key: string) => {
    setCollapsed((prev) => {
      const next = new Set(prev);
      if (next.has(key)) {
        next.delete(key);
      } else {
        next.add(key);
      }
      return next;
    });
  };

  const newProjectButton = (
    <button
      type="button"
      onClick={() => setNewProjectOpen(true)}
      className={cn(studioNavRowClass, "gap-2 px-2.5 text-muted-foreground [&_svg]:size-3.5")}
    >
      <PlusIcon aria-hidden="true" />
      New project
    </button>
  );

  const looseThreadsLabel = "Recent Studio conversations";
  const allProjectsTree = (
    <div className="flex flex-col gap-1">
      {projects.map((project) => {
        const rows = studioThreadsIn(chats, project.projectId, projects);
        const repos = codebasesByProject.get(project.projectId);
        return (
          <StudioThreadGroup
            key={project.projectId}
            name={project.name}
            threadsName={`${project.name} threads`}
            newThreadName={`New thread in ${project.name}`}
            icon={<StudioProjectBadge name={project.name} tintIndex={project.tintIndex} />}
            note={repos === undefined ? String(rows.length) : studioRepoCountLabel(repos.length)}
            threads={rows}
            open={!collapsed.has(project.projectId)}
            busy={busyAction}
            onToggle={() => toggleGroup(project.projectId)}
            onOpen={() => {
              pages?.closeSearch();
              actions.selectProject(project.projectId);
            }}
            onNewThread={() => newThread(project.projectId)}
          >
            {rows.length > 0 ? (
              threadList(project.projectId, rows, `${project.name} threads`, groupThreadLimit)
            ) : (
              <p className="pt-0.5 pb-2 pl-8 text-xs text-muted-foreground">No threads yet</p>
            )}
          </StudioThreadGroup>
        );
      })}
      {looseThreads.length === 0 ? null : projects.length === 0 ? (
        <div>
          <StudioSectionHeading title="Recent" count={looseThreads.length} />
          {threadList(quickThreadsKey, looseThreads, looseThreadsLabel, projectThreadLimit)}
        </div>
      ) : (
        <StudioThreadGroup
          name="Quick threads"
          threadsName="quick threads"
          newThreadName="New quick thread"
          icon={
            <MessagesSquareIcon
              aria-hidden="true"
              className="mx-px size-4 shrink-0 text-muted-foreground"
            />
          }
          note={String(looseThreads.length)}
          threads={looseThreads}
          open={!collapsed.has(quickThreadsKey)}
          busy={busyAction}
          onToggle={() => toggleGroup(quickThreadsKey)}
          onNewThread={() => newThread(null)}
        >
          {threadList(quickThreadsKey, looseThreads, looseThreadsLabel, groupThreadLimit)}
        </StudioThreadGroup>
      )}
      {newProjectButton}
    </div>
  );

  const projectList = (project: StudioProject) => {
    if (sidebarPane === "threads") {
      const rows = studioThreadsIn(chats, project.projectId, projects);
      const repoCount = codebasesByProject.get(project.projectId)?.length ?? 0;
      return (
        <>
          <StudioSectionHeading
            title="Threads"
            count={rows.length}
            note={repoCount > 0 ? `${studioRepoCountLabel(repoCount)} linked` : undefined}
          />
          {rows.length > 0 ? (
            threadList(project.projectId, rows, `${project.name} threads`, projectThreadLimit)
          ) : (
            <p className="px-2.5 py-1 text-detail text-muted-foreground">
              No threads yet. Start one with New thread.
            </p>
          )}
        </>
      );
    }
    const files = studioFilesIn(libraryFiles, project.projectId);
    return (
      <>
        <StudioSectionHeading title="Files" count={files.length} />
        {files.length > 0 ? (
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
          <p className="px-2.5 py-1 text-detail text-muted-foreground">
            Files made in this project's threads show here.
          </p>
        )}
      </>
    );
  };

  /** One of Studio's own views, above the threads. */
  const viewRow = (
    label: string,
    icon: ReactNode,
    current: boolean,
    count: number,
    open: () => void,
  ) => (
    <button
      type="button"
      aria-current={studioOnScreen && current ? "page" : undefined}
      onClick={() => {
        pages?.closeSearch();
        open();
      }}
      className={studioNavRowClass}
    >
      {icon}
      <span className="min-w-0 flex-1 truncate">{label}</span>
      {count > 0 ? (
        <span className="shrink-0 text-xs font-normal text-muted-foreground tabular-nums">
          {count}
        </span>
      ) : null}
    </button>
  );

  return (
    <div className="flex min-h-0 flex-1 flex-col px-1">
      <div className="mb-3.5 flex h-7 shrink-0 items-center gap-1 pl-2.5">
        <h2 className="min-w-0 flex-1 truncate text-xl font-semibold tracking-[-0.015em] text-sidebar-foreground">
          Studio
        </h2>
        <Button
          type="button"
          variant="ghost"
          size="icon-sm"
          aria-label="Start a new thread"
          title="Start a new thread"
          disabled={busyAction}
          onClick={() => newThread()}
          className="text-muted-foreground"
        >
          <SquarePenIcon aria-hidden="true" />
        </Button>
      </div>
      <StudioSidebarPane>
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

        {sidebarMode === "settled" ? (
          <StudioSettledDrawer project={selectedProject} onDelete={askDelete} />
        ) : (
          <>
            {selectedProject === undefined ? null : (
              <SegmentedControl<"threads" | "files">
                aria-label="Project view"
                value={sidebarPane}
                onValueChange={(value) => {
                  if (value !== null) {
                    actions.setSidebarPane(value);
                  }
                }}
                className="mt-2.5 shrink-0"
              >
                <SegmentedControlItem value="threads" className="h-[30px]">
                  Threads
                </SegmentedControlItem>
                <SegmentedControlItem value="files" className="h-[30px]">
                  Files
                </SegmentedControlItem>
              </SegmentedControl>
            )}
            <button
              type="button"
              disabled={busyAction}
              onClick={() => newThread()}
              className={cn(
                studioRowClass,
                "mt-2.5 h-9.5 shrink-0 gap-2.5 bg-accent px-3 font-medium hover:bg-sidebar-accent disabled:opacity-50 dark:bg-secondary dark:hover:bg-sidebar-accent",
              )}
            >
              <PlusIcon aria-hidden="true" className="size-4 shrink-0" />
              New thread
            </button>
            <nav aria-label="Studio views" className="mt-1.5 flex shrink-0 flex-col gap-0.5">
              {selectedProject === undefined ? (
                <>
                  {viewRow(
                    "All files",
                    <FilesIcon aria-hidden="true" />,
                    activeView === "files",
                    allFileCount,
                    () => actions.setActiveView("files"),
                  )}
                  {codebases.length > 0
                    ? viewRow(
                        "Codebases",
                        <FolderGit2Icon aria-hidden="true" />,
                        activeView === "codebases",
                        codebases.length,
                        () => actions.setActiveView("codebases"),
                      )
                    : null}
                </>
              ) : (
                viewRow(
                  "Project home",
                  <HomeIcon aria-hidden="true" />,
                  activeView === "project",
                  0,
                  () => actions.openProjectHome(selectedProject.projectId),
                )
              )}
            </nav>

            <StudioSidebarScroll>
              {loadingSnapshot && !snapshotLoaded ? (
                <p className="px-2.5 py-2 text-detail text-muted-foreground">Loading…</p>
              ) : selectedProject !== undefined ? (
                projectList(selectedProject)
              ) : chats.length === 0 && projects.length === 0 ? (
                <div className="flex flex-col gap-1">
                  <p className="px-2.5 py-2 text-detail text-muted-foreground">
                    Start a private thread. Studio manages a private folder automatically.
                  </p>
                  {newProjectButton}
                </div>
              ) : (
                allProjectsTree
              )}
            </StudioSidebarScroll>
          </>
        )}
      </StudioSidebarPane>

      {/* A 52-pixel strip that ends at the window's edge, in the column's own margin. */}
      <div className="-mb-3.5 flex h-[52px] shrink-0 items-center border-t border-border">
        <button
          type="button"
          aria-current={sidebarMode === "settled" ? "page" : undefined}
          onClick={() => {
            if (sidebarMode === "settled") {
              actions.closeSettled();
            } else {
              actions.openSettled();
            }
          }}
          className={cn(studioNavRowClass, "px-2.5 text-muted-foreground")}
        >
          <ArchiveIcon aria-hidden="true" />
          <span className="min-w-0 flex-1 truncate">
            {selectedProject === undefined ? "Settled" : `Settled in ${selectedProject.name}`}
          </span>
          <span className="shrink-0 text-xs tabular-nums">{settledCount}</span>
          <ChevronRightIcon aria-hidden="true" className="size-3.5!" />
        </button>
      </div>

      <StudioNewProjectDialog
        open={newProjectOpen}
        onOpenChange={setNewProjectOpen}
        defaultTintIndex={projects.length % 6}
      />

      <StudioDeleteChatDialog
        open={deleteOpen}
        onOpenChange={setDeleteOpen}
        chat={confirmDelete}
        onDelete={(chatId, options) =>
          sidebarMode === "settled"
            ? actions.deleteSettledChat(chatId, options)
            : actions.deleteChat(chatId, options)
        }
      />
    </div>
  );
}
