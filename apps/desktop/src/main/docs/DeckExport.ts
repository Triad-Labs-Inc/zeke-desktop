import { docImageContentTypeOf } from "@zeke/shared/docImageRules";
import { studioMaxDocumentAssets } from "@zeke/shared/studioDocumentContracts";
import {
  collectReferencedSlideAssetIds,
  type StudioSlideResolvedAsset,
  type StudioSlidesDeck,
  validateStudioSlidesDeck,
} from "@zeke/shared/studioSlides";
import { studioSlidesDrawnCharts } from "@zeke/shared/studioSlidesCharts";
import { uuidPattern } from "@zeke/shared/uuids";
import { createHash, randomUUID } from "node:crypto";
import path from "node:path";
import { Context, Data, Effect, Layer, Option, Schema } from "effect";
import { downloadNameOf } from "../docFiles/downloadName.ts";
import { type DeckExportAnswer, deckNotExported, type DeckPlace } from "../../deckIpc.ts";
import { picturesLeftOut, readDownloadPictures } from "../docFiles/downloadPictures.ts";
import { DocMediaPictures } from "../docMediaPictures/DocMediaPictures.ts";
import { writeDownload } from "../messageFiles/downloadFiles.ts";
import {
  exportSlidesToPdfEffect,
  type StudioSlidesPdfPrinter,
} from "../studio/studioSlidesPdfExport.ts";
import { exportSlidesToPptxEffect } from "../studio/studioSlidesPptxExport.ts";

/**
 * "Export" of a Space deck from the Slides editor's ⋯, and its pictures
 * for presenter view: the deck as the window's copy reads it is checked
 * whole (`validateStudioSlidesDeck`), its pictures (the doc's images) are
 * read here with the account's token (`DocMediaPictures`, which the
 * server checks the person may open on every read), and it is written by
 * Studio's own writers (`exportSlidesToPptxEffect`,
 * `exportSlidesToPdfEffect`) into Downloads, as Studio's export does
 * (`studioExportDownloads.ts`): never over a file already there. The
 * window never learns where; it gets an export id, which Show in Finder
 * names. A picture that cannot be read (offline, gone) or is past the most
 * one file holds is left out of the copy, which the answer says. Every failure answers one calm sentence; the log names only its
 * kind, never what the deck holds.
 */

/** Where exports go and how one is shown: Electron's in the app (`deckExportShell.ts`). */
export interface DeckExportShell {
  /** The Downloads folder, or `undefined` when there is none. */
  readonly downloadsFolder: Effect.Effect<string | undefined>;
  readonly revealPath: (filePath: string) => Effect.Effect<void>;
  /** Prints the PDF; Electron's own window when left out. */
  readonly pdfPrinter?: StudioSlidesPdfPrinter;
}

/** The window asked for something that is not a deck to export. */
class DeckExportInvalid extends Data.TaggedError("DeckExportInvalid")<{}> {}

/** A writer refused the deck (past a limit) or could not write it; `code` names which, for the log. */
class DeckNotWritten extends Data.TaggedError("DeckNotWritten")<{
  readonly code: string;
}> {}

/** The file could not be placed in Downloads. */
class DeckNotSaved extends Data.TaggedError("DeckNotSaved")<{}> {}

/** The longest title the file name is taken from, past which it is cut. */
const exportTitleMaxLength = 1000;

/** How many recent exports Show in Finder can still find, as Studio's. */
const rememberedExports = 20;

const Id = Schema.String.check(Schema.isPattern(uuidPattern));
const Place = {
  accountId: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(200)),
  workspaceId: Id,
  docId: Id,
};

const ExportRequest = Schema.Struct({
  ...Place,
  // Checked below by the deck's own validator, which also migrates it.
  deck: Schema.Unknown,
  title: Schema.String,
  format: Schema.Literals(["pdf", "pptx"]),
});
const decodeExportRequest = Schema.decodeUnknownEffect(ExportRequest);

const PicturesRequest = Schema.Struct({
  ...Place,
  imageIds: Schema.Array(Id).check(Schema.isMaxLength(studioMaxDocumentAssets)),
});
const decodePicturesRequest = Schema.decodeUnknownOption(PicturesRequest);

const decodeExportId = Schema.decodeUnknownOption(Id);

const refused = (kind: string) =>
  Effect.logWarning(`A copy of a Space deck was not exported: ${kind}`).pipe(
    Effect.as({ status: "error", message: deckNotExported } as const),
  );

const notWritten = (error: { readonly code: string }) => new DeckNotWritten({ code: error.code });

/** `deck` written by Studio's own writers, its charts the deck's own. */
const write = (
  shell: DeckExportShell,
  request: { readonly docId: string; readonly format: "pdf" | "pptx" },
  title: string,
  deck: StudioSlidesDeck,
  resolvedAssets: Readonly<Record<string, StudioSlideResolvedAsset>>,
) => {
  const charts = studioSlidesDrawnCharts(deck, []);
  if (request.format === "pptx") {
    return exportSlidesToPptxEffect({ title, deck, charts, resolvedAssets }).pipe(
      Effect.mapError(notWritten),
    );
  }
  // Placeholders for Studio's PDF writer, which names the file version it was made
  // from: a Space deck has no file versions, so its id and its content's hash stand in.
  const sha256 = createHash("sha256").update(JSON.stringify(deck)).digest("hex");
  return exportSlidesToPdfEffect({
    title,
    file: { fileId: request.docId },
    version: { versionId: request.docId, versionNumber: 1, sha256 },
    deck,
    charts,
    resolvedAssets,
    ...(shell.pdfPrinter === undefined ? {} : { printer: shell.pdfPrinter }),
  }).pipe(Effect.mapError(notWritten));
};

export class DeckExport extends Context.Service<
  DeckExport,
  {
    /** Writes a copy of the window's deck into Downloads (`DeckExportRequest`). */
    exportCopy(request: unknown): Effect.Effect<DeckExportAnswer>;
    /** Shows a recent export in Finder; `false` when it is not one of them. */
    showExport(exportId: unknown): Effect.Effect<boolean>;
    /** The doc's images as data URLs for presenter view (`DeckPicturesRequest`). */
    readPictures(
      request: unknown,
    ): Effect.Effect<Readonly<Record<string, StudioSlideResolvedAsset>>>;
  }
>()("@zeke/desktop/DeckExport") {
  static readonly layer = (shell: DeckExportShell) =>
    Layer.effect(
      DeckExport,
      Effect.gen(function* () {
        const pictures = yield* DocMediaPictures;
        // Export id to the file's path, oldest first.
        const saved = new Map<string, string>();

        /**
         * `imageIds` of the doc at `place` as data URLs, up to `maxBytes` of
         * them; one not read is left out.
         */
        const picturesOf = (place: DeckPlace, imageIds: Iterable<string>, maxBytes?: number) =>
          readDownloadPictures(
            [...imageIds].filter((imageId) => uuidPattern.test(imageId)),
            (imageId) =>
              pictures
                .serveImage({ ...place, imageId })
                .pipe(Effect.map((answer) => (answer.status === "ok" ? answer : null))),
            maxBytes,
          ).pipe(
            Effect.map((read): Readonly<Record<string, StudioSlideResolvedAsset>> =>
              Object.fromEntries(
                [...read].map(([imageId, { kind, bytes }]) => {
                  const mimeType = docImageContentTypeOf(kind);
                  const base64 = Buffer.from(bytes).toString("base64");
                  return [imageId, { dataUrl: `data:${mimeType};base64,${base64}`, mimeType }];
                }),
              ),
            ),
          );

        /** Remembers the file at `written` for Show in Finder, under a new export id. */
        const remember = (written: string, warnings: ReadonlyArray<string>) => {
          const exportId = randomUUID();
          saved.set(exportId, written);
          for (const oldest of saved.keys()) {
            if (saved.size <= rememberedExports) break;
            saved.delete(oldest);
          }
          return {
            status: "saved",
            exportId,
            fileName: path.basename(written),
            folderName: "Downloads",
            warnings,
          } as const;
        };

        const exportCopy = (input: unknown) =>
          Effect.gen(function* () {
            const request = yield* decodeExportRequest(input).pipe(
              Effect.mapError(() => new DeckExportInvalid()),
            );
            // Inline charts only: a Space deck holds no others.
            const valid = validateStudioSlidesDeck(request.deck, { chartIds: new Set() });
            if (!valid.ok) {
              return yield* new DeckExportInvalid();
            }
            const deck = valid.value;
            const title = request.title.slice(0, exportTitleMaxLength);
            const imageIds = collectReferencedSlideAssetIds(deck);
            const resolvedAssets = yield* picturesOf(request, imageIds);
            const missing = [...imageIds].filter((id) => !Object.hasOwn(resolvedAssets, id));
            const file = yield* write(shell, request, title, deck, resolvedAssets);
            const folder = yield* shell.downloadsFolder;
            if (folder === undefined) {
              return yield* new DeckNotSaved();
            }
            const name = downloadNameOf(title, request.format);
            const written = yield* Effect.tryPromise({
              try: () =>
                writeDownload({
                  folder,
                  name,
                  size: file.bytes.byteLength,
                  body: new Blob([file.bytes]).stream(),
                  progress: () => undefined,
                  // Made here from the person's own deck: nothing to mark as downloaded.
                  beforePlacing: async () => undefined,
                }),
              catch: () => new DeckNotSaved(),
            });
            if (!written.ok) {
              return yield* new DeckNotSaved();
            }
            return remember(written.path, picturesLeftOut(missing.length));
          }).pipe(
            Effect.catchTags({
              DeckExportInvalid: () => refused("not a deck"),
              // The writers' own words name limits and internals: the person reads the calm sentence.
              DeckNotWritten: (failure) => refused(failure.code),
              DeckNotSaved: () => refused("the save failed"),
            }),
          );

        const showExport = (input: unknown) =>
          Effect.gen(function* () {
            const exportId = decodeExportId(input);
            if (Option.isNone(exportId)) return false;
            const filePath = saved.get(exportId.value);
            if (filePath === undefined) return false;
            yield* shell.revealPath(filePath);
            return true;
          });

        const readPictures = (input: unknown) => {
          const request = decodePicturesRequest(input);
          return Option.isNone(request)
            ? Effect.succeed({})
            : picturesOf(request.value, request.value.imageIds, Number.POSITIVE_INFINITY);
        };

        return DeckExport.of({ exportCopy, showExport, readPictures });
      }),
    );
}
