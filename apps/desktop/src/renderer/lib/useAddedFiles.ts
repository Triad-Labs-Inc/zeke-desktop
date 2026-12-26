import { useEffect, useRef } from "react";
import type { AddedFile, AddedFilesView } from "../../addedFilesIpc.ts";
import { addedFileNotes } from "./addedFileNotes.ts";
import type { DocPlace, PlacedRef } from "./arrangedPlaces.ts";
import { useMainProcessView } from "./useMainProcessView.ts";
import type { AccountWorkspace } from "./workspaces.ts";

/** Files of the computer on their way into the workspace on screen (`main/addedFiles/`). */
export interface AddedFilesController {
  readonly files: ReadonlyArray<AddedFile>;
  /** Whether what is said of the document's file may still change, or is not known yet. */
  readonly isAdding: (docId: string) => boolean;
  /** Adds dropped files to `place`, right after `after` there; what became of earlier ones goes. */
  readonly add: (place: DocPlace, after: PlacedRef | null, files: ReadonlyArray<File>) => void;
  /** Asks for files and adds them on top of `place`; whether any was chosen. */
  readonly choose: (place: DocPlace) => Promise<boolean>;
  readonly tryAgain: (files: ReadonlyArray<AddedFile>) => void;
  readonly dismiss: (files: ReadonlyArray<AddedFile>) => void;
}

const getAddedFiles = () => window.zeke.addedFiles();
const onAddedFilesChanged = (listener: (view: AddedFilesView) => void) =>
  window.zeke.onAddedFilesChanged(listener);

const noFiles: ReadonlyArray<AddedFile> = [];

/** A call whose outcome comes with the next view. */
const send = (call: Promise<unknown>) =>
  call.catch((cause: unknown) => console.error("A call about added files failed", cause));

const dismiss = (done: ReadonlyArray<AddedFile>) => {
  if (done.length > 0) void send(window.zeke.dismissAddedFiles(done.map(({ id }) => id)));
};

/**
 * The files being added, kept by the main process whatever page shows.
 * What one left out goes to the notes its document's page says once
 * (`addedFileNotes.ts`), and a file is done with once its document
 * (`openDocId`) is opened.
 */
export function useAddedFiles(
  entry: AccountWorkspace | undefined,
  openDocId: string | null,
): AddedFilesController {
  const { view } = useMainProcessView("added files", getAddedFiles, onAddedFilesChanged);
  const files =
    entry === undefined
      ? noFiles
      : (view?.files.filter(
          (file) => file.accountId === entry.accountId && file.workspaceId === entry.workspace.id,
        ) ?? noFiles);
  const noted = useRef(new Map<string, string | null>());
  useEffect(() => {
    // Of every workspace: one may be ready while another is on screen. From
    // the moment its document is there, as its pictures may never all come.
    for (const { id, accountId, workspaceId, docId, leftOut } of view?.files ?? []) {
      if (docId === null || leftOut === (noted.current.get(id) ?? null)) continue;
      noted.current.set(id, leftOut);
      if (leftOut === null) addedFileNotes.forget(accountId, workspaceId, docId);
      else addedFileNotes.keep(accountId, workspaceId, docId, leftOut);
    }
  }, [view]);
  const opened = files.find((file) => file.status === "added" && file.docId === openDocId)?.id;
  useEffect(() => {
    if (opened !== undefined) void send(window.zeke.dismissAddedFiles([opened]));
  }, [opened]);

  const to = (place: DocPlace, after: PlacedRef | null) =>
    entry === undefined
      ? null
      : {
          accountId: entry.accountId,
          workspaceId: entry.workspace.id,
          place,
          after: after === null ? null : { kind: after.kind, id: after.id },
        };
  const dismissEarlier = () => dismiss(files.filter((file) => file.status !== "adding"));
  return {
    files,
    isAdding: (docId) =>
      view === undefined || files.some((file) => file.docId === docId && file.status === "adding"),
    add: (place, after, dropped) => {
      const where = to(place, after);
      if (where === null || dropped.length === 0) return;
      dismissEarlier();
      void send(window.zeke.addSpaceFiles(where, dropped));
    },
    choose: async (place) => {
      const where = to(place, null);
      if (where === null) return false;
      try {
        const chosen = await window.zeke.chooseSpaceFiles(where);
        if (chosen) dismissEarlier();
        return chosen;
      } catch (cause) {
        console.error("Could not choose files", cause);
        return false;
      }
    },
    tryAgain: (failed) => void send(window.zeke.tryAddedFilesAgain(failed.map(({ id }) => id))),
    dismiss,
  };
}
