import type { StudioLibraryFile } from "@zeke/shared";
import { formatFileSize } from "@zeke/shared/fileSizes";
import { studioDisplayTitle } from "@zeke/shared/studioDisplayNames";
import { ArrowRightIcon } from "lucide-react";
import { memo } from "react";
import { useStudioStore } from "../../lib/studioStore.ts";
import {
  StudioFileKindTile,
  studioFileDisplayKind,
  studioFileKindLabel,
} from "./studio-file-kind.tsx";

/**
 * The files a run made or changed, as cards at the end of its turn (boards
 * 03A, 07): kind, title, kind word with version or size, and Open, which
 * opens the file beside the chat. Plain 1px cards, no coloured stripe.
 */
export const StudioRunArtifacts = memo(function StudioRunArtifacts({
  files,
  onOpen,
}: {
  readonly files: ReadonlyArray<StudioLibraryFile> | undefined;
  readonly onOpen: (fileId: string) => void;
}) {
  // Only the version lists, which change when a file's history loads or moves.
  const versionsById = useStudioStore((s) => s.fileVersionsById);
  const live = files?.filter((file) => file.deletedAt === null) ?? [];
  if (live.length === 0) {
    return null;
  }
  return (
    <ul aria-label="Files from this turn" className="flex flex-col gap-1.5">
      {live.map((file) => {
        const kind = studioFileDisplayKind(file);
        const title = studioDisplayTitle(file);
        const versionNumber = versionsById[file.fileId]?.[0]?.versionNumber;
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
                  {" · "}
                  {versionNumber !== undefined
                    ? `v${versionNumber}`
                    : formatFileSize(file.sizeBytes)}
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
