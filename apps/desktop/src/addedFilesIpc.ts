import type { PlacedItem } from "@zeke/shared";

/**
 * The IPC of files of the person's computer added to Spaces, apart from
 * `ipc.ts` like `docsIpc.ts`. The main process reads and converts each file
 * (`main/addedFiles/AddedFiles.ts`); the window names a place and hands over
 * the `File`s themselves, and gets back what became of each, never a path
 * or a file's bytes.
 */
export const AddedFilesIpcChannel = {
  getAddedFiles: "added-files:get",
  addSpaceFiles: "added-files:add",
  chooseSpaceFiles: "added-files:choose",
  tryAddedFilesAgain: "added-files:try-again",
  dismissAddedFiles: "added-files:dismiss",
  /** Main to window: the files being added changed. */
  addedFilesChanged: "added-files:changed",
} as const;

export const addedFilesChannels = [
  AddedFilesIpcChannel.getAddedFiles,
  AddedFilesIpcChannel.addSpaceFiles,
  AddedFilesIpcChannel.chooseSpaceFiles,
  AddedFilesIpcChannel.tryAddedFilesAgain,
  AddedFilesIpcChannel.dismissAddedFiles,
] as const;

export type AddedFilesChannel = (typeof addedFilesChannels)[number];

/** The most files added at once: the others are refused by name. */
export const addedFilesAtOnce = 30;

/** The most files a drop hands over at all, so a folder's worth by mistake stays quick. */
export const addedFilesHandedOver = 500;

/** Where a file goes: Personal or a Space, its top or one of its folders. */
export type AddedFilePlace =
  | { readonly kind: "personal"; readonly folderId: string | null }
  | { readonly kind: "space"; readonly spaceId: string; readonly folderId: string | null };

/** One file of the person's computer on its way into Spaces, and what became of it. */
export interface AddedFile {
  readonly id: string;
  readonly accountId: string;
  readonly workspaceId: string;
  readonly place: AddedFilePlace;
  /** What it goes right after in its place; `null` for the top. */
  readonly after: PlacedItem | null;
  /** The file's name, safe to show. */
  readonly fileName: string;
  /** Its document's: from the file's name, then from the file itself. */
  readonly title: string;
  readonly kind: "doc" | "sheets";
  /** Its document, there from before the last of its pictures are in. */
  readonly docId: string | null;
  readonly status: "adding" | "added" | "not-added";
  /** One plain sentence that names the file, once it was not added. */
  readonly why: string | null;
  /** Whether nothing is wrong with the file: Spaces only cannot open its kind yet. */
  readonly isUnsupported: boolean;
  readonly canTryAgain: boolean;
  /** What the file held that its document does not, in plain words, once added. */
  readonly leftOut: string | null;
}

export interface AddedFilesView {
  readonly _tag: "AddedFilesView";
  /** In the order they were added, of every workspace: the window shows those of the one on screen. */
  readonly files: ReadonlyArray<AddedFile>;
}

/** Where files go, in which workspace. */
export interface AddFilesTo {
  readonly accountId: string;
  readonly workspaceId: string;
  readonly place: AddedFilePlace;
  readonly after: PlacedItem | null;
}

/** The part of `window.zeke` for files added to Spaces. */
export interface AddedFilesZekeApi {
  addedFiles(): Promise<AddedFilesView>;
  /** Adds dropped files, in order; the preload turns each into its path, which the window never sees. */
  addSpaceFiles(to: AddFilesTo, files: ReadonlyArray<File>): Promise<void>;
  /** Opens the system's file chooser and adds what was chosen; whether anything was. */
  chooseSpaceFiles(to: AddFilesTo): Promise<boolean>;
  /** Reads and adds again the files that were not added. */
  tryAddedFilesAgain(ids: ReadonlyArray<string>): Promise<void>;
  /** Forgets files that are done with: their line was closed, or their document opened. */
  dismissAddedFiles(ids: ReadonlyArray<string>): Promise<void>;
  onAddedFilesChanged(listener: (view: AddedFilesView) => void): () => void;
}
