import type { SpacesViewEncoded, StudioScope } from "@zeke/shared";
import { memo, type ReactNode, use, useCallback, useEffect, useMemo, useState } from "react";
import type { StudioPublishedCopy, StudioPublishZekeApi } from "../../../studioPublishIpc.ts";
import { type StudioPublishKind, studioPublishKindOf } from "../../../studioPublishKinds.ts";
import {
  publishedDay,
  publishSpacesFor,
  type StudioShownContent,
} from "../../lib/studioPublish.ts";
import { useMainProcessView } from "../../lib/useMainProcessView.ts";
import { OpenDocContext } from "../doc-message-card.tsx";
import { FilePreviewHeader } from "../file-preview/file-preview-header.tsx";
import { Button } from "../ui/button.tsx";
import { DropdownMenuItem } from "../ui/dropdown-menu.tsx";
import { StudioPublishedNote } from "./studio-document-banners.tsx";
import { StudioPublishDialog } from "./studio-publish-dialog.tsx";

/**
 * Publishing a Studio document to a Space, from its header (boards E27 and
 * E29): where and when it was last published, from this computer's record
 * ("Published to Q1 planning on 17 Dec"), and "Publish to a Space" where
 * Share sits in a Space. A deck and a whiteboard show the same parts in
 * their editor's own header (E27–E28):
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
  readonly content?: StudioShownContent | undefined;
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
  size = "sm",
  compact = false,
}: {
  readonly publish: StudioPublishState;
  /** The name the copy starts with. */
  readonly title: string;
  readonly size?: "sm" | "default";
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
        size={size}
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
        aria-label="Publish to a Space"
      >
        {compact ? (
          "Publish"
        ) : (
          <span>
            Publish<span className="@max-[34rem]/file-header:hidden"> to a Space</span>
          </span>
        )}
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
        content={publish.content}
        onPublished={publish.onPublished}
        onOpenDoc={openDoc ?? undefined}
      />
    </>
  );
});

/**
 * The header of a Studio document that can be published: what it is called,
 * how its saving goes, where it was last published, and Publish to a Space.
 * Where it cannot be published it is the file's plain header.
 */
export const StudioDocumentHeader = memo(function StudioDocumentHeader({
  fileId,
  documentKind,
  title,
  scope,
  canPublish,
  saving = null,
  buttons,
  onBeforePublish,
  notes,
  content,
  api = window.zeke,
}: {
  readonly fileId: string;
  /** The Studio document's kind (`slides`, `sheets`, `doc`), or `markdown`. */
  readonly documentKind: string;
  readonly title: string;
  readonly scope: StudioScope | null;
  /** Publishing reads the latest saved version, so only it offers to. */
  readonly canPublish: boolean;
  /** The editor's word about saving (E28b). */
  readonly saving?: ReactNode;
  /** Buttons before Publish, such as Edit. */
  readonly buttons?: ReactNode;
  /**
   * Saves the editor's last edits first, since publishing reads the latest
   * saved version; the dialog opens only once they are saved.
   */
  readonly onBeforePublish?: () => Promise<boolean>;
  /** What to know before publishing this very file, a sentence each. */
  readonly notes?: ReadonlyArray<string>;
  readonly content?: StudioShownContent | undefined;
  readonly api?: StudioPublishBarApi;
}) {
  const state = useStudioPublish({ fileId, documentKind, scope, api });
  const publish = useMemo(
    () =>
      state === null || !canPublish
        ? null
        : {
            ...state,
            content,
            kind: notes === undefined ? state.kind : { ...state.kind, notes },
          },
    [state, canPublish, notes, content],
  );
  const openDoc = use(OpenDocContext);
  const latest = publish?.latest;
  return (
    <FilePreviewHeader
      title={title}
      menuItems={
        // Also here, for a narrow pane has no room for the line that says and opens it.
        latest === undefined || openDoc === null ? null : (
          <DropdownMenuItem onSelect={() => openDoc(latest.docId)}>
            {latest.spaceName === ""
              ? "Open the published copy"
              : `Open the copy in ${latest.spaceName}`}
          </DropdownMenuItem>
        )
      }
      saving={saving}
      published={
        publish === null || latest === undefined ? null : <StudioPublishedLine publish={publish} />
      }
      buttons={
        <>
          {buttons}
          {publish === null ? null : (
            <StudioPublishButton
              publish={publish}
              title={title}
              size="default"
              onBeforePublish={onBeforePublish}
            />
          )}
        </>
      }
    />
  );
});
