import type { SpacesViewEncoded, StudioScope } from "@zeke/shared";
import { UploadIcon } from "lucide-react";
import { memo, use, useCallback, useEffect, useMemo, useState } from "react";
import type { StudioPublishedCopy, StudioPublishZekeApi } from "../../../studioPublishIpc.ts";
import { studioPublishKindOf } from "../../../studioPublishKinds.ts";
import { editableSpacesFor, publishedWhen } from "../../lib/studioPublish.ts";
import { useMainProcessView } from "../../lib/useMainProcessView.ts";
import { OpenDocContext } from "../doc-message-card.tsx";
import { Button } from "../ui/button.tsx";
import { StudioPublishedNote } from "./studio-document-banners.tsx";
import { StudioPublishDialog } from "./studio-publish-dialog.tsx";

/**
 * The strip above a Studio document that can be published to a Space:
 * where and when it was last published, from this computer's record, and
 * "Publish to Space". It shows nothing for a kind that cannot be published.
 */

const getSpaces = () => window.zeke.spaces();
const onSpacesChanged = (listener: (view: SpacesViewEncoded) => void) =>
  window.zeke.onSpacesChanged(listener);

export type StudioPublishBarApi = Pick<
  StudioPublishZekeApi,
  "publishStudioDocument" | "cancelStudioPublish" | "listStudioPublishedCopies"
>;

export const StudioPublishBar = memo(function StudioPublishBar({
  fileId,
  documentKind,
  title,
  scope,
  api = window.zeke,
}: {
  readonly fileId: string;
  /** The Studio document's kind (`slides`, `sheets`). */
  readonly documentKind: string;
  readonly title: string;
  readonly scope: StudioScope | null;
  readonly api?: StudioPublishBarApi;
}) {
  const kind = studioPublishKindOf(documentKind);
  const [open, setOpen] = useState(false);
  const [copies, setCopies] = useState<ReadonlyArray<StudioPublishedCopy>>([]);
  const openDoc = use(OpenDocContext);
  const { view } = useMainProcessView("Spaces", getSpaces, onSpacesChanged);
  const spaces = useMemo(() => editableSpacesFor(view, scope), [view, scope]);

  const accountId = scope?.accountId;
  const workspaceId = scope?.workspaceId;
  useEffect(() => {
    let active = true;
    if (kind === undefined || accountId === undefined || workspaceId === undefined) {
      setCopies([]);
    } else {
      api.listStudioPublishedCopies({ fileId, expectedScope: { accountId, workspaceId } }).then(
        (listed) => {
          if (active) setCopies(listed);
        },
        () => {
          if (active) setCopies([]);
        },
      );
    }
    return () => {
      active = false;
    };
  }, [api, fileId, kind, accountId, workspaceId]);

  const onPublished = useCallback((copy: StudioPublishedCopy) => {
    setCopies((held) => [copy, ...held.filter((each) => each.requestId !== copy.requestId)]);
  }, []);

  if (kind === undefined || scope === null) {
    return null;
  }
  const latest = copies[0];
  return (
    <div
      data-testid="studio-publish-bar"
      className="flex shrink-0 items-center justify-end gap-2 border-b border-border px-3 py-1.5"
    >
      {latest === undefined ? null : (
        <StudioPublishedNote
          documentNoun={kind.noun}
          spaceName={latest.spaceName}
          publishedWhen={publishedWhen(latest.publishedAt)}
          onOpen={openDoc === null ? undefined : () => openDoc(latest.docId)}
        />
      )}
      <Button
        type="button"
        variant="outline"
        size="md"
        onClick={() => setOpen(true)}
        className="h-6 shrink-0 gap-1 px-2 text-[11px] [&_svg]:size-3"
      >
        <UploadIcon aria-hidden="true" />
        Publish to Space
      </Button>
      <StudioPublishDialog
        open={open}
        onClose={() => setOpen(false)}
        kind={kind}
        fileId={fileId}
        defaultTitle={title}
        scope={scope}
        spaces={spaces}
        api={api}
        onPublished={onPublished}
        onOpenDoc={openDoc ?? undefined}
      />
    </div>
  );
});
