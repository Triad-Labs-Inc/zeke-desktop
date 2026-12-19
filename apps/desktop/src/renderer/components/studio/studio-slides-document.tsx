import type { StudioScope } from "@zeke/shared";
import type { StudioDocumentPatchRequest } from "@zeke/shared/studioDocumentContracts";
import { memo, type ReactNode, useEffect, useMemo, useState, useSyncExternalStore } from "react";
import type {
  StudioDocumentIpcAnswer,
  StudioDocumentPatchResult,
  StudioLibraryFileSlidesPreviewPayload,
} from "../../../studioIpc.ts";
import {
  chartsOutsideDeck,
  createStudioSlidesSession,
  makeStudioSlidesSave,
  type StudioSlidesImportImage,
} from "../../lib/studioSlidesSession.ts";
import type { SlidesPresenterZekeApi } from "../../../slidesPresenterIpc.ts";
import type { StudioStoreActions } from "../../lib/studioStoreTypes.ts";
import { useNarrowEditor } from "../../lib/useNarrowWindow.ts";
import { useReloadForMissingPreviews } from "../../lib/useReloadForMissingPreviews.ts";
import { createWindowSlidesOutput } from "../../lib/windowSlidesOutput.ts";
import { studioNameWithoutExtension } from "../../../studioPublishKinds.ts";
import { PdfPreview } from "../file-preview/pdf-preview.tsx";
import { StudioCopiedFromNote } from "./studio-copied-from-note.tsx";
import {
  type StudioPublishBarApi,
  StudioPublishButton,
  StudioPublishedLine,
  useStudioPublish,
} from "./studio-publish-bar.tsx";
import { type SlidesEditorMenuGroup, StudioSlidesEditor } from "./studio-slides-editor.tsx";

export interface StudioSlidesDocumentProps {
  readonly payload: StudioLibraryFileSlidesPreviewPayload;
  readonly title: string;
  /** An older version: shown read-only. */
  readonly historicalVersionNumber: number | null;
  readonly menuGroups: ReadonlyArray<SlidesEditorMenuGroup>;
  readonly onPatchDocument: (
    request: StudioDocumentPatchRequest,
  ) => Promise<StudioDocumentIpcAnswer<StudioDocumentPatchResult>>;
  readonly onRefreshLatest: () => Promise<void>;
  readonly onImportImage: StudioSlidesImportImage;
  /** The window's presenter view calls, if it has them. */
  readonly presenter: SlidesPresenterZekeApi | undefined;
  /** Studio is busy with an action, such as an export. */
  readonly busy: boolean;
  readonly exportToDownloads: StudioStoreActions["exportDocumentToDownloads"];
  readonly onShowExport: (exportId: string) => void;
  readonly onOpenExternal?: (() => Promise<void>) | undefined;
  readonly onClose: () => void;
  /** The Studio scope the deck is read in: publishing goes to one of its Spaces. */
  readonly scope?: StudioScope | null;
  /** The publish calls, the window's own when left out. */
  readonly publishApi?: StudioPublishBarApi;
  /** Studio's own controls at the header's right, after Publish, such as Expand. */
  readonly headerControls?: ReactNode;
}

/**
 * A Studio deck in the Slides editor: makes the Studio slides session for the
 * open file and passes it every version the preview shows, so an agent's
 * newer version reaches the editor while it stays open. Its latest version
 * offers "Publish to a Space" where Share sits in a Space, and says under
 * its name where and when it was last published (boards E27–E29).
 */
export const StudioSlidesDocument = memo(function StudioSlidesDocument({
  payload,
  title,
  historicalVersionNumber,
  menuGroups,
  onPatchDocument,
  onRefreshLatest,
  onImportImage,
  presenter,
  busy,
  exportToDownloads,
  onShowExport,
  onOpenExternal,
  onClose,
  scope = null,
  publishApi,
  headerControls,
}: StudioSlidesDocumentProps) {
  const [showPdf, setShowPdf] = useState(false);
  const [session] = useState(() =>
    createStudioSlidesSession({
      deck: payload.deck,
      assets: payload.assets,
      ...(payload.unavailableAssetIds !== undefined
        ? { unavailableAssetIds: payload.unavailableAssetIds }
        : {}),
      otherCharts: chartsOutsideDeck(payload.charts, payload.deck),
      versionId: payload.versionId,
      versionNumber: payload.versionNumber,
      canEdit: historicalVersionNumber === null && payload.isLatest,
      save: makeStudioSlidesSave(payload.fileId, onPatchDocument),
      requestLatest: () => {
        void onRefreshLatest();
      },
      importImage: onImportImage,
    }),
  );

  // Like the session, made once: the host keys this document by file and version.
  const [output] = useState(() =>
    createWindowSlidesOutput({
      presenter,
      exportDeck: async (format) => {
        const versionNumber = await session.whenSavedVersion();
        if (versionNumber === null) {
          return { ok: false, message: "Save your changes before exporting." };
        }
        const answer = await exportToDownloads(payload.fileId, format, versionNumber);
        if (!answer.ok) {
          return answer;
        }
        const { exportId, fileName, folderName } = answer.saved;
        return { ok: true, fileName, folderName, show: () => onShowExport(exportId) };
      },
    }),
  );

  // Closing the editor saves what is still waiting instead of dropping it.
  useEffect(
    () => () => {
      void session.whenSaved();
    },
    [session],
  );

  useEffect(() => {
    if (payload.versionId !== null && payload.versionNumber !== null) {
      session.receiveVersion({
        deck: payload.deck,
        assets: payload.assets,
        ...(payload.unavailableAssetIds !== undefined
          ? { unavailableAssetIds: payload.unavailableAssetIds }
          : {}),
        otherCharts: chartsOutsideDeck(payload.charts, payload.deck),
        versionId: payload.versionId,
        versionNumber: payload.versionNumber,
      });
    }
  }, [payload, session]);

  // Only the previews, so an edit, drag or save state does not render the document again.
  const addedImages = useSyncExternalStore(
    session.subscribe,
    () => session.getSnapshot().addedImages,
  );
  useReloadForMissingPreviews({
    payload,
    addedImages,
    live: historicalVersionNumber === null && payload.isLatest,
    onRefreshLatest,
  });

  const publish = useStudioPublish({
    fileId: payload.fileId,
    documentKind: "slides",
    scope,
    ...(publishApi === undefined ? {} : { api: publishApi }),
  });
  // Publishing reads the latest saved version, so only it offers to.
  const publishable = publish !== null && historicalVersionNumber === null && payload.isLatest;
  // A narrow window's header keeps the slide large: Publish shows its first word (F31a).
  const narrowWindow = useNarrowEditor();

  const companionPdfBytes = payload.companionPdfBytes;
  const groups = useMemo<ReadonlyArray<SlidesEditorMenuGroup>>(
    () =>
      companionPdfBytes !== undefined
        ? [
            {
              items: [
                {
                  label: showPdf ? "Show the slides" : "Show the PDF copy",
                  onSelect: () => setShowPdf((prev) => !prev),
                },
              ],
            },
            ...menuGroups,
          ]
        : menuGroups,
    [companionPdfBytes, menuGroups, showPdf],
  );

  return (
    <StudioSlidesEditor
      session={session}
      title={title}
      subtitle={
        historicalVersionNumber !== null ? (
          `Studio · Version ${historicalVersionNumber}, read-only`
        ) : publishable && publish.latest !== undefined ? (
          <>
            <span className="shrink-0">Studio · Only you</span>
            <span aria-hidden="true">·</span>
            <StudioPublishedLine publish={publish} />
          </>
        ) : (
          "Studio · Only you"
        )
      }
      headerTrail={
        publishable || headerControls !== undefined ? (
          <>
            {publishable ? (
              <StudioPublishButton
                publish={publish}
                title={studioNameWithoutExtension(title)}
                onBeforePublish={session.whenSaved}
                compact={narrowWindow}
              />
            ) : null}
            {headerControls}
          </>
        ) : undefined
      }
      belowHeader={<StudioCopiedFromNote fileId={payload.fileId} scope={scope} />}
      charts={payload.charts}
      resolvedAssets={payload.resolvedAssets}
      output={output}
      busy={busy}
      menuGroups={groups}
      alternateView={
        showPdf && companionPdfBytes !== undefined ? (
          <PdfPreview bytes={companionPdfBytes} zoom={1} onOpenExternal={onOpenExternal} />
        ) : undefined
      }
      onClose={onClose}
    />
  );
});
