import { docImageKindOf, docImageMaxBytes, docImageProblem } from "@zeke/shared/docImageRules";
import { imageSizeOf } from "@zeke/shared/imageSizes";
import { isShownPictureSize, linkPreviewPictureMaxBytes } from "@zeke/shared/linkPreviewPictures";
import type { ApiClient, ApiResult } from "../lib/apiClient.ts";
import { base64ToBytes } from "../lib/base64.ts";
import {
  createBoundedMemory,
  dataUrlBase64Of,
  dataUrlKindOf,
  type DocLinkPreview,
  docImageExtensions,
  docImageProblemCopy,
  imageDataUrlOf,
  type LinkPreviewPicture,
  stillLoadingPreview,
  type UploadedImage,
} from "../lib/docMediaModel.ts";
import { docImageUploadFailureSentence } from "../lib/failureCopy.ts";
import type { WorkspaceBinding } from "./workspaceController.ts";

/**
 * A doc's images and link previews for the workspace the person is in, in
 * plain TypeScript so Vitest checks it without React Native. Every
 * request goes from here, with the session's token; the editor's WebView
 * gets only `data:` addresses and the previews' plain texts, never a
 * token, an address on the server, or one on another site (its
 * Content-Security-Policy allows `data:` images and nothing else).
 *
 * - An image is checked before it is sent, as the server checks it
 *   (`docImageProblem`). Once uploaded, its `data:` address is kept, so
 *   the page draws it without reading it back.
 * - An image read from the server is kept as its `data:` address, in a
 *   bounded memory shared by every doc; the large view and Share get a
 *   file of it, written once into the cache's `zeke-doc-images` folder.
 * - A doc's link previews are its own list, read once and kept while the
 *   doc is open: a link the list does not have reads it once more, a page
 *   still `loading` again each time the page asks. Resolving a pasted
 *   link (an editor's) adds it to the list.
 * - Everything is forgotten, files included, when the person signs out or
 *   changes account or workspace (`clear`); an answer still out then is
 *   dropped, never kept.
 */

/** The phone's files of doc images: written in the app's cache, wiped with the session. */
export interface DocImageFiles {
  /** Writes `bytes` as the file `name` in the doc images' folder; answers its local address. */
  readonly write: (name: string, bytes: Uint8Array) => Promise<string>;
  /** Whether a file previously returned by `write` is still on disk (iOS may purge cache). */
  readonly exists: (uri: string) => Promise<boolean>;
  /** Removes every doc image file. */
  readonly wipe: () => Promise<void>;
}

/** A phone (or test) that keeps no doc image files: the large view and Share have none. */
export const noDocImageFiles: DocImageFiles = {
  write: () => Promise.reject(new Error("No files on this device.")),
  exists: () => Promise.resolve(false),
  wipe: () => Promise.resolve(),
};

export type DocMediaApi = Pick<
  ApiClient,
  | "uploadDocImage"
  | "readDocImage"
  | "listDocLinkPreviews"
  | "resolveDocLinkPreview"
  | "readDocLinkPreviewPicture"
>;

export interface DocMediaOptions {
  readonly api: DocMediaApi;
  readonly files: DocImageFiles;
  /** The workspace the person is in now, with its token; `null` signed out. */
  readonly binding: () => WorkspaceBinding | null;
  /** The account's token was refused: check the account. */
  readonly onSessionEnded: (accountId: string) => void;
}

export type DocMediaResult<A> =
  { readonly ok: true; readonly value: A } | { readonly ok: false; readonly problem: string };

/**
 * How much of the images' `data:` addresses stays in memory: 48 million
 * characters (about 36 MB of images, one byte a character in Hermes), and
 * at most 120 of them.
 */
const imageMemoryMaxChars = 48_000_000;
const imageMemoryMaxEntries = 120;

/** The pictures of link previews: small, so many more of them, in less. */
const pictureMemoryMaxChars = 8_000_000;
const pictureMemoryMaxEntries = 300;

/** How many docs keep their link preview list at once. */
const previewListsKept = 8;

const notInWorkspace = "You're no longer in this workspace.";

/** A memory's key: the account, the workspace, and the ids of what is kept. */
const keyOf = (bound: WorkspaceBinding, ...ids: ReadonlyArray<string>) =>
  [bound.accountId, bound.workspaceId, ...ids].join("\0");

/** One doc's link previews, by link, read from `load`. */
const createPreviewList = (load: () => Promise<ReadonlyArray<DocLinkPreview> | null>) => {
  const byUrl = new Map<string, DocLinkPreview>();
  /** Links a fresh list did not have: asked about again only once loaded anew. */
  const missed = new Set<string>();
  let loaded = false;
  let running: Promise<boolean> | null = null;

  const refresh = (): Promise<boolean> => {
    if (running !== null) return running;
    running = load()
      .then((previews) => {
        if (previews === null) return false;
        loaded = true;
        missed.clear();
        byUrl.clear();
        for (const preview of previews) byUrl.set(preview.url, preview);
        return true;
      })
      .finally(() => {
        running = null;
      });
    return running;
  };

  return {
    read: async (url: string): Promise<DocLinkPreview | null> => {
      const cached = byUrl.get(url);
      if (cached !== undefined && cached.state !== "loading") return cached;
      if (!loaded || cached !== undefined || !missed.has(url)) {
        const ok = await refresh();
        if (!ok) return byUrl.get(url) ?? stillLoadingPreview(url);
        if (!byUrl.has(url)) missed.add(url);
      }
      return byUrl.get(url) ?? null;
    },
    cached: (url: string) => byUrl.get(url),
    put: (preview: DocLinkPreview) => {
      byUrl.set(preview.url, preview);
      missed.delete(preview.url);
    },
  };
};

type PreviewList = ReturnType<typeof createPreviewList>;

export const createDocMedia = (options: DocMediaOptions) => {
  /** Bumped by `clear`: an answer asked for before it is dropped. */
  let generation = 0;
  const images = createBoundedMemory<string>({
    maxEntries: imageMemoryMaxEntries,
    maxSize: imageMemoryMaxChars,
    sizeOf: (dataUrl) => dataUrl.length,
  });
  const pictures = createBoundedMemory<string | null>({
    maxEntries: pictureMemoryMaxEntries,
    maxSize: pictureMemoryMaxChars,
    sizeOf: (dataUrl) => (dataUrl === null ? 1 : dataUrl.length),
  });
  /** Reads still out, by key: the page asks for one image many times, the server is asked once. */
  const imageReads = new Map<string, Promise<string | null>>();
  const pictureReads = new Map<string, Promise<string | null>>();
  /** Files written of images, by key. */
  const files = new Map<string, Promise<string | null>>();
  const previewLists = new Map<string, PreviewList>();

  /** The binding still in place since `asked`, or `null` once the place or the memory moved on. */
  const stillBound = (bound: WorkspaceBinding, asked: number) => {
    const now = options.binding();
    return asked === generation &&
      now !== null &&
      now.accountId === bound.accountId &&
      now.workspaceId === bound.workspaceId
      ? now
      : null;
  };

  /** Runs one request; a refused token checks the account. */
  const request = async <A>(
    bound: WorkspaceBinding,
    call: () => Promise<ApiResult<A>>,
  ): Promise<ApiResult<A>> => {
    const result = await call().catch((): ApiResult<A> => ({
      ok: false,
      error: { kind: "offline", reason: "network" },
    }));
    if (!result.ok && result.error.kind === "unauthorized") {
      options.onSessionEnded(bound.accountId);
    }
    return result;
  };

  const readImage = (docId: string, imageId: string): Promise<string | null> => {
    const bound = options.binding();
    if (bound === null) return Promise.resolve(null);
    const key = keyOf(bound, docId, imageId);
    const kept = images.get(key);
    if (kept !== undefined) return Promise.resolve(kept);
    const running = imageReads.get(key);
    if (running !== undefined) return running;
    const asked = generation;
    const read = request(bound, () =>
      options.api.readDocImage(bound.token, bound.workspaceId, docId, imageId, docImageMaxBytes),
    )
      .then((result) => {
        if (!result.ok || stillBound(bound, asked) === null) return null;
        const dataUrl = imageDataUrlOf(result.value);
        if (dataUrl !== null) images.set(key, dataUrl);
        return dataUrl;
      })
      .finally(() => {
        if (asked === generation) imageReads.delete(key);
      });
    imageReads.set(key, read);
    return read;
  };

  const previewListOf = (bound: WorkspaceBinding, docId: string): PreviewList => {
    const key = keyOf(bound, docId);
    const kept = previewLists.get(key);
    if (kept !== undefined) {
      previewLists.delete(key);
      previewLists.set(key, kept);
      return kept;
    }
    const asked = generation;
    const list = createPreviewList(async () => {
      const result = await request(bound, () =>
        options.api.listDocLinkPreviews(bound.token, bound.workspaceId, docId),
      );
      return result.ok && stillBound(bound, asked) !== null ? result.value.previews : null;
    });
    previewLists.set(key, list);
    for (const oldest of previewLists.keys()) {
      if (previewLists.size <= previewListsKept) break;
      previewLists.delete(oldest);
    }
    return list;
  };

  return {
    /**
     * Uploads an image to the doc; editors only. Its bytes are checked
     * first, as the server checks them. Once stored, the page draws it
     * from the bytes already here.
     */
    uploadImage: async (
      docId: string,
      bytes: Uint8Array<ArrayBuffer>,
    ): Promise<DocMediaResult<UploadedImage>> => {
      const problem = docImageProblem(bytes);
      if (problem !== null) return { ok: false, problem: docImageProblemCopy(problem) };
      const bound = options.binding();
      if (bound === null) return { ok: false, problem: notInWorkspace };
      const asked = generation;
      const result = await request(bound, () =>
        options.api.uploadDocImage(bound.token, bound.workspaceId, docId, bytes),
      );
      if (stillBound(bound, asked) === null) return { ok: false, problem: notInWorkspace };
      if (!result.ok) return { ok: false, problem: docImageUploadFailureSentence(result.error) };
      const { image } = result.value;
      const dataUrl = imageDataUrlOf(bytes);
      if (dataUrl !== null) images.set(keyOf(bound, docId, image.id), dataUrl);
      return { ok: true, value: { id: image.id, width: image.width, height: image.height } };
    },

    /** The `data:` address of an image the page already has here, without asking. */
    cachedImage: (docId: string, imageId: string): string | null => {
      const bound = options.binding();
      return bound === null ? null : (images.get(keyOf(bound, docId, imageId)) ?? null);
    },

    /** The `data:` address the page draws `imageId` from; `null` when it cannot be read now. */
    imageDataUrl: readImage,

    /**
     * A local file of the image, for the large view and Share: written
     * once from the image's bytes, read from the server first when they
     * are not here. Verifies a previously written file still exists on disk
     * (iOS may purge cache files) and recreates it if missing. `null` when
     * neither can be done now.
     */
    imageFile: async (docId: string, imageId: string): Promise<string | null> => {
      const bound = options.binding();
      if (bound === null) return null;
      const key = keyOf(bound, docId, imageId);
      const written = files.get(key);
      if (written !== undefined) {
        const uri = await written;
        if (uri !== null && (await options.files.exists(uri).catch(() => false))) {
          return uri;
        }
        if (files.get(key) === written) files.delete(key);
      }
      const asked = generation;
      const writing = readImage(docId, imageId).then(async (dataUrl) => {
        const kind = dataUrl === null ? null : dataUrlKindOf(dataUrl);
        const bytes = dataUrl === null ? undefined : base64ToBytes(dataUrlBase64Of(dataUrl));
        if (kind === null || bytes === undefined || docImageKindOf(bytes) !== kind) return null;
        const uri = await options.files
          .write(`${docId}-${imageId}.${docImageExtensions[kind]}`, bytes)
          .catch(() => null);
        return stillBound(bound, asked) === null ? null : uri;
      });
      files.set(key, writing);
      // A failure is not kept: the next ask tries again.
      void writing.then((uri) => {
        if (uri === null && files.get(key) === writing) files.delete(key);
      });
      return writing;
    },

    /** Drops cached link previews for `docId` so reopening fetches a fresh list. */
    invalidateLinkPreviews: (docId: string) => {
      const bound = options.binding();
      if (bound !== null) previewLists.delete(keyOf(bound, docId));
    },

    /** The preview the doc's list has for `url`; `null` when it lists none. Never reads the page. */
    readLinkPreview: (docId: string, url: string): Promise<DocLinkPreview | null> => {
      const bound = options.binding();
      return bound === null ? Promise.resolve(null) : previewListOf(bound, docId).read(url);
    },

    /** A preview the doc's list already has here. */
    cachedLinkPreview: (docId: string, url: string): DocLinkPreview | undefined => {
      const bound = options.binding();
      return bound === null ? undefined : previewListOf(bound, docId).cached(url);
    },

    /**
     * Has the server read a pasted link's page and list it on the doc, for
     * an editor; `null` when previews are off or the page has none.
     */
    resolveLinkPreview: async (docId: string, url: string): Promise<DocLinkPreview | null> => {
      const bound = options.binding();
      if (bound === null) return null;
      const asked = generation;
      const result = await request(bound, () =>
        options.api.resolveDocLinkPreview(bound.token, bound.workspaceId, docId, url),
      );
      if (!result.ok || stillBound(bound, asked) === null) return null;
      previewListOf(bound, docId).put(result.value.preview);
      return result.value.preview;
    },

    /**
     * The `data:` address of a listed page's image or icon; `null` when it
     * has none, it is not one of the four kinds, or it is larger than the
     * page may draw. A picture that cannot be read is kept as none.
     */
    linkPreviewPicture: (
      docId: string,
      pageId: string,
      picture: LinkPreviewPicture,
    ): Promise<string | null> => {
      const bound = options.binding();
      if (bound === null) return Promise.resolve(null);
      const key = keyOf(bound, docId, pageId, picture);
      if (pictures.has(key)) return Promise.resolve(pictures.get(key) ?? null);
      const running = pictureReads.get(key);
      if (running !== undefined) return running;
      const asked = generation;
      const read = request(bound, () =>
        options.api.readDocLinkPreviewPicture(
          bound.token,
          bound.workspaceId,
          docId,
          pageId,
          picture,
          linkPreviewPictureMaxBytes(picture),
        ),
      )
        .then((result) => {
          if (stillBound(bound, asked) === null) return null;
          if (!result.ok) {
            // Gone, or none: nothing to try again. A failed connection is.
            const lasting = result.error.kind === "refused";
            if (lasting) pictures.set(key, null);
            return null;
          }
          const size = imageSizeOf(result.value);
          const dataUrl =
            size !== null && isShownPictureSize(picture, size.width, size.height)
              ? imageDataUrlOf(result.value)
              : null;
          pictures.set(key, dataUrl);
          return dataUrl;
        })
        .finally(() => {
          if (asked === generation) pictureReads.delete(key);
        });
      pictureReads.set(key, read);
      return read;
    },

    /** Forgets every image, picture, preview list and file: the person signed out or moved. */
    clear: () => {
      generation += 1;
      images.clear();
      pictures.clear();
      imageReads.clear();
      pictureReads.clear();
      files.clear();
      previewLists.clear();
      void options.files.wipe().catch(() => undefined);
    },
  };
};

export type DocMedia = ReturnType<typeof createDocMedia>;
