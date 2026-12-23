import type { StudioProjectCodebase } from "@zeke/shared";
import { isManagedStudioCodebaseOrigin } from "@zeke/shared/studioState";
import { FolderOpenIcon, TriangleAlertIcon } from "lucide-react";
import { useEffect, useState } from "react";
import type { StudioCodebaseRemovalInfo } from "../../../studioIpc.ts";
import { useStudioStore } from "../../lib/studioStore.ts";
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

const plural = (count: number, one: string, many: string): string =>
  `${count} ${count === 1 ? one : many}`;

const dirtySummaryOf = (info: StudioCodebaseRemovalInfo): string | null => {
  const parts = [
    ...(info.modifiedCount > 0
      ? [plural(info.modifiedCount, "uncommitted change", "uncommitted changes")]
      : []),
    ...(info.unpushedCount > 0
      ? [plural(info.unpushedCount, "unpushed commit", "unpushed commits")]
      : []),
  ];
  return parts.length === 0 ? null : parts.join(" and ");
};

/**
 * Strictly separates removing a Studio-managed codebase (which moves ONLY that
 * exact single subfolder to OS Trash, showing the full path and an Inspect in
 * Finder link, board 04 / R6) from detaching a folder the person attached
 * themselves (which never touches disk).
 */
export function StudioRemoveCodebaseDialog({
  open,
  onOpenChange,
  codebase,
  onCompleted,
}: {
  readonly open: boolean;
  readonly onOpenChange: (open: boolean) => void;
  readonly codebase: StudioProjectCodebase | null;
  readonly onCompleted?: () => void;
}) {
  const actions = useStudioStore((s) => s.actions);
  const managed = codebase !== null && isManagedStudioCodebaseOrigin(codebase.origin);
  const codebaseId = codebase?.codebaseId ?? null;
  const [inspected, setInspected] = useState<
    | {
        readonly codebaseId: string;
        readonly status: "ready";
        readonly info: StudioCodebaseRemovalInfo;
      }
    | { readonly codebaseId: string; readonly status: "error" }
    | null
  >(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!open || !managed || codebaseId === null) {
      return undefined;
    }
    let cancelled = false;
    void actions
      .inspectCodebaseRemoval(codebaseId)
      .then((result) => {
        if (cancelled) {
          return;
        }
        if (result.ok) {
          setInspected({ codebaseId, status: "ready", info: result.data });
        } else {
          setInspected({ codebaseId, status: "error" });
        }
      })
      .catch(() => {
        if (!cancelled) {
          setInspected({ codebaseId, status: "error" });
        }
      });
    return () => {
      cancelled = true;
      setInspected(null);
    };
  }, [open, managed, codebaseId, actions]);

  const currentInspection = open && inspected?.codebaseId === codebaseId ? inspected : null;
  const inspecting = managed && currentInspection === null;
  const info = currentInspection?.status === "ready" ? currentInspection.info : null;
  const dirty = info !== null ? dirtySummaryOf(info) : null;
  const activeRuns = info?.activeRunCount ?? 0;
  const linkedWorktrees = info?.linkedWorktreeCount ?? 0;

  const handleConfirm = async () => {
    if (codebase === null) {
      return;
    }
    setError(null);
    const result = managed
      ? await actions.removeManagedCodebase(codebase.codebaseId)
      : await actions.detachProjectCodebase(codebase.codebaseId);
    if (!result.ok) {
      setError(result.message);
      throw new Error(result.message);
    }
    onCompleted?.();
  };

  return (
    <AlertDialog
      open={open && codebase !== null}
      onOpenChange={(next) => {
        if (!next) {
          setInspected(null);
          setError(null);
        }
        onOpenChange(next);
      }}
    >
      {codebase !== null ? (
        <AlertDialogContent className="ph-no-capture sm:max-w-lg">
          <AlertDialogHeader>
            <AlertDialogTitle>
              {managed ? (
                <>Remove &ldquo;{codebase.name}&rdquo;?</>
              ) : (
                <>Detach &ldquo;{codebase.name}&rdquo;?</>
              )}
            </AlertDialogTitle>
            <AlertDialogDescription>
              {managed
                ? "This removes it from Studio and moves only this folder to Trash. Nothing else in its parent folder is touched."
                : "Detaching removes this folder from Studio. Your folder and files on this computer are never moved, changed, or deleted."}
            </AlertDialogDescription>
          </AlertDialogHeader>

          {managed ? (
            <div className="flex flex-col gap-3">
              <div className="flex flex-col gap-1.5 rounded-md border border-border bg-muted/40 px-3 py-2.5">
                <span className="font-mono text-[11px]/4 text-muted-foreground uppercase">
                  Folder moving to Trash
                </span>
                <span
                  data-remove-codebase-path=""
                  title={codebase.rootPath}
                  className="font-mono text-[12px]/4.5 break-all text-foreground"
                >
                  {codebase.rootPath}
                </span>
                <button
                  type="button"
                  onClick={() => {
                    void actions.revealCodebaseFolder(codebase.codebaseId);
                  }}
                  className="mt-0.5 inline-flex items-center gap-1.5 self-start text-[12px]/4 text-muted-foreground underline underline-offset-2 hover:text-foreground"
                >
                  <FolderOpenIcon aria-hidden="true" className="size-3.5" />
                  Inspect in Finder
                </button>
              </div>

              {dirty !== null ? (
                <div
                  role="status"
                  className="flex items-start gap-2 rounded-md border border-amber-500/30 bg-amber-500/10 px-3 py-2 text-[12.5px]/5 text-foreground"
                >
                  <TriangleAlertIcon
                    aria-hidden="true"
                    className="mt-0.5 size-4 shrink-0 text-amber-600 dark:text-amber-300"
                  />
                  <span>This repository has {dirty}. You can still recover it from Trash.</span>
                </div>
              ) : null}

              {linkedWorktrees > 0 ? (
                <p role="alert" className="text-[12px]/4 text-destructive">
                  This repository still has{" "}
                  {plural(linkedWorktrees, "linked worktree", "linked worktrees")}. Delete{" "}
                  {linkedWorktrees === 1 ? "that thread" : "those threads"} (and remove{" "}
                  {linkedWorktrees === 1 ? "its worktree" : "their worktrees"}) before moving this
                  repository to Trash.
                </p>
              ) : null}

              {activeRuns > 0 ? (
                <p role="alert" className="text-[12px]/4 text-destructive">
                  A thread is currently working in this codebase. Stop it before removing.
                </p>
              ) : null}
            </div>
          ) : null}

          {error !== null ? (
            <p role="alert" className="text-[12px]/4 text-destructive">
              {error}
            </p>
          ) : null}

          <AlertDialogFooter>
            <AlertDialogCancel>Cancel</AlertDialogCancel>
            <AlertDialogAction
              variant={managed ? "destructive" : "default"}
              disabled={managed && (inspecting || activeRuns > 0 || linkedWorktrees > 0)}
              action={handleConfirm}
            >
              {managed ? "Move to Trash" : "Detach"}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      ) : null}
    </AlertDialog>
  );
}
