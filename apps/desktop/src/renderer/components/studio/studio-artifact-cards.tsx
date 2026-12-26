import type { StudioLibraryFile } from "@zeke/shared";
import { formatFileSize } from "@zeke/shared/fileSizes";
import { isNativeStudioDocumentPath, studioDisplayTitle } from "@zeke/shared/studioDisplayNames";
import { isStudioDocPath } from "@zeke/shared/studioDocs";
import { ArrowRightIcon, FilesIcon } from "lucide-react";
import { memo, type ReactNode, useRef } from "react";
import {
  canUndoStudioDocRun,
  hasUndone,
  keptByUndo,
  openStudioDocRun,
  showKeptWords,
  studioDocRunNote,
  undoStudioDocRun,
  useStudioDocRuns,
} from "../../lib/studioDocRuns.ts";
import { useStudioStore } from "../../lib/studioStore.ts";
import { cn } from "../../lib/utils.ts";
import { buttonVariants } from "../ui/button.tsx";
import { StudioCardIcon, StudioCardRow, studioCardClass } from "./studio-card.tsx";
import { studioUpdatedLabel } from "./studio-file-card.tsx";
import { useFocusAfterUndo } from "./studio-doc-agent-bar.tsx";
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
  runId,
  files,
  onOpen,
  onOpenFilesPanel,
}: {
  readonly runId: string;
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
      <div className="flex flex-col gap-2">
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
        {live.map((file) => (
          <DocChangesNote key={file.fileId} runId={runId} file={file} onOpen={onOpen} isNamed />
        ))}
      </div>
    );
  }
  return (
    <ul aria-label="Files from this turn" className="flex flex-col gap-2">
      {live.map((file) => (
        <ArtifactCard key={file.fileId} runId={runId} file={file} onOpen={onOpen} />
      ))}
    </ul>
  );
});

/** What this run did to `file`, when it is a private doc the run changed. */
const useDocRunOf = (runId: string, file: StudioLibraryFile) => {
  const scope = useStudioStore((s) => s.scope) ?? undefined;
  const isDoc = isStudioDocPath(file.relativePath);
  const view = useStudioDocRuns(scope, isDoc ? file.fileId : null, file.latestVersionId);
  return { scope, view, run: view.runs.find((each) => each.runId === runId) };
};

function ArtifactCard({
  runId,
  file,
  onOpen,
}: {
  readonly runId: string;
  readonly file: StudioLibraryFile;
  readonly onOpen: (fileId: string) => void;
}) {
  const { run } = useDocRunOf(runId, file);
  const kind = studioFileDisplayKind(file);
  const title = studioDisplayTitle(file);
  const state =
    run?.isActive === true
      ? run.isWaiting
        ? "Waiting for you"
        : "Editing now"
      : run !== undefined && hasUndone(run)
        ? "Changes undone"
        : studioUpdatedLabel(file.updatedAt);
  return (
    <li className="flex flex-col gap-2">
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
              {state.length > 0 ? ` · ${state}` : ""}
              {isNativeStudioDocumentPath(file.relativePath)
                ? ""
                : ` · ${formatFileSize(file.sizeBytes)}`}
            </>
          }
          action={<CardButtonWords>{openWords[kind]}</CardButtonWords>}
        />
      </button>
      <DocChangesNote runId={runId} file={file} onOpen={onOpen} />
    </li>
  );
}

const noteButtonClass =
  "shrink-0 rounded-sm font-medium text-foreground underline-offset-2 outline-none hover:underline focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-50";

/** What the run changed in a private doc, with Undo, which stays here once the line over the doc is closed. */
function DocChangesNote({
  runId,
  file,
  onOpen,
  isNamed = false,
}: {
  readonly runId: string;
  readonly file: StudioLibraryFile;
  readonly onOpen: (fileId: string) => void;
  /** Whether to say which doc, where no card does. */
  readonly isNamed?: boolean;
}) {
  const { scope, view, run } = useDocRunOf(runId, file);
  const note = useRef<HTMLParagraphElement>(null);
  const keepFocus = useFocusAfterUndo(view.busyRunId !== null, note);
  if (scope === undefined || run === undefined || run.isActive) return null;
  const canUndo = canUndoStudioDocRun(run);
  if (!canUndo && run.undone === null) return null;
  const { fileId } = file;
  const title = studioDisplayTitle(file);
  const problem = view.problem?.runId === runId ? view.problem.message : null;
  return (
    <div className="flex items-start gap-3 text-detail text-muted-foreground">
      <p ref={note} tabIndex={-1} className="min-w-0 outline-none wrap-anywhere">
        {isNamed ? `${title}: ` : ""}
        {studioDocRunNote(run)}
        {problem === null ? null : (
          <span role="alert" className="block text-destructive">
            {problem}
          </span>
        )}
      </p>
      {canUndo ? (
        <button
          type="button"
          aria-label={`Undo the changes in ${title}`}
          disabled={view.busyRunId !== null}
          className={noteButtonClass}
          onClick={() => {
            keepFocus();
            void undoStudioDocRun(scope, fileId, runId);
          }}
        >
          Undo
        </button>
      ) : keptByUndo(run) > 0 ? (
        <button
          type="button"
          className={noteButtonClass}
          onClick={() => {
            openStudioDocRun(scope, fileId, runId);
            onOpen(fileId);
          }}
        >
          {showKeptWords(run, false)}
        </button>
      ) : null}
    </div>
  );
}
