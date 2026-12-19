import type { StudioSlidesDeck } from "@zeke/shared";
import type { StudioPublishBarApi } from "../src/renderer/components/studio/studio-publish-bar.tsx";
import type { StudioSlidesDocumentProps } from "../src/renderer/components/studio/studio-slides-document.tsx";
import type { StudioLibraryFileSlidesPreviewPayload } from "../src/studioIpc.ts";
import { refuseSlidesImages } from "./studioSlidesFixtures.ts";

/**
 * A Studio deck file "Leadership deck" at its latest version, as the preview
 * pane opens it in its document: no older version, publishing through `api`.
 */
export const studioDeckDocumentProps = (
  deck: StudioSlidesDeck,
  api: StudioPublishBarApi,
): StudioSlidesDocumentProps => {
  const fileId = "file-deck";
  const displayName = "Leadership deck.slides.json";
  const relativePath = "leadership-deck.slides.json";
  const createdAt = "2026-12-16T00:00:00Z";
  const version = {
    versionId: "ver-2",
    fileId,
    versionNumber: 2,
    snapshotPath: "library/file-deck/versions/v2.json",
    sha256: "abc",
    sizeBytes: 4096,
    pinned: false,
    runId: null,
    createdAt,
  };
  const payload: StudioLibraryFileSlidesPreviewPayload = {
    kind: "slides",
    fileId,
    versionId: version.versionId,
    versionNumber: version.versionNumber,
    isLatest: true,
    displayName,
    relativePath,
    mimeType: "application/json",
    sizeBytes: 4096,
    bytes: new Uint8Array(0),
    file: {
      fileId,
      sourceChatId: null,
      projectId: null,
      sourceChatTitle: null,
      origin: "generated",
      relativePath,
      storagePath: `library/file-deck/current/${relativePath}`,
      originalPath: null,
      displayName,
      mimeType: "application/json",
      sizeBytes: 4096,
      latestVersionId: version.versionId,
      createdAt,
      updatedAt: createdAt,
      deletedAt: null,
    },
    version,
    deck,
    charts: [],
    assets: [],
    resolvedAssets: {},
  };
  return {
    payload,
    title: displayName,
    historicalVersionNumber: null,
    menuGroups: [],
    onPatchDocument: async () => ({ ok: false, error: "internal_error", message: "No." }),
    onRefreshLatest: async () => undefined,
    onImportImage: refuseSlidesImages,
    presenter: undefined,
    busy: false,
    exportToDownloads: async () => ({ ok: false, message: "Not in this test." }),
    onShowExport: () => undefined,
    onClose: () => undefined,
    scope: { accountId: "ada-id", workspaceId: "w-engine" },
    publishApi: api,
  };
};
