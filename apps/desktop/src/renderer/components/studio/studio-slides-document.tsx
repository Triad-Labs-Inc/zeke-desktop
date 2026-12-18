import type { StudioDocumentPatchRequest } from "@zeke/shared/studioDocumentContracts";
import { memo, useEffect, useMemo, useState, useSyncExternalStore } from "react";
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
import { useReloadForMissingPreviews } from "../../lib/useReloadForMissingPreviews.ts";
import { PdfPreview } from "../file-preview/pdf-preview.tsx";
import { type SlidesEditorMenuGroup, StudioSlidesEditor } from "./studio-slides-editor.tsx";

export interface StudioSlidesDocumentProps {
  readonly payload: StudioLibraryFileSlidesPreviewPayload;
  readonly title: string;
  /** An older version: shown read-only. */
  readonly historicalVersionNumber: number | null;
  readonly exporting: boolean;
  readonly menuGroups: ReadonlyArray<SlidesEditorMenuGroup>;
  readonly onPatchDocument: (
    request: StudioDocumentPatchRequest,
  ) => Promise<StudioDocumentIpcAnswer<StudioDocumentPatchResult>>;
  readonly onRefreshLatest: () => Promise<void>;
  readonly onImportImage: StudioSlidesImportImage;
  readonly onExportPdf: () => Promise<void>;
  readonly onExportPptx: () => Promise<void>;
  readonly onOpenExternal?: (() => Promise<void>) | undefined;
  readonly onClose: () => void;
}

/**
 * A Studio deck in the Slides editor: makes the Studio slides session for the
 * open file and passes it every version the preview shows, so an agent's
 * newer version reaches the editor while it stays open.
 */
export const StudioSlidesDocument = memo(function StudioSlidesDocument({
  payload,
  title,
  historicalVersionNumber,
  exporting,
  menuGroups,
  onPatchDocument,
  onRefreshLatest,
  onImportImage,
  onExportPdf,
  onExportPptx,
  onOpenExternal,
  onClose,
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
        historicalVersionNumber !== null
          ? `Studio · Version ${historicalVersionNumber}, read-only`
          : "Studio · Only you"
      }
      charts={payload.charts}
      resolvedAssets={payload.resolvedAssets}
      exporting={exporting}
      onExportPdf={onExportPdf}
      onExportPptx={onExportPptx}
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
