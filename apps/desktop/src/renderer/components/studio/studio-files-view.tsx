import type { StudioLibraryFile } from "@zeke/shared";
import { FileIcon, LoaderCircleIcon, PlusIcon, SearchIcon, XIcon } from "lucide-react";
import { type KeyboardEvent, useEffect, useMemo, useRef, useState } from "react";
import type { StudioCopiedFrom, StudioPrivateCopyZekeApi } from "../../../studioPrivateCopyIpc.ts";
import { matchesUiFileFilter } from "../../lib/studioPreviewAndSearchActions.ts";
import { useStudioStore } from "../../lib/studioStore.ts";
import type { StudioFilesUiFilter } from "../../lib/studioStoreTypes.ts";
import { cn } from "../../lib/utils.ts";
import { Notice } from "../notice.tsx";
import { Button } from "../ui/button.tsx";
import { focusStudioDocTitleOnOpen } from "./studio-doc-editor.tsx";
import { StudioFileCard } from "./studio-file-card.tsx";

const searchDebounceMs = 150;
const recentFileLimit = 20;

const filterChips: ReadonlyArray<{
  readonly value: StudioFilesUiFilter;
  readonly label: string;
}> = [
  { value: "all", label: "All" },
  { value: "docs", label: "Docs" },
  { value: "slides", label: "Slides" },
  { value: "sheets", label: "Sheets" },
  { value: "images", label: "Images" },
  { value: "code", label: "Code" },
  { value: "pdf", label: "PDFs" },
  { value: "recent", label: "Recent" },
];

interface RenderedFileRow {
  readonly file: StudioLibraryFile;
  readonly snippet: string | null;
}

/**
 * Which library files are private copies of a Space document, from one
 * call for the whole list (never one per row), read again when the
 * library changes size: a copy just taken shows its origin at once.
 */
function useCopiedFromByFile(
  api: Pick<StudioPrivateCopyZekeApi, "listStudioCopiedFrom">,
): ReadonlyMap<string, StudioCopiedFrom> {
  const scope = useStudioStore((s) => s.scope);
  const fileCount = useStudioStore((s) => s.libraryFiles.length);
  const accountId = scope?.accountId;
  const workspaceId = scope?.workspaceId;
  const key =
    accountId === undefined || workspaceId === undefined || fileCount === 0
      ? null
      : `${accountId} ${workspaceId} ${fileCount}`;
  // What the last answer said, and for which scope and library size.
  const [answered, setAnswered] = useState<{
    readonly key: string;
    readonly byFile: ReadonlyMap<string, StudioCopiedFrom>;
  } | null>(null);
  useEffect(() => {
    if (key === null || accountId === undefined || workspaceId === undefined) {
      return undefined;
    }
    let active = true;
    Promise.resolve()
      .then(() => api.listStudioCopiedFrom({ expectedScope: { accountId, workspaceId } }))
      .then(
        (entries) => {
          if (active) {
            setAnswered({ key, byFile: new Map(entries.map((entry) => [entry.fileId, entry])) });
          }
        },
        () => {
          if (active) setAnswered({ key, byFile: noCopies });
        },
      );
    return () => {
      active = false;
    };
  }, [api, key, accountId, workspaceId]);
  // A new scope shows nothing of the last one's while its answer is on its way.
  return answered !== null && answered.key.startsWith(`${accountId} ${workspaceId} `)
    ? answered.byFile
    : noCopies;
}

const noCopies: ReadonlyMap<string, StudioCopiedFrom> = new Map();

/**
 * Scope-isolated Private Files browser and local FTS5 search view for Studio.
 * Subscribes only to file/search slices so active streaming `text_delta` updates
 * in background or sibling chats never cause re-renders or lag while searching.
 */
export function StudioFilesView({
  api = window.zeke,
}: {
  readonly api?: Pick<StudioPrivateCopyZekeApi, "listStudioCopiedFrom">;
} = {}) {
  const copiedFromByFile = useCopiedFromByFile(api);
  const libraryFiles = useStudioStore((s) => s.libraryFiles);
  const fileVersionsById = useStudioStore((s) => s.fileVersionsById);
  const renameAmbiguitiesByFileId = useStudioStore((s) => s.renameAmbiguitiesByFileId);
  const previewFileId = useStudioStore((s) => s.previewTarget?.fileId ?? null);
  const fileSearchQuery = useStudioStore((s) => s.fileSearchQuery);
  const fileSearchFilter = useStudioStore((s) => s.fileSearchFilter);
  const fileSearchResults = useStudioStore((s) => s.fileSearchResults);
  const fileSearchLoading = useStudioStore((s) => s.fileSearchLoading);
  const fileSearchError = useStudioStore((s) => s.fileSearchError);
  const busyAction = useStudioStore((s) => s.busyAction);
  const actions = useStudioStore((s) => s.actions);

  const chipRefs = useRef<Array<HTMLButtonElement | null>>([]);
  const trimmedQuery = fileSearchQuery.trim();

  // Debounce typing in the search input; filter chip switches trigger an immediate
  // search inside `actions.setFileSearchFilter` so changing chips only issues one IPC.
  useEffect(() => {
    if (trimmedQuery.length === 0) {
      return undefined;
    }
    const timer = setTimeout(() => {
      void actions.searchLibraryFiles(fileSearchQuery);
    }, searchDebounceMs);
    return () => clearTimeout(timer);
  }, [trimmedQuery, fileSearchQuery, actions]);

  const rows = useMemo<ReadonlyArray<RenderedFileRow>>(() => {
    const activeFiles = libraryFiles.filter((file) => file.deletedAt === null);

    if (trimmedQuery.length === 0) {
      const filtered = activeFiles.filter((file) => matchesUiFileFilter(file, fileSearchFilter));
      const ordered = fileSearchFilter === "recent" ? filtered.slice(0, recentFileLimit) : filtered;
      return ordered.map((file) => ({ file, snippet: null }));
    }

    if (fileSearchResults === null) {
      return [];
    }

    const byId = new Map(activeFiles.map((file) => [file.fileId, file]));
    const matchedRows: Array<RenderedFileRow> = [];
    for (const match of fileSearchResults) {
      const existing = byId.get(match.fileId);
      const file: StudioLibraryFile = existing ?? {
        fileId: match.fileId,
        sourceChatId: match.sourceChatId,
        sourceChatTitle: match.sourceChatTitle,
        origin: "generated",
        relativePath: match.relativePath,
        storagePath: `library/${match.fileId}/current/${match.displayName}`,
        originalPath: null,
        displayName: match.displayName,
        mimeType: "application/octet-stream",
        sizeBytes: 0,
        latestVersionId: null,
        createdAt: "",
        updatedAt: "",
        deletedAt: null,
      };
      if (!matchesUiFileFilter(file, fileSearchFilter)) {
        continue;
      }
      matchedRows.push({
        file,
        snippet: match.snippet.length > 0 ? match.snippet : null,
      });
    }

    if (fileSearchFilter === "recent") {
      matchedRows.sort((a, b) => b.file.updatedAt.localeCompare(a.file.updatedAt));
      return matchedRows.slice(0, recentFileLimit);
    }
    return matchedRows;
  }, [libraryFiles, trimmedQuery, fileSearchFilter, fileSearchResults]);

  const handleChipKeyDown = (index: number, event: KeyboardEvent<HTMLButtonElement>) => {
    let nextIndex = -1;
    if (event.key === "ArrowRight") {
      nextIndex = (index + 1) % filterChips.length;
    } else if (event.key === "ArrowLeft") {
      nextIndex = (index - 1 + filterChips.length) % filterChips.length;
    }
    if (nextIndex >= 0) {
      event.preventDefault();
      const target = filterChips[nextIndex];
      if (target !== undefined) {
        actions.setFileSearchFilter(target.value);
        chipRefs.current[nextIndex]?.focus();
      }
    }
  };

  const hasFiltersActive = trimmedQuery.length > 0 || fileSearchFilter !== "all";

  return (
    <div className="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden">
      <div className="flex shrink-0 flex-col gap-2.5 border-b border-border px-4 py-3 sm:px-6">
        <div className="mx-auto flex w-full max-w-3xl items-center gap-2">
          <div className="relative flex min-w-0 flex-1 items-center">
            <SearchIcon
              aria-hidden="true"
              className="pointer-events-none absolute left-3 size-4 text-muted-foreground"
            />
            <input
              type="search"
              aria-label="Search private files"
              placeholder="Search files by name or content…"
              value={fileSearchQuery}
              onChange={(event) => actions.setFileSearchQuery(event.target.value)}
              className="h-9 w-full rounded-lg border border-border bg-background pr-8 pl-9 text-[13px]/5 text-foreground placeholder:text-muted-foreground focus-visible:border-ring focus-visible:ring-2 focus-visible:ring-ring/30 focus-visible:outline-none"
            />
            {fileSearchLoading ? (
              <LoaderCircleIcon
                aria-label="Searching files"
                className="absolute right-2.5 size-4 animate-spin text-muted-foreground"
              />
            ) : fileSearchQuery.length > 0 ? (
              <button
                type="button"
                aria-label="Clear search"
                onClick={() => actions.setFileSearchQuery("")}
                className="absolute right-2 flex size-5 items-center justify-center rounded text-muted-foreground hover:bg-muted hover:text-foreground"
              >
                <XIcon aria-hidden="true" className="size-3.5" />
              </button>
            ) : null}
          </div>
          {/* A private doc starts here, on this computer alone: no network. */}
          <Button
            type="button"
            variant="outline"
            size="md"
            disabled={busyAction}
            onClick={() => {
              void actions.createPrivateDoc().then((fileId) => {
                if (fileId !== null) focusStudioDocTitleOnOpen(fileId);
              });
            }}
            className="h-9 shrink-0 gap-1.5 rounded-lg px-3 text-[13px]/5 font-medium [&_svg]:size-4"
          >
            <PlusIcon aria-hidden="true" />
            New doc
          </Button>
        </div>

        <div
          role="group"
          aria-label="Filter files by type"
          className="mx-auto flex w-full max-w-3xl flex-wrap items-center gap-1.5"
        >
          {filterChips.map((chip, index) => {
            const active = fileSearchFilter === chip.value;
            return (
              <button
                key={chip.value}
                ref={(el) => {
                  chipRefs.current[index] = el;
                }}
                type="button"
                aria-pressed={active}
                onClick={() => actions.setFileSearchFilter(chip.value)}
                onKeyDown={(event) => handleChipKeyDown(index, event)}
                className={cn(
                  "h-7 rounded-md border px-2.5 text-[12px]/4 font-medium transition-colors focus-visible:outline-2 focus-visible:outline-ring",
                  active
                    ? "border-foreground/20 bg-accent text-foreground"
                    : "border-border bg-background text-muted-foreground hover:bg-muted/40 hover:text-foreground",
                )}
              >
                {chip.label}
              </button>
            );
          })}
        </div>
      </div>

      {fileSearchError !== null ? (
        <div className="border-b border-border bg-muted/30 px-4 py-2 sm:px-6">
          <Notice text={fileSearchError} />
        </div>
      ) : null}

      <div className="flex min-h-0 flex-1 flex-col overflow-y-auto px-4 py-4 sm:px-6">
        {rows.length === 0 ? (
          <div className="mx-auto flex max-w-sm flex-1 flex-col items-center justify-center gap-2 text-center">
            <FileIcon aria-hidden="true" className="size-6 text-muted-foreground" />
            <p className="text-[14px]/5 font-medium text-foreground">
              {fileSearchLoading
                ? "Searching private files…"
                : hasFiltersActive
                  ? "No matching files"
                  : "No private files yet"}
            </p>
            <p className="text-[12.5px]/5 text-muted-foreground">
              {hasFiltersActive
                ? "Try a different search term or clear your active filter."
                : "Files you attach or create in Studio conversations stay private to this workspace."}
            </p>
            {hasFiltersActive ? (
              <Button
                type="button"
                variant="outline"
                size="md"
                onClick={() => {
                  actions.setFileSearchQuery("");
                  actions.setFileSearchFilter("all");
                }}
                className="mt-1"
              >
                Clear filters
              </Button>
            ) : null}
          </div>
        ) : (
          <ul
            aria-label="Private files list"
            className="mx-auto flex w-full max-w-3xl flex-col gap-2.5"
          >
            {rows.map(({ file, snippet }) => (
              <li key={file.fileId}>
                <StudioFileCard
                  file={file}
                  versions={fileVersionsById[file.fileId]}
                  renameAmbiguity={renameAmbiguitiesByFileId[file.fileId]}
                  snippet={snippet}
                  copiedFrom={copiedFromByFile.get(file.fileId)}
                  selected={previewFileId === file.fileId}
                  busy={busyAction}
                  onPreview={(fileId, versionNumber) => {
                    void actions.openFilePreview(fileId, versionNumber ?? null);
                  }}
                  onOpenExternal={(fileId, versionNumber) =>
                    actions.openLibraryFile(fileId, versionNumber)
                  }
                  onReveal={(fileId, versionNumber) =>
                    actions.revealLibraryFile(fileId, versionNumber)
                  }
                  onSaveCopy={(fileId, versionNumber) =>
                    actions.saveLibraryFileCopy(fileId, versionNumber)
                  }
                  onStartNewChatWithFile={(fileId) => actions.startNewChatWithFile(fileId)}
                  onOpenSourceChat={(chatId, fileId) => {
                    void actions.openSourceChat(chatId, { previewFileId: fileId });
                  }}
                  onLoadVersions={(fileId) => actions.listFileVersions(fileId)}
                  onRestoreVersion={(fileId, versionNumber) =>
                    actions.restoreFileVersion(fileId, versionNumber)
                  }
                />
              </li>
            ))}
          </ul>
        )}
      </div>
    </div>
  );
}
