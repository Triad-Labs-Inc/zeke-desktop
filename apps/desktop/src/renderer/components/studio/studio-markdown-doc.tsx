import { DocEditor } from "@zeke/doc-editor";
import { markdownToDoc } from "@zeke/doc-format/markdown";
import type { StudioScope } from "@zeke/shared";
import { memo, useMemo } from "react";
import * as Y from "yjs";
import type { StudioLibraryFilePreviewPayload } from "../../../studioIpc.ts";
import { studioMarkdownKind, studioMarkdownNotes } from "../../../studioPublishKinds.ts";
import type { StudioStoreActions } from "../../lib/studioStoreTypes.ts";
import { TextPreview } from "../file-preview/text-preview.tsx";
import { Button } from "../ui/button.tsx";
import { openStudioDocLink, studioDocTitleClass } from "./studio-doc-parts.ts";
import { StudioDocumentHeader } from "./studio-publish-bar.tsx";

/**
 * A Markdown file in Studio's preview pane, shown as the Zeke doc it makes,
 * with Edit and Publish to a Space. Both make that same doc
 * (`main/studio/studioMarkdownDoc.ts`), so what is read here is what comes.
 *
 * The file itself is read-only: a doc cannot be turned back into it without
 * losing some of it (`markdownDoc.ts`), so Edit makes a doc beside it.
 */
export const StudioMarkdownDoc = memo(function StudioMarkdownDoc({
  payload,
  name,
  scope,
  busy,
  onEdit,
  onRefresh,
}: {
  readonly payload: StudioLibraryFilePreviewPayload;
  /** The file's name without its extension: the title of a file that opens with none. */
  readonly name: string;
  readonly scope: StudioScope | null;
  readonly busy: boolean;
  /** Opens a Zeke doc with the words shown, by their hash, to type in. */
  readonly onEdit: StudioStoreActions["editMarkdownFile"];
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
    return { ydoc, title: doc.title, notes: studioMarkdownNotes(doc.leftOut, "copy") };
  }, [text]);
  const title = shown?.title ?? name;
  const sha256 = "contentSha256" in payload ? payload.contentSha256 : undefined;
  const content = useMemo(
    () => (sha256 === undefined ? undefined : { sha256, refresh: onRefresh }),
    [sha256, onRefresh],
  );

  return (
    <div data-testid="studio-markdown-doc" className="flex min-h-0 flex-1 flex-col">
      <StudioDocumentHeader
        fileId={payload.fileId}
        documentKind={studioMarkdownKind}
        title={title}
        scope={scope}
        canPublish={payload.isLatest}
        buttons={
          payload.isLatest && sha256 !== undefined ? (
            <Button
              type="button"
              variant="outline"
              disabled={busy}
              onClick={() => void onEdit(payload.fileId, sha256)}
            >
              Edit
            </Button>
          ) : null
        }
        notes={shown?.notes ?? []}
        content={content}
      />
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
