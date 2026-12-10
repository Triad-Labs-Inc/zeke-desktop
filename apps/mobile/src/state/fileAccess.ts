import { imageHeaderBytes, imageSizeOf } from "@zeke/shared/imageSizes";
import type { ApiClient, FileReadRequest } from "../lib/apiClient.ts";
import {
  claimedTooLarge,
  type DownloadPlace,
  downloadPlaceOf,
  mayDecode,
} from "../lib/fileModel.ts";
import type { MessageFile } from "../lib/wire.ts";
import {
  type WorkspaceBinding,
  type WorkspaceParticipant,
  sameBinding,
  switchedProblem,
} from "./workspaceController.ts";

/**
 * Reading the files of the workspace bound onto the phone: a tile's
 * picture, the large view's picture, and a file to open or share. The
 * token stays in here and in the request's header (`fileReadRequest`),
 * never in an address, and every download lands under the downloads
 * folder at a place `downloadPlaceOf` checked.
 *
 * - Every change of account or workspace, and signing out, forgets what
 *   was read and wipes the downloads folder; an answer that arrives
 *   after it is deleted, never shown.
 * - A picture is drawn only once its own header says a size within the
 *   bound of its use (`mayDecode`): the uploader's width and height are
 *   claims, and a preview is checked by the server only by its kind and
 *   size, so a few bytes could say a picture of gigabytes. A claim already
 *   past the bound is refused before any download (`claimedTooLarge`).
 * - A read is remembered with its verdict; one whose file iOS removed
 *   from the cache, or that would not draw (`forget`), is read again.
 * - The downloads are kept to {@link rememberedReads} files and
 *   {@link maxDownloadBytes} bytes: past either, the least recently used
 *   go from the disk too. A file held (`hold`: on screen, open in Quick
 *   Look or the share sheet) is never removed; it goes once let go if it
 *   was forgotten or evicted meanwhile. Eviction runs a task after a read
 *   lands, so whoever asked for the file holds it first.
 *
 * Nothing here logs a name, an id or a token.
 */

/** What the phone gives the downloads. */
export interface FileTransferPlatform {
  /**
   * Downloads `request` to `place` under the downloads folder, replacing a
   * file there; resolves with its local address, rejects on any failure
   * (no answer, a status other than 2xx, a cancel).
   */
  readonly download: (
    request: FileReadRequest,
    place: DownloadPlace,
    options: {
      readonly signal: AbortSignal;
      readonly onProgress?: (written: number, total: number) => void;
    },
  ) => Promise<string>;
  /** Up to `length` first bytes of a downloaded file. */
  readonly readHead: (uri: string, length: number) => Promise<Uint8Array>;
  /** Removes one downloaded file; never rejects. */
  readonly remove: (uri: string) => Promise<void>;
  /** Removes every download, and the pickers' copies; never rejects. */
  readonly wipe: () => Promise<void>;
  /**
   * Removes every download but the files at `keep`, and never the pickers'
   * copies (an upload in progress or waiting to be retried reads them);
   * never rejects.
   */
  readonly wipeDownloads: (keep: ReadonlySet<string>) => Promise<void>;
  /** Whether a downloaded file is still on the phone: iOS may empty the cache. */
  readonly exists: (uri: string) => boolean;
  /** A downloaded file's size in bytes, 0 when it cannot be read. */
  readonly size: (uri: string) => number;
}

export interface FileAccessServices {
  readonly api: ApiClient;
  readonly platform: FileTransferPlatform;
}

/** A tile's picture (`preview`: its small picture, `image`: the image itself when small) or the large view's. */
export type PictureUse = "tile-preview" | "tile-image" | "large";

export type FileRead =
  | { readonly ok: true; readonly uri: string }
  | {
      readonly ok: false;
      readonly problem: string;
      readonly canRetry: boolean;
      /** A picture too large to draw here, which may still be downloaded to share when asked. */
      readonly tooLarge?: true;
    };

/** How many downloads are kept; the least recently used goes first. */
export const rememberedReads = 200;

/** How many bytes of downloads are kept; past it the least recently used go from the disk. */
export const maxDownloadBytes = 100 * 1024 * 1024;

const downloadFailed: FileRead = {
  ok: false,
  problem: "Zeke couldn't download this file. Try again.",
  canRetry: true,
};

/** What a picture that downloaded but would not draw says; Try again downloads it again. */
export const pictureFailed: FileRead = {
  ok: false,
  problem: "Zeke couldn't show this picture. Try again.",
  canRetry: true,
};

const tooLarge: FileRead = {
  ok: false,
  problem: "This picture is too large to show here.",
  canRetry: false,
  tooLarge: true,
};

export const createFileAccess = (services: FileAccessServices) => {
  const { api, platform } = services;
  let binding: WorkspaceBinding | null = null;
  let generation = 0;
  /** The wipe of the last binding's downloads: every download starts after it. */
  let wiping: Promise<void> = Promise.resolve();
  const reads = new Map<string, Promise<FileRead>>();
  /** Whether a read's header allowed drawing it for a rendition, by its read's key. */
  const verdicts = new Map<string, boolean>();
  const controllers = new Set<AbortController>();
  /** The downloads on the disk, by read key, least recently used first. */
  const stored = new Map<string, { readonly uri: string; readonly bytes: number }>();
  let storedBytes = 0;
  /** The read key each download's address was stored under, to tell one still wanted. */
  const keysByUri = new Map<string, string>();
  /** How many holders each downloaded file has: those are never removed. */
  const holds = new Map<string, number>();
  let evictionPlanned = false;

  const keyOf = (file: MessageFile, part: "file" | "preview") =>
    `${String(generation)} ${part} ${file.id.toLowerCase()}`;

  const unstore = (key: string) => {
    const entry = stored.get(key);
    if (entry !== undefined) {
      stored.delete(key);
      storedBytes -= entry.bytes;
    }
    return entry;
  };

  /** Forgets a read; its file stays on the disk (see {@link removeUnwanted}). */
  const forgetKey = (key: string) => {
    reads.delete(key);
    verdicts.delete(`${key} preview`);
    verdicts.delete(`${key} image`);
    return unstore(key);
  };

  /** Removes a downloaded file no read wants and no one holds. */
  const removeUnwanted = (uri: string) => {
    const key = keysByUri.get(uri);
    if ((key !== undefined && reads.has(key)) || (holds.get(uri) ?? 0) > 0) {
      return;
    }
    keysByUri.delete(uri);
    void platform.remove(uri);
  };

  /** Removes the least recently used downloads not held while past either bound. */
  const evict = () => {
    evictionPlanned = false;
    for (const [key, entry] of stored) {
      if (stored.size <= rememberedReads && storedBytes <= maxDownloadBytes) {
        return;
      }
      if ((holds.get(entry.uri) ?? 0) > 0) {
        continue;
      }
      forgetKey(key);
      removeUnwanted(entry.uri);
    }
  };

  /** Evicts on a later task, so the read that just landed is held by whoever asked first. */
  const planEviction = () => {
    if (evictionPlanned) {
      return;
    }
    evictionPlanned = true;
    setTimeout(evict, 0);
  };

  /** Marks a download as just used. */
  const touch = (key: string) => {
    const entry = stored.get(key);
    if (entry !== undefined) {
      stored.delete(key);
      stored.set(key, entry);
    }
  };

  const remember = (key: string, read: Promise<FileRead>) => {
    reads.set(key, read);
    void read.then((result) => {
      if (reads.get(key) !== read) {
        return;
      }
      if (!result.ok) {
        // A failure is not kept: the next ask tries again.
        reads.delete(key);
        return;
      }
      unstore(key);
      const bytes = platform.size(result.uri);
      stored.set(key, { uri: result.uri, bytes });
      storedBytes += bytes;
      keysByUri.set(result.uri, key);
      planEviction();
    });
  };

  /** Downloads `part` of `file`, with the binding it started in. */
  const fetchPart = async (
    channelId: string,
    file: MessageFile,
    part: "file" | "preview",
    onProgress?: (written: number, total: number) => void,
  ): Promise<FileRead> => {
    const started = generation;
    const bound = binding;
    if (bound === null) {
      return { ok: false, problem: switchedProblem, canRetry: false };
    }
    const place = downloadPlaceOf(bound, file, part);
    if (place === undefined) {
      return { ok: false, problem: "Zeke can't open this file.", canRetry: false };
    }
    await wiping;
    if (started !== generation) {
      return { ok: false, problem: switchedProblem, canRetry: false };
    }
    const controller = new AbortController();
    controllers.add(controller);
    let uri: string;
    try {
      uri = await platform.download(
        api.fileReadRequest(bound.token, bound.workspaceId, channelId, file.id, part),
        place,
        { signal: controller.signal, ...(onProgress === undefined ? {} : { onProgress }) },
      );
    } catch {
      return started === generation
        ? downloadFailed
        : { ok: false, problem: switchedProblem, canRetry: false };
    } finally {
      controllers.delete(controller);
    }
    if (started !== generation) {
      // Another account's or workspace's bytes never stay on the phone.
      await platform.remove(uri);
      return { ok: false, problem: switchedProblem, canRetry: false };
    }
    return { ok: true, uri };
  };

  /**
   * `part` of `file` on the phone, with its read's key: what was read and
   * is still there, the read on its way, or a new one.
   */
  const partOf = async (
    channelId: string,
    file: MessageFile,
    part: "file" | "preview",
    onProgress?: (written: number, total: number) => void,
  ): Promise<{ readonly key: string; readonly read: FileRead }> => {
    const started = generation;
    const key = keyOf(file, part);
    const known = reads.get(key);
    if (known !== undefined) {
      const result = await known;
      if (started !== generation) {
        return { key, read: { ok: false, problem: switchedProblem, canRetry: false } };
      }
      if (!result.ok || platform.exists(result.uri)) {
        touch(key);
        return { key, read: result };
      }
      // iOS emptied the cache under it: read it again.
      if (reads.get(key) === known) {
        forgetKey(key);
      }
      const again = reads.get(key);
      if (again !== undefined) {
        return { key, read: await again };
      }
    }
    const read = fetchPart(channelId, file, part, onProgress);
    remember(key, read);
    return { key, read: await read };
  };

  /**
   * Keeps the downloaded file at `uri` on the disk while it is shown,
   * opened or shared; the returned call lets go of it, once. Take it in
   * the same task the read answered.
   */
  const hold = (uri: string): (() => void) => {
    const started = generation;
    holds.set(uri, (holds.get(uri) ?? 0) + 1);
    let held = true;
    return () => {
      if (!held || started !== generation) {
        return;
      }
      held = false;
      const left = (holds.get(uri) ?? 1) - 1;
      if (left > 0) {
        holds.set(uri, left);
        return;
      }
      holds.delete(uri);
      removeUnwanted(uri);
      planEviction();
    };
  };

  /** Forgets every read and wipes the downloads folder; every download starts after the wipe. */
  const wipeAll = () => {
    generation += 1;
    reads.clear();
    verdicts.clear();
    // The wipe removes every download: what is still held is let go with it.
    stored.clear();
    storedBytes = 0;
    keysByUri.clear();
    holds.clear();
    for (const controller of controllers) {
      controller.abort();
    }
    controllers.clear();
    wiping = wiping.then(() => platform.wipe()).catch(() => undefined);
    return wiping;
  };

  /**
   * Forgets every read whose file no one holds and removes the downloads
   * but the held ones, which stay read so a screen showing one keeps it.
   * Nothing changes binding: a read on its way still lands, and a download
   * asked for after this starts after the removal.
   */
  const clearUnheld = () => {
    for (const [key, entry] of stored) {
      if ((holds.get(entry.uri) ?? 0) === 0) {
        forgetKey(key);
        keysByUri.delete(entry.uri);
      }
    }
    wiping = wiping
      .then(() => platform.wipeDownloads(new Set(holds.keys())))
      .catch(() => undefined);
    return wiping;
  };

  const participant: WorkspaceParticipant = {
    bind: (next) => {
      if (sameBinding(binding, next)) {
        return;
      }
      if (
        binding !== null &&
        next !== null &&
        binding.accountId === next.accountId &&
        binding.workspaceId === next.workspaceId
      ) {
        binding = next;
        return;
      }
      binding = next;
      void wipeAll();
    },
    heard: () => undefined,
    liveStatus: () => undefined,
  };

  return {
    ...participant,

    /**
     * Clear local cache: forgets the reads no one holds and removes their
     * downloads; held files and the pickers' copies stay. Resolves once
     * the removal is done.
     */
    clearDownloads: (): Promise<void> => clearUnheld(),

    /**
     * A picture of `file` for `use`, kept on the phone: a tile's preview,
     * a tile's whole small image, or the large view's image. Drawn only
     * when its own header says a size within the bound of its use.
     */
    picture: async (channelId: string, file: MessageFile, use: PictureUse): Promise<FileRead> => {
      const rendition = use === "large" ? "image" : "preview";
      if (use !== "tile-preview" && claimedTooLarge(file, rendition)) {
        return tooLarge;
      }
      const { key, read } = await partOf(
        channelId,
        file,
        use === "tile-preview" ? "preview" : "file",
      );
      if (!read.ok) {
        return read;
      }
      const verdictKey = `${key} ${rendition}`;
      let allowed = verdicts.get(verdictKey);
      if (allowed === undefined) {
        // Held while its header is read, so no eviction removes it before the caller holds it.
        const release = hold(read.uri);
        try {
          const head = await platform
            .readHead(read.uri, imageHeaderBytes)
            .catch(() => new Uint8Array(0));
          allowed = mayDecode(imageSizeOf(head), rendition);
        } finally {
          release();
        }
        if (reads.has(key)) {
          verdicts.set(verdictKey, allowed);
        }
      }
      return allowed ? read : tooLarge;
    },

    /**
     * Forgets what was read of `file`, so the next ask downloads it again:
     * the picture it gave would not draw.
     */
    forget: (file: MessageFile) => {
      for (const part of ["file", "preview"] as const) {
        const entry = forgetKey(keyOf(file, part));
        if (entry !== undefined) {
          removeUnwanted(entry.uri);
        }
      }
    },

    hold,

    /** The whole file on the phone, to open or share; `onProgress` hears its bytes come in. */
    download: (
      channelId: string,
      file: MessageFile,
      onProgress?: (written: number, total: number) => void,
    ): Promise<FileRead> => partOf(channelId, file, "file", onProgress).then(({ read }) => read),
  };
};

export type FileAccess = ReturnType<typeof createFileAccess>;
