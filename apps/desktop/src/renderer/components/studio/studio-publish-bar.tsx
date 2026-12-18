import type { SpacesViewEncoded, StudioScope } from "@zeke/shared";
import { LockIcon } from "lucide-react";
import { memo, type ReactNode, use, useCallback, useEffect, useMemo, useState } from "react";
import type { StudioPublishedCopy, StudioPublishZekeApi } from "../../../studioPublishIpc.ts";
import { studioPublishKindOf } from "../../../studioPublishKinds.ts";
import { publishedDay, publishSpacesFor } from "../../lib/studioPublish.ts";
import { useMainProcessView } from "../../lib/useMainProcessView.ts";
import { OpenDocContext } from "../doc-message-card.tsx";
import { Button } from "../ui/button.tsx";
import { StudioPublishedNote } from "./studio-document-banners.tsx";
import { StudioPublishDialog } from "./studio-publish-dialog.tsx";

/**
 * The strip above a Studio document that can be published to a Space
 * (boards E27 and E29): "Studio · Only you" with a lock, where and when it
 * was last published, from this computer's record ("Published to Q1
 * planning on 17 Dec"), and "Publish to a Space" where Share sits in a
 * Space. It shows nothing for a kind that cannot be published.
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
  status = null,
  onBeforePublish,
  api = window.zeke,
}: {
  readonly fileId: string;
  /** The Studio document's kind (`slides`, `sheets`, `doc`). */
  readonly documentKind: string;
  readonly title: string;
  readonly scope: StudioScope | null;
  /** The editor's word about saving, after "Studio · Only you" (E28b). */
  readonly status?: ReactNode;
  /**
   * Saves the editor's last edits first, since publishing reads the latest
   * saved version; the dialog opens only once they are saved.
   */
  readonly onBeforePublish?: () => Promise<boolean>;
  readonly api?: StudioPublishBarApi;
}) {
  const kind = studioPublishKindOf(documentKind);
  const [open, setOpen] = useState(false);
  const [copies, setCopies] = useState<ReadonlyArray<StudioPublishedCopy>>([]);
  const openDoc = use(OpenDocContext);
  const { view } = useMainProcessView("Spaces", getSpaces, onSpacesChanged);
  const spaces = useMemo(() => publishSpacesFor(view, scope), [view, scope]);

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
      className="flex shrink-0 items-center gap-2 border-b border-border px-3.5 py-2"
    >
      <p className="flex min-w-0 flex-1 items-center gap-1.5 text-xs/4 text-muted-foreground">
        <LockIcon aria-hidden="true" className="size-[11px] shrink-0" />
        <span className="shrink-0">Studio · Only you</span>
        {status === null ? null : (
          <>
            <span aria-hidden="true">·</span>
            {status}
          </>
        )}
        {latest === undefined ? null : (
          <>
            <span aria-hidden="true">·</span>
            <StudioPublishedNote
              spaceName={latest.spaceName}
              publishedWhen={publishedDay(latest.publishedAt)}
              onOpen={openDoc === null ? undefined : () => openDoc(latest.docId)}
            />
          </>
        )}
      </p>
      <Button
        type="button"
        variant="outline"
        size="md"
        onClick={() => {
          if (onBeforePublish === undefined) {
            setOpen(true);
            return;
          }
          void onBeforePublish().then((saved) => {
            if (saved) setOpen(true);
          });
        }}
        className="h-auto shrink-0 rounded-lg px-3 py-[5px] text-sm/5 font-medium"
      >
        Publish to a Space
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
