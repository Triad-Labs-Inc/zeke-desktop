import type { StudioLibraryFile } from "@zeke/shared";
import { formatFileSize } from "@zeke/shared/fileSizes";
import { isNativeStudioDocumentPath, studioDisplayTitle } from "@zeke/shared/studioDisplayNames";
import { ArrowRightIcon, FilesIcon } from "lucide-react";
import { memo } from "react";
import { studioUpdatedLabel } from "./studio-file-card.tsx";
import {
  StudioFileKindTile,
  studioFileDisplayKind,
  studioFileKindLabel,
} from "./studio-file-kind.tsx";

/** Up to 3 deliverables show as individual cards; 4+ collapse into one summary card (board 03). */
export const studioInlineArtifactLimit = 3;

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
        className="group/artifact flex w-full max-w-md items-center gap-3 rounded-xl border border-border bg-card px-3 py-2.5 text-left transition-colors hover:bg-accent/40 focus-visible:outline-2 focus-visible:outline-ring"
      >
        <span
          aria-hidden="true"
          className="flex size-8 shrink-0 items-center justify-center rounded-lg bg-muted text-muted-foreground"
        >
          <FilesIcon className="size-4" />
        </span>
        <span className="flex min-w-0 flex-1 flex-col">
          <span className="truncate text-[13.5px]/5 font-medium text-foreground">
            {live.length} files created
          </span>
          <span className="truncate text-[12px]/4 text-muted-foreground">
            {summaryPreviewNames(live)}
          </span>
        </span>
        <span
          aria-hidden="true"
          className="flex shrink-0 items-center gap-1 text-[12px]/4 font-medium text-muted-foreground group-hover/artifact:text-foreground"
        >
          View in panel
          <ArrowRightIcon className="size-3.5" />
        </span>
      </button>
    );
  }
  return (
    <ul aria-label="Files from this turn" className="flex flex-col gap-1.5">
      {live.map((file) => {
        const kind = studioFileDisplayKind(file);
        const title = studioDisplayTitle(file);
        const updated = studioUpdatedLabel(file.updatedAt);
        return (
          <li key={file.fileId}>
            <button
              type="button"
              data-studio-artifact-card=""
              aria-label={`Open ${title}`}
              onClick={() => onOpen(file.fileId)}
              className="group/artifact flex w-full max-w-md items-center gap-3 rounded-xl border border-border bg-card px-3 py-2.5 text-left transition-colors hover:bg-accent/40 focus-visible:outline-2 focus-visible:outline-ring"
            >
              <StudioFileKindTile kind={kind} />
              <span className="flex min-w-0 flex-1 flex-col">
                <span className="truncate text-[13.5px]/5 font-medium text-foreground">
                  {title}
                </span>
                <span className="truncate text-[12px]/4 text-muted-foreground">
                  {studioFileKindLabel[kind]}
                  {updated.length > 0 ? ` · ${updated}` : ""}
                  {isNativeStudioDocumentPath(file.relativePath)
                    ? ""
                    : ` · ${formatFileSize(file.sizeBytes)}`}
                </span>
              </span>
              <span
                aria-hidden="true"
                className="flex shrink-0 items-center gap-1 text-[12px]/4 font-medium text-muted-foreground group-hover/artifact:text-foreground"
              >
                Open
                <ArrowRightIcon className="size-3.5" />
              </span>
            </button>
          </li>
        );
      })}
    </ul>
  );
});
