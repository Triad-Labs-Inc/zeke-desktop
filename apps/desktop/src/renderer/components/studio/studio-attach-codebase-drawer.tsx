import type { StudioPickedCodebaseFolder, StudioProjectCodebase } from "@zeke/shared";
import {
  isManagedStudioCodebaseOrigin,
  studioCodebaseSetupCommandMaxLength,
} from "@zeke/shared/studioState";
import type { StudioPrivateFilesFound } from "@zeke/shared/studioPrivateFiles";
import { resolveStudioSettings } from "@zeke/shared/studioTitles";
import { useEffect, useId, useState } from "react";
import {
  noPrivateFilesEdits,
  type PrivateFilesDrawer,
  type PrivateFilesEdits,
  privateFilesChoiceToSave,
} from "../../lib/studioPrivateFileChoices.ts";
import { useStudioStore } from "../../lib/studioStore.ts";
import { Button } from "../ui/button.tsx";
import { Dialog, DialogContent, DialogDescription, DialogTitle } from "../ui/dialog.tsx";
import { Input } from "../ui/input.tsx";
import { StudioPrivateFilesSection } from "./studio-private-files-section.tsx";

/** What the drawer works on: a folder just picked, or one already linked. */
export type StudioCodebaseDrawerTarget =
  | { readonly kind: "attach"; readonly folder: StudioPickedCodebaseFolder }
  | { readonly kind: "configure"; readonly codebase: StudioProjectCodebase };

/** What the search of one folder answered. */
type PrivateFilesSearch = { readonly rootPath: string } & (
  | { readonly status: "found"; readonly found: StudioPrivateFilesFound }
  | { readonly status: "failed"; readonly message: string }
);

/**
 * The right-side drawer that links a folder to a project after the person
 * trusts it, or changes a linked folder's settings. It names exactly what
 * agents may touch; the folder itself is never moved, copied or deleted.
 */
export function StudioAttachCodebaseDrawer({
  projectId,
  projectName,
  target,
  onLinked,
  onClose,
}: {
  readonly projectId: string | null;
  readonly projectName: string;
  readonly target: StudioCodebaseDrawerTarget;
  /** Called once with the folder this drawer linked, right before it closes. */
  readonly onLinked?: (codebase: StudioProjectCodebase) => void;
  readonly onClose: () => void;
}) {
  const actions = useStudioStore((s) => s.actions);
  const alwaysCopies = useStudioStore(
    (s) => resolveStudioSettings(s.studioSettings).copyPrivateFiles,
  );
  const editing = target.kind === "configure" ? target.codebase : null;
  const editingManaged = editing !== null && isManagedStudioCodebaseOrigin(editing.origin);
  const [folder, setFolder] = useState<StudioPickedCodebaseFolder>(
    target.kind === "attach" ? target.folder : target.codebase,
  );
  const [setupCommand, setSetupCommand] = useState(editing?.setupCommand ?? "");
  const [pending, setPending] = useState(false);
  /** The folder is saved, and only the "Always" setting is left to save. */
  const [savedFolder, setSavedFolder] = useState<StudioProjectCodebase | null>(null);
  const isFolderSaved = savedFolder !== null;
  const [error, setError] = useState<string | null>(null);
  const setupId = useId();
  const setupHelpId = useId();
  const allowingId = useId();
  const editingId = editing?.codebaseId;
  const savedPrivateFiles = editing?.privateFiles ?? null;
  const [lastSearch, setPrivateFiles] = useState<PrivateFilesSearch | null>(null);
  const [privateFilesEdits, setPrivateFilesEdits] =
    useState<PrivateFilesEdits>(noPrivateFilesEdits);

  useEffect(() => {
    if (!folder.isGitRepo) {
      return undefined;
    }
    let isCurrent = true;
    void actions
      .findPrivateFiles(
        editingId === undefined ? { rootPath: folder.rootPath } : { codebaseId: editingId },
      )
      .then((result) => {
        if (isCurrent) {
          setPrivateFiles(
            result.ok
              ? { rootPath: folder.rootPath, status: "found", found: result.data }
              : { rootPath: folder.rootPath, status: "failed", message: result.message },
          );
        }
      });
    return () => {
      isCurrent = false;
    };
  }, [actions, editingId, folder.isGitRepo, folder.rootPath]);

  // A folder picked since has not been looked through yet.
  const privateFiles =
    folder.isGitRepo && lastSearch?.rootPath === folder.rootPath ? lastSearch : null;
  const privateFilesDrawer: PrivateFilesDrawer | null =
    privateFiles?.status === "found"
      ? {
          found: privateFiles.found,
          saved: savedPrivateFiles,
          isNewRepo: editing === null,
          edits: privateFilesEdits,
          setting: alwaysCopies,
        }
      : null;
  // Linking waits for the search, or the person would never be asked about what it finds.
  const isSearching = editing === null && folder.isGitRepo && privateFiles === null;

  const changeFolder = async () => {
    setError(null);
    const picked = await actions.pickCodebaseFolder();
    if (!picked.ok) {
      setError(picked.message);
      return;
    }
    if (picked.data !== null) {
      setFolder(picked.data);
      setPrivateFilesEdits(noPrivateFilesEdits);
    }
  };

  const trimmedCommand = setupCommand.trim();
  const command = folder.isGitRepo && trimmedCommand.length > 0 ? trimmedCommand : null;

  const saveFolder = () => {
    const choice =
      privateFilesDrawer === null ? undefined : privateFilesChoiceToSave(privateFilesDrawer);
    const chosen = choice === undefined ? {} : { privateFiles: choice };
    return editing === null
      ? actions.attachProjectCodebase({
          projectId,
          rootPath: folder.rootPath,
          setupCommand: command,
          // Trust and link with a command filled in is the approval to run it.
          setupApproved: command !== null,
          ...chosen,
        })
      : actions.updateProjectCodebase(editing.codebaseId, {
          setupCommand: command,
          setupApproved: command !== null,
          ...chosen,
        });
  };

  const close = (saved: StudioProjectCodebase | null) => {
    if (saved !== null && editing === null) {
      onLinked?.(saved);
    }
    onClose();
  };

  /** Everything is saved, or what went wrong. */
  const save = async (): Promise<
    { readonly saved: StudioProjectCodebase } | { readonly problem: string }
  > => {
    let saved = savedFolder;
    if (saved === null) {
      const result = await saveFolder();
      if (!result.ok) {
        return { problem: result.message };
      }
      saved = result.data;
    }
    const { always } = privateFilesEdits;
    if (always === null || always === alwaysCopies) {
      return { saved };
    }
    if (await actions.updateStudioSettings({ copyPrivateFiles: always })) {
      return { saved };
    }
    // Linked already, which can't be done twice: only the setting is tried again.
    setSavedFolder(saved);
    return {
      problem: `${folder.name} is ${editing === null ? "linked" : "saved"}, but Zeke couldn't save "Always do this for repos I link". Try again, or change it later in Settings › Studio.`,
    };
  };

  const submit = async () => {
    setPending(true);
    setError(null);
    const result = await save();
    setPending(false);
    if ("saved" in result) {
      close(result.saved);
    } else {
      setError(result.problem);
    }
  };

  const isLocked = pending || isFolderSaved;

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
        // Leaving now would not stop what is being saved, and the person would think it had.
        if (!open && !pending) {
          close(savedFolder);
        }
      }}
    >
      {/* `ph-no-capture`: folder paths never reach session replay (`lib/analytics.ts`). */}
      <DialogContent layout="sheet" className="ph-no-capture max-w-[480px] gap-0 p-0">
        <div className="flex flex-col gap-0.5 px-7 pt-6 pb-5">
          <DialogTitle>{editing === null ? `Link ${folder.name}` : editing.name}</DialogTitle>
          <DialogDescription className="text-detail">
            {editing === null
              ? `One-time setup for ${projectName}`
              : `Folder settings for ${projectName}`}
          </DialogDescription>
        </div>

        <div className="flex min-h-0 flex-1 flex-col gap-6 overflow-y-auto px-7 pb-6">
          <section aria-label="Folder on this computer" className="flex flex-col gap-2">
            <h3 className="text-sm font-semibold text-foreground">Folder on this computer</h3>
            <div className="flex items-center gap-3 rounded-md border border-border bg-card-fill px-3.5 py-3">
              <div className="flex min-w-0 flex-1 flex-col">
                <span className="truncate text-sm font-semibold text-foreground">
                  {folder.name}
                </span>
                <span
                  title={folder.rootPath}
                  className="truncate font-mono text-xs text-muted-foreground [direction:rtl] [text-align:left]"
                >
                  {/* `bdi` keeps the leading slash in front while the start is cut off. */}
                  <bdi>{folder.rootPath}</bdi>
                </span>
              </div>
              {editing === null ? (
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  disabled={isLocked}
                  onClick={() => {
                    void changeFolder();
                  }}
                  className="shrink-0"
                >
                  Change…
                </Button>
              ) : null}
            </div>
            {folder.isGitRepo ? (
              <>
                <p className="flex items-center gap-2 rounded-md bg-pill-connected px-3 py-2 text-xs text-pill-connected-foreground">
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
                <p className="text-detail text-muted-foreground">
                  Each new thread works in its own copy, on a fresh branch. The files in this folder
                  stay as they are.
                </p>
              </>
            ) : (
              <p className="text-detail text-muted-foreground">
                A plain folder. Threads work in it directly.
              </p>
            )}
          </section>

          {privateFilesDrawer !== null ? (
            <StudioPrivateFilesSection
              drawer={privateFilesDrawer}
              disabled={isLocked}
              onEdit={setPrivateFilesEdits}
            />
          ) : privateFiles?.status === "failed" ? (
            <p className="text-detail text-muted-foreground">
              Zeke couldn&rsquo;t look for private files to copy into new worktrees.{" "}
              {privateFiles.message}
            </p>
          ) : null}

          {folder.isGitRepo ? (
            <section className="flex flex-col gap-2">
              <div className="flex items-baseline justify-between gap-2">
                <label htmlFor={setupId} className="text-sm font-semibold text-foreground">
                  Setup command
                </label>
                <span className="text-detail text-muted-foreground">Optional</span>
              </div>
              <Input
                id={setupId}
                aria-describedby={setupHelpId}
                value={setupCommand}
                maxLength={studioCodebaseSetupCommandMaxLength}
                spellCheck={false}
                autoComplete="off"
                placeholder="pnpm install"
                disabled={isLocked}
                onValueChange={setSetupCommand}
                className="h-9.5 font-mono"
              />
              <p id={setupHelpId} className="text-detail text-muted-foreground">
                Runs in each new worktree, so tests and builds work right away.
              </p>
            </section>
          ) : null}

          <section aria-labelledby={allowingId} className="flex flex-col gap-1">
            <h3 id={allowingId} className="text-sm font-semibold text-foreground">
              What you&rsquo;re allowing
            </h3>
            <p className="text-detail text-muted-foreground">
              {folder.isGitRepo
                ? "Agents can read this repo and change their own copies of it. Your folder stays as it is, and you can unlink it at any time."
                : "Agents can read and change the files in this folder, as far as each thread's permissions allow. You can unlink it at any time."}
            </p>
          </section>

          {error !== null ? (
            <p role="alert" className="text-xs text-destructive">
              {error}
            </p>
          ) : null}
        </div>

        <div className="flex items-center gap-2 border-t border-border px-7 py-4">
          {editing === null ? (
            <span role="status" className="min-w-0 flex-1 truncate text-xs text-muted-foreground">
              {isSearching ? "Looking for private files…" : null}
            </span>
          ) : editingManaged ? (
            <span className="min-w-0 flex-1 truncate text-xs text-muted-foreground">
              Managed by Studio
            </span>
          ) : (
            <div className="min-w-0 flex-1">
              <Button
                type="button"
                variant="ghost"
                size="sm"
                disabled={pending}
                onClick={() => {
                  void detach();
                }}
                className="text-muted-foreground hover:text-destructive"
              >
                Unlink
              </Button>
            </div>
          )}
          <Button
            type="button"
            variant="outline"
            size="sm"
            disabled={pending}
            onClick={() => close(savedFolder)}
          >
            {isFolderSaved ? "Close" : "Cancel"}
          </Button>
          <Button
            type="button"
            size="sm"
            disabled={pending || isSearching}
            onClick={() => {
              void submit();
            }}
          >
            {isFolderSaved ? "Try again" : editing === null ? "Trust and link" : "Save"}
          </Button>
        </div>
      </DialogContent>
    </Dialog>
  );
}
