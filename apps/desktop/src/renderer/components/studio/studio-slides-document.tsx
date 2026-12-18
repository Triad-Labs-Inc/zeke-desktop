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
import type { SlidesPresenterZekeApi } from "../../../slidesPresenterIpc.ts";
import type { StudioStoreActions } from "../../lib/studioStoreTypes.ts";
import { useReloadForMissingPreviews } from "../../lib/useReloadForMissingPreviews.ts";
import { createWindowSlidesOutput, type SlidesExportBusy } from "../../lib/windowSlidesOutput.ts";
import { PdfPreview } from "../file-preview/pdf-preview.tsx";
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
  readonly exportToDownloads: StudioStoreActions["exportDocumentToDownloads"];
  readonly onShowExport: (exportId: string) => void;
  /** Whether Studio is busy, as an export makes it. */
  readonly exportBusy: SlidesExportBusy;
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
  menuGroups,
  onPatchDocument,
  onRefreshLatest,
  onImportImage,
  presenter,
  exportToDownloads,
  onShowExport,
  exportBusy,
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

  // Like the session, made once: the host keys this document by file and version.
  const [output] = useState(() =>
    createWindowSlidesOutput({
      presenter,
      busy: exportBusy,
      exportDeck: async (format) => {
        const versionNumber = await session.whenSavedVersion();
        if (versionNumber === null) {
          return { ok: false, message: "Save your changes before exporting." };
        }
        const answer = await exportToDownloads(
          payload.fileId,
          format,
          versionNumber,
          historicalVersionNumber !== null,
        );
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
      output={output}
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
