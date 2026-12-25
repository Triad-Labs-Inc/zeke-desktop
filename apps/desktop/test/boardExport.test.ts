import { assert, describe, it } from "@effect/vitest";
import { Effect } from "effect";
import { BoardExport } from "../src/main/docs/BoardExport.ts";
import { WorkbookCopyNotSaved, type WorkbookSaveCopy } from "../src/main/docs/WorkbookExport.ts";
import type { HtmlPdfPrinter } from "../src/main/studio/studioSlidesPdfExport.ts";
import { boardNotExported } from "../src/whiteboardIpc.ts";

/** Saving a whiteboard the window drew: as a PNG, or on one PDF page. */

const png = Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3]);
const page = { width: 8, height: 4.5 };

const setUp = (answer: boolean | "fail" = true) => {
  const saved: Array<{ readonly fileName: string; readonly bytes: Uint8Array }> = [];
  const printed: Array<Parameters<HtmlPdfPrinter>[0]> = [];
  const save: WorkbookSaveCopy = (fileName, bytes) => {
    if (answer === "fail") return Effect.fail(new WorkbookCopyNotSaved());
    if (answer) saved.push({ fileName, bytes });
    return Effect.succeed(answer);
  };
  const printer: HtmlPdfPrinter = async (request) => {
    printed.push(request);
    return new TextEncoder().encode("%PDF-1.7\n");
  };
  return { saved, printed, layer: BoardExport.layer(save, printer) };
};

const saving = (request: Parameters<BoardExport["Service"]["save"]>[0]) =>
  Effect.flatMap(BoardExport, (exporting) => exporting.save(request));

describe("saving an exported whiteboard", () => {
  it.effect("saves the picture itself, named after the board", () => {
    const { saved, printed, layer } = setUp();
    return Effect.gen(function* () {
      const answer = yield* saving({ title: "Q1 / plan", format: "png", png, page });
      assert.deepStrictEqual(answer, { status: "saved", fileName: saved[0]!.fileName });
      assert.match(saved[0]!.fileName, /^Q1.*plan\.png$/);
      assert.deepStrictEqual(saved[0]!.bytes, png);
      assert.isEmpty(printed);
    }).pipe(Effect.provide(layer));
  });

  it.effect("suggests a name any disk takes, however long the title", () => {
    const { saved, layer } = setUp();
    return Effect.gen(function* () {
      yield* saving({ title: "計".repeat(100), format: "png", png, page });
      assert.isAtMost(Buffer.byteLength(saved[0]!.fileName), 200);
    }).pipe(Effect.provide(layer));
  });

  it.effect("puts it on one PDF page of the board's shape, the title only as text", () => {
    const { saved, printed, layer } = setUp();
    return Effect.gen(function* () {
      const title = `</title><img src="https://evil.example/x">`;
      const answer = yield* saving({ title, format: "pdf", png, page });
      assert.strictEqual(answer.status, "saved");
      assert.match(saved[0]!.fileName, /\.pdf$/);
      const [request] = printed;
      assert.include(request!.html, "size:8in 4.5in");
      assert.lengthOf(request!.html.match(/<img/g) ?? [], 1);
      const [address, picture] = [...request!.assetsByUrl!][0]!;
      assert.include(request!.html, address);
      assert.deepStrictEqual(picture, { bytes: png, mimeType: "image/png" });
    }).pipe(Effect.provide(layer));
  });

  it.effect("refuses what is no picture, and says so when the save fails or is cancelled", () => {
    const refused = { status: "error", message: boardNotExported } as const;
    const request = { title: "Board", format: "png", png, page } as const;
    const text = new TextEncoder().encode("<svg onload=alert(1)>");
    return Effect.gen(function* () {
      const works = setUp();
      const notPicture = saving({ ...request, png: text }).pipe(Effect.provide(works.layer));
      assert.deepStrictEqual(yield* notPicture, refused);
      assert.isEmpty(works.saved);
      assert.deepStrictEqual(
        yield* saving(request).pipe(Effect.provide(setUp("fail").layer)),
        refused,
      );
      assert.deepStrictEqual(yield* saving(request).pipe(Effect.provide(setUp(false).layer)), {
        status: "cancelled",
      });
    });
  });
});
