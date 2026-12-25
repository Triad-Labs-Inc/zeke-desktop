import type { StudioDocumentExportFormat, StudioDocumentKind } from "@zeke/shared";

/**
 * What each kind of Zeke file downloads as, in the order and words every
 * menu shows. Zeke's own files are JSON on disk, which no one can use
 * anywhere else, so a person is only ever given one of these. Agents' export
 * tool also offers `json` and `svg`; main refuses both for a person's download.
 */

export type DownloadFormat = Exclude<StudioDocumentExportFormat, "json" | "svg">;

export interface DownloadChoice {
  readonly format: DownloadFormat;
  readonly name: string;
  /** What the file leaves out or changes, where people may not expect it. */
  readonly note?: string;
}

const pdf = { format: "pdf", name: "PDF" } as const;

export const downloadChoicesOf = {
  doc: [
    { format: "docx", name: "Word" },
    pdf,
    { format: "md", name: "Markdown", note: "Pictures become their descriptions" },
  ],
  slides: [{ format: "pptx", name: "PowerPoint" }, pdf],
  sheets: [
    { format: "xlsx", name: "Excel" },
    { format: "csv", name: "CSV", note: "One sheet, values only" },
  ],
  whiteboard: [{ format: "png", name: "Picture" }, pdf],
} as const satisfies Readonly<Record<StudioDocumentKind, ReadonlyArray<DownloadChoice>>>;

export type DownloadFormatOf<Kind extends StudioDocumentKind> =
  (typeof downloadChoicesOf)[Kind][number]["format"];

export const downloadFormats = ["docx", "pdf", "md", "pptx", "xlsx", "csv", "png"] as const;
