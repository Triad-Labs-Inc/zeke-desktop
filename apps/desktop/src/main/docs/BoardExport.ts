import { Context, Data, Effect, Layer } from "effect";
import {
  boardNotExported,
  boardPictureMaxBytes,
  type BoardPictureSave,
  type BoardPictureSaved,
} from "../../whiteboardIpc.ts";
import { downloadNameOf } from "../docFiles/downloadName.ts";
import { printPicturePdf } from "../docFiles/picturePdf.ts";
import {
  createElectronSlidesPdfPrinter,
  type HtmlPdfPrinter,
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

const makeBoardExport = (
  saveCopy: WorkbookSaveCopy,
  printer: HtmlPdfPrinter,
): BoardExport["Service"] => ({
  save: (request) =>
    Effect.gen(function* () {
      if (!isPng(request.png)) return yield* new BoardNotExported({ why: "not a picture" });
      const title = request.title.slice(0, exportTitleMaxLength);
      const bytes =
        request.format === "png"
          ? request.png
          : yield* Effect.tryPromise({
              try: () => printPicturePdf(printer, { ...request, title }),
              catch: () => new BoardNotExported({ why: "the page could not be printed" }),
            });
      const fileName = downloadNameOf(title, request.format);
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
