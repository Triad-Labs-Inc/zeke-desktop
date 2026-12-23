import type { StudioAttachmentRef, StudioLibraryFile } from "@zeke/shared";
import { formatFileSize } from "@zeke/shared/fileSizes";
import { studioDisplayTitle } from "@zeke/shared/studioDisplayNames";
import { EyeIcon, FileTextIcon, MessageSquarePlusIcon, PaperclipIcon, XIcon } from "lucide-react";
import { memo } from "react";
import { Button } from "../ui/button.tsx";
import { StudioFileListToggle, useCollapsedFiles } from "./studio-file-list-toggle.tsx";

/**
 * Calm Studio attachment and captured-file chip strips with "Start new chat
 * with file" actions. Plain React — ZERO Effect or primitive UI library imports.
 */

export const StudioPendingAttachmentChips = memo(function StudioPendingAttachmentChips({
  attachments,
  disabled,
  onRemove,
}: {
  readonly attachments: ReadonlyArray<StudioAttachmentRef>;
  readonly disabled: boolean;
  readonly onRemove: (relativePath: string) => void;
}) {
  if (attachments.length === 0) {
    return null;
  }
  return (
    <div aria-label="Attached files" className="flex flex-wrap items-center gap-1.5">
      {attachments.map((att) => (
        <span
          key={att.fileId ?? att.relativePath}
          className="inline-flex max-w-full items-center gap-1.5 rounded-lg border border-border bg-muted/40 px-2 py-1 text-[12px]/4 text-foreground"
        >
          <PaperclipIcon aria-hidden="true" className="size-3 shrink-0 text-muted-foreground" />
          <span className="max-w-[200px] truncate">{studioDisplayTitle(att.name)}</span>
          <span className="shrink-0 text-[11px]/4 text-muted-foreground">
            {formatFileSize(att.sizeBytes)}
          </span>
          <button
            type="button"
            disabled={disabled}
            aria-label={`Remove ${studioDisplayTitle(att.name)}`}
            onClick={() => onRemove(att.relativePath)}
            className="inline-flex size-4 shrink-0 items-center justify-center rounded text-muted-foreground hover:bg-muted hover:text-foreground disabled:opacity-50"
          >
            <XIcon aria-hidden="true" className="size-3" />
          </button>
        </span>
      ))}
    </div>
  );
});

export const StudioMessageAttachmentChips = memo(function StudioMessageAttachmentChips({
  attachments,
  disabled,
  onStartNewChatWithFile,
  onPreviewFile,
}: {
  readonly attachments: ReadonlyArray<StudioAttachmentRef>;
  readonly disabled: boolean;
  readonly onStartNewChatWithFile: (fileId: string) => Promise<unknown>;
  readonly onPreviewFile?: (fileId: string) => void;
}) {
  if (attachments.length === 0) {
    return null;
  }
  return (
    <div className="mt-2 flex flex-wrap gap-1.5">
      {attachments.map((att) => (
        <div
          key={att.fileId ?? att.relativePath}
          className="inline-flex max-w-full items-center gap-1.5 rounded-lg border border-border bg-background/80 px-2 py-1 text-[12px]/4 text-foreground"
        >
          <PaperclipIcon aria-hidden="true" className="size-3 shrink-0 text-muted-foreground" />
          {att.fileId !== undefined && onPreviewFile !== undefined ? (
            <button
              type="button"
              onClick={() => {
                if (att.fileId !== undefined) {
                  onPreviewFile(att.fileId);
                }
              }}
              className="max-w-[200px] truncate text-left hover:underline"
            >
              {studioDisplayTitle(att.name)}
            </button>
          ) : (
            <span className="max-w-[200px] truncate">{studioDisplayTitle(att.name)}</span>
          )}
          <span className="shrink-0 text-[11px]/4 text-muted-foreground">
            {formatFileSize(att.sizeBytes)}
          </span>
          {att.fileId !== undefined ? (
            <button
              type="button"
              disabled={disabled}
              aria-label={`Start new chat with ${studioDisplayTitle(att.name)}`}
              title="Start new chat with file"
              onClick={() => {
                if (att.fileId !== undefined) {
                  void onStartNewChatWithFile(att.fileId);
                }
              }}
              className="inline-flex items-center gap-1 rounded px-1 py-0.5 text-[11px]/4 text-muted-foreground hover:bg-muted hover:text-foreground disabled:opacity-50"
            >
              <MessageSquarePlusIcon aria-hidden="true" className="size-3" />
              <span>New chat</span>
            </button>
          ) : null}
        </div>
      ))}
    </div>
  );
});

export const StudioChatFilesBar = memo(function StudioChatFilesBar({
  files,
  disabled,
  onStartNewChatWithFile,
  onPreviewFile,
  onExpand,
}: {
  readonly files: ReadonlyArray<StudioLibraryFile>;
  readonly disabled: boolean;
  readonly onStartNewChatWithFile: (fileId: string) => Promise<unknown>;
  readonly onPreviewFile?: (fileId: string) => void;
  readonly onExpand: () => void;
}) {
  const { shown, hiddenCount, expanded, toggle } = useCollapsedFiles(files, onExpand);
  if (files.length === 0) {
    return null;
  }
  return (
    <section
      aria-label="Conversation files"
      className="rounded-xl border border-border bg-muted/20 px-3 py-2.5"
    >
      <div className="mb-1.5 flex items-center justify-between gap-2">
        <span className="text-[12px]/4 font-medium text-muted-foreground">
          Saved to your library ({files.length})
        </span>
        <StudioFileListToggle hiddenCount={hiddenCount} expanded={expanded} onToggle={toggle} />
      </div>
      <div className="flex flex-wrap gap-1.5">
        {shown.map((file) => {
          const title = studioDisplayTitle(file);
          return (
            <div
              key={file.fileId}
              className="inline-flex max-w-full items-center gap-1.5 rounded-lg border border-border bg-card px-2 py-1 text-[12px]/4 text-foreground"
            >
              <FileTextIcon
                aria-hidden="true"
                className="size-3.5 shrink-0 text-muted-foreground"
              />
              {onPreviewFile !== undefined ? (
                <button
                  type="button"
                  onClick={() => onPreviewFile(file.fileId)}
                  className="max-w-[220px] truncate text-left hover:underline"
                >
                  {title}
                </button>
              ) : (
                <span className="max-w-[220px] truncate">{title}</span>
              )}
              <span className="shrink-0 text-[11px]/4 text-muted-foreground">
                {formatFileSize(file.sizeBytes)}
              </span>
              {onPreviewFile !== undefined ? (
                <Button
                  type="button"
                  variant="ghost"
                  size="md"
                  aria-label={`Preview ${title}`}
                  onClick={() => onPreviewFile(file.fileId)}
                  className="h-5 gap-1 px-1.5 text-[11px]/4 text-muted-foreground hover:text-foreground"
                >
                  <EyeIcon aria-hidden="true" className="size-3" />
                  Preview
                </Button>
              ) : null}
              <Button
                type="button"
                variant="ghost"
                size="md"
                disabled={disabled}
                aria-label={`Start new chat with ${title}`}
                onClick={() => {
                  void onStartNewChatWithFile(file.fileId);
                }}
                className="h-5 gap-1 px-1.5 text-[11px]/4 text-muted-foreground hover:text-foreground"
              >
                <MessageSquarePlusIcon aria-hidden="true" className="size-3" />
                New chat with file
              </Button>
            </div>
          );
        })}
      </div>
    </section>
  );
});
