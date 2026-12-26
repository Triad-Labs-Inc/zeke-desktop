import type { PlacedItem } from "@zeke/shared";
import { insertDocImages, type OwnDocImage } from "@zeke/doc-format/docSeed";
import { docMaxEncodedBytes } from "@zeke/shared/docSyncProtocol";
import { Context, Effect, Layer, Semaphore } from "effect";
import { randomUUID } from "node:crypto";
import path from "node:path";
import {
  type AddedFile,
  addedFilesAtOnce,
  type AddedFilesView,
  type AddFilesTo,
} from "../../addedFilesIpc.ts";
import { Accounts } from "../accounts/Accounts.ts";
import { DocMedia } from "../docs/DocMedia.ts";
import { Docs } from "../docs/Docs.ts";
import { DocSync } from "../docs/DocSync.ts";
import { WorkbookCalc } from "../docs/WorkbookCalc.ts";
import { type FileRefusal, fileRefusals } from "./addedFileWords.ts";
import { type ConvertedFile, convertAddedFile } from "./convertAddedFile.ts";
import {
  addedFileFormatOf,
  readAddedFile,
  refusalBeforeReading,
  shownFileName,
  titleOfFileName,
} from "./readAddedFile.ts";

/**
 * Files of the person's computer on their way into Spaces. Each is read and
 * turned into a document here (`readAddedFile.ts`, `convertAddedFile.ts`),
 * then made on the server from its seed; the file is never sent, changed or
 * kept.
 *
 * - One at a time, in the order they were dropped: a file's bytes are let go
 *   before the next one's are read, and each document is put right after
 *   the one before it, so they end in that order.
 * - A file keeps the workspace and place it was dropped on, whatever is on
 *   screen once it is ready.
 * - A doc is made with its text first; its pictures are then uploaded as its
 *   own, and put in over the doc's own sync (`DocSync.sendState`), so one
 *   that fails costs a picture, never the doc.
 * - What becomes of each is kept in memory until the person is done with
 *   it: it outlives a page and a reload of the window, not a restart.
 *
 * Never log a name, a path, a title or bytes.
 */

export class AddedFilesListener extends Context.Service<
  AddedFilesListener,
  { readonly changed: (view: AddedFilesView) => Effect.Effect<void> }
>()("@zeke/desktop/AddedFilesListener") {}

/** The system's file chooser. */
export class AddedFilesShell extends Context.Service<
  AddedFilesShell,
  {
    /** The paths of the files chosen, several at once; none when cancelled. */
    readonly chooseFiles: Effect.Effect<ReadonlyArray<string>>;
  }
>()("@zeke/desktop/AddedFilesShell") {}

/** A dropped file as the preload hands it over: `path` is empty for one with no file behind it. */
export interface HandedFile {
  readonly path: string;
  readonly name: string;
}

interface KeptFile {
  readonly file: AddedFile;
  readonly path: string;
  /** Those dropped together. */
  readonly batch: string;
}

/** After this many pictures in a row could not be uploaded, the others are not tried. */
const uploadsFailedInARow = 3;

const notAdded = ({ why, isUnsupported, canTryAgain }: FileRefusal) =>
  ({ status: "not-added", why, isUnsupported, canTryAgain }) as const;

const makeAddedFiles = Effect.gen(function* () {
  const accounts = yield* Accounts;
  const docs = yield* Docs;
  const docMedia = yield* DocMedia;
  const docSync = yield* DocSync;
  const calc = yield* WorkbookCalc;
  const listener = yield* AddedFilesListener;
  const shell = yield* AddedFilesShell;
  const scope = yield* Effect.scope;
  const oneAtATime = yield* Semaphore.make(1);
  let kept: ReadonlyArray<KeptFile> = [];

  const viewNow = (): AddedFilesView => ({
    _tag: "AddedFilesView",
    files: kept.map(({ file }) => file),
  });
  const keep = (next: ReadonlyArray<KeptFile>) =>
    Effect.suspend(() => {
      kept = next;
      return listener.changed(viewNow());
    });
  const change = (id: string, changes: Partial<AddedFile>) =>
    Effect.suspend(() =>
      keep(
        kept.map((each) =>
          each.file.id === id ? { ...each, file: { ...each.file, ...changes } } : each,
        ),
      ),
    );

  /** The others of a batch go after the document just made. */
  const goAfter = (batch: string, after: PlacedItem) =>
    Effect.suspend(() =>
      keep(
        kept.map((each) =>
          each.batch === batch && each.file.docId === null
            ? { ...each, file: { ...each.file, after } }
            : each,
        ),
      ),
    );

  /** Gives the new doc its pictures; how many of those it shows it did not get. */
  const addPictures = (
    { accountId, workspaceId }: AddedFile,
    docId: string,
    update: Uint8Array,
    { doc, pictures }: NonNullable<ConvertedFile["pictured"]>,
  ): Effect.Effect<number> =>
    Effect.gen(function* () {
      const own = new Map<string, OwnDocImage>();
      let failed = 0;
      for (const [id, bytes] of pictures) {
        if (failed === uploadsFailedInARow) break;
        const uploaded = yield* docMedia.uploadImage(accountId, workspaceId, docId, bytes);
        if (uploaded.status === "done") {
          const { id: imageId, width, height } = uploaded.value.image;
          own.set(id, { imageId, width, height });
          failed = 0;
        } else {
          failed += 1;
        }
      }
      let shown = 0;
      let missing = 0;
      doc.descendants((node) => {
        if (node.type.name !== "docImage") return;
        shown += 1;
        if (!own.has(String(node.attrs["imageId"]))) missing += 1;
      });
      if (own.size === 0) return missing;
      const whole = insertDocImages(update, doc, (imageId) => own.get(imageId));
      const isIn =
        whole.byteLength <= docMaxEncodedBytes &&
        (yield* docSync.sendState(accountId, workspaceId, docId, whole));
      return isIn ? missing : shown;
    });

  /** Makes the file's document; why it could not, or `null` once it is in. */
  const addOne = ({ file, path: filePath, batch }: KeptFile): Effect.Effect<FileRefusal | null> =>
    Effect.gen(function* () {
      const { id, accountId, workspaceId, place, fileName } = file;
      const format = addedFileFormatOf(filePath);
      if (format === undefined) {
        // Tried again: it was not there the first time.
        const refusal = yield* Effect.promise(() => refusalBeforeReading(filePath));
        return refusal ?? fileRefusals.unsupported(fileName);
      }
      const read = yield* Effect.promise(() => readAddedFile(filePath, format));
      if ("refusal" in read) return read.refusal;
      const conversion = yield* convertAddedFile(calc, fileName, format, read.bytes);
      if ("refusal" in conversion) return conversion.refusal;
      const { converted } = conversion;
      const title = converted.title ?? file.title;
      yield* change(id, { title });
      const made = yield* docs.createDocFromState(accountId, workspaceId, place, {
        title,
        kind: converted.kind,
        update: converted.update,
        after: file.after,
      });
      if (made.status === "error") return fileRefusals.notSaved(fileName, made.message);
      const docId = made.value.id;
      yield* change(id, { docId });
      yield* goAfter(batch, { kind: "doc", id: docId });
      const missing =
        converted.pictured === null
          ? 0
          : yield* addPictures(file, docId, converted.update, converted.pictured);
      yield* change(id, { status: "added", leftOut: converted.leftOut(missing) });
      return null;
    });

  const addNext = (id: string): Effect.Effect<void> =>
    Effect.gen(function* () {
      const next = kept.find((each) => each.file.id === id);
      if (next === undefined || next.file.status !== "adding") return;
      const refusal = yield* addOne(next).pipe(
        Effect.catchDefect(() =>
          Effect.logWarning("Adding a file to Spaces failed.").pipe(
            Effect.as(fileRefusals.notRead(next.file.fileName)),
          ),
        ),
      );
      if (refusal === null) return;
      // Made already: only what came after it went wrong.
      const isMade = kept.some((each) => each.file.id === id && each.file.docId !== null);
      yield* change(id, isMade ? { status: "added" } : notAdded(refusal));
    });

  const start = (ids: ReadonlyArray<string>) =>
    Effect.forkIn(
      Effect.forEach(ids, (id) => oneAtATime.withPermit(addNext(id)), { discard: true }),
      scope,
    ).pipe(Effect.asVoid);

  const add = (to: AddFilesTo, handed: ReadonlyArray<HandedFile>): Effect.Effect<void> =>
    Effect.gen(function* () {
      const batch = randomUUID();
      const added = yield* Effect.promise(() =>
        Promise.all(
          handed.map(async ({ path: filePath, name }, index): Promise<KeptFile> => {
            const ownName = filePath === "" ? name : path.basename(filePath);
            const fileName = shownFileName(ownName);
            const refusal =
              filePath === ""
                ? fileRefusals.noFile(fileName)
                : index >= addedFilesAtOnce
                  ? fileRefusals.tooMany(addedFilesAtOnce)
                  : await refusalBeforeReading(filePath);
            const format = addedFileFormatOf(ownName);
            return {
              batch,
              path: filePath,
              file: {
                id: randomUUID(),
                accountId: to.accountId,
                workspaceId: to.workspaceId,
                place: to.place,
                after: to.after,
                fileName,
                title: titleOfFileName(ownName),
                kind: format === "csv" || format === "excel" ? "sheets" : "doc",
                docId: null,
                leftOut: null,
                ...(refusal === null
                  ? { status: "adding", why: null, isUnsupported: false, canTryAgain: false }
                  : notAdded(refusal)),
              },
            };
          }),
        ),
      );
      if (added.length === 0) return;
      yield* keep([...kept, ...added]);
      yield* start(added.filter(({ file }) => file.status === "adding").map(({ file }) => file.id));
    });

  // Nothing of someone signed out stays: their files' names go with them.
  yield* accounts.follow(
    Effect.gen(function* () {
      const held = new Set((yield* accounts.view).accounts.map(({ id }) => id));
      const next = kept.filter(({ file }) => held.has(file.accountId));
      if (next.length < kept.length) yield* keep(next);
    }),
  );

  return AddedFiles.of({
    view: Effect.sync(viewNow),
    add,
    choose: (to) =>
      Effect.gen(function* () {
        const paths = yield* shell.chooseFiles;
        yield* add(
          to,
          paths.map((filePath) => ({ path: filePath, name: "" })),
        );
        return paths.length > 0;
      }),
    tryAgain: (ids) =>
      Effect.gen(function* () {
        const again = kept
          .filter(({ file }) => ids.includes(file.id) && file.canTryAgain)
          .map(({ file }) => file.id);
        if (again.length === 0) return;
        yield* keep(
          kept.map((each) =>
            again.includes(each.file.id)
              ? {
                  ...each,
                  file: { ...each.file, status: "adding", why: null, canTryAgain: false },
                }
              : each,
          ),
        );
        yield* start(again);
      }),
    dismiss: (ids) =>
      Effect.suspend(() => {
        const next = kept.filter(({ file }) => file.status === "adding" || !ids.includes(file.id));
        return next.length === kept.length ? Effect.void : keep(next);
      }),
  });
});

export class AddedFiles extends Context.Service<
  AddedFiles,
  {
    readonly view: Effect.Effect<AddedFilesView>;
    /** Adds the files in order; answers once each is listed, not once it is in. */
    add(to: AddFilesTo, files: ReadonlyArray<HandedFile>): Effect.Effect<void>;
    /** Asks for files and adds them; whether any was chosen. */
    choose(to: AddFilesTo): Effect.Effect<boolean>;
    /** Reads and adds again those of `ids` that may do better now. */
    tryAgain(ids: ReadonlyArray<string>): Effect.Effect<void>;
    /** Forgets those of `ids` that are done, added or not. */
    dismiss(ids: ReadonlyArray<string>): Effect.Effect<void>;
  }
>()("@zeke/desktop/AddedFiles") {
  static readonly layer = Layer.effect(AddedFiles, makeAddedFiles);
}
