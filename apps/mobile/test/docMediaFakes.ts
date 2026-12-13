import type { ApiResult } from "../src/lib/apiClient.ts";
import type { DocLinkPreview } from "../src/lib/docMediaModel.ts";
import type { DocImageUploaded, DocLinkPreviewList } from "../src/lib/wire.ts";
import type { DocImageFiles, DocMediaApi } from "../src/state/docMedia.ts";

/** Ids as the server issues them: UUIDs. */
export const imageId = "5f0c6a7e-8a3b-4c51-9b7e-2d4f1e6a9c10";
export const otherImageId = "a1b2c3d4-e5f6-4a7b-8c9d-0e1f2a3b4c5d";
export const pageId = "c0ffee00-1234-4abc-9def-0123456789ab";

/** A PNG's signature and IHDR chunk: enough for its kind and size to be read. */
export const pngBytes = (width = 64, height = 48): Uint8Array<ArrayBuffer> => {
  const bytes = new Uint8Array(33);
  bytes.set([137, 80, 78, 71, 13, 10, 26, 10, 0, 0, 0, 13, 73, 72, 68, 82]);
  const view = new DataView(bytes.buffer);
  view.setUint32(16, width);
  view.setUint32(20, height);
  bytes.set([8, 6, 0, 0, 0], 24);
  return bytes;
};

export const uploadedOf = (id: string, docId: string): DocImageUploaded => ({
  _tag: "DocImageUploaded",
  image: { _tag: "DocImage", id, docId, contentType: "image/png", size: 33, width: 64, height: 48 },
  formatVersion: 2,
});

export const previewOf = (url: string, changes: Partial<DocLinkPreview> = {}): DocLinkPreview => ({
  pageId,
  url,
  state: "ready",
  siteName: "Kestrel Freight",
  title: "Kestrel Freight — Fleet",
  description: "Vans and lorries for the Fernhill depot.",
  hasImage: true,
  hasIcon: false,
  imageWidth: 1200,
  imageHeight: 630,
  ...changes,
});

/**
 * A fake of the server's doc media routes: each call is noted with its
 * token, and answered with what the test set (or a promise it gives later).
 */
export const fakeDocMediaApi = () => {
  const calls: Array<ReadonlyArray<unknown>> = [];
  const answers = {
    upload: (id: string, docId: string): Promise<ApiResult<DocImageUploaded>> =>
      Promise.resolve({ ok: true, value: uploadedOf(id, docId) }),
    image: (): Promise<ApiResult<Uint8Array>> => Promise.resolve({ ok: true, value: pngBytes() }),
    previews: (): Promise<ApiResult<DocLinkPreviewList>> =>
      Promise.resolve({ ok: true, value: { _tag: "DocLinkPreviewList", previews: [] } }),
    resolve: (
      url: string,
    ): Promise<
      ApiResult<{ _tag: "DocLinkPreviewResolved"; preview: DocLinkPreview; formatVersion: number }>
    > =>
      Promise.resolve({
        ok: true,
        value: { _tag: "DocLinkPreviewResolved", preview: previewOf(url), formatVersion: 2 },
      }),
    picture: (): Promise<ApiResult<Uint8Array>> =>
      Promise.resolve({ ok: true, value: pngBytes(8, 8) }),
  };
  let nextImageId = imageId;
  const api: DocMediaApi = {
    uploadDocImage: (token, workspaceId, docId, bytes) => {
      calls.push(["upload", token, workspaceId, docId, bytes.length]);
      return answers.upload(nextImageId, docId);
    },
    readDocImage: (token, workspaceId, docId, readImageId, maxBytes) => {
      calls.push(["image", token, workspaceId, docId, readImageId, maxBytes]);
      return answers.image();
    },
    listDocLinkPreviews: (token, workspaceId, docId) => {
      calls.push(["previews", token, workspaceId, docId]);
      return answers.previews();
    },
    resolveDocLinkPreview: (token, workspaceId, docId, url) => {
      calls.push(["resolve", token, workspaceId, docId, url]);
      return answers.resolve(url);
    },
    readDocLinkPreviewPicture: (token, workspaceId, docId, picturePageId, picture, maxBytes) => {
      calls.push(["picture", token, workspaceId, docId, picturePageId, picture, maxBytes]);
      return answers.picture();
    },
  };
  return {
    api,
    calls,
    answers,
    /** The id the next upload is stored under. */
    uploadAs: (id: string) => {
      nextImageId = id;
    },
  };
};

/** A fake of the phone's doc image files: what was written, and whether it was wiped. */
export const fakeDocImageFiles = () => {
  const written = new Map<string, Uint8Array>();
  let wipes = 0;
  const prefix = "file:///cache/zeke-doc-images/";
  const files: DocImageFiles = {
    write: (name, bytes) => {
      written.set(name, bytes);
      return Promise.resolve(`${prefix}${name}`);
    },
    exists: (uri) =>
      Promise.resolve(uri.startsWith(prefix) && written.has(uri.slice(prefix.length))),
    wipe: () => {
      wipes += 1;
      written.clear();
      return Promise.resolve();
    },
  };
  return { files, written, wipes: () => wipes };
};
