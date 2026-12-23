import type {
  StudioCodebaseDefaultMode,
  StudioPickedCodebaseFolder,
  StudioProjectCodebase,
} from "@zeke/shared";
import {
  isManagedStudioCodebaseOrigin,
  studioCodebaseSetupCommandMaxLength,
} from "@zeke/shared/studioState";
import { useId, useState } from "react";
import { useStudioStore } from "../../lib/studioStore.ts";
import { cn } from "../../lib/utils.ts";
import { Button } from "../ui/button.tsx";
import { Dialog, DialogContent, DialogDescription, DialogTitle } from "../ui/dialog.tsx";
import { Input } from "../ui/input.tsx";

/** What the drawer works on: a folder just picked, or a codebase already attached. */
export type StudioCodebaseDrawerTarget =
  | { readonly kind: "attach"; readonly folder: StudioPickedCodebaseFolder }
  | { readonly kind: "configure"; readonly codebase: StudioProjectCodebase };

const gitModeChoices: ReadonlyArray<{
  readonly mode: StudioCodebaseDefaultMode;
  readonly title: string;
  readonly detail: string;
  readonly recommended?: boolean;
}> = [
  {
    mode: "worktree",
    title: "Isolated worktree",
    detail: "A fresh branch for each thread. Keeps the main checkout untouched.",
    recommended: true,
  },
  { mode: "main", title: "Main folder", detail: "Edits the checkout directly, in place." },
];

/**
 * The right-side drawer that attaches a folder to a project after the person
 * trusts it, or changes an attached folder's settings. It names exactly what
 * agents may touch; the folder itself is never moved, copied or deleted.
 */
export function StudioAttachCodebaseDrawer({
  projectId,
  projectName,
  target,
  onClose,
}: {
  readonly projectId: string | null;
  readonly projectName: string;
  readonly target: StudioCodebaseDrawerTarget;
  readonly onClose: () => void;
}) {
  const actions = useStudioStore((s) => s.actions);
  const editing = target.kind === "configure" ? target.codebase : null;
  const editingManaged = editing !== null && isManagedStudioCodebaseOrigin(editing.origin);
  const [folder, setFolder] = useState<StudioPickedCodebaseFolder>(
    target.kind === "attach" ? target.folder : target.codebase,
  );
  const [mode, setMode] = useState<StudioCodebaseDefaultMode>(
    editing?.defaultMode ?? (folder.isGitRepo ? "worktree" : "folder"),
  );
  const [setupCommand, setSetupCommand] = useState(editing?.setupCommand ?? "");
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const setupId = useId();
  const setupHelpId = useId();
  const modeLabelId = useId();

  const changeFolder = async () => {
    setError(null);
    const picked = await actions.pickCodebaseFolder();
    if (!picked.ok) {
      setError(picked.message);
      return;
    }
    if (picked.data !== null) {
      setFolder(picked.data);
      setMode(picked.data.isGitRepo ? "worktree" : "folder");
    }
  };

  const trimmedCommand = setupCommand.trim();
  const command = folder.isGitRepo && trimmedCommand.length > 0 ? trimmedCommand : null;

  const submit = async () => {
    setPending(true);
    setError(null);
    const result =
      editing === null
        ? await actions.attachProjectCodebase({
            projectId,
            rootPath: folder.rootPath,
            defaultMode: mode,
            setupCommand: command,
            // Trust & attach with a command filled in is the approval to run it.
            setupApproved: command !== null,
          })
        : await actions.updateProjectCodebase(editing.codebaseId, {
            defaultMode: mode,
            setupCommand: command,
            setupApproved: command !== null,
          });
    setPending(false);
    if (!result.ok) {
      setError(result.message);
      return;
    }
    onClose();
  };

  const detach = async () => {
    if (editing === null) {
      return;
    }
    setPending(true);
    setError(null);
    const result = await actions.detachProjectCodebase(editing.codebaseId);
    setPending(false);
    if (!result.ok) {
      setError(result.message);
      return;
    }
    onClose();
  };

  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open) {
          onClose();
        }
      }}
    >
      {/* `ph-no-capture`: folder paths never reach session replay (`lib/analytics.ts`). */}
      <DialogContent layout="sheet" className="ph-no-capture gap-0 p-0">
        <div className="flex flex-col gap-0.5 px-6 pt-6 pb-4">
          <DialogTitle className="text-[18px]/6">
            {editing === null ? "Attach codebase" : editing.name}
          </DialogTitle>
          <DialogDescription className="text-[12px]/4">
            {editing === null
              ? `One-time trust and setup for ${projectName}`
              : `Folder settings for ${projectName}`}
          </DialogDescription>
        </div>

        <div className="flex min-h-0 flex-1 flex-col gap-5 overflow-y-auto px-6 pb-6">
          <section aria-label="Folder on this computer" className="flex flex-col gap-2">
            <h3 className="text-[13px]/5 font-semibold text-foreground">Folder on this computer</h3>
            <div className="flex items-center gap-3 rounded-md border border-border bg-muted/40 px-3 py-2.5">
              <div className="flex min-w-0 flex-1 flex-col">
                <span className="truncate text-[13px]/5 font-semibold text-foreground">
                  {folder.name}
                </span>
                <span
                  title={folder.rootPath}
                  className="truncate font-mono text-[11px]/4 text-muted-foreground [direction:rtl] [text-align:left]"
                >
                  {folder.rootPath}
                </span>
              </div>
              {editing === null ? (
                <Button
                  type="button"
                  variant="ghost"
                  size="md"
                  disabled={pending}
                  onClick={() => {
                    void changeFolder();
                  }}
                  className="shrink-0 text-[12px]/4"
                >
                  Change…
                </Button>
              ) : null}
            </div>
            {folder.isGitRepo ? (
              <p className="flex items-center gap-2 rounded-md bg-pill-connected px-3 py-2 text-[12px]/4 text-pill-connected-foreground">
                <span aria-hidden="true" className="size-1.5 shrink-0 rounded-full bg-online" />
                <span>
                  Git repository detected
                  {folder.defaultBranch !== null ? (
                    <>
                      {" · default branch "}
                      <span className="font-mono">{folder.defaultBranch}</span>
                    </>
                  ) : null}
                </span>
              </p>
            ) : (
              <p className="rounded-md bg-muted px-3 py-2 text-[12px]/4 text-muted-foreground">
                A plain folder. Threads work in it directly.
              </p>
            )}
          </section>

          {folder.isGitRepo ? (
            <section aria-labelledby={modeLabelId} className="flex flex-col gap-2">
              <h3 id={modeLabelId} className="text-[13px]/5 font-semibold text-foreground">
                New threads start in
              </h3>
              <div
                role="radiogroup"
                aria-labelledby={modeLabelId}
                className="grid grid-cols-2 gap-2"
              >
                {gitModeChoices.map((choice) => {
                  const selected = mode === choice.mode;
                  return (
                    <button
                      key={choice.mode}
                      type="button"
                      role="radio"
                      aria-checked={selected}
                      disabled={pending}
                      onClick={() => setMode(choice.mode)}
                      className={cn(
                        "flex flex-col gap-1 rounded-md border px-3 py-2.5 text-left focus-visible:outline-2 focus-visible:outline-ring",
                        selected
                          ? "border-foreground bg-background"
                          : "border-border bg-background hover:bg-accent",
                      )}
                    >
                      <span className="flex items-center justify-between gap-2">
                        <span className="text-[13px]/5 font-semibold text-foreground">
                          {choice.title}
                        </span>
                        {choice.recommended === true ? (
                          <span className="text-[11px]/4 font-medium text-pill-connected-foreground">
                            Recommended
                          </span>
                        ) : null}
                      </span>
                      <span className="text-[12px]/4 text-muted-foreground">{choice.detail}</span>
                    </button>
                  );
                })}
              </div>
            </section>
          ) : null}

          {folder.isGitRepo ? (
            <section className="flex flex-col gap-2">
              <div className="flex items-baseline justify-between gap-2">
                <label htmlFor={setupId} className="text-[13px]/5 font-semibold text-foreground">
                  Worktree setup command
                </label>
                <span className="text-[11px]/4 text-muted-foreground">Optional</span>
              </div>
              <Input
                id={setupId}
                aria-describedby={setupHelpId}
                value={setupCommand}
                maxLength={studioCodebaseSetupCommandMaxLength}
                spellCheck={false}
                autoComplete="off"
                placeholder="pnpm install --frozen-lockfile"
                disabled={pending}
                onValueChange={setSetupCommand}
                className="font-mono text-[12px]"
              />
              <p id={setupHelpId} className="text-[12px]/4 text-muted-foreground">
                Runs when a new worktree is made, so tests and builds work right away. Saving it
                here is your approval; it never runs otherwise.
              </p>
            </section>
          ) : null}

          <section
            aria-label="Trust and safety"
            className="flex flex-col gap-1.5 rounded-md border border-border bg-muted/40 px-4 py-3"
          >
            <h3 className="text-[13px]/5 font-semibold text-foreground">Trust & safety boundary</h3>
            <ul className="flex list-disc flex-col gap-1 pl-4 text-[12px]/4 text-muted-foreground">
              <li>
                Studio agents may read and edit files inside{" "}
                <span className="font-mono text-foreground">{folder.name}</span>, as your composer's
                permissions allow.
              </li>
              <li>Private Zeke data, sign-ins, and other workspaces stay locked.</li>
              <li>Docs, Slides, and Sheets stay in Zeke's own library.</li>
              <li>Detaching never moves, changes, or deletes the folder.</li>
            </ul>
          </section>

          {error !== null ? (
            <p role="alert" className="text-[12px]/4 text-destructive">
              {error}
            </p>
          ) : null}
        </div>

        <div className="flex items-center gap-2 border-t border-border px-6 py-3">
          {editing === null ? (
            <span className="min-w-0 flex-1 truncate text-[12px]/4 text-muted-foreground">
              Can be detached anytime
            </span>
          ) : editingManaged ? (
            <span className="min-w-0 flex-1 truncate text-[12px]/4 text-muted-foreground">
              Managed by Studio
            </span>
          ) : (
            <div className="min-w-0 flex-1">
              <Button
                type="button"
                variant="ghost"
                size="md"
                disabled={pending}
                onClick={() => {
                  void detach();
                }}
                className="text-[12px]/4 text-muted-foreground hover:text-destructive"
              >
                Detach
              </Button>
            </div>
          )}
          <Button type="button" variant="outline" size="md" disabled={pending} onClick={onClose}>
            Cancel
          </Button>
          <Button
            type="button"
            size="md"
            disabled={pending}
            onClick={() => {
              void submit();
            }}
          >
            {editing === null ? "Trust & attach" : "Save"}
          </Button>
        </div>
      </DialogContent>
    </Dialog>
  );
}
