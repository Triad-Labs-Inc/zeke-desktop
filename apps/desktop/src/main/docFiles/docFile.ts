import type { Node as ProseMirrorNode } from "@tiptap/pm/model";
import { decodeYDocFromUpdate, readProseMirrorDocFromYDoc } from "@zeke/doc-format";
import { renderDocMarkdown } from "@zeke/doc-format/docMarkdown";
import { Data, Effect } from "effect";
import type { DownloadFormatOf } from "../../downloadFormats.ts";
import type { HtmlPdfPrinter } from "../studio/studioSlidesPdfExport.ts";
import { writeDocx } from "./docDocx.ts";
import { printDocPdf } from "./docPdf.ts";

/**
 * A prose doc as a file a person can use elsewhere, the same for a private
 * doc in Studio (`studioDocHandler.ts`) and one in a Space (`DocExport.ts`):
 * they read its state and its pictures, this writes it. Comments are never
 * in it. Nothing here reads a file or the network.
 */

export type DocFormat = DownloadFormatOf<"doc">;

/** The bytes of a doc's pictures by `imageId`; one that could not be read is not in it. */
export type DocFileImages = ReadonlyMap<string, Uint8Array>;

/** The doc could not be read or written; `why` holds nothing of it. */
export class DocNotWritten extends Data.TaggedError("DocNotWritten")<{
  readonly why: string;
}> {}

export const docMimeTypes: Readonly<Record<DocFormat, string>> = {
  docx: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  pdf: "application/pdf",
  md: "text/markdown",
};

/** The ids of the pictures `doc` shows, each once. */
const imageIdsOf = (doc: ProseMirrorNode): ReadonlySet<string> => {
  const ids = new Set<string>();
  doc.descendants((node) => {
    const imageId: unknown = node.type.name === "docImage" ? node.attrs["imageId"] : null;
    if (typeof imageId === "string" && imageId !== "") ids.add(imageId);
  });
  return ids;
};

const leftOutWords = (count: number) =>
  count === 1
    ? "1 picture couldn’t be loaded and isn’t in the file."
    : `${count} pictures couldn’t be loaded and aren’t in the file.`;

/** The doc whose whole state is `update`, under `title`, as a file. */
export const writeDocFile = (request: {
  readonly update: Uint8Array;
  readonly title: string;
  readonly format: DocFormat;
  readonly readImages: (imageIds: ReadonlySet<string>) => Effect.Effect<DocFileImages>;
  readonly printer?: HtmlPdfPrinter | undefined;
}): Effect.Effect<
  { readonly bytes: Uint8Array; readonly warnings: ReadonlyArray<string> },
  DocNotWritten
> =>
  Effect.gen(function* () {
    const { update, format, readImages, printer } = request;
    const title = request.title.replace(/\s+/g, " ").trim();
    const doc = yield* Effect.try({
      try: () => {
        const ydoc = decodeYDocFromUpdate(update);
        try {
          return readProseMirrorDocFromYDoc(ydoc);
        } finally {
          ydoc.destroy();
        }
      },
      catch: () => new DocNotWritten({ why: "the doc could not be read" }),
    });
    if (format === "md") {
      return {
        bytes: new TextEncoder().encode(renderDocMarkdown(doc, title)),
        warnings: [],
      };
    }
    const wanted = imageIdsOf(doc);
    const images = wanted.size === 0 ? new Map() : yield* readImages(wanted);
    const leftOut = [...wanted].filter((imageId) => !images.has(imageId)).length;
    const bytes = yield* Effect.tryPromise({
      try: async () =>
        format === "docx"
          ? writeDocx(doc, title, images)
          : await printDocPdf(doc, title, images, printer),
      catch: () => new DocNotWritten({ why: `the ${format} could not be made` }),
    });
    return { bytes, warnings: leftOut === 0 ? [] : [leftOutWords(leftOut)] };
  });
