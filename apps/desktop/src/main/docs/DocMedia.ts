import {
  DocActionNotAllowed,
  DocImageNotFound,
  type DocImageUploaded,
  type DocLinkPreview,
  DocLinkPreviewNotFound,
  type DocLinkPreviewResolved,
  InvalidWorkspaceRequest,
  NotSignedIn,
  StoragePoolFull,
} from "@zeke/shared";
import {
  docImageMaxBytes,
  type DocImageProblem,
  docImageProblem,
} from "@zeke/shared/docImageRules";
import { docMaxEncodedBytes } from "@zeke/shared/docSyncProtocol";
import { type FileKind, maxFilesPerMessage } from "@zeke/shared/messageFileRules";
import { storagePoolFullSentence } from "@zeke/shared/storagePool";
import { randomUUID } from "node:crypto";
import { open, rename, rm } from "node:fs/promises";
import path from "node:path";
import { Context, Effect, Layer, Result } from "effect";
import type {
  DocsAnswer,
  FailedImportFile,
  ImportDocExtension,
  PickedDocImage,
  PickedDocImages,
  PickedImportFile,
  PickedImportFiles,
} from "../../docsIpc.ts";
import { Accounts, type SignedInSession } from "../accounts/Accounts.ts";
import { describeFailure, findSession } from "../accounts/accountSessions.ts";
import { DocMediaPictures } from "../docMediaPictures/DocMediaPictures.ts";
import { safeDownloadName } from "../messageFiles/messageFileLists.ts";
import { type DocMediaCallFailure, ServerApi } from "../ServerApi.ts";
import { Workspaces } from "../workspaces/Workspaces.ts";
import { docNotices, docsNoticeOf } from "./docNotices.ts";

/**
 * A doc's images and link previews, for the window's doc page: uploading
 * an image, picking images from disk, saving one, and reading and
 * resolving the doc's link previews. Each asks the server with the
 * account's `signed-in` token, which never leaves the main process, and
 * answers its value or one calm sentence, never a thrown error. The
 * window's own images (`zeke-file://doc-image/…`) are `DocMediaPictures`'.
 * The window copies an image the way it copies a message's picture
 * (`copyImageAt`): Chromium decodes all four kinds, Electron's
 * `nativeImage` only PNG and JPEG.
 *
 * - An image is checked here before it is sent, as the server checks it
 *   (`docImageProblem`).
 * - Picking reads at most {@link docImagesPerPick} files, one at a time,
 *   each only once its size is known to fit, and stops before
 *   {@link docImagePickMaxBytes} in all, so a huge pick is never loaded
 *   whole; a file that is no image is left out.
 * - Saving takes the image from `DocMediaPictures`' memory (the bytes the
 *   window shows, read once), writes it beside the place chosen under a
 *   hidden name, marks it as downloaded from the Internet (macOS's
 *   quarantine, as every download: `quarantine.ts`), and only then gives
 *   it the chosen name.
 *
 * Never log an id, a name, a path, a link or bytes.
 */

/** What saving an image did: saved where the person chose, or nothing chosen. */
export type DocImageSaved = "saved" | "canceled";

/** The system's side of a doc's images: its pickers and macOS's mark. */
export class DocMediaShell extends Context.Service<
  DocMediaShell,
  {
    /** The paths of images the person picked (several only with `multiple`); none when cancelled. */
    readonly chooseImages: (multiple: boolean) => Effect.Effect<ReadonlyArray<string>>;
    /** The paths of `.md`, `.html`, or `.txt` files the person picked; none when cancelled. */
    readonly chooseImportFiles: (multiple: boolean) => Effect.Effect<ReadonlyArray<string>>;
    /** Where the person chose to save an image named `name`, or `undefined` when cancelled. */
    readonly chooseSavePath: (name: string, kind: FileKind) => Effect.Effect<string | undefined>;
    /** Marks a file as downloaded from the Internet; whether that worked. */
    readonly markDownloaded: (filePath: string) => Effect.Effect<boolean>;
  }
>()("@zeke/desktop/DocMediaShell") {}

/** What people read when something about a doc's images or previews goes wrong. */
export const docMediaNotices = {
  tooBig: "This image is over 25 MB.",
  notAnImage: "Only PNG, JPEG, GIF and WebP images can go in a doc.",
  tooManyPixels: "This image is too large to add (over 50 megapixels).",
  refused: "This image can't go in a doc. Try a PNG, JPEG, GIF or WebP image under 25 MB.",
  notPicked: "Zeke could not read that image.",
  imageGone: "This image is not available any more.",
  notLoaded: "Zeke could not load this image. Try again in a moment.",
  notSaved: "Zeke could not save this image.",
  notAllowed: "You can't add images or link previews to this doc.",
  previewsNotLoaded: "Zeke could not load the link previews.",
  tooMuchPicked: "These images are too large to add at once. Try fewer.",
  tooManyPicked: "Only the first 10 images were added.",
} as const;

/** The file name extension Zeke saves each kind with. */
const extensions: Readonly<Record<FileKind, string>> = {
  png: ".png",
  jpeg: ".jpg",
  gif: ".gif",
  webp: ".webp",
};

/** An image file's extension, at the end of a name. */
const imageExtension = /\.(?:png|jpe?g|gif|webp|svg|avif|heic|bmp|tiff?)$/iu;

/**
 * The name an image is offered under in the Save dialog: `suggested` made
 * safe (`safeDownloadName`), an image extension it ends with replaced by
 * its kind's (any other dot, as in "Q3 v1.2", is part of the name), or
 * "image" with it.
 */
export const docImageSaveName = (suggested: string | undefined, kind: FileKind) => {
  const cleaned = suggested === undefined ? "" : safeDownloadName(suggested.slice(0, 200));
  const stem = cleaned.replace(imageExtension, "").replace(/[\s.]+$/u, "");
  return `${stem === "" || stem === safeDownloadName("") ? "image" : stem}${extensions[kind]}`;
};

/** How each problem of an image's bytes reads here. */
const problemNotices: Readonly<Record<DocImageProblem, string>> = {
  empty: docMediaNotices.notAnImage,
  "too-big": docMediaNotices.tooBig,
  "not-an-image": docMediaNotices.notAnImage,
  unreadable: docMediaNotices.notAnImage,
  "too-many-pixels": docMediaNotices.tooManyPixels,
};

/** Why `bytes` cannot go in a doc, in plain words, or `null` when they can. */
export const docImageProblemOf = (bytes: Uint8Array): string | null => {
  const problem = docImageProblem(bytes);
  return problem === null ? null : problemNotices[problem];
};

/** The most images one pick reads: as many as a message takes. */
export const docImagesPerPick = maxFilesPerMessage;

/** The most bytes one pick reads in all: 100 MiB, four images at their largest. */
export const docImagePickMaxBytes = 100 * 1024 * 1024;

const refused = (message: string) => ({ status: "error", message }) as const;

const done = <A>(value: A) => ({ status: "done", value }) as const;

const importExtensions: ReadonlySet<string> = new Set([
  ".md",
  ".markdown",
  ".html",
  ".htm",
  ".txt",
]);

const isImportDocExtension = (ext: string): ext is ImportDocExtension => importExtensions.has(ext);

/** Maximum number of local documents read in a single import pick. */
export const docImportsPerPick = 20;

/** Matches `maxMarkdownPasteChars` in `@zeke/doc-editor` without importing React into main. */
export const docImportMaxChars = 500_000;

const readPickedImportFile = async (
  filePath: string,
): Promise<PickedImportFile | FailedImportFile> => {
  const name = path.basename(filePath);
  const ext = path.extname(name).toLowerCase();
  if (!isImportDocExtension(ext)) {
    return {
      name,
      reason: "Unsupported file type. Choose a .md, .markdown, .html, .htm, or .txt file.",
    };
  }
  let file;
  try {
    file = await open(filePath, "r");
  } catch {
    return { name, reason: "Could not open file." };
  }
  try {
    const found = await file.stat();
    if (!found.isFile()) {
      return { name, reason: "Selected path is not a readable file." };
    }
    if (found.size > docMaxEncodedBytes) {
      return {
        name,
        reason: `File exceeds the ${docMaxEncodedBytes / 1_000_000} MB document size limit.`,
      };
    }
    const content = await file.readFile("utf8");
    if (content.length > docImportMaxChars) {
      return {
        name,
        reason: `File exceeds the ${docImportMaxChars.toLocaleString("en-US")}-character import limit.`,
      };
    }
    return { name, extension: ext, content };
  } catch {
    return { name, reason: "Could not read file as UTF-8 text." };
  } finally {
    await file.close().catch(() => {});
  }
};

/**
 * Reads the image file at `filePath` when it fits a doc and the
 * `budget` bytes still left to the pick, else says why not.
 */
const readPickedImage = async (
  filePath: string,
  budget: number,
): Promise<PickedDocImage | { readonly problem: string }> => {
  let file;
  try {
    file = await open(filePath, "r");
  } catch {
    return { problem: docMediaNotices.notPicked };
  }
  try {
    const found = await file.stat();
    if (!found.isFile()) {
      return { problem: docMediaNotices.notPicked };
    }
    if (found.size > docImageMaxBytes) {
      return { problem: docMediaNotices.tooBig };
    }
    if (found.size > budget) {
      return { problem: docMediaNotices.tooMuchPicked };
    }
    const bytes = new Uint8Array(await file.readFile());
    const problem = docImageProblemOf(bytes);
    return problem === null ? { bytes, name: path.basename(filePath) } : { problem };
  } catch {
    return { problem: docMediaNotices.notPicked };
  } finally {
    await file.close().catch(() => {});
  }
};

/**
 * Writes `bytes` to `target` without ever leaving a half-written or
 * unmarked file under its name: a hidden name beside it first (`wx`, never
 * through a file someone put there), then `mark`, then the rename. The
 * Save dialog asked before a file there is replaced.
 */
export const writeSavedImage = async (
  target: string,
  bytes: Uint8Array,
  mark: (temporary: string) => Promise<boolean>,
): Promise<boolean> => {
  const temporary = path.join(path.dirname(target), `.zeke-download-${randomUUID()}`);
  let file;
  try {
    file = await open(temporary, "wx", 0o644);
  } catch {
    return false;
  }
  let written = false;
  try {
    await file.writeFile(bytes);
    written = true;
  } catch {
    written = false;
  } finally {
    await file.close().catch(() => {
      written = false;
    });
  }
  try {
    if (!written || !(await mark(temporary))) {
      await rm(temporary, { force: true });
      return false;
    }
    await rename(temporary, target);
    return true;
  } catch {
    await rm(temporary, { force: true }).catch(() => {});
    return false;
  }
};

const makeDocMedia = Effect.gen(function* () {
  const accounts = yield* Accounts;
  const server = yield* ServerApi;
  const pictures = yield* DocMediaPictures;
  const shell = yield* DocMediaShell;
  const workspaces = yield* Workspaces;
  const scope = yield* Effect.scope;

  /** A 401 has `Accounts` check the token again, as the lists do. */
  const noteRefusal = (failure: unknown) =>
    failure instanceof NotSignedIn
      ? Effect.forkIn(accounts.checkAccounts, scope).pipe(Effect.asVoid)
      : Effect.void;

  /**
   * The sentence for a failed call of a doc's images or previews;
   * `fallback` for a failure with no sentence of its own.
   */
  const noticeOf = (failure: DocMediaCallFailure, workspaceId: string, fallback: string) =>
    Effect.gen(function* () {
      if (failure instanceof StoragePoolFull) {
        const name = (yield* workspaces.view).accounts
          .flatMap((account) => account.workspaces)
          .find((workspace) => workspace.id === workspaceId)?.name;
        return storagePoolFullSentence(name ?? "This workspace");
      }
      if (failure instanceof DocImageNotFound) {
        return docMediaNotices.imageGone;
      }
      if (failure instanceof DocActionNotAllowed) {
        return docMediaNotices.notAllowed;
      }
      if (failure instanceof InvalidWorkspaceRequest) {
        return docMediaNotices.refused;
      }
      if (failure instanceof DocLinkPreviewNotFound) {
        return fallback;
      }
      return docsNoticeOf(failure, fallback);
    });

  /**
   * Runs `call` with the account's token; its value, or the calm sentence
   * for its failure. `recover` may answer a failure itself; `fallback` is
   * the sentence for a failure with none of its own.
   */
  const ask = <A, F extends DocMediaCallFailure>(
    accountId: string,
    workspaceId: string,
    what: string,
    call: (session: SignedInSession) => Effect.Effect<A, F>,
    {
      recover = () => undefined,
      fallback = docNotices.failed,
    }: {
      readonly recover?: (failure: F) => DocsAnswer<A> | undefined;
      readonly fallback?: string;
    } = {},
  ): Effect.Effect<DocsAnswer<A>> =>
    Effect.gen(function* () {
      const lookup = yield* findSession(accounts, accountId);
      if (!lookup.found) {
        return refused(lookup.notice);
      }
      const answer = yield* call(lookup.session).pipe(Effect.result);
      if (Result.isSuccess(answer)) {
        return done(answer.success);
      }
      const recovered = recover(answer.failure);
      if (recovered !== undefined) {
        return recovered;
      }
      yield* Effect.logWarning(`${what} failed: ${describeFailure(answer.failure)}`);
      yield* noteRefusal(answer.failure);
      return refused(yield* noticeOf(answer.failure, workspaceId, fallback));
    });

  return DocMedia.of({
    uploadImage: (accountId, workspaceId, docId, bytes) => {
      const problem = docImageProblemOf(bytes);
      return problem !== null
        ? Effect.succeed(refused(problem))
        : ask(accountId, workspaceId, "Uploading a doc image", (session) =>
            server.uploadDocImage(session.token, workspaceId, docId, bytes),
          );
    },

    pickImages: (multiple) =>
      Effect.gen(function* () {
        const paths = yield* shell.chooseImages(multiple);
        const limit = multiple ? docImagesPerPick : 1;
        const chosen = paths.slice(0, limit);
        const truncated = multiple && paths.length > limit;
        // One at a time, so a pick never holds more than its budget.
        const read = yield* Effect.promise(async () => {
          const found: Array<PickedDocImage | { readonly problem: string }> = [];
          let budget = docImagePickMaxBytes;
          for (const filePath of chosen) {
            const each = await readPickedImage(filePath, budget);
            if ("bytes" in each) {
              budget -= each.bytes.length;
            }
            found.push(each);
          }
          return found;
        });
        const images = read.filter((each): each is PickedDocImage => "bytes" in each);
        const firstProblem = read.find(
          (each): each is { readonly problem: string } => "problem" in each,
        );
        if (images.length === 0 && firstProblem !== undefined) {
          return refused(firstProblem.problem);
        }
        const notice = firstProblem?.problem ?? (truncated ? docMediaNotices.tooManyPicked : null);
        return done({ images, notice });
      }),

    pickImportFiles: (multiple) =>
      Effect.gen(function* () {
        const paths = yield* shell.chooseImportFiles(multiple);
        const limit = multiple ? docImportsPerPick : 1;
        const chosen = paths.slice(0, limit);
        const read = yield* Effect.promise(async () => {
          const files: PickedImportFile[] = [];
          const errors: FailedImportFile[] = [];
          for (const filePath of chosen) {
            const result = await readPickedImportFile(filePath);
            if ("content" in result) {
              files.push(result);
            } else {
              errors.push(result);
            }
          }
          if (multiple && paths.length > limit) {
            errors.push({
              name: `${paths.length - limit} additional file(s)`,
              reason: `Only the first ${limit} files can be imported at once.`,
            });
          }
          return { files, errors };
        });
        return done(read);
      }),

    saveImage: (accountId, workspaceId, docId, imageId, suggestedName) =>
      Effect.gen(function* () {
        // Signed out says so; `serveImage` would only say unavailable.
        const lookup = yield* findSession(accounts, accountId);
        if (!lookup.found) {
          return refused(lookup.notice);
        }
        const image = yield* pictures.serveImage({ accountId, workspaceId, docId, imageId });
        if (image.status !== "ok") {
          return refused(
            image.status === "not-found" ? docMediaNotices.imageGone : docMediaNotices.notLoaded,
          );
        }
        const { kind, bytes } = image;
        const target = yield* shell.chooseSavePath(docImageSaveName(suggestedName, kind), kind);
        if (target === undefined) {
          return done<DocImageSaved>("canceled");
        }
        const runPromise = Effect.runPromiseWith(yield* Effect.context());
        const saved = yield* Effect.promise(() =>
          writeSavedImage(target, bytes, (temporary) =>
            runPromise(shell.markDownloaded(temporary)),
          ),
        );
        if (!saved) {
          yield* Effect.logWarning("Saving a doc image failed.");
          return refused(docMediaNotices.notSaved);
        }
        return done<DocImageSaved>("saved");
      }),

    listLinkPreviews: (accountId, workspaceId, docId) =>
      Effect.map(
        ask(
          accountId,
          workspaceId,
          "Loading a doc's link previews",
          (session) => server.listDocLinkPreviews(session.token, workspaceId, docId),
          { fallback: docMediaNotices.previewsNotLoaded },
        ),
        (answer) => (answer.status === "done" ? done(answer.value.previews) : answer),
      ),

    resolveLinkPreview: (accountId, workspaceId, docId, url) =>
      ask<DocLinkPreviewResolved | null, DocMediaCallFailure>(
        accountId,
        workspaceId,
        "Resolving a doc link preview",
        (session) => server.resolveDocLinkPreview(session.token, workspaceId, docId, url),
        {
          // Previews off, or no read of the page let through: the link stays a link.
          recover: (failure) =>
            failure instanceof DocLinkPreviewNotFound ? done(null) : undefined,
        },
      ),
  });
});

export class DocMedia extends Context.Service<
  DocMedia,
  {
    /** Adds an image to the doc from its bytes; editors only. */
    uploadImage(
      accountId: string,
      workspaceId: string,
      docId: string,
      bytes: Uint8Array,
    ): Effect.Effect<DocsAnswer<DocImageUploaded>>;
    /** Images the person picks from disk (one unless `multiple`), each checked to fit a doc. */
    pickImages(multiple: boolean): Effect.Effect<DocsAnswer<PickedDocImages>>;
    /** Local `.md`, `.html`, and `.txt` files the person picks from disk for import. */
    pickImportFiles(multiple: boolean): Effect.Effect<DocsAnswer<PickedImportFiles>>;
    /** Saves one image of the doc where the person chooses, marked as downloaded. */
    saveImage(
      accountId: string,
      workspaceId: string,
      docId: string,
      imageId: string,
      suggestedName: string | undefined,
    ): Effect.Effect<DocsAnswer<DocImageSaved>>;
    /** Every page the doc lists, for anyone who may open it. */
    listLinkPreviews(
      accountId: string,
      workspaceId: string,
      docId: string,
    ): Effect.Effect<DocsAnswer<ReadonlyArray<DocLinkPreview>>>;
    /** Has the server read `url` and list it on the doc; `null` while previews are off. Editors only. */
    resolveLinkPreview(
      accountId: string,
      workspaceId: string,
      docId: string,
      url: string,
    ): Effect.Effect<DocsAnswer<DocLinkPreviewResolved | null>>;
  }
>()("@zeke/desktop/DocMedia") {
  static readonly layer = Layer.effect(DocMedia, makeDocMedia);
}
