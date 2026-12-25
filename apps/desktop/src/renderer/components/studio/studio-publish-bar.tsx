import type { SpacesViewEncoded, StudioScope } from "@zeke/shared";
import { LockIcon } from "lucide-react";
import { memo, type ReactNode, use, useCallback, useEffect, useMemo, useState } from "react";
import type { StudioPublishedCopy, StudioPublishZekeApi } from "../../../studioPublishIpc.ts";
import { type StudioPublishKind, studioPublishKindOf } from "../../../studioPublishKinds.ts";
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
 * Space. It shows nothing for a kind that cannot be published. A deck
 * shows the same parts in its editor's header instead (E27–E28):
 * {@link useStudioPublish}, {@link StudioPublishedLine} and
 * {@link StudioPublishButton}.
 */

const getSpaces = () => window.zeke.spaces();
const onSpacesChanged = (listener: (view: SpacesViewEncoded) => void) =>
  window.zeke.onSpacesChanged(listener);

export type StudioPublishBarApi = Pick<
  StudioPublishZekeApi,
  "publishStudioDocument" | "cancelStudioPublish" | "listStudioPublishedCopies"
>;

/** Where a Studio document can go and where it went, for the bar or a deck's header. */
export interface StudioPublishState {
  readonly kind: StudioPublishKind;
  readonly scope: StudioScope;
  readonly fileId: string;
  readonly api: StudioPublishBarApi;
  readonly spaces: ReturnType<typeof publishSpacesFor>;
  /** The newest copy this computer published, if any. */
  readonly latest: StudioPublishedCopy | undefined;
  readonly onPublished: (copy: StudioPublishedCopy) => void;
  /** Of the content shown, where publishing sends no other (`StudioPublishRequest`). */
  readonly contentSha256?: string | undefined;
}

/**
 * The publish state of the Studio file `fileId`, or `null` for a kind that
 * cannot be published or without a Studio scope.
 */
export const useStudioPublish = ({
  fileId,
  documentKind,
  scope,
  api = window.zeke,
}: {
  readonly fileId: string;
  readonly documentKind: string;
  readonly scope: StudioScope | null;
  readonly api?: StudioPublishBarApi;
}): StudioPublishState | null => {
  const kind = studioPublishKindOf(documentKind);
  const { view } = useMainProcessView("Spaces", getSpaces, onSpacesChanged);
  const spaces = useMemo(() => publishSpacesFor(view, scope), [view, scope]);

  const accountId = scope?.accountId;
  const workspaceId = scope?.workspaceId;
  // The copies read for one file in one scope: another file's never show.
  const listKey =
    kind === undefined || accountId === undefined || workspaceId === undefined
      ? null
      : `${accountId}\n${workspaceId}\n${fileId}`;
  const [held, setHeld] = useState<{
    readonly key: string;
    readonly copies: ReadonlyArray<StudioPublishedCopy>;
  } | null>(null);
  useEffect(() => {
    let active = true;
    if (listKey !== null && accountId !== undefined && workspaceId !== undefined) {
      api.listStudioPublishedCopies({ fileId, expectedScope: { accountId, workspaceId } }).then(
        (listed) => {
          if (active) setHeld({ key: listKey, copies: listed });
        },
        () => {
          if (active) setHeld({ key: listKey, copies: [] });
        },
      );
    }
    return () => {
      active = false;
    };
  }, [api, fileId, listKey, accountId, workspaceId]);

  const onPublished = useCallback(
    (copy: StudioPublishedCopy) => {
      if (listKey === null) return;
      setHeld((current) => ({
        key: listKey,
        copies: [
          copy,
          ...(current?.key === listKey ? current.copies : []).filter(
            (each) => each.requestId !== copy.requestId,
          ),
        ],
      }));
    },
    [listKey],
  );
  const latest = held !== null && held.key === listKey ? held.copies[0] : undefined;

  return useMemo(
    () =>
      kind === undefined || scope === null
        ? null
        : { kind, scope, fileId, api, spaces, latest, onPublished },
    [kind, scope, fileId, api, spaces, latest, onPublished],
  );
};

/** "Published to Q1 planning on 17 Dec", opening the copy where it can; nothing before a publish. */
export const StudioPublishedLine = memo(function StudioPublishedLine({
  publish,
}: {
  readonly publish: StudioPublishState;
}) {
  const openDoc = use(OpenDocContext);
  const { latest } = publish;
  if (latest === undefined) {
    return null;
  }
  return (
    <StudioPublishedNote
      spaceName={latest.spaceName}
      publishedWhen={publishedDay(latest.publishedAt)}
      onOpen={openDoc === null ? undefined : () => openDoc(latest.docId)}
    />
  );
});

/** "Publish to a Space" and the dialog it opens (board E29). */
export const StudioPublishButton = memo(function StudioPublishButton({
  publish,
  title,
  onBeforePublish,
  compact = false,
}: {
  readonly publish: StudioPublishState;
  /** The name the copy starts with. */
  readonly title: string;
  /** Shows "Publish" alone, keeping its full name, as in a narrow window's deck header. */
  readonly compact?: boolean;
  /**
   * Saves the editor's last edits first, since publishing reads the latest
   * saved version; the dialog opens only once they are saved.
   */
  readonly onBeforePublish?: (() => Promise<boolean>) | undefined;
}) {
  const [open, setOpen] = useState(false);
  const openDoc = use(OpenDocContext);
  return (
    <>
      <Button
        type="button"
        variant="outline"
        size="sm"
        onClick={() => {
          if (onBeforePublish === undefined) {
            setOpen(true);
            return;
          }
          void onBeforePublish().then((saved) => {
            if (saved) setOpen(true);
          });
        }}
        className="shrink-0"
        aria-label={compact ? "Publish to a Space" : undefined}
      >
        {compact ? "Publish" : "Publish to a Space"}
      </Button>
      <StudioPublishDialog
        open={open}
        onClose={() => setOpen(false)}
        kind={publish.kind}
        fileId={publish.fileId}
        defaultTitle={title}
        scope={publish.scope}
        spaces={publish.spaces}
        api={publish.api}
        contentSha256={publish.contentSha256}
        onPublished={publish.onPublished}
        onOpenDoc={openDoc ?? undefined}
      />
    </>
  );
});

export const StudioPublishBar = memo(function StudioPublishBar({
  fileId,
  documentKind,
  title,
  scope,
  status = null,
  onBeforePublish,
  notes,
  contentSha256,
  api = window.zeke,
}: {
  readonly fileId: string;
  /** The Studio document's kind (`slides`, `sheets`, `doc`), or `markdown`. */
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
  /** What to know before publishing this very file, a sentence each. */
  readonly notes?: ReadonlyArray<string>;
  readonly contentSha256?: string | undefined;
  readonly api?: StudioPublishBarApi;
}) {
  const state = useStudioPublish({ fileId, documentKind, scope, api });
  const publish = useMemo(
    () =>
      state === null
        ? null
        : {
            ...state,
            contentSha256,
            kind: notes === undefined ? state.kind : { ...state.kind, notes },
          },
    [state, notes, contentSha256],
  );
  if (publish === null) {
    return null;
  }
  return (
    <div
      data-testid="studio-publish-bar"
      className="flex shrink-0 items-center gap-2 border-b border-border px-3.5 py-2"
    >
      <p className="flex min-w-0 flex-1 items-center gap-1.5 text-xs text-muted-foreground">
        <LockIcon aria-hidden="true" className="size-[11px] shrink-0" />
        <span className="shrink-0">Studio · Only you</span>
        {status === null ? null : (
          <>
            <span aria-hidden="true">·</span>
            {status}
          </>
        )}
        {publish.latest === undefined ? null : (
          <>
            <span aria-hidden="true">·</span>
            <StudioPublishedLine publish={publish} />
          </>
        )}
      </p>
      <StudioPublishButton publish={publish} title={title} onBeforePublish={onBeforePublish} />
    </div>
  );
});
