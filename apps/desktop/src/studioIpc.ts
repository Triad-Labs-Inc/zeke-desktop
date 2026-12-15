import type {
  RunnerProviderCapability,
  RunTarget,
  StudioActivityItem,
  StudioApproval,
  StudioApprovalDecision,
  StudioAttachmentRef,
  StudioChat,
  StudioMessage,
  StudioProvider,
  StudioProviderSession,
  StudioRun,
  StudioScope,
} from "@zeke/shared";

/** Lifecycle phase of the supervised local Studio runner utility process. */
export type RunnerSupervisorPhase =
  "idle" | "starting" | "ready" | "restarting" | "circuit_open" | "shutting_down" | "stopped";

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
  setStudioVisibleChat: "studio:set-visible-chat",
  startStudioRun: "studio:start-run",
  cancelStudioRun: "studio:cancel-run",
  decideStudioApproval: "studio:decide-approval",
  recoverStudioRun: "studio:recover-run",
  getStudioCapabilities: "studio:get-capabilities",
  triggerProviderAction: "studio:trigger-provider-action",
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
  StudioIpcChannel.setStudioVisibleChat,
  StudioIpcChannel.startStudioRun,
  StudioIpcChannel.cancelStudioRun,
  StudioIpcChannel.decideStudioApproval,
  StudioIpcChannel.recoverStudioRun,
  StudioIpcChannel.getStudioCapabilities,
  StudioIpcChannel.triggerProviderAction,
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

export interface StudioChatPage {
  readonly revision: number;
  readonly scope: StudioScope;
  readonly chat: StudioChat;
  readonly messages: ReadonlyArray<StudioMessage>;
  readonly runs: ReadonlyArray<StudioRun>;
  readonly activitiesByRun: Readonly<Record<string, ReadonlyArray<StudioActivityItem>>>;
  readonly approvals: ReadonlyArray<StudioApproval>;
  readonly providerSessions: ReadonlyArray<StudioProviderSession>;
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
  readonly onStudioChanged: (listener: (event: StudioChangedEvent) => void) => () => void;
  readonly onStudioInvalidated: (listener: (event: StudioInvalidatedEvent) => void) => () => void;
}
