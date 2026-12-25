import type { StudioAttachmentRef } from "@zeke/shared";
import { formatFileSize } from "@zeke/shared/fileSizes";
import { studioDisplayTitle } from "@zeke/shared/studioDisplayNames";
import { MessageSquarePlusIcon, PaperclipIcon, XIcon } from "lucide-react";
import { memo } from "react";

/**
 * Calm Studio attachment chip strips with "Start a new thread with this file" actions.
 * Plain React — ZERO Effect or primitive UI library imports.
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
          className="inline-flex max-w-full items-center gap-1.5 rounded-sm border border-border bg-card-fill px-2 py-1 text-xs text-foreground"
        >
          <PaperclipIcon aria-hidden="true" className="size-3 shrink-0 text-muted-foreground" />
          <span className="max-w-[200px] truncate">{studioDisplayTitle(att.name)}</span>
          <span className="shrink-0 text-xs text-muted-foreground @max-[14rem]:hidden">
            {formatFileSize(att.sizeBytes)}
          </span>
          <button
            type="button"
            disabled={disabled}
            aria-label={`Remove ${studioDisplayTitle(att.name)}`}
            onClick={() => onRemove(att.relativePath)}
            className="-my-1 -mr-1 inline-flex size-6 shrink-0 items-center justify-center rounded-xs text-muted-foreground hover:bg-accent hover:text-foreground focus-visible:outline-2 focus-visible:outline-ring disabled:opacity-50"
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
          className="inline-flex max-w-full items-center gap-1.5 rounded-sm border border-border bg-background px-2 py-1 dark:border-border-strong dark:bg-quiet-button text-xs text-foreground"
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
              className="min-h-6 max-w-[200px] truncate rounded-xs text-left hover:underline focus-visible:outline-2 focus-visible:outline-ring"
            >
              {studioDisplayTitle(att.name)}
            </button>
          ) : (
            <span className="max-w-[200px] truncate">{studioDisplayTitle(att.name)}</span>
          )}
          <span className="shrink-0 text-xs text-muted-foreground">
            {formatFileSize(att.sizeBytes)}
          </span>
          {att.fileId !== undefined ? (
            <button
              type="button"
              disabled={disabled}
              aria-label={`Start a new thread with ${studioDisplayTitle(att.name)}`}
              title="Start a new thread with this file"
              onClick={() => {
                if (att.fileId !== undefined) {
                  void onStartNewChatWithFile(att.fileId);
                }
              }}
              className="inline-flex min-h-6 shrink-0 items-center gap-1 rounded-xs px-1 text-xs text-muted-foreground hover:bg-accent hover:text-foreground focus-visible:outline-2 focus-visible:outline-ring disabled:opacity-50"
            >
              <MessageSquarePlusIcon aria-hidden="true" className="size-3" />
              <span>New thread</span>
            </button>
          ) : null}
        </div>
      ))}
    </div>
  );
});
