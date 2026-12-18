import type {
  StudioLibraryFile,
  StudioLibraryFileOrigin,
  StudioLibraryFileVersion,
} from "@zeke/shared";
import { formatFileSize } from "@zeke/shared/fileSizes";
import { type StudioFileKind, studioFileKindForPath } from "@zeke/shared/studioFileUrls";
import { studioSnippetCloseSentinel, studioSnippetOpenSentinel } from "@zeke/shared/studioState";
import {
  AlertTriangleIcon,
  ChevronDownIcon,
  DownloadIcon,
  ExternalLinkIcon,
  EyeIcon,
  FileCode2Icon,
  FileIcon,
  FileImageIcon,
  FileSpreadsheetIcon,
  FileTextIcon,
  FolderOpenIcon,
  HistoryIcon,
  MessageSquareIcon,
  MessageSquarePlusIcon,
  PresentationIcon,
  RotateCcwIcon,
} from "lucide-react";
import { type ReactNode, useState } from "react";
import type { StudioCopiedFrom } from "../../../studioPrivateCopyIpc.ts";
import type { StudioRenameAmbiguityNotice } from "../../lib/studioStoreTypes.ts";
import { cn } from "../../lib/utils.ts";
import { Badge } from "../ui/badge.tsx";
import { Button } from "../ui/button.tsx";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuLabel,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "../ui/dropdown-menu.tsx";

const originLabelByKind: Readonly<Record<StudioLibraryFileOrigin, string>> = {
  generated: "Generated",
  attachment: "Attached",
  imported: "Imported",
  native_document: "Document",
};

const FileKindIcon = ({ kind }: { readonly kind: StudioFileKind }) => {
  switch (kind) {
    case "spreadsheet":
    case "csv":
      return <FileSpreadsheetIcon aria-hidden="true" className="size-4 shrink-0" />;
    case "presentation":
      return <PresentationIcon aria-hidden="true" className="size-4 shrink-0" />;
    case "image":
      return <FileImageIcon aria-hidden="true" className="size-4 shrink-0" />;
    case "code":
      return <FileCode2Icon aria-hidden="true" className="size-4 shrink-0" />;
    case "pdf":
    case "markdown":
    case "text":
      return <FileTextIcon aria-hidden="true" className="size-4 shrink-0" />;
    default:
      return <FileIcon aria-hidden="true" className="size-4 shrink-0" />;
  }
};

/**
 * Renders FTS5 `snippet(...)` matches delimited by Private Use Area sentinels
 * as plain React `<mark>` nodes without ever using `dangerouslySetInnerHTML`.
 */
export const renderStudioSearchSnippet = (snippet: string): ReadonlyArray<ReactNode> => {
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

const formatUpdatedDate = (iso: string): string => {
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
 * Calm 1px-bordered Studio library file card (no colored left-border stripes):
 * shows type icon, display name, size, updated date, origin badge, optional
 * search snippet, source chat link (or "Source conversation deleted"), optional
 * rename-ambiguity recovery banner, version switcher, and safe file actions.
 */
const dayOf = (date: Date) =>
  new Date(date.getFullYear(), date.getMonth(), date.getDate()).getTime();

/** When a copy was taken, as a file's row says it: "today", "yesterday", "on 17 Dec". */
export const copiedWhen = (iso: string, now: Date = new Date()): string => {
  const parsed = Date.parse(iso);
  if (Number.isNaN(parsed)) {
    return "";
  }
  const days = Math.round((dayOf(now) - dayOf(new Date(parsed))) / 86_400_000);
  return days === 0 ? "today" : days === 1 ? "yesterday" : `on ${formatUpdatedDate(iso)}`;
};

export function StudioFileCard({
  file,
  versions,
  renameAmbiguity,
  snippet,
  copiedFrom,
  selected = false,
  busy = false,
  onPreview,
  onOpenExternal,
  onReveal,
  onSaveCopy,
  onStartNewChatWithFile,
  onOpenSourceChat,
  onLoadVersions,
  onRestoreVersion,
}: {
  readonly file: StudioLibraryFile;
  readonly versions?: ReadonlyArray<StudioLibraryFileVersion> | undefined;
  readonly renameAmbiguity?: StudioRenameAmbiguityNotice | undefined;
  readonly snippet?: string | null | undefined;
  /** Where the file was copied from, for a private copy of a Space document (board E30). */
  readonly copiedFrom?: StudioCopiedFrom | undefined;
  readonly selected?: boolean;
  readonly busy?: boolean;
  readonly onPreview: (fileId: string, versionNumber?: number | null) => void;
  readonly onOpenExternal: (fileId: string, versionNumber?: number) => Promise<unknown>;
  readonly onReveal: (fileId: string, versionNumber?: number) => Promise<unknown>;
  readonly onSaveCopy: (fileId: string, versionNumber?: number) => Promise<unknown>;
  readonly onStartNewChatWithFile: (fileId: string) => Promise<unknown>;
  readonly onOpenSourceChat: (chatId: string, fileId: string) => void;
  readonly onLoadVersions: (fileId: string) => Promise<ReadonlyArray<StudioLibraryFileVersion>>;
  readonly onRestoreVersion: (fileId: string, versionNumber: number) => Promise<unknown>;
}) {
  const [loadingVersions, setLoadingVersions] = useState(false);
  const kind = studioFileKindForPath(file.relativePath || file.displayName);
  const updatedLabel = formatUpdatedDate(file.updatedAt);
  const originLabel = originLabelByKind[file.origin];
  const latestVersion = versions?.[0];
  const hasDeletedSourceChat =
    file.sourceChatId === null && (file.sourceChatTitle !== null || file.origin === "generated");

  const ensureVersionsLoaded = async (): Promise<ReadonlyArray<StudioLibraryFileVersion>> => {
    if (versions !== undefined && versions.length > 0) {
      return versions;
    }
    setLoadingVersions(true);
    try {
      return await onLoadVersions(file.fileId);
    } finally {
      setLoadingVersions(false);
    }
  };

  const handleRestorePreviousFromAmbiguity = async () => {
    const loaded = await ensureVersionsLoaded();
    const targetVersion = loaded[0]?.versionNumber ?? 1;
    await onRestoreVersion(file.fileId, targetVersion);
  };

  return (
    <article
      aria-label={`File: ${file.displayName}`}
      className={cn(
        "flex flex-col gap-2.5 rounded-xl border bg-card px-3.5 py-3 text-[13px]/5 transition-colors",
        selected ? "border-ring ring-1 ring-ring" : "border-border",
      )}
    >
      <div className="flex items-start justify-between gap-3">
        <div className="flex min-w-0 flex-1 items-start gap-2.5">
          <div className="mt-0.5 flex size-8 shrink-0 items-center justify-center rounded-lg border border-border bg-muted/40 text-muted-foreground">
            <FileKindIcon kind={kind} />
          </div>
          <div className="flex min-w-0 flex-1 flex-col gap-0.5">
            <div className="flex min-w-0 flex-wrap items-center gap-1.5">
              <button
                type="button"
                onClick={() => onPreview(file.fileId, null)}
                className="min-w-0 truncate text-left font-medium text-foreground hover:underline focus-visible:outline-2 focus-visible:outline-ring"
              >
                {file.displayName}
              </button>
              <Badge variant="muted" className="shrink-0 text-[10.5px]/4">
                {originLabel}
              </Badge>
            </div>
            <p className="truncate text-[12px]/4 text-muted-foreground">
              <span>{formatFileSize(file.sizeBytes)}</span>
              {updatedLabel.length > 0 ? <span> · {updatedLabel}</span> : null}
              {latestVersion !== undefined ? <span> · v{latestVersion.versionNumber}</span> : null}
              {file.relativePath !== file.displayName ? <span> · {file.relativePath}</span> : null}
              {copiedFrom === undefined ? null : (
                <span>
                  {` · copied from ${copiedFrom.spaceName === "" ? "a document" : copiedFrom.spaceName}`}
                  {copiedWhen(copiedFrom.copiedAt) === ""
                    ? ""
                    : ` ${copiedWhen(copiedFrom.copiedAt)}`}
                </span>
              )}
            </p>
            {snippet !== undefined && snippet !== null && snippet.length > 0 ? (
              <p className="mt-1 line-clamp-2 text-[12px]/4.5 text-muted-foreground">
                {renderStudioSearchSnippet(snippet)}
              </p>
            ) : null}
          </div>
        </div>

        <DropdownMenu
          onOpenChange={(open) => {
            if (open && versions === undefined) {
              void ensureVersionsLoaded();
            }
          }}
        >
          <DropdownMenuTrigger
            render={
              <Button
                type="button"
                variant="outline"
                size="md"
                aria-label={`Versions for ${file.displayName}`}
                className="h-7 shrink-0 gap-1 px-2 text-[12px]/4"
              />
            }
          >
            <HistoryIcon aria-hidden="true" className="size-3.5" />
            {latestVersion !== undefined ? `v${latestVersion.versionNumber}` : "Versions"}
            <ChevronDownIcon aria-hidden="true" className="size-3 text-muted-foreground" />
          </DropdownMenuTrigger>
          <DropdownMenuContent align="end">
            <DropdownMenuLabel>
              {loadingVersions
                ? "Loading versions…"
                : versions !== undefined && versions.length > 0
                  ? `Versions (${versions.length})`
                  : "No version history"}
            </DropdownMenuLabel>
            {versions !== undefined && versions.length > 0 ? (
              <>
                <DropdownMenuSeparator />
                <DropdownMenuRadioGroup
                  value={latestVersion !== undefined ? String(latestVersion.versionNumber) : ""}
                  onValueChange={(nextValue) => {
                    const parsed = Number(nextValue);
                    if (Number.isInteger(parsed)) {
                      const isLatest = parsed === latestVersion?.versionNumber;
                      onPreview(file.fileId, isLatest ? null : parsed);
                    }
                  }}
                >
                  {versions.map((v) => (
                    <DropdownMenuRadioItem
                      key={v.versionId}
                      value={String(v.versionNumber)}
                      label={`v${v.versionNumber}`}
                      closeOnSelect
                    >
                      <span className="font-medium">v{v.versionNumber}</span>
                      <span className="ml-auto text-[11px] text-muted-foreground">
                        {v.versionNumber === latestVersion?.versionNumber
                          ? "Latest"
                          : v.versionNumber === 1
                            ? "Original"
                            : formatFileSize(v.sizeBytes)}
                      </span>
                    </DropdownMenuRadioItem>
                  ))}
                </DropdownMenuRadioGroup>
              </>
            ) : null}
          </DropdownMenuContent>
        </DropdownMenu>
      </div>

      {renameAmbiguity !== undefined ? (
        <div
          role="status"
          className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-border bg-muted/40 px-3 py-2 text-[12px]/4.5 text-foreground"
        >
          <div className="flex min-w-0 flex-1 items-start gap-2">
            <AlertTriangleIcon
              aria-hidden="true"
              className="mt-0.5 size-3.5 shrink-0 text-muted-foreground"
            />
            <div className="min-w-0">
              <p className="font-medium">External rename needs attention</p>
              <p className="text-muted-foreground">
                {renameAmbiguity.message}
                {renameAmbiguity.candidateNames.length > 1
                  ? ` Found: ${renameAmbiguity.candidateNames.join(", ")}.`
                  : ""}
              </p>
            </div>
          </div>
          <Button
            type="button"
            variant="secondary"
            size="md"
            disabled={busy}
            onClick={() => {
              void handleRestorePreviousFromAmbiguity();
            }}
            className="h-7 shrink-0 gap-1.5 px-2.5 text-[12px]/4"
          >
            <RotateCcwIcon aria-hidden="true" className="size-3.5" />
            Restore previous version
          </Button>
        </div>
      ) : null}

      <div className="flex flex-wrap items-center gap-1.5">
        <Button
          type="button"
          variant="secondary"
          size="md"
          onClick={() => onPreview(file.fileId, null)}
          className="h-7 gap-1.5 px-2.5 text-[12px]/4"
        >
          <EyeIcon aria-hidden="true" className="size-3.5" />
          Preview
        </Button>

        <Button
          type="button"
          variant="outline"
          size="md"
          disabled={busy}
          onClick={() => {
            void onOpenExternal(file.fileId);
          }}
          className="h-7 gap-1.5 px-2.5 text-[12px]/4"
        >
          <ExternalLinkIcon aria-hidden="true" className="size-3.5" />
          Open in app
        </Button>

        <Button
          type="button"
          variant="ghost"
          size="md"
          disabled={busy}
          onClick={() => {
            void onReveal(file.fileId);
          }}
          className="h-7 gap-1.5 px-2.5 text-[12px]/4"
        >
          <FolderOpenIcon aria-hidden="true" className="size-3.5" />
          Show in Finder
        </Button>

        <Button
          type="button"
          variant="ghost"
          size="md"
          disabled={busy}
          onClick={() => {
            void onSaveCopy(file.fileId);
          }}
          className="h-7 gap-1.5 px-2.5 text-[12px]/4"
        >
          <DownloadIcon aria-hidden="true" className="size-3.5" />
          Save copy
        </Button>

        <Button
          type="button"
          variant="ghost"
          size="md"
          disabled={busy}
          onClick={() => {
            void onStartNewChatWithFile(file.fileId);
          }}
          className="h-7 gap-1.5 px-2.5 text-[12px]/4"
        >
          <MessageSquarePlusIcon aria-hidden="true" className="size-3.5" />
          New chat
        </Button>

        {file.sourceChatId !== null ? (
          <Button
            type="button"
            variant="ghost"
            size="md"
            onClick={() => {
              if (file.sourceChatId !== null) {
                onOpenSourceChat(file.sourceChatId, file.fileId);
              }
            }}
            className="ml-auto h-7 gap-1.5 px-2.5 text-[12px]/4"
          >
            <MessageSquareIcon aria-hidden="true" className="size-3.5" />
            Open source chat
          </Button>
        ) : hasDeletedSourceChat ? (
          <span className="ml-auto px-1 text-[11.5px]/4 text-muted-foreground">
            Source conversation deleted
          </span>
        ) : null}
      </div>
    </article>
  );
}
