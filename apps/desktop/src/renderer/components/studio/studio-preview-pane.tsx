import { nativeStudioDocumentKindOf, studioDisplayTitle } from "@zeke/shared/studioDisplayNames";
import { studioFileKindForPath } from "@zeke/shared/studioFileUrls";
import { lazy, memo, Suspense, useCallback, useMemo } from "react";
import { useStudioStore } from "../../lib/studioStore.ts";
import { FilePreviewShell } from "../file-preview/file-preview-shell.tsx";
import type {
  FilePreviewActions,
  FilePreviewLoadedState,
  FilePreviewSource,
} from "../file-preview/file-preview-types.ts";
import {
  isStudioMarkdownFile,
  studioMarkdownNameOf,
  studioNameWithoutExtension,
} from "../../../studioPublishKinds.ts";
import { StudioCopiedFromNote } from "./studio-copied-from-note.tsx";
import { StudioDocEditor } from "./studio-doc-editor.tsx";
import { StudioExpandToggle, StudioFocusBanner } from "./studio-focus-controls.tsx";
import { StudioMarkdownDoc } from "./studio-markdown-doc.tsx";
import { StudioDocumentHeader } from "./studio-publish-bar.tsx";
import { StudioSheetsViewer } from "./studio-sheets-viewer.tsx";
import { StudioSlidesDocument } from "./studio-slides-document.tsx";
import type { SlidesEditorMenuGroup, SlidesEditorMenuItem } from "./studio-slides-editor.tsx";

const StudioBoardEditor = lazy(() => import("./studio-board-editor.tsx"));

/** Decks, sheets and whiteboards open wider beside a chat than docs and other files (board 08, spec 06). */
const wideKinds: ReadonlySet<string> = new Set([
  "presentation",
  "spreadsheet",
  "csv",
  "whiteboard",
]);
const defaultRatioFor = (pathOrName: string): number =>
  wideKinds.has(studioFileKindForPath(pathOrName)) ? 0.6 : 0.5;

/** How an expanded preview goes back, from the page it was opened on. */
export interface StudioPreviewFocus {
  readonly expanded: boolean;
  readonly onToggleExpand: () => void;
  /** "Back to chat", or "Back to files" from All files. */
  readonly backLabel: string;
  /** Back to the chat with its message box focused; left out where there is no message box. */
  readonly onAskStudio?: (() => void) | undefined;
}

/**
 * Self-subscribed Studio split-pane preview wrapper.
 * Reads only preview + library metadata slices so streaming `text_delta`
 * updates in the adjacent chat viewport never re-render the preview pane.
 */
export const StudioPreviewPane = memo(function StudioPreviewPane({
  focus,
}: {
  readonly focus?: StudioPreviewFocus | undefined;
} = {}) {
  const previewTarget = useStudioStore((s) => s.previewTarget);
  const previewState = useStudioStore((s) => s.previewState);
  const previewDisclosure = useStudioStore((s) => s.previewDisclosure);
  const libraryFiles = useStudioStore((s) => s.libraryFiles);
  const busyAction = useStudioStore((s) => s.busyAction);
  const actions = useStudioStore((s) => s.actions);
  const scope = useStudioStore((s) => s.scope);

  const file = useMemo(
    () =>
      previewTarget !== null
        ? libraryFiles.find((entry) => entry.fileId === previewTarget.fileId)
        : undefined,
    [libraryFiles, previewTarget],
  );

  const source = useMemo<FilePreviewSource | null>(() => {
    if (previewTarget === null) {
      return null;
    }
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

    const activeVersionNumber = previewTarget.versionNumber ?? readyPayload?.versionNumber ?? null;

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
      // Studio's own documents show their title, never `.slides.json`.
      displayName: studioDisplayTitle({
        displayName: file?.displayName ?? readyPayload?.displayName ?? "File",
        relativePath: subtitlePath ?? null,
      }),
      ...(subtitlePath !== undefined ? { subtitlePath } : {}),
      mimeType: file?.mimeType ?? readyPayload?.mimeType ?? "application/octet-stream",
      sizeBytes: file?.sizeBytes ?? readyPayload?.sizeBytes ?? 0,
      activeVersionNumber,
      sourceChat,
      loaded,
    };
  }, [previewTarget, previewState, file]);

  const canImportAsSheet = useMemo(() => {
    if (source === null) {
      return false;
    }
    const pathLower = (source.subtitlePath ?? source.displayName).toLowerCase();
    const mimeLower = source.mimeType.toLowerCase().split(";")[0]?.trim() ?? "";
    return (
      pathLower.endsWith(".xlsx") ||
      pathLower.endsWith(".csv") ||
      mimeLower === "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet" ||
      mimeLower === "text/csv"
    );
  }, [source]);

  const zekeKind =
    source === null ? null : nativeStudioDocumentKindOf(source.subtitlePath ?? source.displayName);
  // An open sheet's toolbar downloads the sheet that is on screen.
  const hasOwnDownload =
    previewState.status === "ready" &&
    previewState.payload.fileId === previewTarget?.fileId &&
    previewState.payload.kind === "sheets";
  const previewActions = useMemo<FilePreviewActions | null>(() => {
    if (previewTarget === null) {
      return null;
    }
    const { fileId, versionNumber } = previewTarget;
    return {
      ...(zekeKind === null
        ? {
            onOpenExternal: async () => {
              await actions.openLibraryFile(fileId, versionNumber ?? undefined);
            },
            onReveal: async () => {
              await actions.revealLibraryFile(fileId, versionNumber ?? undefined);
            },
            onSaveCopy: async () => {
              await actions.saveLibraryFileCopy(fileId, versionNumber ?? undefined);
            },
          }
        : hasOwnDownload
          ? {}
          : {
              download: {
                kind: zekeKind,
                run: (format) =>
                  void actions.saveDocumentExport(fileId, format, versionNumber ?? undefined),
              },
            }),
      ...(canImportAsSheet
        ? {
            onEditAsSheet: async () => {
              await actions.importSpreadsheetCopy(fileId, versionNumber ?? undefined);
            },
          }
        : {}),
      onStartNewChat: async () => {
        await actions.startNewChatWithFile(fileId);
      },
      onOpenSourceChat: (chatId) => {
        void actions.openSourceChat(chatId, { previewFileId: fileId, versionNumber });
      },
      onClose: actions.closeFilePreview,
    };
  }, [previewTarget, actions, canImportAsSheet, zekeKind, hasOwnDownload]);

  const readyPayload =
    previewTarget !== null &&
    previewState.status === "ready" &&
    previewState.payload.fileId === previewTarget.fileId
      ? previewState.payload
      : null;

  const previewFileId = previewTarget?.fileId ?? null;
  const handleReloadLatest = useCallback(() => {
    if (previewFileId === null) {
      return Promise.resolve();
    }
    return actions.openFilePreview(previewFileId, null);
  }, [actions, previewFileId]);

  const handleRefreshLatest = useCallback(() => {
    if (previewFileId === null) {
      return Promise.resolve();
    }
    return actions.refreshLivePreview(previewFileId);
  }, [actions, previewFileId]);

  const noun = readyPayload?.kind === "whiteboard" ? "whiteboard" : "deck";
  const fileMenuItems = useMemo<ReadonlyArray<SlidesEditorMenuItem>>(() => {
    if (source === null || previewActions === null) {
      return [];
    }
    const fileItems: Array<SlidesEditorMenuItem> = [];
    const addItem = (label: string, run: (() => Promise<unknown> | void) | undefined) => {
      if (run !== undefined) {
        fileItems.push({ label, disabled: busyAction, onSelect: () => void run() });
      }
    };
    addItem(`New thread with this ${noun}`, previewActions.onStartNewChat);
    const sourceChat = source.sourceChat;
    if (sourceChat?.status === "active" && previewActions.onOpenSourceChat !== undefined) {
      const openSourceChat = previewActions.onOpenSourceChat;
      fileItems.push({
        label: "Open the thread that made it",
        onSelect: () => openSourceChat(sourceChat.chatId),
      });
    }
    return fileItems;
  }, [busyAction, noun, previewActions, source]);
  const slidesMenuGroups = useMemo<ReadonlyArray<SlidesEditorMenuGroup>>(
    () => [{ items: fileMenuItems }],
    [fileMenuItems],
  );

  if (source === null || previewActions === null) {
    return null;
  }

  const expandToggle =
    focus !== undefined ? (
      <StudioExpandToggle expanded={focus.expanded} onToggle={focus.onToggleExpand} />
    ) : undefined;

  const customViewer =
    readyPayload?.kind === "slides" ? (
      <StudioSlidesDocument
        key={`${source.id}:${previewTarget?.versionNumber ?? "live"}`}
        payload={readyPayload}
        title={source.displayName}
        menuGroups={slidesMenuGroups}
        onPatchDocument={actions.patchDocument}
        onRefreshLatest={handleRefreshLatest}
        onImportImage={actions.importSlidesImage}
        presenter={actions.slidesPresenter()}
        busy={busyAction}
        exportToDownloads={actions.exportDocumentToDownloads}
        onShowExport={(exportId) => void actions.showDocumentExport(exportId)}
        onOpenExternal={previewActions.onOpenExternal}
        onClose={previewActions.onClose}
        scope={scope}
        headerControls={expandToggle}
      />
    ) : readyPayload?.kind === "sheets" ? (
      <div className="flex min-h-0 flex-1 flex-col">
        <StudioDocumentHeader
          fileId={readyPayload.fileId}
          documentKind="sheets"
          title={studioNameWithoutExtension(source.displayName)}
          scope={scope}
          canPublish={readyPayload.isLatest}
        />
        <StudioCopiedFromNote fileId={readyPayload.fileId} scope={scope} />
        <StudioSheetsViewer
          key={`${source.id}:${previewTarget?.versionNumber ?? "live"}`}
          fileId={readyPayload.fileId}
          scope={scope}
          versionId={readyPayload.versionId}
          versionNumber={readyPayload.versionNumber}
          workbook={readyPayload.workbook}
          charts={readyPayload.charts}
          title={source.displayName}
          readOnly={!readyPayload.isLatest}
          exporting={busyAction}
          onExportSheet={async (format, sheetId) => {
            await actions.saveDocumentExport(
              source.id,
              format,
              previewTarget?.versionNumber ?? undefined,
              format === "csv" ? sheetId : undefined,
            );
          }}
          onPatchDocument={actions.patchDocument}
          onReloadLatest={handleReloadLatest}
        />
      </div>
    ) : readyPayload?.kind === "doc" ? (
      <StudioDocEditor
        key={`${source.id}:${previewTarget?.versionNumber ?? "live"}`}
        payload={readyPayload}
        readOnly={!readyPayload.isLatest}
        scope={scope}
        onPatchDocument={actions.patchDocument}
        onImportImage={actions.importDocImage}
        onTakeTitleFocus={actions.takeTitleFocus}
        onTakeTextFocus={actions.takeTextFocus}
        onRefreshLatest={handleRefreshLatest}
        onReportUnsaved={actions.reportUnsaved}
      />
    ) : readyPayload?.kind === "whiteboard" ? (
      <Suspense fallback={null}>
        <StudioBoardEditor
          key={`${source.id}:${previewTarget?.versionNumber ?? "live"}`}
          payload={readyPayload}
          scope={scope}
          actions={actions}
          fileItems={fileMenuItems}
          headerControls={expandToggle}
          onClose={previewActions.onClose}
        />
      </Suspense>
    ) : readyPayload !== null && isStudioMarkdownFile(readyPayload) ? (
      <StudioMarkdownDoc
        key={`${source.id}:${previewTarget?.versionNumber ?? "live"}`}
        payload={readyPayload}
        name={studioMarkdownNameOf(source.displayName)}
        scope={scope}
        busy={busyAction}
        onEdit={actions.editMarkdownFile}
        onRefresh={handleRefreshLatest}
      />
    ) : undefined;

  const notice =
    readyPayload !== null && readyPayload.kind !== "slides" && readyPayload.kind !== "sheets"
      ? readyPayload.notice
      : undefined;

  const disclosure =
    previewDisclosure !== null &&
    previewDisclosure.fileId === source.id &&
    previewDisclosure.versionNumber === (previewTarget?.versionNumber ?? null)
      ? {
          title: previewDisclosure.title,
          warnings: previewDisclosure.warnings,
          onDismiss: actions.dismissPreviewDisclosure,
        }
      : undefined;

  return (
    <FilePreviewShell
      source={source}
      actions={previewActions}
      busy={busyAction}
      customViewer={customViewer}
      customViewerHasHeader={readyPayload?.kind === "slides" || readyPayload?.kind === "whiteboard"}
      notice={notice}
      disclosure={disclosure}
      defaultWidthRatio={defaultRatioFor(source.subtitlePath ?? source.displayName)}
      expanded={focus?.expanded === true}
      onToggleExpand={focus?.onToggleExpand}
      headerTrail={expandToggle}
      focusBanner={
        focus !== undefined ? (
          <StudioFocusBanner
            backLabel={focus.backLabel}
            onBack={focus.onToggleExpand}
            onAskStudio={focus.onAskStudio}
          />
        ) : undefined
      }
    />
  );
});
