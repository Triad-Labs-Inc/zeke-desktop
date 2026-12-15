import type {
  RunnerProviderCapability,
  RunTarget,
  StudioActivityItem,
  StudioApproval,
  StudioApprovalDecision,
  StudioArtifact,
  StudioArtifactVersion,
  StudioAttachmentRef,
  StudioChat,
  StudioChatStatus,
  StudioMessage,
  StudioProvider,
  StudioProviderSession,
  StudioRun,
  StudioScope,
} from "@zeke/shared";
import type { StudioArtifactKind } from "@zeke/shared/studioFileUrls";

/** Lifecycle phase of the supervised local Studio runner utility process. */
export type RunnerSupervisorPhase =
  "idle" | "starting" | "ready" | "restarting" | "circuit_open" | "shutting_down" | "stopped";

/**
 * Private Use Area delimiters wrapping matched FTS5 terms inside Studio search
 * snippets. Stripped from indexed content so literal `[...]` brackets in
 * Markdown, JSON, or code never falsely highlight in Private Files results.
 */
export const studioSnippetOpenSentinel = "\uE000";
export const studioSnippetCloseSentinel = "\uE001";

/**
 * Shared IPC contracts for Agentic Studio, separated from `ipc.ts` (which
 * spreads `StudioIpcChannel` into `IpcChannel` and extends `ZekeApi` with
 * `StudioZekeApi`), following `docsIpc.ts` conventions.
 *
 * Effect-free so preload and renderer can import these types without bundling Effect.
 */

export const StudioIpcChannel = {
  getStudioSnapshot: "studio:get-snapshot",
  getStudioChatPage: "studio:get-chat-page",
  createStudioChat: "studio:create-chat",
  updateStudioDraft: "studio:update-draft",
  archiveStudioChat: "studio:archive-chat",
  deleteStudioChat: "studio:delete-chat",
  setStudioVisibleChat: "studio:set-visible-chat",
  startStudioRun: "studio:start-run",
  cancelStudioRun: "studio:cancel-run",
  decideStudioApproval: "studio:decide-approval",
  recoverStudioRun: "studio:recover-run",
  getStudioCapabilities: "studio:get-capabilities",
  triggerProviderAction: "studio:trigger-provider-action",
  pickStudioAttachments: "studio:pick-attachments",
  restoreStudioArtifactVersion: "studio:restore-artifact-version",
  saveStudioArtifactCopy: "studio:save-artifact-copy",
  revealStudioArtifact: "studio:reveal-artifact",
  openStudioArtifactExternal: "studio:open-artifact-external",
  readStudioArtifactPreview: "studio:read-artifact-preview",
  searchStudioFiles: "studio:search-files",
  rescanStudioArtifacts: "studio:rescan-artifacts",
  hasStudioAccountData: "studio:has-account-data",
  deleteStudioAccountData: "studio:delete-account-data",
  /** Main -> window: compact revisioned patch for the visible chat or active scope. */
  studioChanged: "studio:changed",
  /** Main -> window: coarse invalidation for background chats, scope switches, or crashes. */
  studioInvalidated: "studio:invalidated",
} as const;

export const studioChannels = [
  StudioIpcChannel.getStudioSnapshot,
  StudioIpcChannel.getStudioChatPage,
  StudioIpcChannel.createStudioChat,
  StudioIpcChannel.updateStudioDraft,
  StudioIpcChannel.archiveStudioChat,
  StudioIpcChannel.deleteStudioChat,
  StudioIpcChannel.setStudioVisibleChat,
  StudioIpcChannel.startStudioRun,
  StudioIpcChannel.cancelStudioRun,
  StudioIpcChannel.decideStudioApproval,
  StudioIpcChannel.recoverStudioRun,
  StudioIpcChannel.getStudioCapabilities,
  StudioIpcChannel.triggerProviderAction,
  StudioIpcChannel.pickStudioAttachments,
  StudioIpcChannel.restoreStudioArtifactVersion,
  StudioIpcChannel.saveStudioArtifactCopy,
  StudioIpcChannel.revealStudioArtifact,
  StudioIpcChannel.openStudioArtifactExternal,
  StudioIpcChannel.readStudioArtifactPreview,
  StudioIpcChannel.searchStudioFiles,
  StudioIpcChannel.rescanStudioArtifacts,
  StudioIpcChannel.hasStudioAccountData,
  StudioIpcChannel.deleteStudioAccountData,
] as const;

export type StudioChannel = (typeof studioChannels)[number];

export type StudioProviderActionKind =
  "open_install_url" | "open_auth_url" | "copy_install" | "copy_login" | "recheck";

export type StudioRecoverMode = "retry" | "continue";

export interface StudioChatSummary {
  readonly chat: StudioChat;
  readonly activeRunStatus: StudioRun["status"] | null;
  readonly pendingApprovalCount: number;
  readonly hasInterruptedRun: boolean;
}

export interface StudioSnapshot {
  readonly enabled: boolean;
  readonly revision: number;
  readonly scope: StudioScope | null;
  readonly chats: ReadonlyArray<StudioChatSummary>;
  readonly capabilities: ReadonlyArray<RunnerProviderCapability>;
  readonly activeRunIds: ReadonlyArray<string>;
  readonly pendingApprovalCount: number;
  readonly runnerPhase: RunnerSupervisorPhase;
  readonly notice: string | null;
}

export interface StudioArtifactWithVersions {
  readonly artifact: StudioArtifact;
  readonly versions: ReadonlyArray<StudioArtifactVersion>;
}

export interface StudioChatPage {
  readonly revision: number;
  readonly scope: StudioScope;
  readonly chat: StudioChat;
  readonly messages: ReadonlyArray<StudioMessage>;
  readonly runs: ReadonlyArray<StudioRun>;
  readonly activitiesByRun: Readonly<Record<string, ReadonlyArray<StudioActivityItem>>>;
  readonly approvals: ReadonlyArray<StudioApproval>;
  readonly providerSessions: ReadonlyArray<StudioProviderSession>;
  readonly artifacts: ReadonlyArray<StudioArtifactWithVersions>;
}

export type StudioActionErrorCode =
  | "studio_disabled"
  | "scope_mismatch"
  | "invalid_request"
  | "not_found"
  | "invalid_state"
  | "provider_not_ready"
  | "internal_error";

export type StudioAnswer<T> =
  | { readonly ok: true; readonly data: T }
  | { readonly ok: false; readonly error: StudioActionErrorCode; readonly message: string };

/** Compact revisioned patch emitted on `studio:changed` for the visible chat or capabilities. */
export interface StudioChangedEvent {
  readonly revision: number;
  readonly scope: StudioScope | null;
  readonly chatId: string | null;
  readonly chatPage?: StudioChatPage;
  readonly chats?: ReadonlyArray<StudioChatSummary>;
  readonly capabilities?: ReadonlyArray<RunnerProviderCapability>;
  readonly activeRunIds?: ReadonlyArray<string>;
  readonly pendingApprovalCount?: number;
  readonly runnerPhase?: RunnerSupervisorPhase;
}

/** Coarse invalidation emitted on `studio:invalidated` for scope swaps, background chats, or crashes. */
export interface StudioInvalidatedEvent {
  readonly revision: number;
  readonly scope: StudioScope | null;
  readonly chatId: string | null;
  readonly reason:
    | "scope_changed"
    | "background_chat_updated"
    | "runner_crashed"
    | "account_signed_out"
    | "workspace_revoked"
    | "chat_list_changed";
}

export interface StudioCreateChatRequest {
  readonly accountId: string;
  readonly workspaceId: string;
  readonly title?: string;
  readonly lastTarget?: RunTarget | null;
}

export interface StudioUpdateDraftRequest {
  readonly accountId: string;
  readonly workspaceId: string;
  readonly chatId: string;
  readonly draftText: string;
  readonly lastTarget?: RunTarget | null;
}

export interface StudioStartRunRequest {
  readonly accountId: string;
  readonly workspaceId: string;
  readonly chatId: string;
  readonly clientRequestId: string;
  readonly prompt: string;
  readonly target: RunTarget;
  readonly attachments?: ReadonlyArray<StudioAttachmentRef>;
}

export interface StudioCancelRunRequest {
  readonly accountId: string;
  readonly workspaceId: string;
  readonly runId: string;
}

export interface StudioDecideApprovalRequest {
  readonly accountId: string;
  readonly workspaceId: string;
  readonly runId: string;
  readonly approvalId: string;
  readonly decision: StudioApprovalDecision;
  readonly decisionNote?: string | null;
}

export interface StudioRecoverRunRequest {
  readonly accountId: string;
  readonly workspaceId: string;
  readonly chatId: string;
  readonly runId: string;
  readonly mode: StudioRecoverMode;
  readonly clientRequestId: string;
}

export interface StudioProviderActionRequest {
  readonly accountId: string;
  readonly workspaceId: string;
  readonly provider: StudioProvider;
  readonly action: StudioProviderActionKind;
  readonly authUrl?: string | null;
}

export interface StudioProviderActionResult {
  readonly copiedText?: string;
  readonly openedUrl?: string;
  readonly capabilities?: ReadonlyArray<RunnerProviderCapability>;
}

export interface StudioArtifactActionRequest {
  readonly accountId: string;
  readonly workspaceId: string;
  readonly artifactId: string;
  readonly versionNumber: number;
}

export interface StudioArtifactPreviewPayload {
  readonly artifactId: string;
  readonly versionNumber: number;
  readonly relativePath: string;
  readonly displayName: string;
  readonly mimeType: string;
  readonly sizeBytes: number;
  readonly bytes: Uint8Array;
  readonly companionPdf?: {
    readonly artifactId: string;
    readonly versionNumber: number;
    readonly bytes: Uint8Array;
  };
}

export type StudioPrivateFileFilter =
  "all" | "pdf" | "spreadsheet" | "presentation" | "markdown" | "image" | "other";

export interface StudioSearchFilesRequest {
  readonly accountId: string;
  readonly workspaceId: string;
  readonly query: string;
  readonly filter: StudioPrivateFileFilter;
  readonly limit?: number;
}

export interface StudioPrivateFileEntry {
  readonly artifact: StudioArtifact;
  readonly versions: ReadonlyArray<StudioArtifactVersion>;
  readonly latestVersion: StudioArtifactVersion | null;
  readonly chatId: string;
  readonly chatTitle: string;
  readonly chatStatus: StudioChatStatus;
  readonly producingRunId: string | null;
  readonly kind: StudioArtifactKind;
  readonly snippet: string | null;
}

export interface StudioPickedAttachments {
  readonly chatId: string | null;
  readonly attachments: ReadonlyArray<StudioAttachmentRef>;
}

export interface StudioZekeApi {
  readonly getStudioSnapshot: () => Promise<StudioSnapshot>;
  readonly getStudioChatPage: (
    accountId: string,
    workspaceId: string,
    chatId: string,
  ) => Promise<StudioAnswer<StudioChatPage>>;
  readonly createStudioChat: (
    request: StudioCreateChatRequest,
  ) => Promise<StudioAnswer<StudioChat>>;
  readonly updateStudioDraft: (
    request: StudioUpdateDraftRequest,
  ) => Promise<StudioAnswer<StudioChat>>;
  readonly archiveStudioChat: (
    accountId: string,
    workspaceId: string,
    chatId: string,
  ) => Promise<StudioAnswer<StudioChat>>;
  readonly deleteStudioChat: (
    accountId: string,
    workspaceId: string,
    chatId: string,
  ) => Promise<StudioAnswer<{ readonly deleted: boolean; readonly trashedFolder: boolean }>>;
  readonly setStudioVisibleChat: (
    accountId: string,
    workspaceId: string,
    chatId: string | null,
  ) => Promise<void>;
  readonly startStudioRun: (
    request: StudioStartRunRequest,
  ) => Promise<StudioAnswer<{ readonly run: StudioRun; readonly replayed: boolean }>>;
  readonly cancelStudioRun: (
    request: StudioCancelRunRequest,
  ) => Promise<StudioAnswer<{ readonly cancelled: boolean }>>;
  readonly decideStudioApproval: (
    request: StudioDecideApprovalRequest,
  ) => Promise<StudioAnswer<StudioApproval>>;
  readonly recoverStudioRun: (
    request: StudioRecoverRunRequest,
  ) => Promise<StudioAnswer<{ readonly run: StudioRun; readonly replayed: boolean }>>;
  readonly getStudioCapabilities: (
    refresh?: boolean,
  ) => Promise<ReadonlyArray<RunnerProviderCapability>>;
  readonly triggerProviderAction: (
    request: StudioProviderActionRequest,
  ) => Promise<StudioAnswer<StudioProviderActionResult>>;
  readonly pickStudioAttachments: (
    accountId: string,
    workspaceId: string,
    chatId: string | null,
    lastTarget?: RunTarget | null,
  ) => Promise<StudioAnswer<StudioPickedAttachments>>;
  readonly restoreStudioArtifactVersion: (
    request: StudioArtifactActionRequest,
  ) => Promise<
    StudioAnswer<{ readonly artifact: StudioArtifact; readonly version: StudioArtifactVersion }>
  >;
  readonly saveStudioArtifactCopy: (
    request: StudioArtifactActionRequest,
  ) => Promise<StudioAnswer<{ readonly savedPath: string | null }>>;
  readonly revealStudioArtifact: (
    request: StudioArtifactActionRequest,
  ) => Promise<StudioAnswer<{ readonly revealed: boolean }>>;
  readonly openStudioArtifactExternal: (
    request: StudioArtifactActionRequest,
  ) => Promise<StudioAnswer<{ readonly opened: boolean }>>;
  readonly readStudioArtifactPreview: (
    request: StudioArtifactActionRequest,
  ) => Promise<StudioAnswer<StudioArtifactPreviewPayload>>;
  readonly searchStudioFiles: (
    request: StudioSearchFilesRequest,
  ) => Promise<StudioAnswer<ReadonlyArray<StudioPrivateFileEntry>>>;
  readonly rescanStudioArtifacts: (
    accountId: string,
    workspaceId: string,
    chatId: string,
  ) => Promise<StudioAnswer<{ readonly createdCount: number }>>;
  readonly hasStudioAccountData: (accountId: string) => Promise<boolean>;
  readonly deleteStudioAccountData: (
    accountId: string,
  ) => Promise<StudioAnswer<{ readonly trashedAccount: boolean }>>;
  readonly onStudioChanged: (listener: (event: StudioChangedEvent) => void) => () => void;
  readonly onStudioInvalidated: (listener: (event: StudioInvalidatedEvent) => void) => () => void;
}
