import type { StudioProject, StudioProjectCodebase } from "@zeke/shared";
import { MessageSquareIcon, PlusIcon } from "lucide-react";
import { useId, useMemo, useState } from "react";
import { studioCodebasesIn, studioFilesIn, studioThreadTitle } from "../../lib/studioProjects.ts";
import { useStudioStore } from "../../lib/studioStore.ts";
import { studioMainThreadsByProject, studioThreadForestOf } from "../../lib/studioThreadTree.ts";
import { RowMenu } from "../docs-sidebar-rows.tsx";
import { Button } from "../ui/button.tsx";
import { DropdownMenuItem } from "../ui/dropdown-menu.tsx";
import { Textarea } from "../ui/textarea.tsx";
import {
  StudioAttachCodebaseDrawer,
  type StudioCodebaseDrawerTarget,
} from "./studio-attach-codebase-drawer.tsx";
import { StudioCodebaseRow } from "./studio-codebase-row.tsx";
import { StudioComposer } from "./studio-composer.tsx";
import { StudioFileCard } from "./studio-file-card.tsx";
import { StudioCopyIdItem } from "./studio-copy-id.tsx";
import { StudioInlineTitleInput } from "./studio-inline-title.tsx";
import { StudioProjectBadge } from "./studio-project-badge.tsx";
import { StudioRemoveCodebaseDialog } from "./studio-remove-codebase-dialog.tsx";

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
    <section
      aria-labelledby={`${fieldId}-heading`}
      data-studio-unsaved={changed ? "" : undefined}
      className="flex flex-col gap-2"
    >
      <div className="flex flex-col gap-0.5">
        <h3 id={`${fieldId}-heading`} className="text-detail font-semibold text-foreground">
          Instructions
        </h3>
        <p id={descriptionId} className="text-xs text-muted-foreground">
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
          <Button type="button" variant="ghost" size="sm" onClick={() => setDraft(saved)}>
            Discard
          </Button>
        ) : null}
        <Button
          type="button"
          variant="outline"
          size="sm"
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

/**
 * The folders a project's threads may work in. With none, only a quiet Add
 * folder shows: a project of docs and decks sees no Git words at all.
 */
function StudioProjectCodebases({ project }: { readonly project: StudioProject }) {
  const allCodebases = useStudioStore((s) => s.codebases);
  const projects = useStudioStore((s) => s.projects);
  const actions = useStudioStore((s) => s.actions);
  const codebases = useMemo(
    () => studioCodebasesIn(allCodebases, project.projectId),
    [allCodebases, project.projectId],
  );
  const [drawer, setDrawer] = useState<StudioCodebaseDrawerTarget | null>(null);
  const [removing, setRemoving] = useState<StudioProjectCodebase | null>(null);
  const [removeOpen, setRemoveOpen] = useState(false);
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
      <p role="alert" className="text-xs text-destructive">
        {error}
      </p>
    );

  // One place for the drawer in both: linking the first folder must not close and forget it.
  if (codebases.length === 0) {
    return (
      <>
        <div className="flex flex-col gap-1">
          <Button
            type="button"
            variant="ghost"
            size="sm"
            disabled={picking}
            onClick={() => {
              void addFolder();
            }}
            className="gap-1 self-start px-1.5 text-muted-foreground hover:text-foreground"
          >
            <PlusIcon aria-hidden="true" className="size-3.5" />
            Add folder
          </Button>
          {errorView}
        </div>
        {drawerView}
      </>
    );
  }

  return (
    <>
      <section aria-label="Linked repos" className="flex flex-col gap-2">
        <div className="flex items-center justify-between gap-2">
          <h3 className="text-xs font-medium text-muted-foreground">
            Linked repos · {codebases.length}
          </h3>
          <Button
            type="button"
            variant="outline"
            size="sm"
            disabled={picking}
            onClick={() => {
              void addFolder();
            }}
            className="gap-1"
          >
            <PlusIcon aria-hidden="true" className="size-3.5" />
            Link repo
          </Button>
        </div>
        {errorView}
        <ul className="flex flex-col gap-1.5">
          {codebases.map((codebase) => (
            <StudioCodebaseRow
              key={codebase.codebaseId}
              codebase={codebase}
              projects={projects}
              onConfigure={() => setDrawer({ kind: "configure", codebase })}
              onRemove={() => {
                setRemoving(codebase);
                setRemoveOpen(true);
              }}
              onMoveError={setError}
            />
          ))}
        </ul>
        <StudioRemoveCodebaseDialog
          open={removeOpen}
          onOpenChange={setRemoveOpen}
          codebase={removing}
        />
      </section>
      {drawerView}
    </>
  );
}

/**
 * A project's home: its name (renames in place), instructions, a composer
 * that starts a thread in it, its files, and its recent threads.
 */
export function StudioProjectHome({ projectId }: { readonly projectId: string }) {
  const project = useStudioStore((s) => s.projects.find((p) => p.projectId === projectId));
  const projects = useStudioStore((s) => s.projects);
  const libraryFiles = useStudioStore((s) => s.libraryFiles);
  const fileVersionsById = useStudioStore((s) => s.fileVersionsById);
  const previewFileId = useStudioStore((s) => s.previewTarget?.fileId ?? null);
  const busyAction = useStudioStore((s) => s.busyAction);
  const actions = useStudioStore((s) => s.actions);
  const [renaming, setRenaming] = useState(false);

  const forest = useStudioStore(studioThreadForestOf);
  const threads = useMemo(
    () =>
      (studioMainThreadsByProject(forest, projects).get(projectId) ?? []).slice(
        0,
        recentThreadLimit,
      ),
    [forest, projectId, projects],
  );
  const files = useMemo(() => studioFilesIn(libraryFiles, projectId), [libraryFiles, projectId]);

  if (project === undefined) {
    return (
      <div className="flex flex-1 items-center justify-center text-detail text-muted-foreground">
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
                className="h-8 max-w-md text-heading font-semibold"
                onCommit={(name) => actions.updateProject(project.projectId, { name })}
                onDone={() => setRenaming(false)}
              />
            ) : (
              <button
                type="button"
                title="Rename project"
                onClick={() => setRenaming(true)}
                className="min-w-0 truncate rounded-sm px-1 text-left font-display text-xl font-bold text-foreground hover:bg-accent focus-visible:outline-2 focus-visible:outline-ring"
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
                  <StudioCopyIdItem id={project.projectId} />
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
            <h3 className="text-detail font-semibold text-foreground">Files</h3>
            {files.length === 0 ? (
              <p className="text-xs text-muted-foreground">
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
                      onDownload={(fileId, format) => actions.saveDocumentExport(fileId, format)}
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
            <h3 className="text-detail font-semibold text-foreground">Recent threads</h3>
            {threads.length === 0 ? (
              <p className="text-xs text-muted-foreground">
                No threads yet. Write below to start the first one.
              </p>
            ) : (
              <ul className="flex flex-col gap-1">
                {threads.map(({ summary }) => (
                  <li key={summary.chat.chatId}>
                    <button
                      type="button"
                      onClick={() => {
                        void actions.selectChat(summary.chat.chatId);
                      }}
                      className="flex w-full items-center gap-2 rounded-md px-2 py-1.5 text-left text-detail hover:bg-accent focus-visible:outline-2 focus-visible:outline-ring"
                    >
                      <MessageSquareIcon
                        aria-hidden="true"
                        className="size-3.5 shrink-0 text-muted-foreground"
                      />
                      <span dir="auto" className="min-w-0 flex-1 truncate">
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
