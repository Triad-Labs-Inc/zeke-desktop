import { FileIcon, MessageSquareIcon } from "lucide-react";
import { useId, useMemo, useState } from "react";
import { studioFilesIn, studioThreadsIn, studioThreadTitle } from "../../lib/studioProjects.ts";
import { useStudioStore } from "../../lib/studioStore.ts";
import { RowMenu } from "../docs-sidebar-rows.tsx";
import { Button } from "../ui/button.tsx";
import { DropdownMenuItem } from "../ui/dropdown-menu.tsx";
import { Textarea } from "../ui/textarea.tsx";
import { StudioComposer } from "./studio-composer.tsx";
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

/**
 * A project's home: its name (renames in place), instructions, a composer
 * that starts a thread in it, its files, and its recent threads.
 */
export function StudioProjectHome({ projectId }: { readonly projectId: string }) {
  const project = useStudioStore((s) => s.projects.find((p) => p.projectId === projectId));
  const chats = useStudioStore((s) => s.chats);
  const projects = useStudioStore((s) => s.projects);
  const libraryFiles = useStudioStore((s) => s.libraryFiles);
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

          <section aria-label="Project files" className="flex flex-col gap-2">
            <h3 className="text-[13px]/5 font-semibold text-foreground">Files</h3>
            {files.length === 0 ? (
              <p className="text-[12px]/4 text-muted-foreground">
                Files made in this project's threads show here.
              </p>
            ) : (
              <ul className="grid grid-cols-1 gap-2 sm:grid-cols-2">
                {files.map((file) => (
                  <li key={file.fileId}>
                    <button
                      type="button"
                      onClick={() => {
                        void actions.openFilePreview(file.fileId, null);
                      }}
                      className="flex w-full items-center gap-2 rounded-md border border-border px-3 py-2 text-left text-[13px]/5 hover:bg-accent focus-visible:outline-2 focus-visible:outline-ring"
                    >
                      <FileIcon
                        aria-hidden="true"
                        className="size-4 shrink-0 text-muted-foreground"
                      />
                      <span className="min-w-0 flex-1 truncate">{file.displayName}</span>
                    </button>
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
