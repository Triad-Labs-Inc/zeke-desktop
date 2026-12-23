import type { StudioAttachmentRef } from "@zeke/shared";
import { formatFileSize } from "@zeke/shared/fileSizes";
import { studioDisplayTitle } from "@zeke/shared/studioDisplayNames";
import { MessageSquarePlusIcon, PaperclipIcon, XIcon } from "lucide-react";
import { memo } from "react";

/**
 * Calm Studio attachment chip strips with "Start new chat with file" actions.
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
