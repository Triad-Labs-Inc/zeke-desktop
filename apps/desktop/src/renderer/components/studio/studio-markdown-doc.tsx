import { DocEditor } from "@zeke/doc-editor";
import { markdownToDoc } from "@zeke/doc-format/markdown";
import type { StudioScope } from "@zeke/shared";
import { memo, useMemo } from "react";
import * as Y from "yjs";
import type { StudioLibraryFilePreviewPayload } from "../../../studioIpc.ts";
import { studioMarkdownKind, studioMarkdownNotes } from "../../../studioPublishKinds.ts";
import { TextPreview } from "../file-preview/text-preview.tsx";
import { openStudioDocLink, studioDocTitleClass } from "./studio-doc-parts.ts";
import { StudioPublishBar } from "./studio-publish-bar.tsx";

/**
 * A Markdown file in Studio's preview pane, shown as the Zeke doc it makes,
 * with Publish to a Space. Publishing sends the same doc
 * (`main/studio/studioMarkdownDoc.ts`), so what is read here is what arrives.
 *
 * It is read-only: the file stays the one saved copy, which the agent keeps
 * working on, and a doc cannot be turned back into it without losing some of
 * it (`markdownDoc.ts`).
 */
export const StudioMarkdownDoc = memo(function StudioMarkdownDoc({
  payload,
  name,
  scope,
  onRefresh,
}: {
  readonly payload: StudioLibraryFilePreviewPayload;
  /** The file's name without its extension: the title of a file that opens with none. */
  readonly name: string;
  readonly scope: StudioScope | null;
  /** Reads the file again, in place. */
  readonly onRefresh: () => Promise<void>;
}) {
  // Keyed by the words, not the bytes: a refresh that changed nothing keeps the place.
  const text = useMemo(() => new TextDecoder().decode(payload.bytes), [payload.bytes]);
  const shown = useMemo(() => {
    const doc = markdownToDoc(text);
    if (doc === null) {
      return null;
    }
    const ydoc = new Y.Doc();
    Y.applyUpdate(ydoc, doc.update);
    return { ydoc, title: doc.title, notes: studioMarkdownNotes(doc.leftOut) };
  }, [text]);
  const title = shown?.title ?? name;
  const sha256 = "contentSha256" in payload ? payload.contentSha256 : undefined;
  const content = useMemo(
    () => (sha256 === undefined ? undefined : { sha256, refresh: onRefresh }),
    [sha256, onRefresh],
  );

  return (
    <div data-testid="studio-markdown-doc" className="flex min-h-0 flex-1 flex-col">
      {/* Publishing reads the latest saved version, so only it offers to. */}
      {payload.isLatest ? (
        <StudioPublishBar
          fileId={payload.fileId}
          documentKind={studioMarkdownKind}
          title={title}
          scope={scope}
          notes={shown?.notes ?? []}
          content={content}
        />
      ) : null}
      {shown === null ? (
        <TextPreview bytes={payload.bytes} mode="markdown" relativePath={payload.relativePath} />
      ) : (
        <div className="min-h-0 flex-1 overflow-y-auto px-6 pt-7 pb-24">
          <article className="mx-auto flex w-full max-w-[680px] flex-col gap-4">
            <h1 className={studioDocTitleClass}>{title}</h1>
            <DocEditor
              key={shown.ydoc.guid}
              ydoc={shown.ydoc}
              mode="view"
              onOpenLink={openStudioDocLink}
              showComments={false}
            />
          </article>
        </div>
      )}
    </div>
  );
});
