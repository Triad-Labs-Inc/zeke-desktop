import { AlertTriangleIcon, RefreshCwIcon, XIcon } from "lucide-react";
import { memo } from "react";
import { Button } from "../ui/button.tsx";

/**
 * Studio's banners for a document that could not save: another writer, such
 * as an agent, saved first, or the save failed. Sheets and decks share them so
 * both read the same.
 */

export interface StudioConflictBannerProps {
  /** What changed, in the banner's words: "sheet" or "deck". */
  readonly documentNoun: "sheet" | "deck";
  readonly message: string;
  readonly latestVersionNumber: number | undefined;
  readonly onReloadLatest: () => void;
  /** Null when the edit cannot be put on top of the latest version. */
  readonly onReapplyEdit: (() => void) | null;
  readonly onDismiss: () => void;
}

export const StudioConflictBanner = memo(function StudioConflictBanner({
  documentNoun,
  message,
  latestVersionNumber,
  onReloadLatest,
  onReapplyEdit,
  onDismiss,
}: StudioConflictBannerProps) {
  return (
    <div
      role="alert"
      data-testid={`${documentNoun}s-conflict-banner`}
      className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-b border-border bg-amber-500/10 px-3 py-2 text-[12px]/4 text-foreground"
    >
      <div className="flex min-w-0 items-center gap-2">
        <AlertTriangleIcon aria-hidden="true" className="size-4 shrink-0 text-amber-600" />
        <span className="min-w-0">
          {message.includes("earlier undo/redo")
            ? message
            : latestVersionNumber !== undefined
              ? onReapplyEdit !== null
                ? `This ${documentNoun} changed to v${latestVersionNumber} while you were editing. Reload to see the latest version, or reapply your edit on top.`
                : `This ${documentNoun} changed to v${latestVersionNumber} while you were editing. Reload to see the latest version.`
              : message}
        </span>
      </div>
      <div className="flex shrink-0 items-center gap-1.5">
        <Button
          type="button"
          variant="default"
          size="md"
          onClick={onReloadLatest}
          className="h-6 gap-1 px-2 text-[11px] [&_svg]:size-3"
        >
          <RefreshCwIcon aria-hidden="true" />
          Reload latest
        </Button>
        {latestVersionNumber !== undefined && onReapplyEdit !== null ? (
          <Button
            type="button"
            variant="outline"
            size="md"
            onClick={onReapplyEdit}
            className="h-6 px-2 text-[11px]"
          >
            Reapply edit
          </Button>
        ) : null}
        <Button
          type="button"
          variant="ghost"
          size="md"
          aria-label="Dismiss conflict"
          onClick={onDismiss}
          className="size-6 p-0 [&_svg]:size-3.5"
        >
          <XIcon aria-hidden="true" />
        </Button>
      </div>
    </div>
  );
});

export const StudioErrorBanner = memo(function StudioErrorBanner({
  documentNoun,
  message,
  onDismiss,
}: {
  readonly documentNoun: "sheet" | "deck";
  readonly message: string;
  readonly onDismiss: () => void;
}) {
  return (
    <div
      role="alert"
      data-testid={`${documentNoun}s-error-banner`}
      className="flex shrink-0 items-center justify-between gap-2 border-b border-border bg-destructive/10 px-3 py-1.5 text-[12px]/4 text-destructive"
    >
      <span>{message}</span>
      <Button
        type="button"
        variant="ghost"
        size="md"
        aria-label="Dismiss error"
        onClick={onDismiss}
        className="size-6 p-0 [&_svg]:size-3.5"
      >
        <XIcon aria-hidden="true" />
      </Button>
    </div>
  );
});

/**
 * Where and when a Studio document was published into a Space, from this
 * computer's own record. The two copies are independent, which it says, so
 * nobody expects edits here to reach the Space.
 */
export const StudioPublishedNote = memo(function StudioPublishedNote({
  documentNoun,
  spaceName,
  publishedWhen,
  onOpen,
}: {
  readonly documentNoun: string;
  readonly spaceName: string;
  readonly publishedWhen: string;
  /** Opens the Space's copy; left out where it cannot be opened from here. */
  readonly onOpen?: (() => void) | undefined;
}) {
  const where = spaceName === "" ? "a Space" : spaceName;
  return (
    <div
      role="status"
      data-testid="studio-published-note"
      className="flex min-w-0 flex-1 items-center gap-2 text-[12px]/4 text-muted-foreground"
    >
      <span className="min-w-0 truncate">
        {`Published to ${where}${publishedWhen === "" ? "" : ` on ${publishedWhen}`}. That copy is separate: changes to this ${documentNoun} don't sync to it.`}
      </span>
      {onOpen === undefined ? null : (
        <Button
          type="button"
          variant="ghost"
          size="md"
          onClick={onOpen}
          className="h-6 shrink-0 px-2 text-[11px]"
        >
          Open in Space
        </Button>
      )}
    </div>
  );
});
