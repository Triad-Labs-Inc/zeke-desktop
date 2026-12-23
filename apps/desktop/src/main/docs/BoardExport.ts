import { escapeSvgText, sanitizeDocumentFileStem } from "@zeke/shared";
import { randomUUID } from "node:crypto";
import { Context, Data, Effect, Layer } from "effect";
import {
  boardNotExported,
  boardPictureMaxBytes,
  type BoardPictureSave,
  type BoardPictureSaved,
} from "../../whiteboardIpc.ts";
import {
  createElectronSlidesPdfPrinter,
  type HtmlPdfPrinter,
  isValidPdfBytes,
  studioSlidesPrintProtocolScheme,
} from "../studio/studioSlidesPdfExport.ts";
import type { WorkbookSaveCopy } from "./WorkbookExport.ts";

/**
 * A whiteboard's export. The window draws the board, since only it has the
 * canvas and what the cards show this person; here the picture is checked,
 * put on a PDF page when one was asked for, and saved where the person
 * picks. The log names only what went wrong, never what the board holds.
 */

/** The window sent something that is not a picture of a board, or the page could not be made. */
class BoardNotExported extends Data.TaggedError("BoardNotExported")<{ readonly why: string }> {}

const pngSignature = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];

const isPng = (bytes: Uint8Array) =>
  bytes.byteLength > pngSignature.length &&
  bytes.byteLength <= boardPictureMaxBytes &&
  pngSignature.every((byte, index) => bytes[index] === byte);

const exportTitleMaxLength = 1000;

const pdfOf = (printer: HtmlPdfPrinter, { title, png, page }: BoardPictureSave) =>
  Effect.gen(function* () {
    const renderToken = randomUUID();
    const picture = `${studioSlidesPrintProtocolScheme}://render/${renderToken}/assets/0`;
    const [width, height] = [`${page.width}in`, `${page.height}in`];
    const html = [
      `<!doctype html><html><head><meta charset="utf-8"><title>${escapeSvgText(title)}</title>`,
      `<style>@page{size:${width} ${height};margin:0}html,body{margin:0;height:${height};overflow:hidden}`,
      `img{display:block;width:${width};height:${height}}</style></head>`,
      `<body><img alt="" src="${picture}"></body></html>`,
    ].join("");
    const pdf = yield* Effect.tryPromise({
      try: () =>
        printer({
          html,
          renderToken,
          assetsByUrl: new Map([[picture, { bytes: png, mimeType: "image/png" }]]),
        }),
      catch: () => new BoardNotExported({ why: "the page could not be printed" }),
    });
    return isValidPdfBytes(pdf) ? pdf : yield* new BoardNotExported({ why: "not a PDF" });
  });

const makeBoardExport = (
  saveCopy: WorkbookSaveCopy,
  printer: HtmlPdfPrinter,
): BoardExport["Service"] => ({
  save: (request) =>
    Effect.gen(function* () {
      if (!isPng(request.png)) return yield* new BoardNotExported({ why: "not a picture" });
      const title = request.title.slice(0, exportTitleMaxLength);
      const bytes =
        request.format === "png" ? request.png : yield* pdfOf(printer, { ...request, title });
      const fileName = `${sanitizeDocumentFileStem(title)}.${request.format}`;
      const isSaved = yield* saveCopy(fileName, bytes).pipe(
        Effect.mapError(() => new BoardNotExported({ why: "the save failed" })),
      );
      return isSaved
        ? ({ status: "saved", fileName } as const)
        : ({ status: "cancelled" } as const);
    }).pipe(
      Effect.catch(({ why }) =>
        Effect.logWarning(`A whiteboard was not exported: ${why}`).pipe(
          Effect.as({ status: "error", message: boardNotExported } as const),
        ),
      ),
    ),
});

export class BoardExport extends Context.Service<
  BoardExport,
  {
    /** Saves the board the window drew, as it is or on one PDF page. */
    save(request: BoardPictureSave): Effect.Effect<BoardPictureSaved>;
  }
>()("@zeke/desktop/BoardExport") {
  static readonly layer = (
    saveCopy: WorkbookSaveCopy,
    printer: HtmlPdfPrinter = createElectronSlidesPdfPrinter(),
  ) => Layer.sync(BoardExport, () => BoardExport.of(makeBoardExport(saveCopy, printer)));
}
