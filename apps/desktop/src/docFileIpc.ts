import type { DownloadFormatOf } from "./downloadFormats.ts";

/**
 * The IPC of a Space doc's download (its Yjs copy syncs as every doc's,
 * `docsIpc.ts`). The window sends its own copy, which holds edits not yet
 * sent; main reads the doc's pictures, which only it may with the
 * account's token, writes the file and asks where to save it.
 */
export const DocFileIpcChannel = {
  downloadDoc: "docs:download-doc",
} as const;

export const docFileChannels = [DocFileIpcChannel.downloadDoc] as const;

export type DocFileChannel = (typeof docFileChannels)[number];

/** Said when a doc could not be downloaded. */
export const docNotDownloaded = "Zeke couldn't download this doc. Try again.";

export interface DocDownloadRequest {
  readonly accountId: string;
  readonly workspaceId: string;
  readonly docId: string;
  readonly title: string;
  readonly format: DownloadFormatOf<"doc">;
  /** The window's copy of the doc, as one Yjs update. */
  readonly update: Uint8Array;
}

export type DocDownloadAnswer =
  /** `warnings`: what the file leaves out, such as a picture that did not load. */
  | {
      readonly status: "saved";
      readonly fileName: string;
      readonly warnings: ReadonlyArray<string>;
    }
  | { readonly status: "cancelled" }
  | { readonly status: "error"; readonly message: string };

/** What `window.zeke` offers for a doc's file. */
export interface DocFileZekeApi {
  /** Writes the doc as a file and saves it where the person picks. Never changes the doc. */
  downloadDoc(request: DocDownloadRequest): Promise<DocDownloadAnswer>;
}
