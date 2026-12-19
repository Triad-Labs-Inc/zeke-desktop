import type { StudioProject, StudioProjectCodebase } from "@zeke/shared";
import { FolderIcon, GitBranchIcon, MessageSquareIcon, PlusIcon } from "lucide-react";
import { useId, useMemo, useState } from "react";
import {
  studioCodebasesIn,
  studioFilesIn,
  studioThreadsIn,
  studioThreadTitle,
} from "../../lib/studioProjects.ts";
import { useStudioStore } from "../../lib/studioStore.ts";
import { RowMenu } from "../docs-sidebar-rows.tsx";
import { Button } from "../ui/button.tsx";
import { DropdownMenuItem } from "../ui/dropdown-menu.tsx";
import { Textarea } from "../ui/textarea.tsx";
import {
  StudioAttachCodebaseDrawer,
  type StudioCodebaseDrawerTarget,
} from "./studio-attach-codebase-drawer.tsx";
import { StudioComposer } from "./studio-composer.tsx";
import { StudioFileCard } from "./studio-file-card.tsx";
import { StudioInlineTitleInput } from "./studio-inline-title.tsx";
import { StudioProjectBadge } from "./studio-project-badge.tsx";

const recentThreadLimit = 8;

/** Instructions, edited here and saved with Save; a draft resets when the project changes. */
function StudioProjectInstructions({
  projectId,
  saved,
}: {
  readonly projectId: string;
  readonly saved: string;
}) {
  const actions = useStudioStore((s) => s.actions);
  const [draft, setDraft] = useState(saved);
  const [pending, setPending] = useState(false);
  const fieldId = useId();
  const descriptionId = useId();
  const changed = draft.trim() !== saved.trim();

  return (
    <section aria-labelledby={`${fieldId}-heading`} className="flex flex-col gap-2">
      <div className="flex flex-col gap-0.5">
        <h3 id={`${fieldId}-heading`} className="text-[13px]/5 font-semibold text-foreground">
          Instructions
        </h3>
        <p id={descriptionId} className="text-[12px]/4 text-muted-foreground">
          Instructions apply to every thread in this project.
        </p>
      </div>
      <Textarea
        id={fieldId}
        aria-label="Project instructions"
        aria-describedby={descriptionId}
        value={draft}
        maxLength={8_000}
        autoResize
        placeholder="For example: Use the board's numbers. Keep summaries to one page."
        className="max-h-60 min-h-20"
        onValueChange={setDraft}
      />
      <div className="flex justify-end gap-2">
        {changed ? (
          <Button type="button" variant="ghost" size="md" onClick={() => setDraft(saved)}>
            Discard
          </Button>
        ) : null}
        <Button
          type="button"
          variant="outline"
          size="md"
          disabled={!changed || pending}
          onClick={() => {
            setPending(true);
            void actions
              .updateProject(projectId, { instructions: draft.trim() })
              .finally(() => setPending(false));
          }}
        >
          Save instructions
        </Button>
      </div>
    </section>
  );
}

/** One attached folder: its name, Git branch, path, Configure, and New thread in it. */
function StudioCodebaseRow({
  codebase,
  onConfigure,
}: {
  readonly codebase: StudioProjectCodebase;
  readonly onConfigure: () => void;
}) {
  const actions = useStudioStore((s) => s.actions);
  const Icon = codebase.isGitRepo ? GitBranchIcon : FolderIcon;
  return (
    <li className="flex items-center gap-3 rounded-md border border-border bg-card px-3 py-2.5">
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
    </li>
  );
}

/**
 * The folders a project's threads may work in. With none, only a quiet Add
 * folder shows: a project of docs and decks sees no Git words at all.
 */
function StudioProjectCodebases({ project }: { readonly project: StudioProject }) {
  const allCodebases = useStudioStore((s) => s.codebases);
  const actions = useStudioStore((s) => s.actions);
  const codebases = useMemo(
    () => studioCodebasesIn(allCodebases, project.projectId),
    [allCodebases, project.projectId],
  );
  const [drawer, setDrawer] = useState<StudioCodebaseDrawerTarget | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [picking, setPicking] = useState(false);

  const addFolder = async () => {
    setError(null);
    setPicking(true);
    const picked = await actions.pickCodebaseFolder();
    setPicking(false);
    if (!picked.ok) {
      setError(picked.message);
      return;
    }
    if (picked.data !== null) {
      setDrawer({ kind: "attach", folder: picked.data });
    }
  };

  const drawerView =
    drawer === null ? null : (
      <StudioAttachCodebaseDrawer
        projectId={project.projectId}
        projectName={project.name}
        target={drawer}
        onClose={() => setDrawer(null)}
      />
    );
  const errorView =
    error === null ? null : (
      <p role="alert" className="text-[12px]/4 text-destructive">
        {error}
      </p>
    );

  if (codebases.length === 0) {
    return (
      <div className="flex flex-col gap-1">
        <Button
          type="button"
          variant="ghost"
          size="md"
          disabled={picking}
          onClick={() => {
            void addFolder();
          }}
          className="gap-1 self-start px-1.5 text-[12px]/4 text-muted-foreground hover:text-foreground"
        >
          <PlusIcon aria-hidden="true" className="size-3.5" />
          Add folder
        </Button>
        {errorView}
        {drawerView}
      </div>
    );
  }

  return (
    <section aria-label="Codebases and folders" className="flex flex-col gap-2">
      <div className="flex items-center justify-between gap-2">
        <h3 className="font-mono text-[11px]/4 font-medium tracking-wide text-muted-foreground uppercase">
          Codebases & folders · {codebases.length}
        </h3>
        <Button
          type="button"
          variant="outline"
          size="md"
          disabled={picking}
          onClick={() => {
            void addFolder();
          }}
          className="gap-1 text-[12px]/4"
        >
          <PlusIcon aria-hidden="true" className="size-3.5" />
          Add codebase
        </Button>
      </div>
      {errorView}
      <ul className="flex flex-col gap-1.5">
        {codebases.map((codebase) => (
          <StudioCodebaseRow
            key={codebase.codebaseId}
            codebase={codebase}
            onConfigure={() => setDrawer({ kind: "configure", codebase })}
          />
        ))}
      </ul>
      {drawerView}
    </section>
  );
}

/**
 * A project's home: its name (renames in place), instructions, a composer
 * that starts a thread in it, its files, and its recent threads.
 */
export function StudioProjectHome({ projectId }: { readonly projectId: string }) {
  const project = useStudioStore((s) => s.projects.find((p) => p.projectId === projectId));
  const chats = useStudioStore((s) => s.chats);
  const projects = useStudioStore((s) => s.projects);
  const libraryFiles = useStudioStore((s) => s.libraryFiles);
  const fileVersionsById = useStudioStore((s) => s.fileVersionsById);
  const previewFileId = useStudioStore((s) => s.previewTarget?.fileId ?? null);
  const busyAction = useStudioStore((s) => s.busyAction);
  const actions = useStudioStore((s) => s.actions);
  const [renaming, setRenaming] = useState(false);

  const threads = useMemo(
    () => studioThreadsIn(chats, projectId, projects).slice(0, recentThreadLimit),
    [chats, projectId, projects],
  );
  const files = useMemo(() => studioFilesIn(libraryFiles, projectId), [libraryFiles, projectId]);

  if (project === undefined) {
    return (
      <div className="flex flex-1 items-center justify-center text-[13px]/5 text-muted-foreground">
        This project was archived.
      </div>
    );
  }

  return (
    <div className="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden">
      <div className="flex min-h-0 flex-1 flex-col overflow-y-auto px-4 py-6 sm:px-6">
        <div className="mx-auto flex w-full max-w-2xl flex-col gap-6">
          <div className="group/row relative flex items-center gap-3 pr-8">
            <StudioProjectBadge name={project.name} tintIndex={project.tintIndex} size="lg" />
            {renaming ? (
              <StudioInlineTitleInput
                initial={project.name}
                label={`Rename ${project.name}`}
                maxLength={120}
                className="h-8 max-w-md text-[15px] font-semibold"
                onCommit={(name) => actions.updateProject(project.projectId, { name })}
                onDone={() => setRenaming(false)}
              />
            ) : (
              <button
                type="button"
                title="Rename project"
                onClick={() => setRenaming(true)}
                className="min-w-0 truncate rounded-sm px-1 text-left font-display text-[20px]/7 font-bold text-foreground hover:bg-accent focus-visible:outline-2 focus-visible:outline-ring"
              >
                {project.name}
              </button>
            )}
            <RowMenu
              label={`Actions for ${project.name}`}
              align="end"
              className="absolute top-1/2 right-0 size-7 -translate-y-1/2 text-muted-foreground [&_svg]:size-4"
            >
              {(then) => (
                <>
                  <DropdownMenuItem onSelect={() => then(() => setRenaming(true))}>
                    Rename
                  </DropdownMenuItem>
                  <DropdownMenuItem
                    variant="destructive"
                    onSelect={() => {
                      void actions.archiveProject(project.projectId);
                    }}
                  >
                    Archive project
                  </DropdownMenuItem>
                </>
              )}
            </RowMenu>
          </div>

          <StudioProjectInstructions
            key={`${project.projectId}:${project.updatedAt}`}
            projectId={project.projectId}
            saved={project.instructions}
          />

          <StudioProjectCodebases key={project.projectId} project={project} />

          <section aria-label="Project files" className="flex flex-col gap-2">
            <h3 className="text-[13px]/5 font-semibold text-foreground">Files</h3>
            {files.length === 0 ? (
              <p className="text-[12px]/4 text-muted-foreground">
                Files made in this project's threads show here.
              </p>
            ) : (
              <ul className="flex flex-col gap-1.5">
                {files.map((file) => (
                  <li key={file.fileId}>
                    {/* The same rows as All files, its project filter set to this project. */}
                    <StudioFileCard
                      file={file}
                      versions={fileVersionsById[file.fileId]}
                      projects={projects}
                      selected={previewFileId === file.fileId}
                      busy={busyAction}
                      onPreview={(fileId, versionNumber) => {
                        void actions.openFilePreview(fileId, versionNumber ?? null);
                      }}
                      onOpenExternal={(fileId, versionNumber) =>
                        actions.openLibraryFile(fileId, versionNumber)
                      }
                      onReveal={(fileId, versionNumber) =>
                        actions.revealLibraryFile(fileId, versionNumber)
                      }
                      onSaveCopy={(fileId, versionNumber) =>
                        actions.saveLibraryFileCopy(fileId, versionNumber)
                      }
                      onStartNewChatWithFile={(fileId) => actions.startNewChatWithFile(fileId)}
                      onOpenSourceChat={(chatId, fileId) => {
                        void actions.openSourceChat(chatId, { previewFileId: fileId });
                      }}
                      onLoadVersions={(fileId) => actions.listFileVersions(fileId)}
                      onRestoreVersion={(fileId, versionNumber) =>
                        actions.restoreFileVersion(fileId, versionNumber)
                      }
                      onMoveToProject={(fileId, toProjectId) => {
                        void actions.moveFileToProject(fileId, toProjectId);
                      }}
                    />
                  </li>
                ))}
              </ul>
            )}
          </section>

          <section aria-label="Recent threads" className="flex flex-col gap-2">
            <h3 className="text-[13px]/5 font-semibold text-foreground">Recent threads</h3>
            {threads.length === 0 ? (
              <p className="text-[12px]/4 text-muted-foreground">
                No threads yet. Write below to start the first one.
              </p>
            ) : (
              <ul className="flex flex-col gap-1">
                {threads.map((summary) => (
                  <li key={summary.chat.chatId}>
                    <button
                      type="button"
                      onClick={() => {
                        void actions.selectChat(summary.chat.chatId);
                      }}
                      className="flex w-full items-center gap-2 rounded-md px-2 py-1.5 text-left text-[13px]/5 hover:bg-accent focus-visible:outline-2 focus-visible:outline-ring"
                    >
                      <MessageSquareIcon
                        aria-hidden="true"
                        className="size-3.5 shrink-0 text-muted-foreground"
                      />
                      <span className="min-w-0 flex-1 truncate">
                        {studioThreadTitle(summary.chat)}
                      </span>
                    </button>
                  </li>
                ))}
              </ul>
            )}
          </section>
        </div>
      </div>
      <StudioComposer />
    </div>
  );
}
