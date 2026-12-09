import { imageHeaderBytes, imageSizeOf } from "@zeke/shared/imageSizes";
import {
  canDecodeForPreview,
  executableSniffLength,
  type FileKind,
  maxFilesPerMessage,
  maxImageSide,
  pieceLengthOf,
  piecesOf,
  previewSourceMaxSize,
} from "@zeke/shared/messageFileRules";
import type { ApiClient, ApiFailure } from "../lib/apiClient.ts";
import type { CacheDb } from "../lib/cacheDb.ts";
import { fileTypeBlockedSentence, uploadFailureSentence } from "../lib/failureCopy.ts";
import { checkPickedFiles, headIsProgram, type PickedFile } from "../lib/fileModel.ts";
import { readOrMakeInstallationId } from "../lib/installation.ts";
import type { LiveStatus } from "../lib/liveRoom.ts";
import type { MessageFile } from "../lib/wire.ts";
import {
  type WorkspaceBinding,
  type WorkspaceParticipant,
  sameBinding,
} from "./workspaceController.ts";

/**
 * The files attached in the message boxes of the workspace bound, and
 * their uploads, as `MessageFiles.ts` sets the steps: a file starts
 * uploading as soon as it is attached, in pieces of the size the server
 * answers, one piece at a time, then is completed and waits, ready, until
 * its message is sent with its id in `fileIds`. At most
 * {@link maxRunningUploads} run at once, the others waiting in the order
 * they were attached, so ten big files never hold ten pieces in memory.
 *
 * - Every picked file is checked before its upload starts (`fileModel.ts`:
 *   an empty file, one past 1 GB, a program by its name or its first
 *   bytes, a name the server refuses, more than 10 files in a message).
 * - Removing a file aborts the piece on its way and `DELETE`s the upload,
 *   so it gives back one of the person's open-upload slots; so does
 *   leaving a message box (the last screen that opened it, `openPlace`)
 *   and switching workspace or account (every file of the old binding,
 *   with its token). A file picked after its box closed is never added.
 * - The picker's copy of a file is deleted once it is no longer needed:
 *   the file removed, refused, or its message queued.
 * - An image the server read as one of its kinds, within the bounds the
 *   desktop app decodes (`previewSourceMaxSize`, `canDecodeForPreview` by
 *   its own header), gets a small preview stored before it completes, so
 *   a full-size phone photo shows as a picture on every app. A preview
 *   that cannot be made or stored leaves the file to complete without one.
 * - A file the server no longer holds at a step (`FileNotFound`,
 *   `FileNotReady`, `TooManyFileWrites`) starts over once by itself; a
 *   lost connection pauses it until the room connects again; any other
 *   failure waits for Retry, or is final (a program, a channel gone).
 * - At each sign-in and start of the app (the first binding of an
 *   account), before any upload starts, it asks the server to remove
 *   every unsent upload this installation started for the person but
 *   those its queued messages still need: what a crash or a force-quit
 *   left behind. Only a queue read from the cache says what is safe to
 *   remove: with no cache, or a read that fails, nothing is removed.
 *
 * Nothing here logs a name, an id or a byte.
 */

/** Where files are attached: a channel's box, or a thread's reply box. */
export interface UploadPlace {
  readonly channelId: string;
  readonly parentMessageId: string | null;
}

export type UploadStatus = "uploading" | "ready" | "failed" | "blocked";

/** One attached file, as its chip shows it. */
export interface StagedUpload {
  /** The chip's own id; never the server's. */
  readonly id: string;
  readonly channelId: string;
  readonly parentMessageId: string | null;
  /** Its name as the server takes it (`cleanFileName`). */
  readonly name: string;
  readonly size: number;
  /** The picked file's local address, for an image's thumbnail. */
  readonly uri: string;
  readonly isImage: boolean;
  /** An image's size as the picker read it: sent at the start, for layout only. */
  readonly width: number | null;
  readonly height: number | null;
  readonly status: UploadStatus;
  /** How many of its bytes the server holds. */
  readonly stored: number;
  /** The completed file, once `ready`. */
  readonly file: MessageFile | null;
  readonly problem: string | null;
  /** Whether Retry may help: false for a program, or a channel the person can no longer post in. */
  readonly canRetry: boolean;
}

export interface UploadSnapshot {
  /** Every attached file of the workspace bound, in the order they were attached. */
  readonly uploads: ReadonlyArray<StagedUpload>;
}

/** What the phone gives the uploads: a piece of a picked file's bytes, and the end of its copy. */
export interface UploadPlatform {
  /** `length` bytes of the file at `uri` from `offset`; rejects when it cannot be read. */
  readonly readBytes: (
    uri: string,
    offset: number,
    length: number,
  ) => Promise<Uint8Array<ArrayBuffer>>;
  /**
   * Deletes the picker's copy of a file no longer needed; leaves alone a
   * file outside the app's cache. Never throws.
   */
  readonly discardPicked: (uri: string) => void;
  /**
   * A JPEG preview of the image at `uri`, its longest side at most
   * `previewLongestSide` and at most `filePreviewMaxSize` bytes, or `null`
   * when none can be made under the cap. Leaves no file behind.
   */
  readonly makeImagePreview: (uri: string) => Promise<Uint8Array<ArrayBuffer> | null>;
}

export interface UploadServices {
  readonly api: ApiClient;
  readonly cache: () => CacheDb | null;
  readonly newId: () => string;
  readonly platform: UploadPlatform;
  readonly onSessionEnded: (accountId: string) => void;
}

/** What a send takes from a box: its ready files, and a way to put them back if the send fails. */
export type TakenFiles =
  | {
      readonly ok: true;
      readonly files: ReadonlyArray<MessageFile>;
      /** Puts the taken files back in the box: the send was refused. */
      readonly restore: () => void;
      /** The message holding them was queued: the picker's copies go. */
      readonly sent: () => void;
    }
  | { readonly ok: false; readonly problem: string };

/** The files of `place` in `snapshot`. */
export const uploadsIn = (snapshot: UploadSnapshot, place: UploadPlace) =>
  snapshot.uploads.filter(
    (upload) =>
      upload.channelId === place.channelId && upload.parentMessageId === place.parentMessageId,
  );

/** The most calls of one removal of unsent uploads while the server says some remain. */
export const unsentRemovalMaxCalls = 5;

/** `maxKeptUploads` in `MessageFiles.ts`, which brings Effect: the most ids one removal keeps. */
export const maxKeptUploads = 50;

/** The most uploads that run at once: each holds one piece (up to 8 MiB) in memory. */
export const maxRunningUploads = 2;

/** An image's width and height for the start's body: both, each a whole number within `maxImageSide`, or neither. */
const fits = (side: number | null): side is number =>
  side !== null && Number.isInteger(side) && side >= 1 && side <= maxImageSide;

const dimensionsOf = (upload: StagedUpload): { width?: number; height?: number } => {
  const { width, height } = upload;
  return upload.isImage && fits(width) && fits(height) ? { width, height } : {};
};

const couldNotRead = (name: string) => `Zeke couldn't read ${name}. Try adding it again.`;

/** Refusals that say the server no longer holds this upload at its step: start a new one. */
const startOverTags: ReadonlyArray<string> = ["FileNotFound", "FileNotReady", "TooManyFileWrites"];

/** Refusals no Retry clears: the person can no longer post files here. */
const finalTags: ReadonlyArray<string> = [
  "ChannelNotFound",
  "WorkspaceNotFound",
  "WorkspaceActionNotAllowed",
  "ChannelArchived",
  "ConversationPersonGone",
  "FileTypeBlocked",
];

/** What only this controller knows of an upload: its place on the server and its run. */
interface UploadProgress {
  fileId: string | null;
  pieceSize: number;
  pieces: number;
  piecesStored: number;
  /** Cancels the request on its way. */
  abort: AbortController | null;
  running: boolean;
  /** Paused by a lost connection: tried again when the room connects. */
  waitingForNetwork: boolean;
  /** The kind the server read from piece 1: only an image kind takes a preview. */
  kind: FileKind | null;
  /** Whether this upload's preview was stored, or given up for good. */
  previewSettled: boolean;
}

const samePlace = (upload: StagedUpload, place: UploadPlace) =>
  upload.channelId === place.channelId && upload.parentMessageId === place.parentMessageId;

const placeKey = (place: UploadPlace) => `${place.channelId} ${place.parentMessageId ?? ""}`;

/** The queued messages' file ids, or `null` when the queue cannot be read: then nothing is safe to remove. */
const queuedFileIds = async (
  cache: CacheDb | null,
  accountId: string,
): Promise<ReadonlyArray<string> | null> => {
  if (cache === null) {
    return null;
  }
  try {
    const queued = await cache.listQueuedMessages(accountId);
    return [...new Set(queued.flatMap((entry) => entry.files.map(({ id }) => id)))];
  } catch {
    return null;
  }
};

export const createUploadController = (services: UploadServices) => {
  const { api } = services;
  let snapshot: UploadSnapshot = { uploads: [] };
  let binding: WorkspaceBinding | null = null;
  let generation = 0;
  const progress = new Map<string, UploadProgress>();
  const listeners = new Set<() => void>();
  /** The account whose unsent uploads were removed since its last binding began. */
  let sweptAccountId: string | null = null;
  /** The removal of unsent uploads for the binding now: every upload starts after it. */
  let sweeping: Promise<void> = Promise.resolve();
  let installationId: Promise<string> | null = null;
  /** Uploads waiting for one of the {@link maxRunningUploads} runs, oldest first. */
  let waiting: Array<string> = [];
  /** How many mounted screens hold each box open. */
  const openPlaces = new Map<string, number>();

  const isOpen = (place: UploadPlace) => (openPlaces.get(placeKey(place)) ?? 0) > 0;

  const installation = () => {
    installationId ??= readOrMakeInstallationId(services.cache(), services.newId);
    return installationId;
  };

  const publish = (uploads: ReadonlyArray<StagedUpload>) => {
    snapshot = { uploads };
    for (const listener of listeners) {
      listener();
    }
  };

  const find = (id: string) => snapshot.uploads.find((upload) => upload.id === id);

  /** Deletes a picker's copy no attached file still reads. */
  const discardPicked = (uri: string) => {
    if (!snapshot.uploads.some((upload) => upload.uri === uri)) {
      services.platform.discardPicked(uri);
    }
  };

  const change = (id: string, edit: Partial<StagedUpload>) => {
    if (find(id) === undefined) {
      return;
    }
    publish(snapshot.uploads.map((upload) => (upload.id === id ? { ...upload, ...edit } : upload)));
  };

  /** Removes an upload the server holds, with the binding it was started in; never waits. */
  const deleteOnServer = (bound: WorkspaceBinding, channelId: string, fileId: string) => {
    void api
      .deleteUnsentUpload(bound.token, bound.workspaceId, channelId, fileId)
      .catch(() => undefined);
  };

  /** Forgets uploads here and on the server: their pieces stop, their slots are given back. */
  const drop = (ids: ReadonlySet<string>, bound: WorkspaceBinding | null) => {
    for (const upload of snapshot.uploads) {
      if (!ids.has(upload.id)) {
        continue;
      }
      const run = progress.get(upload.id);
      run?.abort?.abort();
      progress.delete(upload.id);
      if (run !== undefined && run.fileId !== null && bound !== null) {
        deleteOnServer(bound, upload.channelId, run.fileId);
      }
    }
    const dropped = snapshot.uploads.filter((upload) => ids.has(upload.id));
    publish(snapshot.uploads.filter((upload) => !ids.has(upload.id)));
    for (const upload of dropped) {
      discardPicked(upload.uri);
    }
    // A dropped run gives its place to the next waiting.
    pump();
  };

  /** Marks an upload failed with what the failure means for it. */
  const failWith = (
    id: string,
    run: UploadProgress,
    failure: ApiFailure,
    bound: WorkspaceBinding,
  ) => {
    if (failure.kind === "unauthorized") {
      services.onSessionEnded(bound.accountId);
    }
    const tag = failure.kind === "refused" ? failure.tag : null;
    if (tag === "FileTypeBlocked") {
      // The server removed the upload itself.
      run.fileId = null;
      change(id, { status: "blocked", problem: fileTypeBlockedSentence, canRetry: false });
      return;
    }
    run.waitingForNetwork = failure.kind === "offline" || failure.kind === "server";
    change(id, {
      status: "failed",
      problem: uploadFailureSentence(failure),
      canRetry: tag === null || !finalTags.includes(tag),
    });
  };

  /**
   * Runs one upload from where it stands: its start, the pieces the server
   * does not hold yet, and its completion. Stops at once when the upload
   * is removed or the binding changes.
   */
  const run = async (id: string) => {
    const started = generation;
    const bound = binding;
    const entry = progress.get(id);
    if (bound === null || entry === undefined || entry.running) {
      return;
    }
    entry.running = true;
    entry.waitingForNetwork = false;
    const alive = () => started === generation && progress.get(id) === entry;
    try {
      await sweeping;
      let restarted = false;
      for (;;) {
        const upload = find(id);
        if (!alive() || upload === undefined) {
          return;
        }
        change(id, { status: "uploading", problem: null, canRetry: true });
        if (entry.fileId === null) {
          const start = await api.startFileUpload(
            bound.token,
            bound.workspaceId,
            upload.channelId,
            {
              name: upload.name,
              size: upload.size,
              ...dimensionsOf(upload),
              installationId: await installation(),
            },
          );
          if (!alive()) {
            // Removed or switched while it started: give its slot straight back.
            if (start.ok) {
              deleteOnServer(bound, upload.channelId, start.value.fileId);
            }
            return;
          }
          if (!start.ok) {
            failWith(id, entry, start.error, bound);
            return;
          }
          const { fileId, pieceSize, pieces } = start.value;
          if (pieces !== piecesOf(upload.size, pieceSize)) {
            deleteOnServer(bound, upload.channelId, fileId);
            change(id, { status: "failed", problem: "Upload failed.", canRetry: true });
            return;
          }
          Object.assign(entry, {
            fileId,
            pieceSize,
            pieces,
            piecesStored: 0,
            kind: null,
            previewSettled: false,
          });
          change(id, { stored: 0 });
        }
        const fileId = entry.fileId;
        if (fileId === null) {
          return;
        }
        let failure: ApiFailure | null = null;
        for (let piece = entry.piecesStored + 1; piece <= entry.pieces; piece += 1) {
          const length = pieceLengthOf(upload.size, piece, entry.pieceSize);
          let bytes: Uint8Array<ArrayBuffer>;
          try {
            bytes = await services.platform.readBytes(
              upload.uri,
              (piece - 1) * entry.pieceSize,
              length,
            );
          } catch {
            bytes = new Uint8Array(0);
          }
          if (!alive()) {
            return;
          }
          if (bytes.length !== length) {
            change(id, { status: "failed", problem: couldNotRead(upload.name), canRetry: true });
            return;
          }
          const controller = new AbortController();
          entry.abort = controller;
          const stored = await api.putFilePiece(
            bound.token,
            bound.workspaceId,
            upload.channelId,
            fileId,
            piece,
            bytes,
            controller.signal,
          );
          entry.abort = null;
          if (!alive()) {
            return;
          }
          if (!stored.ok) {
            failure = stored.error;
            break;
          }
          entry.piecesStored = piece;
          if (piece === 1) {
            entry.kind = stored.value.kind;
          }
          change(id, { stored: Math.min(upload.size, piece * entry.pieceSize) });
        }
        if (failure === null && !entry.previewSettled) {
          const preview = await storePreview(upload, entry, bound, fileId, alive);
          if (preview === "stopped") {
            return;
          }
          if (preview !== "stored" && preview !== "skipped") {
            if (preview.kind === "unauthorized") {
              failWith(id, entry, preview, bound);
              return;
            }
            // Refused (`TooManyFileWrites`, not taken): the file completes without one.
            if (preview.kind === "refused") {
              entry.previewSettled = true;
            }
          }
        }
        if (failure === null) {
          const controller = new AbortController();
          entry.abort = controller;
          const completed = await api.completeFileUpload(
            bound.token,
            bound.workspaceId,
            upload.channelId,
            fileId,
            controller.signal,
          );
          entry.abort = null;
          if (!alive()) {
            return;
          }
          if (completed.ok) {
            change(id, {
              status: "ready",
              stored: upload.size,
              file: completed.value.file,
              problem: null,
            });
            return;
          }
          failure = completed.error;
        }
        const tag = failure.kind === "refused" ? failure.tag : null;
        if (tag !== null && startOverTags.includes(tag) && !restarted) {
          // The server no longer takes this upload: one new start, the old one removed.
          restarted = true;
          deleteOnServer(bound, upload.channelId, fileId);
          Object.assign(entry, {
            fileId: null,
            piecesStored: 0,
            kind: null,
            previewSettled: false,
          });
          continue;
        }
        failWith(id, entry, failure, bound);
        return;
      }
    } finally {
      entry.running = false;
    }
  };

  /**
   * Makes and stores the preview of an image upload whose pieces are all
   * stored, before it completes: `skipped` when it takes none or none
   * could be made, `stopped` when the upload was removed or switched
   * meanwhile, or the failure of the store.
   */
  const storePreview = async (
    upload: StagedUpload,
    entry: UploadProgress,
    bound: WorkspaceBinding,
    fileId: string,
    alive: () => boolean,
  ): Promise<"stored" | "skipped" | "stopped" | ApiFailure> => {
    if (!upload.isImage || entry.kind === null || upload.size > previewSourceMaxSize) {
      entry.previewSettled = true;
      return "skipped";
    }
    let bytes: Uint8Array<ArrayBuffer> | null;
    try {
      // Only an image whose own header says a size the desktop app would decode.
      const head = await services.platform.readBytes(
        upload.uri,
        0,
        Math.min(upload.size, imageHeaderBytes),
      );
      bytes = canDecodeForPreview(imageSizeOf(head))
        ? await services.platform.makeImagePreview(upload.uri)
        : null;
    } catch {
      bytes = null;
    }
    if (!alive()) {
      return "stopped";
    }
    if (bytes === null || bytes.length === 0) {
      entry.previewSettled = true;
      return "skipped";
    }
    const controller = new AbortController();
    entry.abort = controller;
    const stored = await api.putFilePreview(
      bound.token,
      bound.workspaceId,
      upload.channelId,
      fileId,
      bytes,
      controller.signal,
    );
    entry.abort = null;
    if (!alive()) {
      return "stopped";
    }
    if (!stored.ok) {
      return stored.error;
    }
    entry.previewSettled = true;
    return "stored";
  };

  /** Uploads running now: a dropped upload's run no longer counts, even before it ends. */
  const runningCount = () => {
    let count = 0;
    for (const entry of progress.values()) {
      if (entry.running) {
        count += 1;
      }
    }
    return count;
  };

  /** Starts waiting uploads while fewer than {@link maxRunningUploads} run. */
  function pump() {
    while (waiting.length > 0 && runningCount() < maxRunningUploads) {
      const [id, ...rest] = waiting;
      waiting = rest;
      const entry = id === undefined ? undefined : progress.get(id);
      if (id === undefined || entry === undefined || entry.running) {
        continue;
      }
      // `run` marks the entry running before its first wait.
      void run(id).finally(pump);
    }
  }

  /** Puts an upload in line for a run. */
  const schedule = (id: string) => {
    if (!waiting.includes(id)) {
      waiting = [...waiting, id];
    }
    pump();
  };

  /**
   * Asks the server to remove this installation's unsent uploads but the
   * ones the account's queued messages still need; again while it says
   * some remain, at most {@link unsentRemovalMaxCalls} times. Never with
   * more to keep than the server keeps, nor without a queue read from the
   * cache: the daily sweep does it then.
   */
  const sweep = async (bound: WorkspaceBinding) => {
    const keep = await queuedFileIds(services.cache(), bound.accountId);
    if (keep === null) {
      if (sweptAccountId === bound.accountId) {
        // Asked again at the account's next binding.
        sweptAccountId = null;
      }
      return;
    }
    if (keep.length > maxKeptUploads) {
      return;
    }
    const id = await installation();
    for (let call = 1; call <= unsentRemovalMaxCalls; call += 1) {
      const answer = await api.removeUnsentUploads(bound.token, id, keep);
      if (!answer.ok) {
        if (answer.error.kind === "unauthorized") {
          services.onSessionEnded(bound.accountId);
        }
        if (answer.error.kind === "offline" && sweptAccountId === bound.accountId) {
          // Asked again at the account's next binding.
          sweptAccountId = null;
        }
        return;
      }
      if (answer.value.remaining === 0) {
        return;
      }
    }
  };

  const discardPlace = (place: UploadPlace) => {
    const ids = snapshot.uploads.filter((upload) => samePlace(upload, place)).map(({ id }) => id);
    if (ids.length > 0) {
      drop(new Set(ids), binding);
    }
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
        // A new token for the same place: the files stay, later calls use it.
        binding = next;
        return;
      }
      const previous = binding;
      generation += 1;
      waiting = [];
      drop(new Set(snapshot.uploads.map(({ id }) => id)), previous);
      binding = next;
      if (next === null) {
        sweptAccountId = null;
        sweeping = Promise.resolve();
        return;
      }
      if (sweptAccountId !== next.accountId) {
        sweptAccountId = next.accountId;
        sweeping = sweep(next).catch(() => undefined);
      }
    },
    heard: () => undefined,
    liveStatus: (status: LiveStatus) => {
      if (status !== "connected") {
        return;
      }
      for (const [id, entry] of progress) {
        if (entry.waitingForNetwork && find(id)?.status === "failed") {
          schedule(id);
        }
      }
    },
  };

  return {
    ...participant,

    getSnapshot: () => snapshot,

    subscribe: (listener: () => void) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },

    /**
     * Attaches picked files to `place`'s box and starts their uploads: each
     * checked first, the refused ones said in `problems`.
     */
    add: async (
      place: UploadPlace,
      picked: ReadonlyArray<PickedFile>,
    ): Promise<{ readonly problems: ReadonlyArray<string> }> => {
      const started = generation;
      const discardAllBut = (kept: ReadonlyArray<StagedUpload>) => {
        const keptUris = new Set(kept.map(({ uri }) => uri));
        for (const file of picked) {
          if (!keptUris.has(file.uri)) {
            discardPicked(file.uri);
          }
        }
      };
      if (binding === null) {
        discardAllBut([]);
        return { problems: ["Choose a workspace first."] };
      }
      const countHere = () => snapshot.uploads.filter((upload) => samePlace(upload, place)).length;
      const checked = checkPickedFiles(picked, countHere());
      const problems = [...checked.problems];
      const accepted: Array<StagedUpload> = [];
      for (const file of checked.accepted) {
        let head: Uint8Array;
        try {
          head = await services.platform.readBytes(
            file.uri,
            0,
            Math.min(file.size, executableSniffLength),
          );
        } catch {
          problems.push(couldNotRead(file.cleanName));
          continue;
        }
        if (headIsProgram(head)) {
          problems.push(`${file.cleanName}: ${fileTypeBlockedSentence}`);
          continue;
        }
        accepted.push({
          id: services.newId(),
          channelId: place.channelId,
          parentMessageId: place.parentMessageId,
          name: file.cleanName,
          size: file.size,
          uri: file.uri,
          isImage: file.isImage,
          width: file.width,
          height: file.height,
          status: "uploading",
          stored: 0,
          file: null,
          problem: null,
          canRetry: true,
        });
      }
      if (started !== generation || !isOpen(place)) {
        // Switched, or the box closed, while the heads were read.
        discardAllBut([]);
        return { problems: [] };
      }
      // The box may have gained files while the heads were read.
      const room = Math.max(0, maxFilesPerMessage - countHere());
      const added = accepted.slice(0, room);
      if (added.length < accepted.length) {
        problems.push(`A message holds at most ${String(maxFilesPerMessage)} files.`);
      }
      for (const upload of added) {
        progress.set(upload.id, {
          fileId: null,
          pieceSize: 1,
          pieces: 0,
          piecesStored: 0,
          abort: null,
          running: false,
          waitingForNetwork: false,
          kind: null,
          previewSettled: false,
        });
      }
      publish([...snapshot.uploads, ...added]);
      discardAllBut(added);
      for (const upload of added) {
        schedule(upload.id);
      }
      return { problems };
    },

    /** Takes a file out of its box: its piece stops and its upload is removed on the server. */
    remove: (id: string) => {
      drop(new Set([id]), binding);
    },

    /** Tries a failed upload again, from the last piece the server holds. */
    retry: (id: string) => {
      const upload = find(id);
      if (upload === undefined || upload.status !== "failed" || !upload.canRetry) {
        return;
      }
      schedule(id);
    },

    /**
     * The ready files of `place` for a send, taken out of the box so no
     * removal can touch them while the message is queued; refused while
     * any file is still uploading or failed.
     */
    takeReady: (place: UploadPlace): TakenFiles => {
      const here = snapshot.uploads.filter((upload) => samePlace(upload, place));
      if (here.some((upload) => upload.status === "uploading")) {
        return { ok: false, problem: "Wait for your files to finish uploading." };
      }
      if (here.some((upload) => upload.status !== "ready")) {
        return { ok: false, problem: "Remove the files that didn't upload, or try them again." };
      }
      const files = here.flatMap((upload) => (upload.file === null ? [] : [upload.file]));
      const taken = new Set(here.map(({ id }) => id));
      const kept = new Map(here.map((upload) => [upload.id, progress.get(upload.id)]));
      const takenIn = generation;
      const takenWith = binding;
      for (const id of taken) {
        progress.delete(id);
      }
      publish(snapshot.uploads.filter((upload) => !taken.has(upload.id)));
      let settled = false;
      const discardTaken = () => {
        for (const upload of here) {
          discardPicked(upload.uri);
        }
      };
      return {
        ok: true,
        files,
        restore: () => {
          if (settled) {
            return;
          }
          settled = true;
          if (takenIn !== generation || !isOpen(place)) {
            // No box to go back to: the uploads go, with the binding they were taken in.
            for (const [id, entry] of kept) {
              const upload = here.find((one) => one.id === id);
              const fileId = entry?.fileId ?? null;
              if (takenWith !== null && upload !== undefined && fileId !== null) {
                deleteOnServer(takenWith, upload.channelId, fileId);
              }
            }
            discardTaken();
            return;
          }
          for (const [id, entry] of kept) {
            if (entry !== undefined) {
              progress.set(id, entry);
            }
          }
          publish([...here, ...snapshot.uploads]);
        },
        sent: () => {
          if (settled) {
            return;
          }
          settled = true;
          discardTaken();
        },
      };
    },

    /** Removes every file of `place`'s box: the box was left without sending them. */
    discardPlace,

    /**
     * Holds `place`'s box open for one mounted screen; the returned call lets
     * go of it, and the last to let go removes the files it still holds.
     */
    openPlace: (place: UploadPlace): (() => void) => {
      const key = placeKey(place);
      openPlaces.set(key, (openPlaces.get(key) ?? 0) + 1);
      let open = true;
      return () => {
        if (!open) {
          return;
        }
        open = false;
        const left = (openPlaces.get(key) ?? 1) - 1;
        if (left > 0) {
          openPlaces.set(key, left);
          return;
        }
        openPlaces.delete(key);
        discardPlace(place);
      };
    },

    /** Resolves once the removal of unsent uploads for the binding now has ended; for the tests. */
    swept: () => sweeping,
  };
};

export type UploadController = ReturnType<typeof createUploadController>;
