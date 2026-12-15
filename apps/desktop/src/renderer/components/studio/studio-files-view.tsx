import { formatFileSize } from "@zeke/shared/fileSizes";
import type { StudioArtifactKind } from "@zeke/shared/studioFileUrls";
import {
  FileCode2Icon,
  FileIcon,
  FileImageIcon,
  FileSpreadsheetIcon,
  FileTextIcon,
  LoaderCircleIcon,
  MessageSquareIcon,
  PresentationIcon,
  SearchIcon,
  XIcon,
} from "lucide-react";
import { type KeyboardEvent, type ReactNode, useEffect, useMemo, useRef, useState } from "react";
import {
  type StudioPrivateFileEntry,
  type StudioPrivateFileFilter,
  studioSnippetCloseSentinel,
  studioSnippetOpenSentinel,
} from "../../../studioIpc.ts";
import type { StudioController } from "../../lib/useStudio.ts";
import {
  buildStudioPreviewSource,
  makeStudioPreviewBytesReader,
} from "../../lib/useStudioFiles.ts";
import { cn } from "../../lib/utils.ts";
import { FilePreviewShell } from "../file-preview/file-preview-shell.tsx";
import type { FilePreviewActions, FilePreviewSource } from "../file-preview/file-preview-types.ts";
import { Notice } from "../notice.tsx";
import { PageHeader } from "../page-header.tsx";
import { Button } from "../ui/button.tsx";

const filterOptions: ReadonlyArray<{
  readonly value: StudioPrivateFileFilter;
  readonly label: string;
}> = [
  { value: "all", label: "All" },
  { value: "pdf", label: "PDF" },
  { value: "spreadsheet", label: "Spreadsheets" },
  { value: "presentation", label: "Slides" },
  { value: "markdown", label: "Markdown" },
  { value: "image", label: "Images" },
  { value: "other", label: "Other" },
];

const iconByArtifactKind: Readonly<Record<StudioArtifactKind, typeof FileIcon>> = {
  pdf: FileTextIcon,
  spreadsheet: FileSpreadsheetIcon,
  csv: FileSpreadsheetIcon,
  presentation: PresentationIcon,
  markdown: FileTextIcon,
  image: FileImageIcon,
  code: FileCode2Icon,
  text: FileTextIcon,
  other: FileIcon,
};

/**
 * Renders FTS5 `snippet(...)` matches delimited by Private Use Area sentinels
 * as plain React `<mark>` nodes without ever injecting HTML or colliding with
 * literal `[...]` brackets in Markdown, JSON, or code.
 */
const renderSnippetNodes = (snippet: string): ReadonlyArray<ReactNode> => {
  const nodes: Array<ReactNode> = [];
  let i = 0;
  let key = 0;
  while (i < snippet.length) {
    const open = snippet.indexOf(studioSnippetOpenSentinel, i);
    if (open < 0) {
      nodes.push(snippet.slice(i));
      break;
    }
    const close = snippet.indexOf(studioSnippetCloseSentinel, open + 1);
    if (close < 0) {
      nodes.push(snippet.slice(i));
      break;
    }
    if (open > i) {
      nodes.push(snippet.slice(i, open));
    }
    const matched = snippet.slice(open + 1, close);
    if (matched.length > 0) {
      key += 1;
      nodes.push(
        <mark key={key} className="rounded-xs bg-accent px-0.5 font-medium text-foreground">
          {matched}
        </mark>,
      );
    }
    i = close + 1;
  }
  return nodes;
};

const formatUpdatedLabel = (iso: string): string => {
  const parsed = Date.parse(iso);
  if (Number.isNaN(parsed)) {
    return "";
  }
  return new Date(parsed).toLocaleDateString(undefined, {
    month: "short",
    day: "numeric",
  });
};

/**
 * Studio Private Files view (Paper 6B–6D):
 * - Instant local FTS5 search and type filters across all active conversations
 *   in the current `(accountId, workspaceId)` scope.
 * - Side-by-side preview in the shared `FilePreviewShell` with version history.
 * - One-click "Open conversation" jump returning to the producing run with the
 *   preview open and any unsent composer draft intact.
 */
export function StudioFilesView({
  studio,
  notices,
}: {
  readonly studio: StudioController;
  readonly notices?: ReactNode;
}) {
  const scope = studio.snapshot?.scope ?? null;
  const scopeKey = scope !== null ? `${scope.accountId}:${scope.workspaceId}` : "";
  const revision = studio.snapshot?.revision ?? 0;

  const [query, setQuery] = useState("");
  const [debouncedQuery, setDebouncedQuery] = useState("");
  const [filter, setFilter] = useState<StudioPrivateFileFilter>("all");
  const [results, setResults] = useState<ReadonlyArray<StudioPrivateFileEntry>>([]);
  const [loading, setLoading] = useState(scopeKey.length > 0);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [selectedPreview, setSelectedPreview] = useState<{
    readonly artifactId: string;
    /** `null` tracks the latest version after a restore. */
    readonly versionNumber: number | null;
  } | null>(null);
  const [refreshCount, setRefreshCount] = useState(0);
  const filterButtonRefs = useRef<Array<HTMLButtonElement | null>>([]);
  const searchSeqRef = useRef(0);
  const lastSearchParamsRef = useRef<{
    readonly scopeKey: string;
    readonly query: string;
    readonly filter: StudioPrivateFileFilter;
    readonly epoch: number;
  } | null>(null);

  // Reset search query & selection synchronously when the active workspace changes.
  const [trackedScopeKey, setTrackedScopeKey] = useState(scopeKey);
  if (trackedScopeKey !== scopeKey) {
    setTrackedScopeKey(scopeKey);
    setQuery("");
    setDebouncedQuery("");
    setFilter("all");
    setResults([]);
    setSelectedPreview(null);
    setErrorMessage(null);
    setLoading(scopeKey.length > 0);
  }

  const {
    searchFiles,
    readArtifactPreview,
    restoreArtifactVersion,
    revealArtifact,
    openArtifactExternal,
    saveArtifactCopy,
    openFileInConversation,
  } = studio;

  const updateQuery = (next: string) => {
    setQuery(next);
    if (next.trim().length === 0) {
      setDebouncedQuery("");
    }
  };

  // Debounce non-empty typed search text independently from Studio `revision`
  // updates so background run activity never starves a user's active search query.
  useEffect(() => {
    if (query.trim().length === 0) {
      return undefined;
    }
    const timer = setTimeout(() => {
      setDebouncedQuery(query);
    }, 90);
    return () => {
      clearTimeout(timer);
    };
  }, [query]);

  // Execute the local FTS5 query immediately on debounced input, filter, scope,
  // Studio revision, or manual restore changes, discarding out-of-order replies.
  const searchEpoch = revision + refreshCount;
  useEffect(() => {
    if (scopeKey.length === 0) {
      lastSearchParamsRef.current = null;
      return undefined;
    }
    const prev = lastSearchParamsRef.current;
    const isSilentRefresh =
      prev !== null &&
      prev.scopeKey === scopeKey &&
      prev.query === debouncedQuery &&
      prev.filter === filter &&
      prev.epoch !== searchEpoch;
    lastSearchParamsRef.current = {
      scopeKey,
      query: debouncedQuery,
      filter,
      epoch: searchEpoch,
    };
    searchSeqRef.current += 1;
    const reqSeq = searchSeqRef.current;
    let cancelled = false;
    void searchFiles(debouncedQuery, filter).then((answer) => {
      if (cancelled || reqSeq !== searchSeqRef.current) {
        return;
      }
      setLoading(false);
      if (!answer.ok) {
        if (!isSilentRefresh) {
          setErrorMessage(answer.message);
        }
        return;
      }
      setErrorMessage(null);
      setResults(answer.data);
    });
    return () => {
      cancelled = true;
    };
  }, [scopeKey, debouncedQuery, filter, searchEpoch, searchFiles]);

  const readPreviewBytes = useMemo(
    () => makeStudioPreviewBytesReader(readArtifactPreview),
    [readArtifactPreview],
  );

  const selectedEntry =
    selectedPreview !== null
      ? results.find((entry) => entry.artifact.artifactId === selectedPreview.artifactId)
      : undefined;
  const selectedVersionNumber =
    selectedEntry !== undefined && selectedPreview !== null
      ? selectedPreview.versionNumber !== null &&
        selectedEntry.versions.some((v) => v.versionNumber === selectedPreview.versionNumber)
        ? selectedPreview.versionNumber
        : selectedEntry.latestVersion?.versionNumber
      : undefined;

  const previewSource: FilePreviewSource | null =
    selectedEntry !== undefined && selectedVersionNumber !== undefined
      ? buildStudioPreviewSource({
          artifact: selectedEntry.artifact,
          versions: selectedEntry.versions,
          activeVersionNumber: selectedVersionNumber,
          readBytes: readPreviewBytes,
        })
      : null;

  const previewActions: FilePreviewActions | null =
    selectedEntry !== undefined && selectedVersionNumber !== undefined
      ? {
          onSelectVersion: (nextVersion) =>
            setSelectedPreview({
              artifactId: selectedEntry.artifact.artifactId,
              versionNumber: nextVersion,
            }),
          onRestoreVersion: async (versionNumber) => {
            const targetArtifactId = selectedEntry.artifact.artifactId;
            const ok = await restoreArtifactVersion(targetArtifactId, versionNumber);
            if (ok) {
              setSelectedPreview((prev) =>
                prev !== null && prev.artifactId === targetArtifactId
                  ? { artifactId: prev.artifactId, versionNumber: null }
                  : prev,
              );
              setRefreshCount((count) => count + 1);
            }
            return ok;
          },
          onReveal: () => revealArtifact(selectedEntry.artifact.artifactId, selectedVersionNumber),
          onOpenExternal: () =>
            openArtifactExternal(selectedEntry.artifact.artifactId, selectedVersionNumber),
          onSaveCopy: () =>
            saveArtifactCopy(selectedEntry.artifact.artifactId, selectedVersionNumber),
          onOpenConversation: () =>
            openFileInConversation({
              chatId: selectedEntry.chatId,
              artifactId: selectedEntry.artifact.artifactId,
              versionNumber: selectedVersionNumber,
              runId: selectedEntry.producingRunId,
            }),
          onClose: () => setSelectedPreview(null),
        }
      : null;

  const hasActiveFilter = query.trim().length > 0 || filter !== "all";
  const countMeta = loading
    ? undefined
    : results.length === 1
      ? "1 file"
      : `${results.length} files`;

  return (
    <main
      aria-label="Studio"
      className="relative flex min-h-0 flex-1 flex-row overflow-hidden bg-background"
    >
      <div className="flex min-h-0 min-w-0 flex-1 flex-col">
        <PageHeader title="Private files" meta={countMeta} />
        {notices}

        {errorMessage !== null ? (
          <div className="px-6 pt-3">
            <Notice text={errorMessage} />
          </div>
        ) : null}

        {/* Search input & type filter pills */}
        <div className="flex flex-col gap-2.5 border-b border-border px-6 py-3">
          <div className="relative flex items-center">
            <SearchIcon
              aria-hidden="true"
              className="pointer-events-none absolute left-3 size-4 text-muted-foreground"
            />
            <input
              type="search"
              aria-label="Search private files"
              value={query}
              onChange={(event) => updateQuery(event.target.value)}
              onKeyDown={(event) => {
                if (event.key === "Escape" && query.length > 0) {
                  event.preventDefault();
                  updateQuery("");
                }
              }}
              placeholder="Search deliverables by filename or content…"
              className="h-9 w-full rounded-lg border border-border bg-card pr-8 pl-9 text-[13px]/5 text-foreground placeholder:text-muted-foreground focus-visible:outline-2 focus-visible:outline-ring"
            />
            {query.length > 0 ? (
              <button
                type="button"
                aria-label="Clear search"
                onClick={() => updateQuery("")}
                className="absolute right-2 rounded p-1 text-muted-foreground hover:bg-accent hover:text-foreground focus-visible:outline-2 focus-visible:outline-ring"
              >
                <XIcon aria-hidden="true" className="size-3.5" />
              </button>
            ) : null}
          </div>

          <div
            role="radiogroup"
            aria-label="Filter private files by type"
            className="flex flex-wrap items-center gap-1"
          >
            {filterOptions.map((option, index) => {
              const active = filter === option.value;
              const handleRadioKeyDown = (event: KeyboardEvent<HTMLButtonElement>) => {
                let nextIndex: number | null = null;
                if (event.key === "ArrowRight" || event.key === "ArrowDown") {
                  nextIndex = (index + 1) % filterOptions.length;
                } else if (event.key === "ArrowLeft" || event.key === "ArrowUp") {
                  nextIndex = (index - 1 + filterOptions.length) % filterOptions.length;
                } else if (event.key === "Home") {
                  nextIndex = 0;
                } else if (event.key === "End") {
                  nextIndex = filterOptions.length - 1;
                }
                if (nextIndex !== null) {
                  event.preventDefault();
                  const nextOption = filterOptions[nextIndex];
                  if (nextOption !== undefined) {
                    setFilter(nextOption.value);
                    filterButtonRefs.current[nextIndex]?.focus();
                  }
                }
              };
              return (
                <button
                  key={option.value}
                  ref={(el) => {
                    filterButtonRefs.current[index] = el;
                  }}
                  type="button"
                  role="radio"
                  aria-checked={active}
                  tabIndex={active ? 0 : -1}
                  onClick={() => setFilter(option.value)}
                  onKeyDown={handleRadioKeyDown}
                  className={cn(
                    "rounded-md px-2.5 py-1 text-[12px]/4 font-medium transition-colors focus-visible:outline-2 focus-visible:outline-ring",
                    active
                      ? "bg-secondary text-foreground"
                      : "text-muted-foreground hover:bg-accent/60 hover:text-foreground",
                  )}
                >
                  {option.label}
                </button>
              );
            })}
          </div>
        </div>

        {/* Results list */}
        <div className="min-h-0 flex-1 overflow-y-auto px-6 py-4">
          {loading ? (
            <div className="flex items-center justify-center py-16 text-[13px]/5 text-muted-foreground">
              <LoaderCircleIcon aria-hidden="true" className="mr-2 size-4 animate-spin" />
              Loading private files…
            </div>
          ) : results.length === 0 ? (
            <div className="flex flex-col items-center justify-center gap-2 py-16 text-center">
              <p className="text-[14px]/6 font-medium text-foreground">
                {hasActiveFilter ? "No matching files" : "No private files yet"}
              </p>
              <p className="max-w-md text-[13px]/5 text-muted-foreground">
                {hasActiveFilter
                  ? "Try a different keyword or clear the type filter."
                  : "Documents, spreadsheets, and slide decks created in your Studio conversations will appear here."}
              </p>
              {hasActiveFilter ? (
                <Button
                  type="button"
                  variant="outline"
                  size="md"
                  onClick={() => {
                    updateQuery("");
                    setFilter("all");
                  }}
                  className="mt-1"
                >
                  Clear filters
                </Button>
              ) : null}
            </div>
          ) : (
            <ul aria-label="Private files list" className="mx-auto flex max-w-3xl flex-col gap-2">
              {results.map((entry) => {
                const Icon = iconByArtifactKind[entry.kind];
                const latestNumber = entry.latestVersion?.versionNumber ?? 1;
                const isSelected = selectedEntry?.artifact.artifactId === entry.artifact.artifactId;
                const updatedLabel = formatUpdatedLabel(entry.artifact.updatedAt);
                const chatLabel =
                  entry.chatTitle.trim().length > 0 ? entry.chatTitle : "Untitled conversation";

                return (
                  <li
                    key={entry.artifact.artifactId}
                    className={cn(
                      "flex flex-col gap-2 rounded-xl border px-3.5 py-3 transition-colors",
                      isSelected
                        ? "border-ring bg-card ring-1 ring-ring"
                        : "border-border bg-card hover:bg-accent/30",
                    )}
                  >
                    <div className="flex items-start justify-between gap-3">
                      <button
                        type="button"
                        onClick={() =>
                          setSelectedPreview({
                            artifactId: entry.artifact.artifactId,
                            versionNumber: latestNumber,
                          })
                        }
                        className="flex min-w-0 flex-1 items-start gap-2.5 text-left focus-visible:outline-2 focus-visible:outline-ring"
                      >
                        <div className="mt-0.5 flex size-8 shrink-0 items-center justify-center rounded-lg border border-border bg-muted/40 text-muted-foreground">
                          <Icon aria-hidden="true" className="size-4 shrink-0" />
                        </div>
                        <div className="flex min-w-0 flex-1 flex-col gap-0.5">
                          <span className="truncate text-[13.5px]/5 font-medium text-foreground">
                            {entry.artifact.displayName}
                          </span>
                          <p className="truncate text-[12px]/4 text-muted-foreground">
                            <span>{chatLabel}</span>
                            {entry.artifact.relativePath !== entry.artifact.displayName ? (
                              <span> · {entry.artifact.relativePath}</span>
                            ) : null}
                            <span> · {formatFileSize(entry.artifact.sizeBytes)}</span>
                            {entry.versions.length > 1 ? <span> · v{latestNumber}</span> : null}
                            {updatedLabel.length > 0 ? <span> · {updatedLabel}</span> : null}
                          </p>
                          {entry.snippet !== null ? (
                            <p className="mt-1 line-clamp-2 text-[12px]/4.5 text-muted-foreground">
                              {renderSnippetNodes(entry.snippet)}
                            </p>
                          ) : null}
                        </div>
                      </button>

                      <div className="flex shrink-0 items-center gap-1">
                        <Button
                          type="button"
                          variant="outline"
                          size="md"
                          onClick={() =>
                            openFileInConversation({
                              chatId: entry.chatId,
                              artifactId: entry.artifact.artifactId,
                              versionNumber: latestNumber,
                              runId: entry.producingRunId,
                            })
                          }
                          className="h-7 gap-1 px-2 text-[12px]/4 [&_svg]:size-3.5"
                        >
                          <MessageSquareIcon aria-hidden="true" />
                          Open conversation
                        </Button>
                      </div>
                    </div>
                  </li>
                );
              })}
            </ul>
          )}
        </div>
      </div>

      {previewSource !== null && previewActions !== null ? (
        <FilePreviewShell
          source={previewSource}
          actions={previewActions}
          busy={studio.busyAction}
        />
      ) : null}
    </main>
  );
}
