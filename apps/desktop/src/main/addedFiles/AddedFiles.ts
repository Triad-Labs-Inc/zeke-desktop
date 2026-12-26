import type { Node as ProseMirrorNode } from "@tiptap/pm/model";
import { startDocImages } from "@zeke/doc-format/docSeed";
import type { Doc, PlacedItem } from "@zeke/shared";
import { normalizeDocTitle } from "@zeke/shared/docRules";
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
import { docNotices } from "../docs/docNotices.ts";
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
 * - A document is made once: when the server's answer is lost, it is looked
 *   for in what the server has before anything is made again.
 * - A doc is made with its text first; its pictures are then uploaded as its
 *   own, and put in a few at a time over the doc's own sync
 *   (`DocSync.sendUpdate`), so one that fails costs a picture, never the
 *   doc. What is still missing is said all along, as a quit may come.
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
  /** A create whose answer never came: the server is asked about it before another. */
  readonly attempt: Attempt | null;
}

interface Attempt {
  readonly file: AddedFile;
  /** What was sent: another reading of the file has the same words, but its pictures have no place there. */
  readonly converted: ConvertedFile;
  readonly title: string;
  /** The docs there were before it. */
  readonly known: ReadonlySet<string>;
}

type Made = { readonly doc: Doc } | { readonly refusal: FileRefusal };

/** Each picture `doc` shows, by its id there, once for each place. */
const picturesShown = (doc: ProseMirrorNode): ReadonlyArray<string> => {
  const shown: Array<string> = [];
  doc.descendants((node) => {
    if (node.type.name === "docImage") shown.push(String(node.attrs["imageId"]));
  });
  return shown;
};
const idsOf = (list: ReadonlyArray<Doc>) => new Set(list.map(({ id }) => id));

const missingOf = (shown: ReadonlyArray<string>, isIn: ReadonlySet<string>) =>
  shown.filter((id) => !isIn.has(id)).length;

/** After this many pictures in a row could not be uploaded, the others are not tried. */
const uploadsFailedInARow = 3;
/** How many pictures go into the doc together. */
const picturesAtOnce = 3;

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

  /** The file's document as the server has it, though its answer was lost: the only new one like it. */
  const findMade = ({ file, title, known }: Attempt): Effect.Effect<Made | "none"> =>
    Effect.gen(function* () {
      const { accountId, workspaceId, place, kind, fileName } = file;
      const read = yield* docs.readDocs(accountId, workspaceId);
      if (read.status === "error") return { refusal: fileRefusals.notKnown(fileName) };
      const ours = new Set(kept.map((each) => each.file.docId));
      const found = read.value.filter(
        (doc) =>
          !known.has(doc.id) &&
          !ours.has(doc.id) &&
          doc.isOwner &&
          doc.kind === kind &&
          doc.title === title &&
          (doc.spaceId ?? null) === (place.kind === "space" ? place.spaceId : null),
      );
      const [doc] = found;
      if (doc === undefined) return "none";
      if (found.length > 1) return { refusal: fileRefusals.notClear(fileName) };
      const { after } = file;
      if (after !== null && doc.position !== undefined) {
        yield* docs.arrangeDoc(accountId, workspaceId, doc.id, after, {
          spaceId: place.kind === "space" ? place.spaceId : null,
          folderId: place.folderId,
        });
      }
      return { doc };
    });

  /** Makes the file's document on the server; `earlier`, what there was before a first attempt. */
  const make = (
    file: AddedFile,
    converted: ConvertedFile,
    earlier: ReadonlySet<string> | undefined,
  ): Effect.Effect<Made> =>
    Effect.gen(function* () {
      const { id, accountId, workspaceId, place, fileName, after } = file;
      const title = (normalizeDocTitle(converted.title ?? file.title) ?? file.title).trim();
      let known = earlier;
      if (known === undefined) {
        const read = yield* docs.readDocs(accountId, workspaceId);
        // Nothing was sent: it can only be tried again.
        if (read.status === "error") {
          return { refusal: fileRefusals.notSaved(fileName, read.message) };
        }
        known = idsOf(read.value);
      }
      const attempt: Attempt = { file, converted, title, known };
      const answer = yield* docs.createDocFromState(accountId, workspaceId, place, {
        title,
        kind: converted.kind,
        update: converted.update,
        after,
      });
      if (answer.status === "done") return { doc: answer.value };
      if (answer.status === "error") {
        return { refusal: fileRefusals.notSaved(fileName, answer.message) };
      }
      kept = kept.map((each) => (each.file.id === id ? { ...each, attempt } : each));
      const made = yield* findMade(attempt);
      return made === "none"
        ? { refusal: fileRefusals.notSaved(fileName, docNotices.unreachable) }
        : made;
    });

  /**
   * Gives the new doc its pictures, a few at a time, and says after each few
   * how many are still missing: the app may quit at any moment.
   */
  const addPictures = (
    { accountId, workspaceId }: AddedFile,
    docId: string,
    update: Uint8Array,
    { doc, pictures }: NonNullable<ConvertedFile["pictured"]>,
    tellMissing: (count: number) => Effect.Effect<void>,
  ): Effect.Effect<void> =>
    Effect.gen(function* () {
      const images = yield* Effect.acquireRelease(
        Effect.sync(() => startDocImages(update, doc)),
        (started) => Effect.sync(() => started.close()),
      );
      const shown = picturesShown(doc);
      const isIn = new Set<string>();
      let waiting: Array<string> = [];
      const send = Effect.gen(function* () {
        const isSent =
          images.size() <= docMaxEncodedBytes &&
          (yield* docSync.sendUpdate(accountId, workspaceId, docId, images.unsent()));
        // Else they go with the next few, or were too much for the doc.
        if (!isSent) return;
        images.markSent();
        for (const id of waiting) isIn.add(id);
        waiting = [];
        yield* tellMissing(missingOf(shown, isIn));
      });
      let failed = 0;
      for (const [id, bytes] of pictures) {
        if (failed === uploadsFailedInARow) break;
        const uploaded = yield* docMedia.uploadImage(accountId, workspaceId, docId, bytes);
        if (uploaded.status === "error") {
          failed += 1;
          continue;
        }
        failed = 0;
        const { id: imageId, width, height } = uploaded.value.image;
        images.put(id, { imageId, width, height });
        waiting.push(id);
        if (waiting.length >= picturesAtOnce) yield* send;
      }
      if (waiting.length > 0) yield* send;
    }).pipe(Effect.scoped);

  /** The file read and made into a document; why not, or `null` once it is in. */
  const addOne = (next: KeptFile): Effect.Effect<FileRefusal | null> =>
    Effect.gen(function* () {
      const { file, path: filePath, attempt } = next;
      const { fileName } = file;
      if (attempt !== null) {
        // The server may have it from before, whatever became of the file.
        const made = yield* findMade({ ...attempt, file });
        if (made !== "none") {
          return "refusal" in made
            ? made.refusal
            : yield* finish(next, made.doc, attempt.converted);
        }
      }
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
      yield* change(file.id, { title: converted.title ?? file.title });
      const made = yield* make(file, converted, attempt?.known);
      return "refusal" in made ? made.refusal : yield* finish(next, made.doc, converted);
    });

  /** The document is there: its pictures, and what is said of it. */
  const finish = (
    { file, batch }: KeptFile,
    { id: docId }: Doc,
    converted: ConvertedFile,
  ): Effect.Effect<null> =>
    Effect.gen(function* () {
      const { id } = file;
      const { pictured } = converted;
      // Said from the start: a quit now leaves the doc without them.
      const missing = pictured === null ? 0 : missingOf(picturesShown(pictured.doc), new Set());
      yield* change(id, { docId, leftOut: converted.leftOut(missing) });
      yield* goAfter(batch, { kind: "doc", id: docId });
      if (pictured !== null) {
        yield* addPictures(file, docId, converted.update, pictured, (count) =>
          change(id, { leftOut: converted.leftOut(count) }),
        );
      }
      yield* change(id, { status: "added" });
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
              attempt: null,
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
