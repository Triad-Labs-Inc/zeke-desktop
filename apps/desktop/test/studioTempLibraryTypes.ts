import type {
  StudioAnswer,
  StudioLibraryFilePreviewPayload,
  StudioReadLibraryFilePreviewRequest,
} from "../src/studioIpc.ts";

/**
 * What `studioTempLibrary.ts` offers, in a file of its own: a window test
 * is checked without Node's types and cannot name the module that has them.
 */
export interface TempLibrary {
  /** Imports a file the way a person does, as version 1. Answers its id. */
  readonly add: (name: string, bytes: Uint8Array) => Promise<string>;
  /** Saves version 2, now the latest. */
  readonly addSecondVersion: (fileId: string, bytes: Uint8Array) => Promise<void>;
  /** Takes a file's saved versions off the disk behind Studio's back. */
  readonly loseVersions: (fileId: string) => Promise<void>;
  readonly openWorkspace: (which: "a" | "b") => Promise<void>;
  /** The window's own call, through main's handler and its reader. */
  readonly read: (
    request: StudioReadLibraryFilePreviewRequest,
  ) => Promise<StudioAnswer<StudioLibraryFilePreviewPayload>>;
  readonly close: () => Promise<void>;
}

export interface TempLibraryModule {
  readonly openTempLibrary: () => Promise<TempLibrary>;
}
