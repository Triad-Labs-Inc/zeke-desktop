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
  docImageKindOf,
  docImageMaxBytes,
  docImageMaxPixels,
  docImageMaxSide,
  isDocImageSize,
} from "@zeke/shared/docImageRules";
import type { FileKind } from "@zeke/shared/messageFileRules";
import { imageSizeOf } from "@zeke/shared/imageSizes";
import { storagePoolFullSentence } from "@zeke/shared/storagePool";
import { randomUUID } from "node:crypto";
import { open, rename, rm } from "node:fs/promises";
import path from "node:path";
import { Context, Effect, Layer, Result } from "effect";
import type { DocsAnswer, PickedDocImage } from "../../docsIpc.ts";
import { Accounts, type SignedInSession } from "../accounts/Accounts.ts";
import { describeFailure, findSession } from "../accounts/accountSessions.ts";
import { safeDownloadName } from "../messageFiles/messageFileLists.ts";
import { readPictureBody, shownPictureOf } from "../pictureMemory/pictureMemory.ts";
import { type DocMediaCallFailure, type DocPictureReadFailure, ServerApi } from "../ServerApi.ts";
import { Workspaces } from "../workspaces/Workspaces.ts";
import { docNotices, docsNoticeOf } from "./docNotices.ts";

/**
 * A doc's images and link previews, for the window's doc page: uploading
 * an image, picking images from disk, saving and copying one, and reading
 * and resolving the doc's link previews. Each asks the server with the
 * account's `signed-in` token, which never leaves the main process, and
 * answers its value or one calm sentence, never a thrown error. The
 * window's own images (`zeke-file://doc-image/…`) are `DocMediaPictures`'.
 *
 * - An image is checked here before it is sent, as the server checks it:
 *   at most `docImageMaxBytes`, one of the four kinds by its bytes, within
 *   `docImageMaxSide` a side and `docImageMaxPixels` in all.
 * - Picking reads a file only once its size is known to fit, so a huge
 *   file is never loaded whole; a file that is no image is left out.
 * - Saving writes the image beside the place chosen under a hidden name,
 *   marks it as downloaded from the Internet (macOS's quarantine, as every
 *   download: `quarantine.ts`), and only then gives it the chosen name.
 *
 * Never log an id, a name, a path, a link or bytes.
 */

/** What saving an image did: saved where the person chose, or nothing chosen. */
export type DocImageSaved = "saved" | "canceled";

/** The system's side of a doc's images: its pickers, the clipboard and macOS's mark. */
export class DocMediaShell extends Context.Service<
  DocMediaShell,
  {
    /** The paths of images the person picked (several only with `multiple`); none when cancelled. */
    readonly chooseImages: (multiple: boolean) => Effect.Effect<ReadonlyArray<string>>;
    /** Where the person chose to save an image named `name`, or `undefined` when cancelled. */
    readonly chooseSavePath: (name: string, kind: FileKind) => Effect.Effect<string | undefined>;
    /** Puts an image on the system clipboard; whether that worked. */
    readonly copyImage: (bytes: Uint8Array) => Effect.Effect<boolean>;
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
  notCopied: "Zeke could not copy this image.",
  notAllowed: "You can't add images or link previews to this doc.",
  previewsNotLoaded: "Zeke could not load the link previews.",
} as const;

/** The file name extension Zeke saves each kind with. */
const extensions: Readonly<Record<FileKind, string>> = {
  png: ".png",
  jpeg: ".jpg",
  gif: ".gif",
  webp: ".webp",
};

/**
 * The name an image is offered under in the Save dialog: `suggested` made
 * safe (`safeDownloadName`), its extension replaced by its kind's, or
 * "image" with it.
 */
export const docImageSaveName = (suggested: string | undefined, kind: FileKind) => {
  const cleaned = suggested === undefined ? "" : safeDownloadName(suggested.slice(0, 200));
  const stem = cleaned.replace(/\.[A-Za-z0-9]{1,8}$/u, "").replace(/[\s.]+$/u, "");
  return `${stem === "" || stem === safeDownloadName("") ? "image" : stem}${extensions[kind]}`;
};

/** Why `bytes` cannot go in a doc, in plain words, or `null` when they can. */
export const docImageProblemOf = (bytes: Uint8Array): string | null => {
  if (bytes.length === 0 || bytes.length > docImageMaxBytes) {
    return bytes.length === 0 ? docMediaNotices.notAnImage : docMediaNotices.tooBig;
  }
  if (docImageKindOf(bytes) === null) {
    return docMediaNotices.notAnImage;
  }
  const size = imageSizeOf(bytes);
  if (size === null) {
    return docMediaNotices.notAnImage;
  }
  return isDocImageSize(bytes.length, size.width, size.height)
    ? null
    : docMediaNotices.tooManyPixels;
};

const refused = (message: string) => ({ status: "error", message }) as const;

const done = <A>(value: A) => ({ status: "done", value }) as const;

/** Reads the image file at `filePath` when it fits a doc, else says why not. */
const readPickedImage = async (
  filePath: string,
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
  const shell = yield* DocMediaShell;
  const workspaces = yield* Workspaces;
  const scope = yield* Effect.scope;

  /** A 401 has `Accounts` check the token again, as the lists do. */
  const noteRefusal = (failure: unknown) =>
    failure instanceof NotSignedIn
      ? Effect.forkIn(accounts.checkAccounts, scope).pipe(Effect.asVoid)
      : Effect.void;

  /** The sentence for a failed call of a doc's images or previews. */
  const noticeOf = (failure: DocMediaCallFailure | DocPictureReadFailure, workspaceId: string) =>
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
        return docNotices.failed;
      }
      return docsNoticeOf(failure);
    });

  /** Runs `call` with the account's token; its value, or the calm sentence for its failure. */
  const ask = <A, F extends DocMediaCallFailure | DocPictureReadFailure>(
    accountId: string,
    workspaceId: string,
    what: string,
    call: (session: SignedInSession) => Effect.Effect<A, F>,
    recover: (failure: F) => DocsAnswer<A> | undefined = () => undefined,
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
      return refused(yield* noticeOf(answer.failure, workspaceId));
    });

  /** The whole of one image of the doc, checked as the window's pictures are. */
  const readImage = (accountId: string, workspaceId: string, docId: string, imageId: string) =>
    Effect.gen(function* () {
      const answer = yield* ask(accountId, workspaceId, "Reading a doc image", (session) =>
        server.readDocImage(session.token, workspaceId, docId, imageId),
      );
      if (answer.status === "error") {
        return answer;
      }
      const body = answer.value;
      const bytes = yield* readPictureBody(body, docImageMaxBytes).pipe(
        Effect.timeoutOrElse({
          duration: "2 minutes",
          orElse: () => Effect.sync(() => body.cancel()).pipe(Effect.as(undefined)),
        }),
        Effect.orElseSucceed(() => undefined),
      );
      const picture =
        bytes === undefined
          ? undefined
          : shownPictureOf(
              body.kind,
              bytes,
              (width, height) =>
                width <= docImageMaxSide &&
                height <= docImageMaxSide &&
                width * height <= docImageMaxPixels,
            );
      return picture === undefined ? refused(docMediaNotices.notLoaded) : done(picture);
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
        const chosen = multiple ? paths : paths.slice(0, 1);
        const read = yield* Effect.promise(() =>
          Promise.all(chosen.map((filePath) => readPickedImage(filePath))),
        );
        const images = read.filter((each): each is PickedDocImage => "bytes" in each);
        const firstProblem = read.find((each) => "problem" in each);
        if (images.length === 0 && firstProblem !== undefined && "problem" in firstProblem) {
          return refused(firstProblem.problem);
        }
        return done(images);
      }),

    saveImage: (accountId, workspaceId, docId, imageId, suggestedName) =>
      Effect.gen(function* () {
        const image = yield* readImage(accountId, workspaceId, docId, imageId);
        if (image.status === "error") {
          return image;
        }
        const { kind, bytes } = image.value;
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

    copyImage: (accountId, workspaceId, docId, imageId) =>
      Effect.gen(function* () {
        const image = yield* readImage(accountId, workspaceId, docId, imageId);
        if (image.status === "error") {
          return image;
        }
        return (yield* shell.copyImage(image.value.bytes))
          ? done(null)
          : refused(docMediaNotices.notCopied);
      }),

    listLinkPreviews: (accountId, workspaceId, docId) =>
      Effect.map(
        ask(accountId, workspaceId, "Loading a doc's link previews", (session) =>
          server.listDocLinkPreviews(session.token, workspaceId, docId),
        ),
        (answer) =>
          answer.status === "done"
            ? done(answer.value.previews)
            : answer.message === docNotices.failed
              ? refused(docMediaNotices.previewsNotLoaded)
              : answer,
      ),

    resolveLinkPreview: (accountId, workspaceId, docId, url) =>
      ask<DocLinkPreviewResolved | null, DocMediaCallFailure>(
        accountId,
        workspaceId,
        "Resolving a doc link preview",
        (session) => server.resolveDocLinkPreview(session.token, workspaceId, docId, url),
        // Previews off, or no read of the page let through: the link stays a link.
        (failure) => (failure instanceof DocLinkPreviewNotFound ? done(null) : undefined),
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
    pickImages(multiple: boolean): Effect.Effect<DocsAnswer<ReadonlyArray<PickedDocImage>>>;
    /** Saves one image of the doc where the person chooses, marked as downloaded. */
    saveImage(
      accountId: string,
      workspaceId: string,
      docId: string,
      imageId: string,
      suggestedName: string | undefined,
    ): Effect.Effect<DocsAnswer<DocImageSaved>>;
    /** Puts one image of the doc on the system clipboard. */
    copyImage(
      accountId: string,
      workspaceId: string,
      docId: string,
      imageId: string,
    ): Effect.Effect<DocsAnswer<null>>;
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
