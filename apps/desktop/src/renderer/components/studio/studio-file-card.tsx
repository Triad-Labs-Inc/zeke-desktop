import type { StudioLibraryFile, StudioLibraryFileVersion, StudioProject } from "@zeke/shared";
import { formatFileSize } from "@zeke/shared/fileSizes";
import { nativeStudioDocumentKindOf, studioDisplayTitle } from "@zeke/shared/studioDisplayNames";
import { studioSnippetCloseSentinel, studioSnippetOpenSentinel } from "@zeke/shared/studioState";
import {
  AlertTriangleIcon,
  CheckIcon,
  MessageSquareIcon,
  MessageSquarePlusIcon,
  RotateCcwIcon,
} from "lucide-react";
import type { ReactNode } from "react";
import type { StudioCopiedFrom } from "../../../studioPrivateCopyIpc.ts";
import type { DownloadFormat } from "../../../downloadFormats.ts";
import { relativeTime } from "../../lib/relativeTime.ts";
import { activeProjectIdOf } from "../../lib/studioProjects.ts";
import type { StudioRenameAmbiguityNotice } from "../../lib/studioStoreTypes.ts";
import { cn } from "../../lib/utils.ts";
import { RowMenu } from "../docs-sidebar-rows.tsx";
import { DownloadItems } from "../download-menu.tsx";
import { Button } from "../ui/button.tsx";
import { Checkbox } from "../ui/checkbox.tsx";
import {
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuSub,
  DropdownMenuSubContent,
  DropdownMenuSubTrigger,
} from "../ui/dropdown-menu.tsx";
import {
  StudioFileKindTile,
  studioFileDisplayKind,
  studioFileKindLabel,
} from "./studio-file-kind.tsx";
import { StudioProjectBadge } from "./studio-project-badge.tsx";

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

/** When a file last changed, quietly: "Updated 18 minutes ago", "Updated yesterday". */
export const studioUpdatedLabel = (iso: string, now: number = Date.now()): string => {
  const parsed = Date.parse(iso);
  return Number.isNaN(parsed) ? "" : `Updated ${relativeTime(parsed, now)}`;
};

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

/**
 * One file in All files (board 07): a scannable row with its kind, its
 * title (a Studio document's, never its `.slides.json` name), project, the
 * chat that made it, when it changed and its size. No revision numbers or
 * version history: earlier states are silent checkpoints an agent can bring
 * back. New chat and the ··· menu (open, show and save, or for Zeke's own
 * files download; move, delete) show on hover or focus. 1px borders only, no coloured stripes.
 */
export function StudioFileCard({
  file,
  versions,
  renameAmbiguity,
  snippet,
  copiedFrom,
  projects = [],
  selected = false,
  selectable = false,
  checked = false,
  onToggleSelect,
  busy = false,
  onPreview,
  onOpenExternal,
  onReveal,
  onSaveCopy,
  onDownload,
  onStartNewChatWithFile,
  onOpenSourceChat,
  onLoadVersions,
  onRestoreVersion,
  onMoveToProject,
  onDelete,
}: {
  readonly file: StudioLibraryFile;
  readonly versions?: ReadonlyArray<StudioLibraryFileVersion> | undefined;
  readonly renameAmbiguity?: StudioRenameAmbiguityNotice | undefined;
  readonly snippet?: string | null | undefined;
  /** Where the file was copied from, for a private copy of a Space document (board E30). */
  readonly copiedFrom?: StudioCopiedFrom | undefined;
  /** The active projects, for the badge and Move to project. */
  readonly projects?: ReadonlyArray<StudioProject>;
  readonly selected?: boolean;
  readonly selectable?: boolean;
  readonly checked?: boolean;
  readonly onToggleSelect?: ((fileId: string) => void) | undefined;
  readonly busy?: boolean;
  readonly onPreview: (fileId: string, versionNumber?: number | null) => void;
  readonly onOpenExternal: (fileId: string, versionNumber?: number) => Promise<unknown>;
  readonly onReveal: (fileId: string, versionNumber?: number) => Promise<unknown>;
  readonly onSaveCopy: (fileId: string, versionNumber?: number) => Promise<unknown>;
  readonly onDownload: (fileId: string, format: DownloadFormat) => Promise<unknown>;
  readonly onStartNewChatWithFile: (fileId: string) => Promise<unknown>;
  readonly onOpenSourceChat: (chatId: string, fileId: string) => void;
  /** The file's saved copy, read only when a rename needs it put back. */
  readonly onLoadVersions: (fileId: string) => Promise<ReadonlyArray<StudioLibraryFileVersion>>;
  readonly onRestoreVersion: (fileId: string, versionNumber: number) => Promise<unknown>;
  readonly onMoveToProject?: ((fileId: string, projectId: string | null) => void) | undefined;
  /** Asks to delete the file; the host confirms first. */
  readonly onDelete?: ((fileId: string, title: string) => void) | undefined;
}) {
  const title = studioDisplayTitle(file);
  const kind = studioFileDisplayKind(file);
  const updatedLabel = studioUpdatedLabel(file.updatedAt);
  // A Studio document's size is its stored data's, which says nothing to the person.
  const zekeKind = nativeStudioDocumentKindOf(file.relativePath);
  const showsSize = zekeKind === null;
  const projectId = activeProjectIdOf(file.projectId, projects);
  const project =
    projectId === null ? undefined : projects.find((entry) => entry.projectId === projectId);
  const hasDeletedSourceChat =
    file.sourceChatId === null && (file.sourceChatTitle !== null || file.origin === "generated");

  // Rename trouble puts the latest saved copy back where the file was.
  const handleRestoreSavedCopy = async () => {
    const loaded =
      versions !== undefined && versions.length > 0 ? versions : await onLoadVersions(file.fileId);
    const latest = loaded[0]?.versionNumber;
    if (latest !== undefined) {
      await onRestoreVersion(file.fileId, latest);
    }
  };

  return (
    <article
      aria-label={`File: ${title}`}
      data-studio-file-row=""
      className={cn(
        "group/file flex flex-col gap-2 rounded-lg border bg-card px-3 py-2 text-detail transition-colors hover:bg-accent/30 dark:hover:bg-accent",
        selected || checked ? "border-ring ring-1 ring-ring" : "border-border",
      )}
    >
      <div className="flex min-w-0 items-center gap-3">
        {selectable ? (
          <Checkbox
            aria-label={`Select ${title}`}
            checked={checked}
            disabled={busy}
            onCheckedChange={() => onToggleSelect?.(file.fileId)}
          />
        ) : null}
        <StudioFileKindTile kind={kind} />
        <div className="flex min-w-0 flex-1 flex-col">
          <div className="flex min-w-0 items-center gap-1.5">
            <button
              type="button"
              onClick={() => onPreview(file.fileId, null)}
              className="min-w-0 truncate text-left font-medium text-foreground hover:underline focus-visible:outline-2 focus-visible:outline-ring"
            >
              {title}
            </button>
            {project !== undefined ? (
              <span
                data-studio-file-project=""
                className="inline-flex max-w-40 shrink-0 items-center gap-1 rounded-full bg-muted/70 py-0.5 pr-2 pl-0.5 text-xs text-foreground/80"
              >
                <StudioProjectBadge name={project.name} tintIndex={project.tintIndex} />
                <span className="truncate">{project.name}</span>
              </span>
            ) : null}
          </div>
          <p className="flex min-w-0 items-center gap-1 truncate text-xs text-muted-foreground">
            <span className="shrink-0">{studioFileKindLabel[kind]}</span>
            {updatedLabel.length > 0 ? <span className="shrink-0">· {updatedLabel}</span> : null}
            {showsSize ? (
              <span className="shrink-0">· {formatFileSize(file.sizeBytes)}</span>
            ) : null}
            {copiedFrom === undefined ? null : (
              <span className="truncate">
                {` · copied from ${copiedFrom.spaceName === "" ? "a document" : copiedFrom.spaceName}`}
                {copiedWhen(copiedFrom.copiedAt) === ""
                  ? ""
                  : ` ${copiedWhen(copiedFrom.copiedAt)}`}
              </span>
            )}
            {file.sourceChatId !== null ? (
              <>
                <span aria-hidden="true" className="shrink-0">
                  ·
                </span>
                <button
                  type="button"
                  aria-label="Open its thread"
                  title={
                    file.sourceChatTitle !== null
                      ? `Open ${file.sourceChatTitle}`
                      : "Open its thread"
                  }
                  onClick={() => {
                    if (file.sourceChatId !== null) {
                      onOpenSourceChat(file.sourceChatId, file.fileId);
                    }
                  }}
                  className="inline-flex min-w-0 items-center gap-1 rounded-sm hover:text-foreground hover:underline focus-visible:outline-2 focus-visible:outline-ring"
                >
                  <MessageSquareIcon aria-hidden="true" className="size-3 shrink-0" />
                  <span className="truncate">{file.sourceChatTitle ?? "Its thread"}</span>
                </button>
              </>
            ) : hasDeletedSourceChat ? (
              <>
                <span aria-hidden="true" className="shrink-0">
                  ·
                </span>
                <span className="truncate">Its thread was deleted</span>
              </>
            ) : null}
          </p>
          {snippet !== undefined && snippet !== null && snippet.length > 0 ? (
            <p className="mt-0.5 line-clamp-2 text-xs text-muted-foreground">
              {renderStudioSearchSnippet(snippet)}
            </p>
          ) : null}
        </div>

        <div
          data-studio-file-actions=""
          className="flex shrink-0 items-center gap-1 opacity-0 transition-opacity group-focus-within/file:opacity-100 group-hover/file:opacity-100 has-aria-expanded:opacity-100"
        >
          <Button
            type="button"
            variant="outline"
            size="sm"
            disabled={busy}
            aria-label={`New thread with ${title}`}
            onClick={() => {
              void onStartNewChatWithFile(file.fileId);
            }}
          >
            <MessageSquarePlusIcon aria-hidden="true" />
            New thread
          </Button>
          <RowMenu
            label={`Actions for ${title}`}
            align="end"
            contentClassName="w-56"
            className="size-7 text-muted-foreground [&_svg]:size-4"
          >
            {(then) => (
              <>
                {zekeKind === null ? (
                  <>
                    <DropdownMenuItem
                      disabled={busy}
                      onSelect={() => {
                        void onOpenExternal(file.fileId);
                      }}
                    >
                      Open in app
                    </DropdownMenuItem>
                    <DropdownMenuItem
                      disabled={busy}
                      onSelect={() => {
                        void onReveal(file.fileId);
                      }}
                    >
                      Show in Finder
                    </DropdownMenuItem>
                    <DropdownMenuItem
                      disabled={busy}
                      onSelect={() => {
                        void onSaveCopy(file.fileId);
                      }}
                    >
                      Save a copy
                    </DropdownMenuItem>
                  </>
                ) : (
                  <>
                    <DownloadItems
                      kind={zekeKind}
                      disabled={busy}
                      onDownload={(format) => void onDownload(file.fileId, format)}
                    />
                    {onMoveToProject === undefined ? null : <DropdownMenuSeparator />}
                  </>
                )}
                {onMoveToProject !== undefined ? (
                  <DropdownMenuSub>
                    <DropdownMenuSubTrigger>Move to project</DropdownMenuSubTrigger>
                    <DropdownMenuSubContent aria-label="Move to project" className="w-56">
                      {projects.map((entry) => (
                        <DropdownMenuItem
                          key={entry.projectId}
                          label={entry.name}
                          disabled={entry.projectId === projectId}
                          onSelect={() => onMoveToProject(file.fileId, entry.projectId)}
                        >
                          <StudioProjectBadge name={entry.name} tintIndex={entry.tintIndex} />
                          <span className="min-w-0 flex-1 truncate">{entry.name}</span>
                          {entry.projectId === projectId ? (
                            <CheckIcon aria-hidden="true" className="text-muted-foreground" />
                          ) : null}
                        </DropdownMenuItem>
                      ))}
                      {projects.length > 0 ? <DropdownMenuSeparator /> : null}
                      <DropdownMenuItem
                        label="No project"
                        disabled={projectId === null}
                        onSelect={() => onMoveToProject(file.fileId, null)}
                      >
                        <span className="min-w-0 flex-1 truncate">No project</span>
                        {projectId === null ? (
                          <CheckIcon aria-hidden="true" className="text-muted-foreground" />
                        ) : null}
                      </DropdownMenuItem>
                    </DropdownMenuSubContent>
                  </DropdownMenuSub>
                ) : null}
                {onDelete !== undefined ? (
                  <>
                    <DropdownMenuSeparator />
                    <DropdownMenuItem
                      variant="destructive"
                      disabled={busy}
                      onSelect={() => then(() => onDelete(file.fileId, title))}
                    >
                      Delete
                    </DropdownMenuItem>
                  </>
                ) : null}
              </>
            )}
          </RowMenu>
        </div>
      </div>

      {renameAmbiguity !== undefined ? (
        <div
          role="status"
          className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-border bg-muted/40 px-3 py-2 text-xs text-foreground"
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
                  ? ` Found: ${renameAmbiguity.candidateNames.map((name) => studioDisplayTitle(name)).join(", ")}.`
                  : ""}
              </p>
            </div>
          </div>
          <Button
            type="button"
            variant="secondary"
            size="sm"
            disabled={busy}
            onClick={() => {
              void handleRestoreSavedCopy();
            }}
            className="shrink-0"
          >
            <RotateCcwIcon aria-hidden="true" className="size-3.5" />
            Restore saved copy
          </Button>
        </div>
      ) : null}
    </article>
  );
}
