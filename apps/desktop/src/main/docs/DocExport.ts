import { docMaxEncodedBytes } from "@zeke/shared/docSyncProtocol";
import { Context, Effect, Layer, Schema } from "effect";
import { type DocDownloadAnswer, docNotDownloaded } from "../../docFileIpc.ts";
import { downloadNameOf } from "../../downloadFormats.ts";
import { type DocFileImages, writeDocFile } from "../docFiles/docFile.ts";
import { DocMediaPictures } from "../docMediaPictures/DocMediaPictures.ts";
import type { HtmlPdfPrinter } from "../studio/studioSlidesPdfExport.ts";
import { Uuid, Workspace } from "./docsIpc.ts";
import type { WorkbookSaveCopy } from "./WorkbookExport.ts";

/**
 * Download of a Space doc, for everyone who can open it: the window's copy
 * of it written as Word, PDF or Markdown and saved where the person picks.
 * Its pictures are read with the account's token, and the server checks
 * each time that the person may open the doc. The log names only what went
 * wrong, never what the doc holds.
 */

const exportTitleMaxLength = 1000;

/** How many pictures are read from the server at once. */
const picturesAtOnce = 4;

const decodeRequest = Schema.decodeUnknownEffect(
  Schema.Struct({
    ...Workspace,
    docId: Uuid,
    title: Schema.String,
    format: Schema.Literals(["docx", "pdf", "md"]),
    // A window's copy, before the server packs it, may be larger than the most it stores.
    update: Schema.Uint8Array.check(
      Schema.makeFilter((bytes: Uint8Array) => bytes.byteLength <= 2 * docMaxEncodedBytes),
    ),
  }),
);

const refused = (why: string) =>
  Effect.logWarning(`A Space doc was not downloaded: ${why}`).pipe(
    Effect.as({ status: "error", message: docNotDownloaded } as const),
  );

export class DocExport extends Context.Service<
  DocExport,
  {
    /** Writes and saves the doc (`DocDownloadRequest`). */
    download(request: unknown): Effect.Effect<DocDownloadAnswer>;
  }
>()("@zeke/desktop/DocExport") {
  static readonly layer = (saveCopy: WorkbookSaveCopy, printer?: HtmlPdfPrinter) =>
    Layer.effect(
      DocExport,
      Effect.gen(function* () {
        const pictures = yield* DocMediaPictures;
        const download = (input: unknown) =>
          Effect.gen(function* () {
            const { title: longTitle, format, update, ...place } = yield* decodeRequest(input);
            const title = longTitle.slice(0, exportTitleMaxLength);
            const readImages = (imageIds: ReadonlySet<string>): Effect.Effect<DocFileImages> =>
              Effect.forEach(
                imageIds,
                (imageId) =>
                  Schema.is(Uuid)(imageId)
                    ? pictures
                        .serveImage({ ...place, imageId })
                        .pipe(
                          Effect.map((answer) =>
                            answer.status === "ok" ? ([[imageId, answer.bytes]] as const) : [],
                          ),
                        )
                    : Effect.succeed([]),
                { concurrency: picturesAtOnce },
              ).pipe(Effect.map((read) => new Map(read.flat())));
            const { bytes, warnings } = yield* writeDocFile({
              update,
              title,
              format,
              readImages,
              printer,
            });
            const fileName = downloadNameOf(title, format);
            const isSaved = yield* saveCopy(fileName, bytes);
            return isSaved
              ? ({ status: "saved", fileName, warnings } as const)
              : ({ status: "cancelled" } as const);
          }).pipe(
            Effect.catchTags({
              SchemaError: () => refused("not a doc to download"),
              DocNotWritten: ({ why }) => refused(why),
              WorkbookCopyNotSaved: () => refused("the save failed"),
            }),
          );
        return DocExport.of({ download });
      }),
    );
}

/** The window's call for a doc's file, without Electron (`index.ts` registers it). */
export const makeDocFileIpcHandlers = Effect.gen(function* () {
  const exporting = yield* DocExport;
  return { "docs:download-doc": (input: unknown) => exporting.download(input) } as const;
});

export type DocFileIpcHandlers = Effect.Success<typeof makeDocFileIpcHandlers>;
