import type { DocKind } from "@zeke/shared/docRules";
import { UploadIcon, XIcon } from "lucide-react";
import { useEffect, useState, useSyncExternalStore } from "react";
import type { AddedFile } from "../../addedFilesIpc.ts";
import { addedFileNotes } from "../lib/addedFileNotes.ts";
import { notAddedWords } from "../lib/addedFiles.ts";
import type { AddedFilesController } from "../lib/useAddedFiles.ts";
import { cn } from "../lib/utils.ts";
import type { AccountWorkspace } from "../lib/workspaces.ts";
import { Button } from "./ui/button.tsx";

/** What shows of files added to Spaces beside their rows (boards 9, 10 and 13). */

/** One line for the files not added, with why (board 13), until it is closed; nothing for none. */
export function FilesNotAdded({
  files,
  added,
  size = "home",
}: {
  files: ReadonlyArray<AddedFile>;
  added: AddedFilesController;
  /** In a home's column, or in the sidebar. */
  size?: "home" | "sidebar";
}) {
  if (files.length === 0) return null;
  const { count, why } = notAddedWords(files);
  const again = files.filter((file) => file.canTryAgain);
  return (
    <div
      role="status"
      // `ph-no-capture`: a file's name never reaches session replay.
      className={cn(
        "ph-no-capture flex items-start gap-2.5 rounded-lg bg-sidebar text-foreground",
        size === "home" ? "mb-3.5 px-3 py-2.5 text-sm" : "mx-2 bg-accent px-2.5 py-2 text-detail",
      )}
    >
      <p className="min-w-0 flex-1 wrap-anywhere">
        <span className="font-semibold">{count}</span> {why}
        {again.length === 0 ? null : (
          <>
            {" "}
            <Button
              variant="link"
              size="inline"
              className="text-[length:inherit]"
              onClick={() => added.tryAgain(again)}
            >
              Try again
            </Button>
          </>
        )}
      </p>
      <Button
        variant="ghost"
        size="icon-xs"
        aria-label="Close"
        className="-my-0.5 -mr-1 shrink-0 text-muted-foreground"
        onClick={() => added.dismiss(files)}
      >
        <XIcon aria-hidden="true" strokeWidth={2} />
      </Button>
    </div>
  );
}

/** The place to bring files to where there is nothing yet (board 10). */
export function BringFiles({ onChoose }: { onChoose: () => void }) {
  return (
    <div className="flex flex-col items-center gap-1.5 rounded-xl border-[1.5px] border-dashed border-border-strong px-6 py-[34px] text-center">
      <UploadIcon
        aria-hidden="true"
        strokeWidth={1.8}
        className="size-[22px] text-muted-foreground"
      />
      <p className="pt-1 text-message font-semibold text-foreground">
        Bring in what you already have
      </p>
      <p className="text-sm text-muted-foreground">
        Drop Word, Excel, CSV or Markdown files here, or{" "}
        <ChooseFiles onChoose={onChoose}>choose files</ChooseFiles>
      </p>
    </div>
  );
}

/** Words in a sentence that open the system's file chooser. */
export function ChooseFiles({ onChoose, children }: { onChoose: () => void; children: string }) {
  return (
    <button
      type="button"
      onClick={onChoose}
      className="rounded-sm text-foreground underline underline-offset-2 hover:decoration-2 focus-visible:outline-2 focus-visible:outline-ring"
    >
      {children}
    </button>
  );
}

/**
 * What the file a document was made from held that it does not, said once:
 * on the page that first shows it, until it is closed or left.
 */
export function AddedFileNote({
  entry,
  docId,
  kind,
  isAdding,
}: {
  entry: AccountWorkspace;
  docId: string;
  /** Its pictures are on their way: what is missing is not settled. */
  isAdding: boolean;
  kind: DocKind;
}) {
  const { accountId } = entry;
  const workspaceId = entry.workspace.id;
  const kept = useSyncExternalStore(addedFileNotes.subscribe, () =>
    addedFileNotes.of(accountId, workspaceId, docId),
  );
  const waiting = isAdding ? null : kept;
  const [note, setNote] = useState(waiting);
  if (waiting !== null && waiting !== note) setNote(waiting);
  useEffect(() => {
    if (waiting !== null) addedFileNotes.forget(accountId, workspaceId, docId);
  }, [waiting, accountId, workspaceId, docId]);
  if (note === null) return null;
  return (
    <div
      role="status"
      className={cn(
        "flex items-center gap-3 text-detail",
        kind === "doc"
          ? "mb-6 rounded-md border border-border bg-muted/50 px-4 py-3"
          : "shrink-0 border-b border-border bg-thread-tint px-4 py-2.5",
      )}
    >
      <p className="min-w-0 flex-1">{note}</p>
      <Button
        variant="ghost"
        size="sm"
        className="shrink-0 text-muted-foreground"
        onClick={() => setNote(null)}
      >
        Dismiss
      </Button>
    </div>
  );
}
