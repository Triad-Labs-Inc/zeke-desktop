import type { StudioLibraryFile } from "@zeke/shared";
import { formatFileSize } from "@zeke/shared/fileSizes";
import { isNativeStudioDocumentPath, studioDisplayTitle } from "@zeke/shared/studioDisplayNames";
import { ArrowRightIcon, FilesIcon } from "lucide-react";
import { memo, type ReactNode } from "react";
import { cn } from "../../lib/utils.ts";
import { buttonVariants } from "../ui/button.tsx";
import { StudioCardIcon, StudioCardRow, studioCardClass } from "./studio-card.tsx";
import { studioUpdatedLabel } from "./studio-file-card.tsx";
import {
  type StudioFileDisplayKind,
  StudioFileKindTile,
  studioFileDisplayKind,
  studioFileKindLabel,
} from "./studio-file-kind.tsx";

/** Up to 3 deliverables show as individual cards; 4+ collapse into one summary card (board 03). */
export const studioInlineArtifactLimit = 3;

const openWords: Readonly<Record<StudioFileDisplayKind, string>> = {
  slides: "Open slides",
  sheets: "Open sheet",
  doc: "Open doc",
  whiteboard: "Open board",
  pdf: "Open PDF",
  image: "Open image",
  code: "Open",
  file: "Open",
};

// The whole card is the button; the words at its end only look like one.
const cardButtonClass = cn(
  studioCardClass,
  "group/artifact flex w-full px-4 py-3 text-left transition-colors hover:border-border-strong",
  "focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring",
);

function CardButtonWords({ children }: { readonly children: ReactNode }) {
  return (
    <span
      aria-hidden="true"
      className={cn(
        buttonVariants({ variant: "outline" }),
        "group-hover/artifact:bg-quiet-button-hover",
      )}
    >
      {children}
      <ArrowRightIcon />
    </span>
  );
}

const summaryPreviewNames = (files: ReadonlyArray<StudioLibraryFile>): string => {
  const firstTwo = files.slice(0, 2).map((file) => studioDisplayTitle(file));
  const remaining = files.length - firstTwo.length;
  return remaining > 0 ? `${firstTwo.join(", ")} and ${remaining} more` : firstTwo.join(", ");
};

/**
 * The files a run made or changed, as cards at the end of its turn (boards
 * 02, 03): up to 3 deliverables inline; 4+ collapse into one quiet summary
 * card that opens the right-side Thread files drawer instead of expanding
 * vertically in the chat stream.
 */
export const StudioRunArtifacts = memo(function StudioRunArtifacts({
  files,
  onOpen,
  onOpenFilesPanel,
}: {
  readonly files: ReadonlyArray<StudioLibraryFile> | undefined;
  readonly onOpen: (fileId: string) => void;
  readonly onOpenFilesPanel: () => void;
}) {
  const live = files?.filter((file) => file.deletedAt === null) ?? [];
  if (live.length === 0) {
    return null;
  }
  if (live.length > studioInlineArtifactLimit) {
    return (
      <button
        type="button"
        data-studio-artifact-summary=""
        aria-label={`${live.length} files created — View in panel`}
        onClick={onOpenFilesPanel}
        className={cardButtonClass}
      >
        <StudioCardRow
          mark={
            <StudioCardIcon>
              <FilesIcon />
            </StudioCardIcon>
          }
          title={`${live.length} files created`}
          detail={summaryPreviewNames(live)}
          action={<CardButtonWords>View in panel</CardButtonWords>}
        />
      </button>
    );
  }
  return (
    <ul aria-label="Files from this turn" className="flex flex-col gap-2">
      {live.map((file) => {
        const kind = studioFileDisplayKind(file);
        const title = studioDisplayTitle(file);
        const updated = studioUpdatedLabel(file.updatedAt);
        return (
          <li key={file.fileId}>
            <button
              type="button"
              data-studio-artifact-card=""
              aria-label={`${openWords[kind]}, ${title}`}
              onClick={() => onOpen(file.fileId)}
              className={cardButtonClass}
            >
              <StudioCardRow
                mark={<StudioFileKindTile kind={kind} size="lg" />}
                title={title}
                detail={
                  <>
                    {studioFileKindLabel[kind]}
                    {updated.length > 0 ? ` · ${updated}` : ""}
                    {isNativeStudioDocumentPath(file.relativePath)
                      ? ""
                      : ` · ${formatFileSize(file.sizeBytes)}`}
                  </>
                }
                action={<CardButtonWords>{openWords[kind]}</CardButtonWords>}
              />
            </button>
          </li>
        );
      })}
    </ul>
  );
});
