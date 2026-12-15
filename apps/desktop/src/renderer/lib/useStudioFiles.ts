import type {
  RunTarget,
  StudioApprovalDecision,
  StudioArtifact,
  StudioArtifactVersion,
  StudioAttachmentRef,
  StudioProvider,
  StudioReasoningEffort,
  StudioScope,
} from "@zeke/shared";
import { studioArtifactKindForPath, studioFileUrl } from "@zeke/shared/studioFileUrls";
import { type RefObject, useCallback, useRef, useState } from "react";
import type {
  StudioAnswer,
  StudioArtifactPreviewPayload,
  StudioChatPage,
  StudioPickedAttachments,
  StudioPrivateFileEntry,
  StudioPrivateFileFilter,
  StudioProviderActionKind,
  StudioProviderActionResult,
  StudioRecoverMode,
  StudioSnapshot,
} from "../../studioIpc.ts";
import type {
  FilePreviewBytesResult,
  FilePreviewSource,
} from "../components/file-preview/file-preview-types.ts";

export type StudioSidebarTab = "chats" | "files";

export interface StudioController {
  readonly enabled: boolean;
  readonly snapshot: StudioSnapshot | null;
  readonly chatPage: StudioChatPage | null;
  readonly selectedChatId: string | null;
  readonly sidebarTab: StudioSidebarTab;
  readonly previewTarget: StudioPreviewTarget | null;
  readonly revealTarget: StudioRevealTarget | null;
  readonly focusComposerToken: number;
  readonly attachmentsByChat: Readonly<Record<string, ReadonlyArray<StudioAttachmentRef>>>;
  readonly target: RunTarget;
  readonly favorites: ReadonlyArray<string>;
  readonly stickyEfforts: Readonly<Record<string, StudioReasoningEffort>>;
  readonly notice: string | null;
  readonly busyAction: boolean;
  readonly setSidebarTab: (tab: StudioSidebarTab) => void;
  readonly selectChat: (chatId: string | null) => void;
  readonly createNewChat: () => Promise<void>;
  readonly archiveChat: (chatId: string) => Promise<void>;
  readonly deleteChat: (chatId: string) => Promise<void>;
  readonly saveDraft: (chatId: string, draftText: string) => void;
  readonly setChatAttachments: (
    chatId: string,
    attachments: ReadonlyArray<StudioAttachmentRef>,
  ) => void;
  readonly setTarget: (next: RunTarget) => void;
  readonly toggleFavorite: (provider: StudioProvider, model: string) => void;
  readonly pickAttachments: () => Promise<StudioPickedAttachments>;
  readonly sendPrompt: (
    prompt: string,
    attachments?: ReadonlyArray<StudioAttachmentRef>,
  ) => Promise<boolean>;
  readonly cancelRun: (runId: string) => Promise<void>;
  readonly decideApproval: (
    runId: string,
    approvalId: string,
    decision: StudioApprovalDecision,
    decisionNote?: string | null,
  ) => Promise<void>;
  readonly recoverRun: (chatId: string, runId: string, mode: StudioRecoverMode) => Promise<void>;
  readonly triggerProviderAction: (
    provider: StudioProvider,
    action: StudioProviderActionKind,
    authUrl?: string | null,
  ) => Promise<StudioProviderActionResult | null>;
  readonly refreshCapabilities: (force?: boolean) => Promise<void>;
  readonly restoreArtifactVersion: (artifactId: string, versionNumber: number) => Promise<boolean>;
  readonly saveArtifactCopy: (artifactId: string, versionNumber: number) => Promise<void>;
  readonly revealArtifact: (artifactId: string, versionNumber: number) => Promise<void>;
  readonly openArtifactExternal: (artifactId: string, versionNumber: number) => Promise<void>;
  readonly openArtifactPreview: (artifactId: string, versionNumber: number) => void;
  readonly closeArtifactPreview: () => void;
  readonly readArtifactPreview: (
    artifactId: string,
    versionNumber: number,
  ) => Promise<StudioAnswer<StudioArtifactPreviewPayload>>;
  readonly searchFiles: (
    query: string,
    filter: StudioPrivateFileFilter,
  ) => Promise<StudioAnswer<ReadonlyArray<StudioPrivateFileEntry>>>;
  readonly openFileInConversation: (input: StudioOpenFileInConversationInput) => void;
  readonly clearRevealTarget: (token?: number) => void;
}

export const sameScope = (
  a: StudioScope | null | undefined,
  b: StudioScope | null | undefined,
): boolean =>
  a !== null &&
  a !== undefined &&
  b !== null &&
  b !== undefined &&
  a.accountId === b.accountId &&
  a.workspaceId === b.workspaceId;

export const makeClientRequestId = (): string => {
  if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
    return crypto.randomUUID();
  }
  return `req-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
};

export const clearScopeFromSnapshot = (prev: StudioSnapshot | null): StudioSnapshot | null =>
  prev === null
    ? null
    : {
        ...prev,
        scope: null,
        chats: [],
        activeRunIds: [],
        pendingApprovalCount: 0,
        notice: null,
      };

export const makeStudioPreviewBytesReader =
  (
    readArtifactPreview: (
      artifactId: string,
      versionNumber: number,
    ) => Promise<StudioAnswer<StudioArtifactPreviewPayload>>,
  ) =>
  async (artifactId: string, versionNumber?: number): Promise<FilePreviewBytesResult> => {
    const answer = await readArtifactPreview(artifactId, versionNumber ?? 1);
    if (!answer.ok) {
      return { ok: false as const, message: answer.message };
    }
    return {
      ok: true as const,
      bytes: answer.data.bytes,
      ...(answer.data.companionPdf !== undefined
        ? { companionPdfBytes: answer.data.companionPdf.bytes }
        : {}),
    };
  };

export const buildStudioPreviewSource = (input: {
  readonly artifact: StudioArtifact;
  readonly versions: ReadonlyArray<StudioArtifactVersion>;
  readonly activeVersionNumber: number;
  readonly readBytes: (id: string, versionNumber?: number) => Promise<FilePreviewBytesResult>;
}): FilePreviewSource => {
  const { artifact, versions, activeVersionNumber, readBytes } = input;
  const latestVersionNumber = versions[0]?.versionNumber;
  const kind = studioArtifactKindForPath(artifact.relativePath);
  return {
    id: artifact.artifactId,
    displayName: artifact.displayName,
    subtitlePath: artifact.relativePath,
    mimeType: artifact.mimeType,
    sizeBytes: artifact.sizeBytes,
    activeVersionNumber,
    versions: versions.map((v) => ({
      versionNumber: v.versionNumber,
      sizeBytes: v.sizeBytes,
      isLatest: v.versionNumber === latestVersionNumber,
      isInitial: v.versionNumber === 1,
    })),
    ...(kind === "image"
      ? { imageUrl: studioFileUrl(artifact.artifactId, activeVersionNumber) }
      : {}),
    readBytes,
  };
};

export interface StudioPreviewTarget {
  readonly chatId: string;
  readonly artifactId: string;
  readonly versionNumber: number;
}

export interface StudioRevealTarget {
  readonly chatId: string;
  readonly artifactId: string;
  readonly runId: string | null;
  readonly token: number;
}

export interface StudioOpenFileInConversationInput {
  readonly chatId: string;
  readonly artifactId: string;
  readonly versionNumber: number;
  readonly runId: string | null;
}

/**
 * Isolated file preview, Private Files FTS5 search, reveal-in-chat, and
 * per-chat unsent attachment state for `useStudio`.
 */
export function useStudioFiles(deps: {
  readonly scopeRef: RefObject<StudioScope | null>;
  readonly selectedChatIdRef: RefObject<string | null>;
  readonly runScopedAction: <T>(
    run: (scope: StudioScope) => Promise<StudioAnswer<T>>,
    fallbackError: string,
    onSuccess?: (data: T, scope: StudioScope) => void,
  ) => Promise<T | null>;
}) {
  const { scopeRef, selectedChatIdRef, runScopedAction } = deps;
  const [previewTarget, setPreviewTarget] = useState<StudioPreviewTarget | null>(null);
  const [revealTarget, setRevealTarget] = useState<StudioRevealTarget | null>(null);
  const [focusComposerToken, setFocusComposerToken] = useState(0);
  const focusTokenSeqRef = useRef(0);
  const [attachmentsByChat, setAttachmentsByChat] = useState<
    Readonly<Record<string, ReadonlyArray<StudioAttachmentRef>>>
  >({});

  const requestComposerFocus = useCallback(() => {
    focusTokenSeqRef.current += 1;
    setFocusComposerToken(focusTokenSeqRef.current);
  }, []);

  const clearComposerFocus = useCallback(() => {
    setFocusComposerToken(0);
  }, []);

  const resetForScopeChange = () => {
    setPreviewTarget(null);
    setRevealTarget(null);
    setFocusComposerToken(0);
    setAttachmentsByChat({});
  };

  const setChatAttachments = useCallback(
    (chatId: string, next: ReadonlyArray<StudioAttachmentRef>) => {
      setAttachmentsByChat((prev) => {
        if (next.length === 0) {
          if (!(chatId in prev)) {
            return prev;
          }
          const copy = { ...prev };
          delete copy[chatId];
          return copy;
        }
        return { ...prev, [chatId]: next };
      });
    },
    [],
  );

  const restoreArtifactVersion = useCallback(
    async (artifactId: string, versionNumber: number): Promise<boolean> => {
      const result = await runScopedAction(
        (scope) =>
          window.zeke.restoreStudioArtifactVersion({
            accountId: scope.accountId,
            workspaceId: scope.workspaceId,
            artifactId,
            versionNumber,
          }),
        "Studio could not restore that version.",
      );
      if (result !== null) {
        setPreviewTarget((prev) =>
          prev !== null && prev.artifactId === artifactId
            ? { ...prev, versionNumber: result.version.versionNumber }
            : prev,
        );
      }
      return result !== null;
    },
    [runScopedAction],
  );

  const openArtifactPreview = useCallback(
    (artifactId: string, versionNumber: number) => {
      const chatId = selectedChatIdRef.current;
      if (chatId === null) {
        return;
      }
      setPreviewTarget({ chatId, artifactId, versionNumber });
    },
    [selectedChatIdRef],
  );

  const closeArtifactPreview = useCallback(() => {
    setPreviewTarget(null);
  }, []);

  const clearRevealTarget = useCallback((token?: number) => {
    setRevealTarget((prev) => {
      if (prev === null) {
        return null;
      }
      if (token !== undefined && prev.token !== token) {
        return prev;
      }
      return null;
    });
  }, []);

  const readArtifactPreview = useCallback(
    async (
      artifactId: string,
      versionNumber: number,
    ): Promise<StudioAnswer<StudioArtifactPreviewPayload>> => {
      const scope = scopeRef.current;
      if (scope === null) {
        return {
          ok: false,
          error: "scope_mismatch",
          message: "Select a workspace to preview files.",
        };
      }
      try {
        return await window.zeke.readStudioArtifactPreview({
          accountId: scope.accountId,
          workspaceId: scope.workspaceId,
          artifactId,
          versionNumber,
        });
      } catch {
        return {
          ok: false,
          error: "internal_error",
          message: "Studio could not load this file for preview.",
        };
      }
    },
    [scopeRef],
  );

  const searchFiles = useCallback(
    async (
      query: string,
      filter: StudioPrivateFileFilter,
    ): Promise<StudioAnswer<ReadonlyArray<StudioPrivateFileEntry>>> => {
      const scope = scopeRef.current;
      if (scope === null) {
        return {
          ok: false,
          error: "scope_mismatch",
          message: "Select a workspace to browse private files.",
        };
      }
      try {
        return await window.zeke.searchStudioFiles({
          accountId: scope.accountId,
          workspaceId: scope.workspaceId,
          query,
          filter,
        });
      } catch {
        return {
          ok: false,
          error: "internal_error",
          message: "Studio could not search your private files.",
        };
      }
    },
    [scopeRef],
  );

  const saveArtifactCopy = useCallback(
    async (artifactId: string, versionNumber: number) => {
      await runScopedAction(
        (scope) =>
          window.zeke.saveStudioArtifactCopy({
            accountId: scope.accountId,
            workspaceId: scope.workspaceId,
            artifactId,
            versionNumber,
          }),
        "Studio could not save a copy of that file.",
      );
    },
    [runScopedAction],
  );

  const revealArtifact = useCallback(
    async (artifactId: string, versionNumber: number) => {
      await runScopedAction(
        (scope) =>
          window.zeke.revealStudioArtifact({
            accountId: scope.accountId,
            workspaceId: scope.workspaceId,
            artifactId,
            versionNumber,
          }),
        "Studio could not reveal that file in Finder.",
      );
    },
    [runScopedAction],
  );

  const openArtifactExternal = useCallback(
    async (artifactId: string, versionNumber: number) => {
      await runScopedAction(
        (scope) =>
          window.zeke.openStudioArtifactExternal({
            accountId: scope.accountId,
            workspaceId: scope.workspaceId,
            artifactId,
            versionNumber,
          }),
        "Studio could not open that file.",
      );
    },
    [runScopedAction],
  );

  return {
    previewTarget,
    setPreviewTarget,
    revealTarget,
    setRevealTarget,
    clearRevealTarget,
    focusComposerToken,
    requestComposerFocus,
    clearComposerFocus,
    attachmentsByChat,
    setChatAttachments,
    resetForScopeChange,
    restoreArtifactVersion,
    openArtifactPreview,
    closeArtifactPreview,
    readArtifactPreview,
    searchFiles,
    saveArtifactCopy,
    revealArtifact,
    openArtifactExternal,
  };
}
