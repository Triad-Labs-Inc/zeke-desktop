import { DocEditor, type DocImageAdapter, type DocLinkPreviewAdapter } from "@zeke/doc-editor";
import { type DocKind, docKindNounOf } from "@zeke/shared/docRules";
import { XIcon } from "lucide-react";
import { type ReactNode, useState } from "react";
import { windowLocale } from "../lib/days.ts";
import { docTitleOf } from "../lib/docsSidebar.ts";
import { relativeTime } from "../lib/relativeTime.ts";
import type { DocVersionPreview, DocVersionsController } from "../lib/useDocVersions.ts";
import { useNow } from "../lib/useNow.ts";
import { cn } from "../lib/utils.ts";
import { Notice } from "./notice.tsx";
import { Button } from "./ui/button.tsx";

/**
 * A document's History, beside it like the comments (`DocCommentsPanel`):
 * 332 wide, a 44-high header ("History" and ×), then the versions the
 * server kept, newest first. Picking one shows it read-only in place of
 * the document (`VersionPreviewFrame`: a doc's editor, a workbook's
 * grid). Editors only (`edit` role). Nothing here knows the kind.
 *
 * A version is never written over the document: the one way to use it is
 * to open it as a new one.
 */

const versionTimeFormat = new Intl.DateTimeFormat(windowLocale, {
  day: "numeric",
  month: "short",
  year: "numeric",
  hour: "numeric",
  minute: "2-digit",
});

/** "12 Dec 2026, 10:00", for an ISO 8601 instant. */
export const versionTimeOf = (iso: string) => {
  const then = Date.parse(iso);
  return Number.isNaN(then) ? "" : versionTimeFormat.format(new Date(then));
};

export function DocHistoryPanel({
  versions,
  currentTitle,
  onClose,
  footnote,
}: {
  versions: DocVersionsController;
  /** The doc's title now: a version's title shows only when it differs. */
  currentTitle: string;
  onClose: () => void;
  /** A quiet line under the versions, such as how to bring back what a deck lost (B15). */
  footnote?: string;
}) {
  const now = useNow(60_000);
  return (
    <aside
      aria-label="History"
      className="flex w-[332px] shrink-0 flex-col border-l border-border bg-background"
    >
      <header className="flex h-11 shrink-0 items-center justify-between gap-2 border-b border-border px-3">
        <h2 className="px-1 text-[13.5px]/[18px] font-semibold text-foreground">History</h2>
        <button
          type="button"
          aria-label="Close history"
          onClick={onClose}
          className="flex size-[26px] shrink-0 items-center justify-center rounded-md text-muted-foreground hover:bg-accent focus-visible:outline-2 focus-visible:outline-ring"
        >
          <XIcon aria-hidden="true" className="size-[15px]" strokeWidth={2.2} />
        </button>
      </header>
      <div className="flex min-h-0 flex-1 flex-col gap-1 overflow-y-auto px-2 py-3">
        {versions.loading ? (
          <p role="status" className="px-2 text-[13px]/[18px] text-muted-foreground">
            Loading history…
          </p>
        ) : versions.error !== null ? (
          <div className="flex flex-col items-start gap-2 px-2 text-[13px]/[18px]">
            <Notice text={versions.error} />
            <Button variant="outline" size="md" onClick={versions.reload}>
              Try again
            </Button>
          </div>
        ) : versions.versions.length === 0 ? (
          <p className="px-2 text-[13px]/[18px] text-muted-foreground">No older versions yet.</p>
        ) : (
          <ul aria-label="Versions" className="flex flex-col gap-0.5">
            {versions.versions.map((version) => {
              const selected = version.id === versions.selectedId;
              const then = Date.parse(version.createdAt);
              const titled = version.title !== currentTitle;
              return (
                <li key={version.id}>
                  <button
                    type="button"
                    aria-current={selected ? "true" : undefined}
                    onClick={() => versions.select(selected ? null : version.id)}
                    className={cn(
                      "flex w-full flex-col items-start gap-0.5 rounded-md px-2 py-1.5 text-left hover:bg-accent focus-visible:outline-2 focus-visible:outline-ring",
                      selected && "bg-accent",
                    )}
                  >
                    <span className="text-[13px]/[18px] font-medium text-foreground">
                      {Number.isNaN(then) ? "Saved" : relativeTime(then, now)}
                      <span className="font-normal text-muted-foreground">
                        {" · "}
                        {versionTimeOf(version.createdAt)}
                      </span>
                    </span>
                    <span className="text-xs/4 text-muted-foreground">
                      Version {version.versionNumber}
                    </span>
                    {titled ? (
                      <span className="w-full truncate text-xs/4 text-muted-foreground">
                        {docTitleOf(version.title)}
                      </span>
                    ) : null}
                  </button>
                </li>
              );
            })}
          </ul>
        )}
      </div>
      {footnote === undefined ? null : (
        <p className="shrink-0 border-t border-border px-4 py-3 text-xs/4 text-muted-foreground">
          {footnote}
        </p>
      )}
    </aside>
  );
}

/**
 * The selected version in place of the open document, whatever its kind:
 * a strip with when it was kept, Back to current, and "Open as a new
 * doc" (or sheet, or deck); a refused copy's reason under it; then, once
 * read, `children` draws the version's own `Y.Doc`, read-only. There is
 * nothing to restore a version over the document with.
 */
export function VersionPreviewFrame({
  preview,
  kind,
  onBack,
  onOpenAsNew,
  children,
}: {
  preview: DocVersionPreview;
  kind: DocKind;
  onBack: () => void;
  /** Makes the new document and opens it; answers why not, or `null`. */
  onOpenAsNew: (versionId: string) => Promise<string | null>;
  /** The read version, read-only. */
  children: (ready: DocVersionPreview & { readonly status: "ready" }) => ReactNode;
}) {
  const [copying, setCopying] = useState(false);
  const [copyError, setCopyError] = useState<{ readonly versionId: string; text: string } | null>(
    null,
  );
  const shownError = copyError?.versionId === preview.versionId ? copyError.text : null;
  const openAsNew = () => {
    const versionId = preview.versionId;
    setCopying(true);
    setCopyError(null);
    void onOpenAsNew(versionId).then((error) => {
      setCopying(false);
      if (error !== null) {
        setCopyError({ versionId, text: error });
      }
    });
  };
  const ready = preview.status === "ready" ? preview : null;
  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <div
        role="region"
        aria-label="Older version"
        className="flex shrink-0 flex-wrap items-center justify-between gap-3 border-y border-border bg-muted px-6 py-2"
      >
        <p className="min-w-0 text-[13px]/5 text-foreground">
          {ready === null
            ? "Viewing an older version"
            : `Viewing version from ${versionTimeOf(ready.version.createdAt)}`}
        </p>
        <div className="flex shrink-0 items-center gap-2">
          <Button variant="outline" size="md" onClick={onBack}>
            Back to current
          </Button>
          <Button size="md" disabled={ready === null || copying} onClick={openAsNew}>
            {copying ? "Opening…" : `Open as a new ${docKindNounOf(kind)}`}
          </Button>
        </div>
      </div>
      {shownError === null ? null : (
        <div className="px-6 pt-3 text-[13px]/5">
          <Notice text={shownError} />
        </div>
      )}
      {preview.status === "loading" ? (
        <p role="status" className="px-6 pt-7 text-[13px]/5 text-muted-foreground">
          Opening this version…
        </p>
      ) : preview.status === "error" ? (
        <div className="px-6 pt-7 text-[13px]/5">
          <Notice text={preview.message} />
        </div>
      ) : (
        children(preview)
      )}
    </div>
  );
}

/**
 * A doc's selected version (`VersionPreviewFrame`): its title and body,
 * read-only, from its own `Y.Doc` (never the open doc's), with no
 * comments. Its images and link previews draw through read-only adapters:
 * they open large, save and copy, and add nothing.
 */
export function DocVersionPreviewView({
  preview,
  onBack,
  onOpenAsNewDoc,
  onOpenLink,
  imageAdapter,
  linkPreviewAdapter,
}: {
  preview: DocVersionPreview;
  onOpenLink: (href: string) => void;
  /** Draws and opens images; never uploads. */
  imageAdapter: DocImageAdapter;
  /** Reads previews the doc lists; never resolves a link. */
  linkPreviewAdapter: DocLinkPreviewAdapter;
  onBack: () => void;
  /** Makes the new doc and opens it; answers why not, or `null`. */
  onOpenAsNewDoc: (versionId: string) => Promise<string | null>;
}) {
  return (
    <VersionPreviewFrame preview={preview} kind="doc" onBack={onBack} onOpenAsNew={onOpenAsNewDoc}>
      {(ready) => (
        <div className="flex min-h-0 flex-1 flex-col overflow-y-auto">
          <div className="px-6 pt-7 pb-24">
            <article className="mx-auto flex w-full max-w-[680px] flex-col gap-4">
              <h1 className="w-full font-display text-[34px]/[42px] font-bold tracking-[-0.01em] text-foreground wrap-anywhere">
                {docTitleOf(ready.version.title)}
              </h1>
              <DocEditor
                key={ready.versionId}
                ydoc={ready.ydoc}
                mode="view"
                showComments={false}
                onOpenLink={onOpenLink}
                imageAdapter={imageAdapter}
                linkPreviewAdapter={linkPreviewAdapter}
              />
            </article>
          </div>
        </div>
      )}
    </VersionPreviewFrame>
  );
}
