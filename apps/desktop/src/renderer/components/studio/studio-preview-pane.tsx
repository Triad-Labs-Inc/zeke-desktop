import { memo, useMemo } from "react";
import { useStudioStore } from "../../lib/studioStore.ts";
import { FilePreviewShell } from "../file-preview/file-preview-shell.tsx";
import type {
  FilePreviewActions,
  FilePreviewLoadedState,
  FilePreviewSource,
  FilePreviewVersionOption,
} from "../file-preview/file-preview-types.ts";
import { StudioSlidesViewer } from "./studio-slides-viewer.tsx";

/**
 * Self-subscribed Studio split-pane preview wrapper.
 * Reads only preview + library metadata slices so streaming `text_delta`
 * updates in the adjacent chat viewport never re-render the preview pane.
 */
export const StudioPreviewPane = memo(function StudioPreviewPane() {
  const previewTarget = useStudioStore((s) => s.previewTarget);
  const previewState = useStudioStore((s) => s.previewState);
  const libraryFiles = useStudioStore((s) => s.libraryFiles);
  const fileVersionsById = useStudioStore((s) => s.fileVersionsById);
  const busyAction = useStudioStore((s) => s.busyAction);
  const actions = useStudioStore((s) => s.actions);

  const file = useMemo(
    () =>
      previewTarget !== null
        ? libraryFiles.find((entry) => entry.fileId === previewTarget.fileId)
        : undefined,
    [libraryFiles, previewTarget],
  );

  const versions = previewTarget !== null ? fileVersionsById[previewTarget.fileId] : undefined;

  const source = useMemo<FilePreviewSource | null>(() => {
    if (previewTarget === null) {
      return null;
    }
    const latestVersionNumber = versions?.[0]?.versionNumber ?? null;
    const versionOptions: ReadonlyArray<FilePreviewVersionOption> | undefined =
      versions !== undefined
        ? versions.map((v) => ({
            versionNumber: v.versionNumber,
            sizeBytes: v.sizeBytes,
            isLatest: v.versionNumber === latestVersionNumber,
            isInitial: v.versionNumber === 1,
          }))
        : undefined;

    let loaded: FilePreviewLoadedState;
    if (previewState.status === "ready" && previewState.payload.fileId === previewTarget.fileId) {
      const companionPdfBytes = previewState.payload.companionPdfBytes;
      loaded = {
        status: "ready",
        versionId: previewState.payload.versionId,
        bytes: previewState.payload.bytes,
        ...(companionPdfBytes !== undefined ? { companionPdfBytes } : {}),
        sizeBytes: previewState.payload.sizeBytes,
        mimeType: previewState.payload.mimeType,
      };
    } else if (previewState.status === "error" && previewState.fileId === previewTarget.fileId) {
      loaded = {
        status: "error",
        message: previewState.message,
      };
    } else if (previewState.status === "loading") {
      loaded = { status: "loading" };
    } else {
      loaded = { status: "idle" };
    }

    const readyPayload =
      previewState.status === "ready" && previewState.payload.fileId === previewTarget.fileId
        ? previewState.payload
        : null;

    const activeVersionNumber =
      previewTarget.versionNumber ?? readyPayload?.versionNumber ?? latestVersionNumber;

    const isHistorical =
      readyPayload !== null
        ? !readyPayload.isLatest
        : previewTarget.versionNumber !== null &&
          latestVersionNumber !== null &&
          previewTarget.versionNumber !== latestVersionNumber;

    const sourceChat: FilePreviewSource["sourceChat"] =
      file === undefined
        ? null
        : file.sourceChatId !== null
          ? { status: "active", chatId: file.sourceChatId, title: file.sourceChatTitle }
          : file.sourceChatTitle !== null || file.origin === "generated"
            ? { status: "deleted", title: file.sourceChatTitle }
            : null;

    const subtitlePath = file?.relativePath ?? readyPayload?.relativePath;
    return {
      id: previewTarget.fileId,
      displayName: file?.displayName ?? readyPayload?.displayName ?? "File",
      ...(subtitlePath !== undefined ? { subtitlePath } : {}),
      mimeType: file?.mimeType ?? readyPayload?.mimeType ?? "application/octet-stream",
      sizeBytes: file?.sizeBytes ?? readyPayload?.sizeBytes ?? 0,
      activeVersionNumber,
      isHistorical,
      ...(versionOptions !== undefined ? { versions: versionOptions } : {}),
      sourceChat,
      loaded,
    };
  }, [previewTarget, previewState, file, versions]);

  const previewActions = useMemo<FilePreviewActions | null>(() => {
    if (previewTarget === null) {
      return null;
    }
    const { fileId, versionNumber } = previewTarget;
    const latestVersionNumber = versions?.[0]?.versionNumber ?? null;
    return {
      onSelectVersion: (nextVersion) => {
        const isLatest = latestVersionNumber !== null && nextVersion === latestVersionNumber;
        void actions.openFilePreview(fileId, isLatest ? null : nextVersion);
      },
      onRestoreVersion: async (targetVersion) => {
        const restored = await actions.restoreFileVersion(fileId, targetVersion);
        return restored !== null;
      },
      onOpenExternal: async () => {
        await actions.openLibraryFile(fileId, versionNumber ?? undefined);
      },
      onReveal: async () => {
        await actions.revealLibraryFile(fileId, versionNumber ?? undefined);
      },
      onSaveCopy: async () => {
        await actions.saveLibraryFileCopy(fileId, versionNumber ?? undefined);
      },
      onStartNewChat: async () => {
        await actions.startNewChatWithFile(fileId);
      },
      onOpenSourceChat: (chatId) => {
        void actions.openSourceChat(chatId, { previewFileId: fileId, versionNumber });
      },
      onClose: actions.closeFilePreview,
    };
  }, [previewTarget, versions, actions]);

  const readyPayload =
    previewTarget !== null &&
    previewState.status === "ready" &&
    previewState.payload.fileId === previewTarget.fileId
      ? previewState.payload
      : null;

  if (source === null || previewActions === null) {
    return null;
  }

  const customViewer =
    readyPayload?.kind === "slides" ? (
      <StudioSlidesViewer
        key={`${source.id}:${source.activeVersionNumber ?? "latest"}:${readyPayload.versionId ?? "live"}`}
        deck={readyPayload.deck}
        charts={readyPayload.charts}
        overflowIssues={readyPayload.overflowIssues}
        resolvedAssets={readyPayload.resolvedAssets}
        title={source.displayName}
        companionPdfBytes={readyPayload.companionPdfBytes}
        onOpenExternal={previewActions.onOpenExternal}
        exporting={busyAction}
        onExportPdf={async () => {
          await actions.saveDocumentExport(
            source.id,
            "pdf",
            previewTarget?.versionNumber ?? undefined,
          );
        }}
        onExportPptx={async () => {
          await actions.saveDocumentExport(
            source.id,
            "pptx",
            previewTarget?.versionNumber ?? undefined,
          );
        }}
      />
    ) : undefined;

  const notice =
    readyPayload !== null && readyPayload.kind !== "slides" ? readyPayload.notice : undefined;

  return (
    <FilePreviewShell
      source={source}
      actions={previewActions}
      busy={busyAction}
      customViewer={customViewer}
      notice={notice}
    />
  );
});
