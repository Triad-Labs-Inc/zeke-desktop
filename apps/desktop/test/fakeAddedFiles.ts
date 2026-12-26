import type { AddedFile, AddedFilesView, AddedFilesZekeApi } from "../src/addedFilesIpc.ts";

/** The files added to Spaces in the fake `window.zeke`: `addedFiles` first, then what `pushAddedFiles` says. */
export interface FakeAddedFilesOptions {
  readonly addedFiles?: ReadonlyArray<AddedFile>;
  /** Whether the file chooser's person chooses something. */
  readonly choosesFiles?: boolean;
}

const viewOf = (files: ReadonlyArray<AddedFile>): AddedFilesView => ({
  _tag: "AddedFilesView",
  files,
});

export function fakeAddedFilesApi(options: FakeAddedFilesOptions) {
  let view = viewOf(options.addedFiles ?? []);
  const listeners = new Set<(view: AddedFilesView) => void>();
  const addedFilesCalls: Array<{ readonly name: string; readonly args: ReadonlyArray<unknown> }> =
    [];
  const record = (name: string, ...args: ReadonlyArray<unknown>) => {
    addedFilesCalls.push({ name, args });
    return Promise.resolve();
  };
  const pushAddedFiles = (files: ReadonlyArray<AddedFile>) => {
    view = viewOf(files);
    for (const listener of listeners) listener(view);
  };
  const api: AddedFilesZekeApi = {
    addedFiles: () => Promise.resolve(view),
    addSpaceFiles: (to, files) =>
      record(
        "addSpaceFiles",
        to,
        files.map((file) => file.name),
      ),
    chooseSpaceFiles: (to) =>
      record("chooseSpaceFiles", to).then(() => options.choosesFiles === true),
    tryAddedFilesAgain: (ids) => record("tryAddedFilesAgain", ids),
    dismissAddedFiles: (ids) => {
      pushAddedFiles(view.files.filter((file) => !ids.includes(file.id)));
      return record("dismissAddedFiles", ids);
    },
    onAddedFilesChanged: (listener) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
  };
  return { api, addedFilesCalls, pushAddedFiles };
}

/** A file on its way into Ada's Personal, or as `extra` says. */
export const fakeAddedFile = (
  id: string,
  fileName: string,
  workspaceId: string,
  extra: Partial<AddedFile> = {},
): AddedFile => ({
  id,
  accountId: "ada-id",
  workspaceId,
  place: { kind: "personal", folderId: null },
  after: null,
  fileName,
  title: fileName.replace(/\.[^.]+$/, ""),
  kind: "doc",
  docId: null,
  status: "adding",
  why: null,
  isUnsupported: false,
  canTryAgain: false,
  leftOut: null,
  ...extra,
});
