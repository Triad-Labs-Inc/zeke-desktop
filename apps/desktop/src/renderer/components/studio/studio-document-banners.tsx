import { AlertTriangleIcon, RefreshCwIcon, XIcon } from "lucide-react";
import { memo } from "react";
import { Button } from "../ui/button.tsx";

/**
 * Studio's banners for a document that could not save: another writer, such
 * as an agent, saved first, or the save failed. Sheets, decks and private docs
 * share them so all read the same.
 */

export type StudioDocumentNoun = "sheet" | "deck" | "doc";

export interface StudioConflictBannerProps {
  /** What changed, in the banner's words: "sheet", "deck" or "doc". */
  readonly documentNoun: StudioDocumentNoun;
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
        <AlertTriangleIcon
          aria-hidden="true"
          className="size-4 shrink-0 text-amber-600 dark:text-amber-300"
        />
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
  readonly documentNoun: StudioDocumentNoun;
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
 * computer's own record, under its name (board E29): "Published to Q1
 * planning on 17 Dec". Opens the Space's copy where it can be opened.
 */
export const StudioPublishedNote = memo(function StudioPublishedNote({
  spaceName,
  publishedWhen,
  onOpen,
}: {
  readonly spaceName: string;
  readonly publishedWhen: string;
  /** Opens the Space's copy; left out where it cannot be opened from here. */
  readonly onOpen?: (() => void) | undefined;
}) {
  const where = spaceName === "" ? "a Space" : spaceName;
  const text = `Published to ${where}${publishedWhen === "" ? "" : ` on ${publishedWhen}`}`;
  return (
    <span role="status" data-testid="studio-published-note" className="min-w-0 truncate">
      {onOpen === undefined ? (
        text
      ) : (
        <button
          type="button"
          title="Open the copy in the Space"
          onClick={onOpen}
          className="max-w-full truncate rounded-sm underline-offset-2 outline-none hover:text-foreground hover:underline focus-visible:ring-2 focus-visible:ring-ring"
        >
          {text}
        </button>
      )}
    </span>
  );
});
