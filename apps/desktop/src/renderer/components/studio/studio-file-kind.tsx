import type { StudioLibraryFile } from "@zeke/shared";
import { studioFileKindForPath } from "@zeke/shared/studioFileUrls";
import {
  FileCode2Icon,
  FileIcon,
  FileImageIcon,
  FileSpreadsheetIcon,
  FileTextIcon,
  PresentationIcon,
} from "lucide-react";
import { cn } from "../../lib/utils.ts";
import { KindIcon as DocKindIcon } from "../doc-kind-mark.tsx";

/** What a library file is, in the words and icons the file lists use. */
export type StudioFileDisplayKind =
  "slides" | "sheets" | "doc" | "whiteboard" | "pdf" | "image" | "code" | "file";

const wordDocExtensions = [".docx", ".doc", ".rtf", ".odt"];

export const studioFileDisplayKind = (
  file: Pick<StudioLibraryFile, "relativePath" | "displayName">,
): StudioFileDisplayKind => {
  const pathLike = file.relativePath || file.displayName;
  switch (studioFileKindForPath(pathLike)) {
    case "presentation":
      return "slides";
    case "whiteboard":
      return "whiteboard";
    case "spreadsheet":
    case "csv":
      return "sheets";
    case "markdown":
    case "text":
      return "doc";
    case "pdf":
      return "pdf";
    case "image":
      return "image";
    case "code":
      return "code";
    default: {
      const lower = pathLike.toLowerCase();
      return wordDocExtensions.some((ext) => lower.endsWith(ext)) ? "doc" : "file";
    }
  }
};

export const studioFileKindLabel: Readonly<Record<StudioFileDisplayKind, string>> = {
  slides: "Slides",
  sheets: "Sheets",
  doc: "Doc",
  whiteboard: "Whiteboard",
  pdf: "PDF",
  image: "Image",
  code: "Code",
  file: "File",
};

const tileTint: Readonly<Record<StudioFileDisplayKind, string>> = {
  slides: "bg-kind-slides-tile text-kind-slides",
  sheets: "bg-kind-sheets-tile text-kind-sheets",
  doc: "border border-doc-tile-edge bg-doc-tile text-doc-tile-icon",
  whiteboard: "bg-kind-whiteboard-tile",
  pdf: "bg-card-fill text-foreground/80",
  image: "bg-card-fill text-foreground/80",
  code: "bg-card-fill text-foreground/80",
  file: "bg-card-fill text-muted-foreground",
};

const KindIcon = ({ kind, className }: { kind: StudioFileDisplayKind; className: string }) => {
  switch (kind) {
    case "slides":
      return <PresentationIcon aria-hidden="true" className={className} />;
    case "whiteboard":
      return <DocKindIcon kind="whiteboard" strokeWidth={2} className={className} />;
    case "sheets":
      return <FileSpreadsheetIcon aria-hidden="true" className={className} />;
    case "doc":
    case "pdf":
      return <FileTextIcon aria-hidden="true" className={className} />;
    case "image":
      return <FileImageIcon aria-hidden="true" className={className} />;
    case "code":
      return <FileCode2Icon aria-hidden="true" className={className} />;
    default:
      return <FileIcon aria-hidden="true" className={className} />;
  }
};

/** A file's kind as a small tinted tile. Decorative: the kind's word sits beside it. */
export function StudioFileKindTile({
  kind,
  size = "md",
}: {
  readonly kind: StudioFileDisplayKind;
  /** `lg` is a card's in the conversation; `md` and `sm` are a list's. */
  readonly size?: "sm" | "md" | "lg";
}) {
  return (
    <span
      aria-hidden="true"
      data-file-kind={kind}
      className={cn(
        "flex shrink-0 items-center justify-center",
        size === "sm"
          ? "size-6 rounded-md"
          : size === "md"
            ? "size-8 rounded-lg"
            : "size-10 rounded-lg",
        tileTint[kind],
      )}
    >
      <KindIcon
        kind={kind}
        className={size === "sm" ? "size-3.5" : size === "md" ? "size-4" : "size-5"}
      />
    </span>
  );
}
