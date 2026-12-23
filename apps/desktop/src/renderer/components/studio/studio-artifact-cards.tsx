import type { StudioLibraryFile } from "@zeke/shared";
import { formatFileSize } from "@zeke/shared/fileSizes";
import { isNativeStudioDocumentPath, studioDisplayTitle } from "@zeke/shared/studioDisplayNames";
import { ArrowRightIcon } from "lucide-react";
import { memo } from "react";
import { studioUpdatedLabel } from "./studio-file-card.tsx";
import { StudioFileListToggle, useCollapsedFiles } from "./studio-file-list-toggle.tsx";
import {
  StudioFileKindTile,
  studioFileDisplayKind,
  studioFileKindLabel,
} from "./studio-file-kind.tsx";

/**
 * The files a run made or changed, as cards at the end of its turn (boards
 * 03A, 07): kind, title, kind word with when it was updated (and size, for
 * a file that is not a Studio document), and Open, which opens the file
 * beside the chat. No revision numbers. Plain 1px cards, no coloured stripe.
 */
export const StudioRunArtifacts = memo(function StudioRunArtifacts({
  files,
  onOpen,
  onExpand,
}: {
  readonly files: ReadonlyArray<StudioLibraryFile> | undefined;
  readonly onOpen: (fileId: string) => void;
  readonly onExpand: () => void;
}) {
  const live = files?.filter((file) => file.deletedAt === null) ?? [];
  const { shown, hiddenCount, expanded, toggle } = useCollapsedFiles(live, onExpand);
  if (live.length === 0) {
    return null;
  }
  return (
    <div className="flex flex-col gap-1.5">
      <ul aria-label="Files from this turn" className="flex flex-col gap-1.5">
        {shown.map((file) => {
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
      <StudioFileListToggle hiddenCount={hiddenCount} expanded={expanded} onToggle={toggle} />
    </div>
  );
});
