import type {
  ConnectionActivityEntry,
  ProviderSetupResult,
  RunnerProviderCapability,
  RunTarget,
  StudioActivityItem,
  StudioApproval,
  StudioApprovalDecision,
  StudioAttachmentRef,
  StudioChartSpec,
  StudioChat,
  StudioCodebaseOrigin,
  StudioCodebaseStorageSetting,
  StudioDocumentAssetRef,
  StudioDocumentCreateRequest,
  StudioDocumentCreateResult,
  StudioDocumentExportRequest,
  StudioDocumentExportResult,
  StudioDocumentFailureCode,
  StudioDocumentPatchRequest,
  StudioDocumentPatchResult,
  StudioDocumentReadRequest,
  StudioDocumentReadResult,
  StudioDocumentVersionMeta,
  StudioHandoffPreview,
  StudioHandoffReceipt,
  StudioLibraryFile,
  StudioLibraryFileFilter,
  StudioLibraryFileOrigin,
  StudioLibraryFileVersion,
  StudioLibrarySearchMatch,
  StudioExecutionMode,
  StudioMessage,
  StudioPickedCodebaseFolder,
  StudioProject,
  StudioPrivateFilesChoice,
  StudioProjectCodebase,
  StudioProvider,
  StudioRun,
  StudioThreadMessage,
  StudioRunStatus,
  StudioScope,
  StudioSettings,
  StudioSheetsWorkbook,
  StudioSlidesDeck,
} from "@zeke/shared";
import type { ConnectionStatus } from "@zeke/shared/connectionRules";
import type { StudioChatDiffSummary, StudioChatFileDiff } from "@zeke/shared/studioDiff";
import type { StudioChatPrStatus, StudioPrMergeMethod } from "@zeke/shared/studioPrLoop";
import type { StudioBoardJobId } from "@zeke/shared/studioBoardJobs";
import type { StudioBoardRunSummary } from "@zeke/shared/studioBoardRuns";
import type {
  StudioDocMark,
  StudioDocRunLimit,
  StudioDocRunSummary,
  StudioDocUndoSummary,
} from "@zeke/shared/studioDocRuns";
import type { StudioBoardBody } from "@zeke/shared/studioBoards";
import type { StudioDocBody } from "@zeke/shared/studioDocs";
import type { StudioPrivateFilesFound } from "@zeke/shared/studioPrivateFiles";
import type { GeneratedUiAnswers } from "@zeke/shared/generatedUi";
import type { StudioThreadQuestion } from "@zeke/shared/studioQuestions";
import type { StudioSpaceEdit } from "@zeke/shared/studioSpaceEdits";
import type { StudioPassageSend } from "@zeke/shared/studioPassages";
import type { StudioWorkspaceSend } from "@zeke/shared/studioWorkspaceSends";
import type { StudioPausedTalk, StudioTalkDecision } from "@zeke/shared/studioThreadTalks";
import type { RunnerSupervisorPhase } from "@zeke/shared/studioState";

export type { RunnerSupervisorPhase, StudioDocumentPatchResult };

/**
 * Effect-free IPC contracts for Agentic Studio's private-chat loop, separated
 * from `ipc.ts` (which spreads `StudioIpcChannel` into `IpcChannel` and extends
 * `ZekeApi` with `StudioZekeApi`), following `docsIpc.ts` conventions.
 */

export const StudioIpcChannel = {
  getStudioSnapshot: "studio:get-snapshot",
  getStudioChatPage: "studio:get-chat-page",
  createStudioChat: "studio:create-chat",
  updateStudioDraft: "studio:update-draft",
  archiveStudioChat: "studio:archive-chat",
  deleteStudioChat: "studio:delete-chat",
  setStudioVisibleChat: "studio:set-visible-chat",
  previewStudioHandoff: "studio:preview-handoff",
  startStudioRun: "studio:start-run",
  cancelStudioRun: "studio:cancel-run",
  stopStudioThread: "studio:stop-thread",
  moveStudioThread: "studio:move-thread",
  tryHeldStudioRunNow: "studio:try-held-run-now",
  decideStudioApproval: "studio:decide-approval",
  getStudioThreadConnections: "studio:get-thread-connections",
  setStudioThreadConnection: "studio:set-thread-connection",
  addStudioConnectionToProject: "studio:add-connection-to-project",
  allowStudioConnectionTool: "studio:allow-connection-tool",
  letStudioFullAccessUseApps: "studio:let-full-access-use-apps",
  recoverStudioRun: "studio:recover-run",
  continueStudioChatWithMail: "studio:continue-with-mail",
  answerStudioQuestion: "studio:answer-question",
  answerStudioSend: "studio:answer-send",
  sendStudioPassage: "studio:send-passage",
  answerStudioSpaceEdit: "studio:answer-space-edit",
  decideStudioTalk: "studio:decide-talk",
  getStudioCapabilities: "studio:get-capabilities",
  triggerStudioProviderAction: "studio:trigger-provider-action",
  hasStudioAccountData: "studio:has-account-data",
  deleteStudioAccountData: "studio:delete-account-data",
  pickStudioAttachments: "studio:pick-attachments",
  importStudioAttachments: "studio:import-attachments",
  listStudioLibraryFiles: "studio:list-library-files",
  searchStudioLibraryFiles: "studio:search-library-files",
  startNewStudioChatWithFile: "studio:start-new-chat-with-file",
  listStudioLibraryFileVersions: "studio:list-library-file-versions",
  restoreStudioLibraryFileVersion: "studio:restore-library-file-version",
  openStudioLibraryFile: "studio:open-library-file",
  readStudioLibraryFilePreview: "studio:read-library-file-preview",
  revealStudioLibraryFile: "studio:reveal-library-file",
  saveStudioLibraryFileCopy: "studio:save-library-file-copy",
  createStudioDocument: "studio:create-document",
  readStudioDocument: "studio:read-document",
  patchStudioDocument: "studio:patch-document",
  listStudioBoardRuns: "studio:list-board-runs",
  settleStudioBoardRun: "studio:settle-board-run",
  stopStudioBoardRuns: "studio:stop-board-runs",
  listStudioDocRuns: "studio:list-doc-runs",
  undoStudioDocRun: "studio:undo-doc-run",
  closeStudioDocRun: "studio:close-doc-run",
  exportStudioDocument: "studio:export-document",
  saveStudioDocumentExport: "studio:save-document-export",
  importStudioSpreadsheetCopy: "studio:import-spreadsheet-copy",
  editStudioMarkdownFile: "studio:edit-markdown-file",
  importStudioSlidesImage: "studio:import-slides-image",
  importStudioDocImage: "studio:import-doc-image",
  readStudioDocImage: "studio:read-doc-image",
  saveStudioDocumentExportToDownloads: "studio:save-document-export-to-downloads",
  showStudioDocumentExport: "studio:show-document-export",
  createStudioProject: "studio:create-project",
  updateStudioProject: "studio:update-project",
  archiveStudioProject: "studio:archive-project",
  findStudioChat: "studio:find-chat",
  renameStudioChat: "studio:rename-chat",
  reopenStudioChat: "studio:reopen-chat",
  listArchivedStudioChats: "studio:list-archived-chats",
  countArchivedStudioChats: "studio:count-archived-chats",
  moveStudioChatToProject: "studio:move-chat-to-project",
  moveStudioFileToProject: "studio:move-file-to-project",
  deleteStudioLibraryFile: "studio:delete-library-file",
  pickStudioCodebaseFolder: "studio:pick-codebase-folder",
  attachStudioProjectCodebase: "studio:attach-project-codebase",
  updateStudioProjectCodebase: "studio:update-project-codebase",
  moveStudioCodebaseToProject: "studio:move-codebase-to-project",
  detachStudioProjectCodebase: "studio:detach-project-codebase",
  inspectStudioCodebaseRemoval: "studio:inspect-codebase-removal",
  removeStudioManagedCodebase: "studio:remove-managed-codebase",
  revealStudioCodebaseFolder: "studio:reveal-codebase-folder",
  openStudioCodebaseInTerminal: "studio:open-codebase-in-terminal",
  pickStudioCodebaseStorageFolder: "studio:pick-codebase-storage-folder",
  getStudioCodebaseStorageUsage: "studio:get-codebase-storage-usage",
  getNewStudioRepositoryOptions: "studio:new-repository-options",
  pickNewStudioRepositoryPlace: "studio:pick-new-repository-place",
  createStudioRepository: "studio:create-repository",
  findStudioPrivateFiles: "studio:find-private-files",
  setStudioChatExecutionTarget: "studio:set-chat-execution-target",
  inspectStudioChatWorktree: "studio:inspect-chat-worktree",
  openStudioChatInTerminal: "studio:open-chat-in-terminal",
  openStudioChatInEditor: "studio:open-chat-in-editor",
  revealStudioChatFolder: "studio:reveal-chat-folder",
  getStudioChatDiffSummary: "studio:get-chat-diff-summary",
  getStudioChatFileDiff: "studio:get-chat-file-diff",
  getStudioChatPrStatus: "studio:get-chat-pr-status",
  commitStudioChatChanges: "studio:commit-chat-changes",
  pushStudioChatBranch: "studio:push-chat-branch",
  createStudioChatPr: "studio:create-chat-pr",
  mergeStudioChatPr: "studio:merge-chat-pr",
  listStudioChatTurnSnapshots: "studio:list-chat-turn-snapshots",
  undoStudioChatTurn: "studio:undo-chat-turn",
  getStudioSettings: "studio:get-settings",
  updateStudioSettings: "studio:update-settings",
  /** Main -> window: revisioned incremental patch for active scope or visible chat. */
  studioChanged: "studio:changed",
  /** Main -> window: coarse invalidation for hidden chats, scope switches, or crashes. */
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
  StudioIpcChannel.previewStudioHandoff,
  StudioIpcChannel.startStudioRun,
  StudioIpcChannel.cancelStudioRun,
  StudioIpcChannel.stopStudioThread,
  StudioIpcChannel.moveStudioThread,
  StudioIpcChannel.tryHeldStudioRunNow,
  StudioIpcChannel.decideStudioApproval,
  StudioIpcChannel.getStudioThreadConnections,
  StudioIpcChannel.setStudioThreadConnection,
  StudioIpcChannel.addStudioConnectionToProject,
  StudioIpcChannel.allowStudioConnectionTool,
  StudioIpcChannel.letStudioFullAccessUseApps,
  StudioIpcChannel.recoverStudioRun,
  StudioIpcChannel.continueStudioChatWithMail,
  StudioIpcChannel.answerStudioQuestion,
  StudioIpcChannel.answerStudioSend,
  StudioIpcChannel.sendStudioPassage,
  StudioIpcChannel.answerStudioSpaceEdit,
  StudioIpcChannel.decideStudioTalk,
  StudioIpcChannel.getStudioCapabilities,
  StudioIpcChannel.triggerStudioProviderAction,
  StudioIpcChannel.hasStudioAccountData,
  StudioIpcChannel.deleteStudioAccountData,
  StudioIpcChannel.pickStudioAttachments,
  StudioIpcChannel.importStudioAttachments,
  StudioIpcChannel.listStudioLibraryFiles,
  StudioIpcChannel.searchStudioLibraryFiles,
  StudioIpcChannel.startNewStudioChatWithFile,
  StudioIpcChannel.listStudioLibraryFileVersions,
  StudioIpcChannel.restoreStudioLibraryFileVersion,
  StudioIpcChannel.openStudioLibraryFile,
  StudioIpcChannel.readStudioLibraryFilePreview,
  StudioIpcChannel.revealStudioLibraryFile,
  StudioIpcChannel.saveStudioLibraryFileCopy,
  StudioIpcChannel.createStudioDocument,
  StudioIpcChannel.readStudioDocument,
  StudioIpcChannel.patchStudioDocument,
  StudioIpcChannel.listStudioBoardRuns,
  StudioIpcChannel.settleStudioBoardRun,
  StudioIpcChannel.stopStudioBoardRuns,
  StudioIpcChannel.listStudioDocRuns,
  StudioIpcChannel.undoStudioDocRun,
  StudioIpcChannel.closeStudioDocRun,
  StudioIpcChannel.exportStudioDocument,
  StudioIpcChannel.saveStudioDocumentExport,
  StudioIpcChannel.importStudioSpreadsheetCopy,
  StudioIpcChannel.editStudioMarkdownFile,
  StudioIpcChannel.importStudioSlidesImage,
  StudioIpcChannel.importStudioDocImage,
  StudioIpcChannel.readStudioDocImage,
  StudioIpcChannel.saveStudioDocumentExportToDownloads,
  StudioIpcChannel.showStudioDocumentExport,
  StudioIpcChannel.createStudioProject,
  StudioIpcChannel.updateStudioProject,
  StudioIpcChannel.archiveStudioProject,
  StudioIpcChannel.findStudioChat,
  StudioIpcChannel.renameStudioChat,
  StudioIpcChannel.reopenStudioChat,
  StudioIpcChannel.listArchivedStudioChats,
  StudioIpcChannel.countArchivedStudioChats,
  StudioIpcChannel.moveStudioChatToProject,
  StudioIpcChannel.moveStudioFileToProject,
  StudioIpcChannel.deleteStudioLibraryFile,
  StudioIpcChannel.pickStudioCodebaseFolder,
  StudioIpcChannel.attachStudioProjectCodebase,
  StudioIpcChannel.updateStudioProjectCodebase,
  StudioIpcChannel.moveStudioCodebaseToProject,
  StudioIpcChannel.detachStudioProjectCodebase,
  StudioIpcChannel.inspectStudioCodebaseRemoval,
  StudioIpcChannel.removeStudioManagedCodebase,
  StudioIpcChannel.revealStudioCodebaseFolder,
  StudioIpcChannel.openStudioCodebaseInTerminal,
  StudioIpcChannel.pickStudioCodebaseStorageFolder,
  StudioIpcChannel.getStudioCodebaseStorageUsage,
  StudioIpcChannel.getNewStudioRepositoryOptions,
  StudioIpcChannel.pickNewStudioRepositoryPlace,
  StudioIpcChannel.createStudioRepository,
  StudioIpcChannel.findStudioPrivateFiles,
  StudioIpcChannel.setStudioChatExecutionTarget,
  StudioIpcChannel.inspectStudioChatWorktree,
  StudioIpcChannel.openStudioChatInTerminal,
  StudioIpcChannel.openStudioChatInEditor,
  StudioIpcChannel.revealStudioChatFolder,
  StudioIpcChannel.getStudioChatDiffSummary,
  StudioIpcChannel.getStudioChatFileDiff,
  StudioIpcChannel.getStudioChatPrStatus,
  StudioIpcChannel.commitStudioChatChanges,
  StudioIpcChannel.pushStudioChatBranch,
  StudioIpcChannel.createStudioChatPr,
  StudioIpcChannel.mergeStudioChatPr,
  StudioIpcChannel.listStudioChatTurnSnapshots,
  StudioIpcChannel.undoStudioChatTurn,
  StudioIpcChannel.getStudioSettings,
  StudioIpcChannel.updateStudioSettings,
] as const;

export type StudioChannel = (typeof studioChannels)[number];

export type StudioStream = "scope" | `chat:${string}`;

export const studioChatStream = (chatId: string): `chat:${string}` => `chat:${chatId}`;

export const parseStudioChatStream = (stream: StudioStream): string | null => {
  if (!stream.startsWith("chat:")) {
    return null;
  }
  const chatId = stream.slice("chat:".length);
  return chatId.length > 0 ? chatId : null;
};

export type StudioRecoverMode = "retry" | "continue";

export const studioProviderActionKinds = [
  "open_install_url",
  "copy_install",
  "copy_login",
  "copy_logout",
  "connect",
  "disconnect",
  "recheck",
  "install",
  "check_update",
  "update",
  "copy_update",
  "sign_in",
  "sign_out",
  "open_sign_in",
  "open_sign_in_code",
  "submit_sign_in_code",
  "cancel_setup",
] as const;

export type StudioProviderActionKind = (typeof studioProviderActionKinds)[number];

export type StudioErrorCode =
  | "disabled"
  | "invalid_request"
  | "not_signed_in"
  | "scope_mismatch"
  | "not_found"
  | "idempotency_conflict"
  | "invalid_state"
  /** It may have been done: nobody could say. */
  | "outcome_unknown"
  | "storage_recovery_required"
  | "storage_error"
  | "internal_error";

export type StudioAnswer<T> =
  | { readonly ok: true; readonly data: T }
  | {
      readonly ok: false;
      readonly error: StudioErrorCode;
      readonly message: string;
    };

export type StudioDocumentIpcErrorCode = StudioErrorCode | StudioDocumentFailureCode;

export type StudioDocumentIpcAnswer<T> =
  | { readonly ok: true; readonly data: T }
  | {
      readonly ok: false;
      readonly error: StudioDocumentIpcErrorCode;
      readonly message: string;
      readonly latestVersion?: StudioDocumentVersionMeta;
    };

/** What a thread's mailbox says about it. Counts only: the messages stay in Main. */
export interface StudioThreadMail {
  /** Questions it asked the person that still wait for an answer. */
  readonly questionsForPerson: number;
  /** A message is saved for it that no run has taken yet. */
  readonly hasPending: boolean;
  /** It asked another thread something and has no answer yet. */
  readonly awaitsThread: boolean;
  /** A message it sent waits for the person to say whether to keep going. */
  readonly hasPausedMessage: boolean;
  /** What is saved for it waits for the person, who stopped it. Missing otherwise. */
  readonly isHeldByStop?: boolean;
}

export interface StudioChatSummary {
  readonly chat: StudioChat;
  readonly activeRunStatus: StudioRun["status"] | null;
  readonly pendingApprovalCount: number;
  readonly hasInterruptedRun: boolean;
  /** Its last run's status; missing or `null` before its first. */
  readonly lastRunStatus?: StudioRun["status"] | null;
  /** How long its ended runs worked, together, in milliseconds; missing while none did. */
  readonly workedMs?: number;
  /** Missing when nothing in its mailbox waits. */
  readonly mail?: StudioThreadMail;
  /**
   * The nearest thread above it that is listed, when its own parent is settled and so
   * is not: it still counts there. Missing otherwise.
   */
  readonly insideChatId?: string;
  /** For a main thread an agent started: the thread it was started from, while that is there. */
  readonly startedInChatId?: string;
}

/** What the person did with a question. */
export type StudioQuestionReply =
  | { readonly kind: "answers"; readonly answers: GeneratedUiAnswers }
  /** Typed under a question that could only be shown as plain words. */
  | { readonly kind: "words"; readonly text: string }
  /** A repository linked to the thread's project, for the question Zeke asks about one. */
  | { readonly kind: "repository"; readonly codebaseId: string }
  | { readonly kind: "skip" };

/** The person's word on a message an agent wants to send as them. */
export interface StudioAnswerSendRequest {
  readonly sendId: string;
  readonly action:
    | {
        readonly kind: "send";
        /** The message as they saw it, or as they changed it. */
        readonly text: string;
      }
    | { readonly kind: "decline" };
  readonly expectedScope?: StudioScope;
}

/** One passage of a reply the person sends to a channel or direct message. */
export interface StudioSendPassageRequest {
  /** A UUID, the same for every try. */
  readonly id: string;
  readonly chatId: string;
  /** The reply it is from. */
  readonly messageId: string;
  readonly passage: string;
  /** What the person adds, or `""`. */
  readonly words: string;
  readonly to:
    | { readonly kind: "channel" | "dm"; readonly channelId: string }
    /** Somebody they may have no direct message with yet. */
    | { readonly kind: "person"; readonly userId: string };
  /** An earlier try got no answer. */
  readonly mayHaveArrived: boolean;
  /** What the window calls it, for the line that says it was sent. */
  readonly placeName: string;
  readonly expectedScope?: StudioScope;
}

/** The person's word on a change an agent wants to make to a doc in a Space. */
export interface StudioAnswerSpaceEditRequest {
  readonly editId: string;
  readonly action: "allow" | "decline";
  readonly expectedScope?: StudioScope;
}

export interface StudioAnswerQuestionRequest {
  readonly questionId: string;
  readonly reply: StudioQuestionReply;
  readonly expectedScope?: StudioScope;
}

export interface StudioAnswerQuestionResult {
  readonly question: StudioThreadQuestion;
}

/**
 * Why a thread's next run has not begun: every slot is taken, another thread
 * works in the same shared folder, or its AI account is out of usage, `until`
 * a time when the provider gave one.
 */
export type StudioRunWait =
  | "slot"
  | "folder"
  | {
      readonly kind: "limit";
      readonly provider: StudioProvider;
      readonly until: string | null;
    };

/** The runs that wait, by run ID. A queued run that is not here is already getting ready. */
export type StudioRunWaits = Readonly<Record<string, StudioRunWait>>;

export interface StudioDecideTalkRequest {
  readonly kind: StudioPausedTalk["kind"];
  /** Every thread the card named, so that the word is on no other (`StudioPausedTalk.threads`). */
  readonly chatIds: ReadonlyArray<string>;
  readonly decision: StudioTalkDecision;
  readonly expectedScope?: StudioScope;
}

export interface StudioDecideTalkResult {
  /** `false` when the card was not so any more: nothing changed, and the window is told what is. */
  readonly decided: boolean;
}

export interface StudioSnapshot {
  readonly enabled: boolean;
  readonly scope: StudioScope | null;
  readonly scopeRevision: number;
  readonly chats: ReadonlyArray<StudioChatSummary>;
  readonly activeRuns: ReadonlyArray<StudioRun>;
  readonly pendingApprovals: ReadonlyArray<StudioApproval>;
  readonly capabilities: ReadonlyArray<RunnerProviderCapability>;
  readonly runnerPhase: RunnerSupervisorPhase;
  readonly notice: string | null;
  readonly libraryFiles?: ReadonlyArray<StudioLibraryFile>;
  /** Active projects; archived ones are left out. */
  readonly projects: ReadonlyArray<StudioProject>;
  /** Folders and Git checkouts attached to the active projects. */
  readonly codebases: ReadonlyArray<StudioProjectCodebase>;
  /** How many chats are settled (archived), for the sidebar's Settled row. */
  readonly archivedChatCount: number;
  readonly settings: StudioSettings;
  /** How many messages wait in a thread until the person is there, by thread. */
  readonly heldMailByChat?: Readonly<Record<string, number>>;
  /**
   * What threads that are not settled asked the person and still wait to hear,
   * oldest first. `fromChatId` is the thread that needs the answer.
   */
  readonly questionsForPerson?: ReadonlyArray<StudioThreadMessage>;
  readonly runWaits?: StudioRunWaits;
  /** Threads that went on for long, and wait for the person to say whether to keep going. */
  readonly pausedTalks?: ReadonlyArray<StudioPausedTalk>;
}

export interface StudioChatPage {
  readonly scope: StudioScope;
  readonly chatId: string;
  readonly chatRevision: number;
  readonly chat: StudioChat;
  readonly messages: ReadonlyArray<StudioMessage>;
  readonly runs: ReadonlyArray<StudioRun>;
  readonly approvals: ReadonlyArray<StudioApproval>;
  readonly activities: Readonly<Record<string, ReadonlyArray<StudioActivityItem>>>;
  readonly handoffReceipts: Readonly<Record<string, StudioHandoffReceipt>>;
  readonly libraryFiles?: ReadonlyArray<StudioLibraryFile>;
  /** The live files each run of this chat made or changed, newest first, by run. */
  readonly filesByRun?: Readonly<Record<string, ReadonlyArray<StudioLibraryFile>>>;
  /** What each run took from other threads, oldest first, by run. */
  readonly threadMessagesByRun?: Readonly<Record<string, ReadonlyArray<StudioThreadMessage>>>;
  /** How many messages went undelivered with each run the person stopped. */
  readonly stoppedMessagesByRun?: Readonly<Record<string, number>>;
  /** What the thread above asked this one to do, from the moment it was started. */
  readonly brief?: StudioThreadMessage;
  /** Everything this thread asked, open or not, oldest first; `question.fromRunId` is the run that did. */
  readonly questions?: ReadonlyArray<StudioThreadQuestion>;
  /**
   * What its agent sent to channels and direct messages, or asked the person to, oldest first.
   * One it asked for is about the question with the same id.
   */
  readonly workspaceSends?: ReadonlyArray<StudioWorkspaceSend>;
  /** The passages of its replies the person sent, oldest first. */
  readonly passageSends?: ReadonlyArray<StudioPassageSend>;
  /**
   * What its agent changed in Spaces' docs, asked the person to allow, or could not, oldest first.
   * One it asked for is about the question with the same id.
   */
  readonly spaceEdits?: ReadonlyArray<StudioSpaceEdit>;
  /** What its agent sent to other threads, oldest first; `fromRunId` is the run that did. */
  readonly sentThreadMessages?: ReadonlyArray<StudioThreadMessage>;
  /** The settled threads each run started, oldest first: the list of threads has none of them. */
  readonly settledThreadsByRun?: Readonly<Record<string, ReadonlyArray<string>>>;
}

export type StudioPatch =
  | {
      readonly kind: "text_delta";
      readonly chatId: string;
      readonly runId: string;
      readonly messageId: string;
      readonly delta: string;
      readonly createdAt: string;
    }
  | {
      readonly kind: "chat_upserted";
      readonly summary: StudioChatSummary;
    }
  | {
      readonly kind: "chat_deleted";
      readonly chatId: string;
      /** Defaults to `true` for permanent chat deletion; `false` when archiving a chat. */
      readonly detachLibraryFiles?: boolean;
    }
  | {
      readonly kind: "message_upserted";
      readonly message: StudioMessage;
    }
  | {
      readonly kind: "run_upserted";
      readonly run: StudioRun;
    }
  | {
      readonly kind: "approval_upserted";
      readonly approval: StudioApproval;
    }
  | {
      readonly kind: "activity_appended";
      readonly chatId: string;
      readonly runId: string;
      readonly item: StudioActivityItem;
    }
  | {
      /** Messages went undelivered because the person stopped this run. */
      readonly kind: "thread_messages_stopped";
      readonly chatId: string;
      readonly runId: string;
      readonly count: number;
    }
  | {
      /** Questions that are now the person's to answer; one already known is the same one. */
      readonly kind: "questions_for_person";
      readonly questions: ReadonlyArray<StudioThreadMessage>;
    }
  | {
      /** The person has these no more: answered, skipped, or closed, or their thread was settled. */
      readonly kind: "questions_closed";
      readonly questionIds: ReadonlyArray<string>;
    }
  | {
      /** What a thread asked was asked, passed on, answered or closed. */
      readonly kind: "thread_question_changed";
      readonly chatId: string;
      readonly question: StudioThreadQuestion;
    }
  | {
      /** A question went with the thread that was asked, which was deleted. */
      readonly kind: "thread_question_removed";
      readonly chatId: string;
      readonly questionId: string;
    }
  | {
      /** What a thread's agent sent to another one was sent, read, held or refused. */
      readonly kind: "thread_message_sent";
      readonly chatId: string;
      readonly message: StudioThreadMessage;
    }
  | {
      /** A message to a channel or direct message was asked for, sent, declined or refused. */
      readonly kind: "workspace_send_changed";
      readonly chatId: string;
      readonly send: StudioWorkspaceSend;
    }
  | {
      /** The person sent a passage of one of its replies. */
      readonly kind: "passage_sent";
      readonly chatId: string;
      readonly send: StudioPassageSend;
    }
  | {
      /** A change to a doc in a Space was asked for, made, declined or refused. */
      readonly kind: "space_edit_changed";
      readonly chatId: string;
      readonly edit: StudioSpaceEdit;
    }
  | {
      /** All the threads that wait for the person's word now; it replaces what was known. */
      readonly kind: "paused_talks_changed";
      readonly talks: ReadonlyArray<StudioPausedTalk>;
    }
  | {
      /** How many messages wait in a thread until the person is there; `0` for none. */
      readonly kind: "thread_mail_held";
      readonly chatId: string;
      readonly count: number;
    }
  | {
      /** What a run holds from other threads: all of it, and none once it was put back. */
      readonly kind: "thread_messages_taken";
      readonly chatId: string;
      readonly runId: string;
      readonly messages: ReadonlyArray<StudioThreadMessage>;
    }
  | {
      readonly kind: "handoff_receipt_recorded";
      readonly chatId: string;
      readonly receipt: StudioHandoffReceipt;
    }
  | {
      readonly kind: "runner_state_changed";
      readonly runnerPhase: RunnerSupervisorPhase;
      readonly notice: string | null;
    }
  | {
      readonly kind: "capabilities_updated";
      readonly capabilities: ReadonlyArray<RunnerProviderCapability>;
    }
  | {
      readonly kind: "runner_error";
      readonly chatId: string | null;
      readonly runId: string | null;
      readonly code: string;
      readonly message: string;
    }
  | {
      readonly kind: "library_file_upserted";
      readonly file: StudioLibraryFile;
      /** The run that made this version, when one did: its turn shows the file. */
      readonly runId?: string | null;
    }
  | {
      /** A project was made or changed; one with `archivedAt` set leaves the lists. */
      readonly kind: "project_upserted";
      readonly project: StudioProject;
    }
  | {
      readonly kind: "project_codebase_upserted";
      readonly codebase: StudioProjectCodebase;
    }
  | {
      /** The codebase left its project (or Personal codebases); its threads now work in the project only. */
      readonly kind: "project_codebase_deleted";
      readonly codebaseId: string;
      readonly projectId: string | null;
    }
  | {
      readonly kind: "archived_count_changed";
      readonly archivedChatCount: number;
    }
  | {
      readonly kind: "turn_snapshot_updated";
      readonly chatId: string;
    }
  | {
      readonly kind: "settings_changed";
      readonly settings: StudioSettings;
    }
  | {
      /** Every run that waits now; it replaces what was known. */
      readonly kind: "run_waits_changed";
      readonly runWaits: StudioRunWaits;
    }
  | {
      readonly kind: "library_file_rename_ambiguous";
      readonly fileId: string;
      readonly expectedName: string;
      readonly candidateNames: ReadonlyArray<string>;
      readonly message: string;
    };

export interface StudioChangedEvent {
  readonly accountId: string;
  readonly workspaceId: string;
  readonly stream: StudioStream;
  readonly baseRevision: number;
  readonly nextRevision: number;
  readonly patches: ReadonlyArray<StudioPatch>;
}

export type StudioInvalidationReason =
  | "scope_changed"
  | "background_chat_changed"
  | "runner_crashed"
  | "runner_stopped"
  | "reconciled"
  | "resync_required";

export interface StudioInvalidatedEvent {
  readonly accountId: string | null;
  readonly workspaceId: string | null;
  readonly stream: StudioStream;
  readonly baseRevision: number;
  readonly nextRevision: number;
  readonly reason: StudioInvalidationReason;
  readonly chatId?: string | null;
}

/**
 * Optional renderer-supplied scope guard: Main NEVER trusts this to choose a
 * database or scope — Main always derives the active scope from `Accounts` +
 * `Workspaces` and rejects mismatches with `scope_mismatch`.
 */
export interface StudioExpectedScopeGuard {
  readonly expectedScope?: StudioScope;
}

export interface StudioCreateChatRequest extends StudioExpectedScopeGuard {
  readonly title?: string;
  readonly lastTarget?: RunTarget | null;
  /** An active project to start the chat in; missing or `null` for none. */
  readonly projectId?: string | null;
  /** One of that project's codebases to work in; missing or `null` for the project only. */
  readonly codebaseId?: string | null;
  /** Missing uses the codebase's default mode, or `project_only` without one. `main` is refused. */
  readonly executionMode?: StudioExecutionMode;
}

export interface StudioPickCodebaseFolderRequest extends StudioExpectedScopeGuard {
  /** Takes the folder of a repo linked to another project, instead of asking for one. */
  readonly linkedCodebaseId?: string;
}

export interface StudioNewRepositoryOptions {
  /** Whether a private repository can be made on GitHub, or what is missing. */
  readonly github: "ready" | "no_gh" | "not_authenticated";
}

export interface StudioCreateRepositoryRequest extends StudioExpectedScopeGuard {
  /** `null` links it outside any project. */
  readonly projectId: string | null;
  /** Of its folder, and on GitHub. */
  readonly name: string;
  /** The folder it goes in, as `pickNewStudioRepositoryPlace` returned it. */
  readonly parentPath: string;
  /** Private on GitHub too, or on this computer only. The person chose it and pressed the button that says so. */
  readonly publishTo: "github_private" | "nowhere";
}

export interface StudioCreateRepositoryResult {
  readonly codebase: StudioProjectCodebase;
  /** What went wrong on the way to GitHub, when that was asked for; the repo itself is here and linked. */
  readonly publishProblem: StudioPublishProblem | null;
}

export interface StudioPublishProblem {
  /** It isn't on GitHub, it is there without the files, or Zeke can't tell. */
  readonly kind: "not_there" | "not_sent" | "unknown";
  /** What GitHub or Git said, if anything. */
  readonly detail: string | null;
}

export interface StudioAttachProjectCodebaseRequest extends StudioExpectedScopeGuard {
  /** `null` attaches as a Personal (unscoped) codebase outside any project. */
  readonly projectId: string | null;
  /** The folder as the picker returned it; Main checks it again before saving. */
  readonly rootPath: string;
  readonly setupCommand?: string | null;
  /** The person approved `setupCommand` to run in new worktrees. */
  readonly setupApproved?: boolean;
  /** The private files the person ticked, or saw listed, for new worktrees. */
  readonly privateFiles?: StudioPrivateFilesChoice;
  /** The person read the trust note and chose Trust and link. */
  readonly trustConfirmed: true;
}

export interface StudioUpdateProjectCodebaseRequest extends StudioExpectedScopeGuard {
  readonly codebaseId: string;
  readonly setupCommand?: string | null;
  readonly setupApproved?: boolean;
  readonly privateFiles?: StudioPrivateFilesChoice;
}

/** A folder just picked (not attached yet), or an attached codebase. */
export type StudioFindPrivateFilesRequest = StudioExpectedScopeGuard &
  ({ readonly rootPath: string } | { readonly codebaseId: string });

export interface StudioMoveCodebaseToProjectRequest extends StudioExpectedScopeGuard {
  readonly codebaseId: string;
  /** `null` moves the codebase into Personal (No project). */
  readonly projectId: string | null;
}

export interface StudioDetachProjectCodebaseRequest extends StudioExpectedScopeGuard {
  readonly codebaseId: string;
}

export interface StudioCodebaseRemovalInfo {
  readonly codebaseId: string;
  readonly name: string;
  readonly rootPath: string;
  readonly origin: StudioCodebaseOrigin;
  readonly isGitRepo: boolean;
  readonly folderExists: boolean;
  readonly modifiedCount: number;
  readonly unpushedCount: number;
  readonly activeRunCount: number;
  readonly linkedWorktreeCount: number;
}

export interface StudioRemoveManagedCodebaseResult {
  readonly removed: boolean;
  readonly trashedFolder: boolean;
}

export interface StudioCodebaseStorageUsage {
  readonly defaultPath: string;
  readonly managedCount: number;
  readonly totalBytes: number;
  readonly byCodebaseId: Readonly<Record<string, number>>;
}

export interface StudioDeleteChatOptions {
  /**
   * Also remove the thread's own worktree folder (never its branch, never a
   * main checkout). Missing or `false` keeps the worktree on disk.
   */
  readonly removeWorktree?: boolean;
}

export interface StudioDeleteChatResult {
  readonly deleted: boolean;
  readonly trashedFolder: boolean;
  readonly removedWorktree: boolean;
}

/** What deleting a thread would leave behind in its worktree, for the delete dialog. */
export interface StudioChatWorktreeInfo {
  readonly hasWorktree: boolean;
  readonly worktreeCount?: number;
  readonly codebaseName: string | null;
  readonly branch: string | null;
  readonly worktreePath: string | null;
  readonly modifiedCount: number;
  readonly unpushedCount: number;
  /** Some commits are on no branch, so removing the folder loses them. */
  readonly hasBranchlessCommits: boolean;
  /** Git couldn't say, so the counts may be too low. */
  readonly couldNotCheck: boolean;
  /** The thread's own working folder holds a cloned repository, which has no library copy. */
  readonly hasClonedRepository: boolean;
}

export interface StudioChatFolderRequest extends StudioExpectedScopeGuard {
  readonly chatId: string;
}

export interface StudioChatFileDiffRequest extends StudioExpectedScopeGuard {
  readonly chatId: string;
  /** A path Git reports as changed, relative to the thread's checkout. */
  readonly filePath: string;
}

export interface StudioCommitChatChangesRequest extends StudioExpectedScopeGuard {
  readonly chatId: string;
  readonly message: string;
  /** Stage every change, new files too, before committing. Missing means `true`. */
  readonly stageAll?: boolean;
}

export interface StudioCommitResult {
  readonly sha: string;
  readonly branch: string | null;
  /** Private files (`.env`) Zeke had copied into the worktree, and left out of the commit. */
  readonly leftOut: ReadonlyArray<string>;
  /** Ones the commit holds all the same, because a Git hook added them; `null` when Zeke couldn't check. */
  readonly addedByHook: ReadonlyArray<string> | null;
}

export interface StudioPushResult {
  readonly branch: string;
  readonly remote: string;
}

export interface StudioCreateChatPrRequest extends StudioExpectedScopeGuard {
  readonly chatId: string;
  readonly title: string;
  readonly body: string;
  /** Missing uses the repository's default branch. */
  readonly baseBranch?: string;
  readonly draft?: boolean;
}

export interface StudioCreatePrResult {
  readonly url: string;
  readonly number: number | null;
}

export interface StudioMergeChatPrRequest extends StudioExpectedScopeGuard {
  readonly chatId: string;
  readonly prNumber: number;
  /** The PR head the person confirmed; a newer head refuses the merge. */
  readonly expectedHeadSha: string;
  readonly method?: StudioPrMergeMethod;
  /** Only the explicit Confirm merge sends this. */
  readonly confirmed: true;
}

/** Whether a coding turn changed files Studio can put back, and whether it already did. */
export interface StudioTurnSnapshotSummary {
  readonly runId: string;
  readonly changedFiles: boolean;
  readonly restored: boolean;
  readonly restoredAt: string | null;
}

export interface StudioUndoChatTurnRequest extends StudioExpectedScopeGuard {
  readonly chatId: string;
  readonly runId: string;
  /** Sent once the person confirmed undoing despite later changes. */
  readonly confirmed?: boolean;
}

export interface StudioUndoChatTurnResult {
  readonly restored: boolean;
  /** Files changed after the turn ended; ask before undoing over them. */
  readonly needsConfirmation: boolean;
  readonly changedFilesCount: number;
}

export interface StudioSetChatExecutionTargetRequest extends StudioExpectedScopeGuard {
  readonly chatId: string;
  /** `null` with `project_only` works in the project only. */
  readonly codebaseId: string | null;
  /** `main` is refused, unless the thread already works there. */
  readonly executionMode: StudioExecutionMode;
}

export interface StudioCreateProjectRequest extends StudioExpectedScopeGuard {
  readonly name: string;
  readonly tintIndex?: number;
  readonly instructions?: string;
}

export interface StudioUpdateProjectRequest extends StudioExpectedScopeGuard {
  readonly projectId: string;
  readonly name?: string;
  readonly tintIndex?: number;
  readonly instructions?: string;
}

export interface StudioRenameChatRequest extends StudioExpectedScopeGuard {
  readonly chatId: string;
  readonly title: string;
}

/** Which settled threads to list; what is left out narrows nothing. */
export interface StudioSettledChatsView {
  /** `null` for every project's. */
  readonly projectId?: string | null;
  /** Only those with this in their title. */
  readonly text?: string;
  /** At most this many, the newest first. */
  readonly limit?: number;
}

/** The most settled threads one list may hold. */
export const studioSettledLimitMax = 100_000;

export interface StudioMoveChatToProjectRequest extends StudioExpectedScopeGuard {
  readonly chatId: string;
  /** `null` takes the chat out of any project. */
  readonly projectId: string | null;
}

export interface StudioMoveFileToProjectRequest extends StudioExpectedScopeGuard {
  readonly fileId: string;
  /** `null` takes the file out of any project. */
  readonly projectId: string | null;
}

/** Takes a file out of the private library: it leaves All files, search and previews. */
export interface StudioDeleteLibraryFileRequest extends StudioExpectedScopeGuard {
  readonly fileId: string;
}

export interface StudioUpdateSettingsRequest extends StudioExpectedScopeGuard {
  readonly titleModel?: StudioSettings["titleModel"] | undefined;
  readonly codebaseStorage?: StudioCodebaseStorageSetting | undefined;
  readonly autoManageClonedRepos?: boolean | undefined;
  readonly autoManageCreatedProjects?: boolean | undefined;
  readonly copyPrivateFiles?: boolean | undefined;
  readonly maxRunningThreads?: number | undefined;
  readonly fullAccessMaySend?: boolean | undefined;
  readonly fullAccessMayEditSpaces?: boolean | undefined;
  readonly fullAccessMayEditPersonal?: boolean | undefined;
}

/** Whether Full access covers the person's apps. No other request can say so. */
export interface StudioLetFullAccessUseAppsRequest extends StudioExpectedScopeGuard {
  readonly mayUseApps: boolean;
}

export interface StudioUpdateDraftRequest extends StudioExpectedScopeGuard {
  readonly chatId: string;
  readonly draftText: string;
  readonly lastTarget?: RunTarget | null;
}

export interface StudioHandoffPreviewRequest extends StudioExpectedScopeGuard {
  readonly chatId: string;
  readonly target: RunTarget;
  readonly prompt?: string;
}

export interface StudioStartRunRequest extends StudioExpectedScopeGuard {
  readonly chatId: string;
  readonly clientRequestId: string;
  readonly prompt: string;
  readonly target: RunTarget;
  readonly attachments?: ReadonlyArray<StudioAttachmentRef>;
  /** Asks about a private whiteboard; the chat's draft then stays as it is. */
  readonly board?: StudioBoardAskRequest;
}

export interface StudioBoardAskRequest {
  readonly fileId: string;
  /** What is selected; none for the whole board. */
  readonly itemIds: ReadonlyArray<string>;
  readonly job: StudioBoardJobId | null;
}

export interface StudioCancelRunRequest extends StudioExpectedScopeGuard {
  readonly runId: string;
}

export interface StudioStopThreadRequest extends StudioExpectedScopeGuard {
  readonly chatId: string;
  /**
   * The task the window showed as the person pressed Stop. Once the thread is past it, what came
   * after is left alone. Missing for a Stop that is not aimed at a task: of the threads inside
   * alone, or of all there is.
   */
  readonly seen?: {
    readonly runId: string;
    /** The button said that threads inside stop as well, so they do either way. */
    readonly withInside: boolean;
  };
  /** Stop all: also what the person has queued in the thread itself, which goes next otherwise. */
  readonly isForAll?: boolean;
}

/** What Stop stopped, so the window can say it. */
export interface StudioStopThreadResult {
  /** Whether the thread itself was at work, or waiting to be. */
  readonly stopped: boolean;
  /** How many threads inside it were, at any depth. */
  readonly stoppedInside: number;
}

export interface StudioMoveThreadRequest extends StudioExpectedScopeGuard {
  readonly chatId: string;
  /** The thread it goes under, with everything inside it; `null` makes it a main thread. */
  readonly parentChatId: string | null;
}

export interface StudioMoveThreadResult {
  /** `false` when it was there already. */
  readonly moved: boolean;
}

export interface StudioDecideApprovalRequest extends StudioExpectedScopeGuard {
  readonly runId: string;
  readonly approvalId: string;
  readonly decision: StudioApprovalDecision;
  readonly decisionNote?: string | null;
}

export interface StudioThreadConnectionsRequest extends StudioExpectedScopeGuard {
  /** `null` for a thread that is yet to start. */
  readonly chatId: string | null;
  /** Of the thread that is yet to start; a thread that exists has its own. */
  readonly projectId: string | null;
}

export interface StudioThreadConnectionActivity extends ConnectionActivityEntry {
  /** The person blocks this tool now, which need not be why a call of before was refused. */
  readonly isBlockedNow: boolean;
}

/** An app in one thread, for the composer's picker. */
export interface ThreadConnection {
  readonly connectionId: string;
  readonly appId: string | null;
  readonly name: string;
  readonly status: ConnectionStatus;
  /** On in the thread, wherever else it may be kept from. */
  readonly isOn: boolean;
  /** Off in a thread above, or gone with the one that started this: it can't be put on here. */
  readonly isOffAbove: boolean;
  readonly isOutsideWorkspace: boolean;
  /** The connection is not used in this thread's project. */
  readonly isOutsideProject: boolean;
  /** "Still ask in Full access". */
  readonly stillAsksInFullAccess: boolean;
  /** The tools an agent would be given, as far as this computer knows. */
  readonly toolCount: number;
}

/** The person's apps in one thread, those that can't be used there too. */
export interface StudioThreadConnections {
  /** The thread may only read, so it has no apps at all. */
  readonly isReadOnly: boolean;
  readonly connections: ReadonlyArray<ThreadConnection>;
  /** What its agents did with them, the newest first. */
  readonly activity: ReadonlyArray<StudioThreadConnectionActivity>;
}

export interface StudioSetThreadConnectionRequest extends StudioExpectedScopeGuard {
  readonly chatId: string;
  readonly connectionId: string;
  readonly isOn: boolean;
}

export interface StudioAddConnectionToProjectRequest extends StudioExpectedScopeGuard {
  readonly projectId: string;
  readonly connectionId: string;
}

export interface StudioAllowConnectionToolRequest extends StudioExpectedScopeGuard {
  readonly runId: string;
  readonly approvalId: string;
}

export interface StudioAllowedConnectionTool {
  readonly approval: StudioApproval;
  /** `false` when only this call was let through, as the rest could not be saved. */
  readonly isAllowedForThread: boolean;
}

export interface StudioRecoverRunRequest extends StudioExpectedScopeGuard {
  readonly chatId: string;
  readonly runId: string;
  readonly mode: StudioRecoverMode;
  readonly clientRequestId: string;
}

export interface StudioProviderActionRequest extends StudioExpectedScopeGuard {
  readonly provider: StudioProvider;
  readonly action: StudioProviderActionKind;
  /** The one-time code a person pasted, with `submit_sign_in_code` only. */
  readonly code?: string;
}

/** What a check for a newer version of one CLI found. */
export interface StudioCliUpdate {
  /** The version it was checked for; the answer says nothing about any other. */
  readonly checkedVersion: string | null;
  /** The newest version for this install, or `null` when it could not be found out. */
  readonly latestVersion: string | null;
  /** How to get it, when it is newer: Studio can `update`, or the person `copy`s a command. */
  readonly action: "update" | "copy" | null;
}

export interface StudioProviderActionResult {
  readonly copiedText?: string;
  readonly openedUrl?: string;
  readonly capabilities?: ReadonlyArray<RunnerProviderCapability>;
  readonly update?: StudioCliUpdate;
  /** How an `install`, `update`, `sign_in` or `sign_out` step ended. */
  readonly setup?: ProviderSetupResult;
  /** Why a pasted code can't be used, or `null` once the CLI has it. */
  readonly codeRefusal?: string | null;
}

export interface StudioPickAttachmentsRequest extends StudioExpectedScopeGuard {
  readonly chatId: string | null;
}

/** A picture for a slide, as bytes: from a file picker, a drop or a paste. */
export interface StudioImportSlidesImageRequest extends StudioExpectedScopeGuard {
  readonly name: string;
  readonly bytes: Uint8Array;
}

/** An image for a private doc, as bytes: from a file picker, a drop or a paste. */
export interface StudioImportDocImageRequest extends StudioExpectedScopeGuard {
  readonly name: string;
  readonly bytes: Uint8Array;
}

/** A doc image copied into the library: the doc declares it as an asset of this file. */
export interface StudioDocImageImport {
  readonly libraryFileId: string;
  readonly mimeType: string;
  readonly width: number;
  readonly height: number;
}

/** One of a private whiteboard's pictures, read when it shows. */
export interface StudioReadDocImageRequest {
  readonly expectedScope: StudioScope;
  readonly libraryFileId: string;
}

/** A picture copied into the library, with its pixel size when its bytes tell it. */
export interface StudioSlidesImageImport {
  readonly libraryFileId: string;
  readonly mimeType: string;
  readonly size: { readonly width: number; readonly height: number } | null;
}

export interface StudioImportAttachmentsRequest extends StudioExpectedScopeGuard {
  readonly chatId: string | null;
  readonly filePaths: ReadonlyArray<string>;
}

/**
 * Renderer-facing drag-and-drop request: accepts only genuine browser `File`
 * objects so preload resolves local paths via `webUtils.getPathForFile(file)`
 * and the untrusted renderer can never pass arbitrary filesystem path strings.
 */
export interface StudioImportDroppedFilesRequest extends StudioExpectedScopeGuard {
  readonly chatId: string | null;
  readonly files: ReadonlyArray<File>;
}

export interface StudioListLibraryFilesRequest extends StudioExpectedScopeGuard {
  readonly sourceChatId?: string | null;
  /** String lists one project's files, `null` files in no project. */
  readonly projectId?: string | null;
  readonly origin?: StudioLibraryFileOrigin;
  readonly filter?: StudioLibraryFileFilter;
  readonly limit?: number;
}

export interface StudioSearchLibraryFilesRequest extends StudioExpectedScopeGuard {
  readonly query: string;
  readonly filter?: StudioLibraryFileFilter;
  readonly sourceChatId?: string | null;
  /** String searches one project's files, `null` files in no project. */
  readonly projectId?: string | null;
  readonly limit?: number;
}

export interface StudioStartNewChatWithFileRequest extends StudioExpectedScopeGuard {
  readonly fileId: string;
  readonly title?: string;
  readonly lastTarget?: RunTarget | null;
}

export interface StudioStartNewChatWithFileResult {
  readonly chat: StudioChat;
  readonly attachment: StudioAttachmentRef;
}

export interface StudioListLibraryFileVersionsRequest extends StudioExpectedScopeGuard {
  readonly fileId: string;
}

export interface StudioRestoreLibraryFileVersionRequest extends StudioExpectedScopeGuard {
  readonly fileId: string;
  readonly versionNumber: number;
}

export interface StudioRestoreLibraryFileVersionResult {
  readonly file: StudioLibraryFile;
  readonly version: StudioLibraryFileVersion;
  readonly preservedExternalEditVersion: StudioLibraryFileVersion | null;
}

export interface StudioOpenLibraryFileRequest extends StudioExpectedScopeGuard {
  readonly fileId: string;
  readonly versionNumber?: number;
}

export interface StudioOpenLibraryFileResult {
  readonly watched: boolean;
}

export interface StudioReadLibraryFilePreviewRequest extends StudioExpectedScopeGuard {
  readonly fileId: string;
  readonly versionNumber?: number;
}

export interface StudioResolvedPreviewAsset {
  readonly dataUrl: string;
  readonly mimeType: string;
}

export interface StudioLibraryFileBinaryPreviewPayload {
  readonly kind?: "bytes" | "text";
  readonly fileId: string;
  readonly versionId: string | null;
  readonly versionNumber: number | null;
  readonly isLatest: boolean;
  readonly displayName: string;
  readonly relativePath: string;
  readonly mimeType: string;
  readonly sizeBytes: number;
  readonly bytes: Uint8Array;
  /** Of `bytes`, for a Markdown file: publishing sends only what the person was shown. */
  readonly contentSha256?: string;
  readonly companionPdfBytes?: Uint8Array;
  readonly notice?: string;
}

export interface StudioLibraryFileSlidesPreviewPayload {
  readonly kind: "slides";
  readonly fileId: string;
  readonly versionId: string | null;
  readonly versionNumber: number | null;
  readonly isLatest: boolean;
  readonly displayName: string;
  readonly relativePath: string;
  readonly mimeType: string;
  readonly sizeBytes: number;
  readonly bytes: Uint8Array;
  readonly file: StudioLibraryFile;
  readonly version: StudioLibraryFileVersion | null;
  readonly deck: StudioSlidesDeck;
  readonly charts: ReadonlyArray<StudioChartSpec>;
  /** Every image file the document declares, previewed or not. */
  readonly assets: ReadonlyArray<StudioDocumentAssetRef>;
  readonly resolvedAssets: Readonly<Record<string, StudioResolvedPreviewAsset>>;
  /** Declared pictures whose library file is gone; a save drops them once nothing shows them. */
  readonly unavailableAssetIds?: ReadonlyArray<string>;
  readonly companionPdfBytes?: Uint8Array;
}

export interface StudioLibraryFileSheetsPreviewPayload {
  readonly kind: "sheets";
  readonly fileId: string;
  readonly versionId: string | null;
  readonly versionNumber: number | null;
  readonly isLatest: boolean;
  readonly displayName: string;
  readonly relativePath: string;
  readonly mimeType: string;
  readonly sizeBytes: number;
  readonly bytes: Uint8Array;
  readonly file: StudioLibraryFile;
  readonly version: StudioLibraryFileVersion | null;
  readonly workbook: StudioSheetsWorkbook;
  readonly charts: ReadonlyArray<StudioChartSpec>;
  readonly companionPdfBytes?: Uint8Array;
  readonly notice?: string;
}

/** A private prose doc (`.doc.json`), with its images read for the editor. */
export interface StudioLibraryFileDocPreviewPayload {
  readonly kind: "doc";
  readonly fileId: string;
  readonly versionId: string | null;
  readonly versionNumber: number | null;
  readonly isLatest: boolean;
  readonly displayName: string;
  readonly relativePath: string;
  readonly mimeType: string;
  readonly sizeBytes: number;
  readonly bytes: Uint8Array;
  readonly file: StudioLibraryFile;
  readonly version: StudioLibraryFileVersion | null;
  readonly title: string;
  /** The doc's Yjs state in base64 and its stored format (`studioDocs.ts`). */
  readonly body: StudioDocBody;
  /** Every image the doc declares; an image block's `imageId` is one's `assetId`. */
  readonly assets: ReadonlyArray<StudioDocumentAssetRef>;
  /** `data:` URLs by `assetId`, for the images whose bytes could be read. */
  readonly resolvedAssets: Readonly<Record<string, StudioResolvedPreviewAsset>>;
  /** Declared images whose library file is gone; a save drops them once nothing shows them. */
  readonly unavailableAssetIds?: ReadonlyArray<string>;
  readonly companionPdfBytes?: Uint8Array;
  readonly notice?: string;
}

/** A private whiteboard (`.board.json`), its pictures read as they show (`readStudioDocImage`). */
export interface StudioLibraryFileBoardPreviewPayload {
  readonly kind: "whiteboard";
  readonly fileId: string;
  readonly versionId: string | null;
  readonly versionNumber: number | null;
  readonly isLatest: boolean;
  readonly displayName: string;
  readonly relativePath: string;
  readonly mimeType: string;
  readonly sizeBytes: number;
  readonly bytes: Uint8Array;
  readonly file: StudioLibraryFile;
  readonly version: StudioLibraryFileVersion | null;
  readonly title: string;
  readonly body: StudioBoardBody;
  /** Every picture the board declares; a picture item's `assetId` is one's. */
  readonly assets: ReadonlyArray<StudioDocumentAssetRef>;
  readonly companionPdfBytes?: Uint8Array;
  readonly notice?: string;
}

export type StudioLibraryFilePreviewPayload =
  | StudioLibraryFileBinaryPreviewPayload
  | StudioLibraryFileSlidesPreviewPayload
  | StudioLibraryFileSheetsPreviewPayload
  | StudioLibraryFileDocPreviewPayload
  | StudioLibraryFileBoardPreviewPayload;

export interface StudioRevealLibraryFileRequest extends StudioExpectedScopeGuard {
  readonly fileId: string;
  readonly versionNumber?: number;
}

export interface StudioRevealLibraryFileResult {
  readonly revealed: boolean;
}

export interface StudioSaveLibraryFileCopyRequest extends StudioExpectedScopeGuard {
  readonly fileId: string;
  readonly versionNumber?: number;
}

export interface StudioSaveLibraryFileCopyResult {
  readonly saved: boolean;
  readonly fileName: string | null;
  readonly warnings?: ReadonlyArray<string>;
}

export interface StudioImportSpreadsheetCopyRequest extends StudioExpectedScopeGuard {
  readonly fileId: string;
  readonly versionNumber?: number;
}

export interface StudioImportSpreadsheetCopyResult {
  readonly file: StudioLibraryFile;
  readonly version: StudioLibraryFileVersion;
  readonly warnings: ReadonlyArray<string>;
}

/** Edit on a Markdown file: the Zeke doc with the same words, which the person then types in. */
export interface StudioEditMarkdownFileRequest extends StudioExpectedScopeGuard {
  readonly fileId: string;
  /** The SHA-256 of the content the person was shown: what the agent wrote since is refused. */
  readonly contentSha256: string;
  /** The thread the file is open beside, whose agent works on the doc from then on. */
  readonly chatId?: string;
}

export interface StudioEditMarkdownFileResult {
  readonly file: StudioLibraryFile;
  /**
   * `made` a doc, `opened` the one already made from this very content, or
   * `made-again`: the file changed since the doc that was made of it, which stays.
   */
  readonly outcome: "made" | "opened" | "made-again";
  /** What of the file is not in the doc, a sentence each. */
  readonly notes: ReadonlyArray<string>;
}

export interface StudioCreateDocumentIpcRequest
  extends StudioExpectedScopeGuard, StudioDocumentCreateRequest {}

export interface StudioReadDocumentIpcRequest
  extends StudioExpectedScopeGuard, StudioDocumentReadRequest {}

export interface StudioPatchDocumentIpcRequest
  extends StudioExpectedScopeGuard, StudioDocumentPatchRequest {}

/** An agent run asked about a private whiteboard, or that changed it, until the person settles it. */
export interface StudioBoardRun {
  readonly runId: string;
  readonly chatId: string;
  readonly provider: StudioProvider;
  readonly status: StudioRunStatus;
  /** What was asked on the board itself; `null` for a run of an ordinary message. */
  readonly asked: { readonly words: string; readonly job: StudioBoardJobId | null } | null;
  /** Why it failed, in the words the chat shows. */
  readonly problem: string | null;
  /** Whether the person refused it something it asked permission for. */
  readonly wasRefused: boolean;
  /** The files it made beside the board. */
  readonly made: ReadonlyArray<{ readonly fileId: string; readonly name: string }>;
  /** Whether it still works; what it changed is kept or taken back only after it ends. */
  readonly isActive: boolean;
  readonly summary: StudioBoardRunSummary;
  /** The items its latest edit was about. */
  readonly shownIds: ReadonlyArray<string>;
}

export interface StudioListBoardRunsRequest extends StudioExpectedScopeGuard {
  readonly fileId: string;
}

export interface StudioSettleBoardRunRequest extends StudioExpectedScopeGuard {
  readonly fileId: string;
  readonly runId: string;
  readonly action: "keep" | "discard";
}

export interface StudioSettleBoardRunResult {
  /** How many of its changes stayed because the item changed again since. */
  readonly kept: number;
}

export interface StudioStopBoardRunsResult {
  /** How many could not be stopped. */
  readonly left: number;
}

/** What Undo did with a run's changes of a doc. */
export interface StudioDocUndone extends StudioDocUndoSummary {
  /** The blocks that stay, with their wording before the run. */
  readonly marks: ReadonlyArray<StudioDocMark>;
}

/** An agent run that changed a private doc, or that made it and still works. */
export interface StudioDocRun {
  readonly runId: string;
  readonly chatId: string;
  readonly provider: StudioProvider;
  /** Whether it still works; what it changed can be taken back only after it ends. */
  readonly isActive: boolean;
  /** Whether it has stopped for the person to allow something. */
  readonly isWaiting: boolean;
  /** Whether it made this doc, all of which is new then: it has no line and no marks. */
  readonly isMaker: boolean;
  readonly summary: StudioDocRunSummary;
  /** Why its changes cannot be taken back, when they cannot. */
  readonly limit: StudioDocRunLimit | null;
  readonly undone: StudioDocUndone | null;
  /** The person closed its line over the doc, or wrote in its thread since. */
  readonly isClosed: boolean;
  /** Empty once its line is closed or its changes were taken back. */
  readonly marks: ReadonlyArray<StudioDocMark>;
}

export interface StudioListDocRunsRequest extends StudioExpectedScopeGuard {
  readonly fileId: string;
}

export interface StudioDocRunRequest extends StudioExpectedScopeGuard {
  readonly fileId: string;
  readonly runId: string;
}

export interface StudioExportDocumentIpcRequest
  extends StudioExpectedScopeGuard, StudioDocumentExportRequest {}

export interface StudioSaveDocumentExportIpcRequest
  extends StudioExpectedScopeGuard, StudioDocumentExportRequest {}

/** An export written to the Downloads folder. */
export interface StudioSavedExport {
  /** Names the export to show it in Finder; the page never learns its path. */
  readonly exportId: string;
  readonly fileName: string;
  readonly folderName: string;
  /** The version exported. */
  readonly versionNumber: number;
  /** Whether it is the file's newest version; an older one's name says which it is. */
  readonly isLatestVersion: boolean;
  readonly warnings?: ReadonlyArray<string>;
}

export interface StudioShowDocumentExportRequest {
  readonly exportId: string;
}

export interface StudioZekeApi {
  readonly getStudioSnapshot: () => Promise<StudioSnapshot>;
  readonly getStudioChatPage: (
    chatId: string,
    expectedScope?: StudioScope,
  ) => Promise<StudioAnswer<StudioChatPage>>;
  readonly createStudioChat: (
    request?: StudioCreateChatRequest,
  ) => Promise<StudioAnswer<StudioChat>>;
  readonly updateStudioDraft: (
    request: StudioUpdateDraftRequest,
  ) => Promise<StudioAnswer<StudioChat>>;
  readonly archiveStudioChat: (
    chatId: string,
    expectedScope?: StudioScope,
  ) => Promise<StudioAnswer<StudioChat>>;
  readonly deleteStudioChat: (
    chatId: string,
    expectedScope?: StudioScope,
    options?: StudioDeleteChatOptions,
  ) => Promise<StudioAnswer<StudioDeleteChatResult>>;
  readonly setStudioVisibleChat: (
    chatId: string | null,
    expectedScope?: StudioScope,
  ) => Promise<void>;
  readonly previewStudioHandoff: (
    request: StudioHandoffPreviewRequest,
  ) => Promise<StudioAnswer<StudioHandoffPreview>>;
  readonly startStudioRun: (
    request: StudioStartRunRequest,
  ) => Promise<StudioAnswer<{ readonly run: StudioRun; readonly replayed: boolean }>>;
  readonly tryHeldStudioRunNow: (
    request: StudioCancelRunRequest,
  ) => Promise<StudioAnswer<{ readonly tried: boolean }>>;
  readonly cancelStudioRun: (
    request: StudioCancelRunRequest,
  ) => Promise<StudioAnswer<{ readonly cancelled: boolean }>>;
  /** Stops a thread with every thread inside it. */
  readonly stopStudioThread: (
    request: StudioStopThreadRequest,
  ) => Promise<StudioAnswer<StudioStopThreadResult>>;
  readonly moveStudioThread: (
    request: StudioMoveThreadRequest,
  ) => Promise<StudioAnswer<StudioMoveThreadResult>>;
  readonly decideStudioApproval: (
    request: StudioDecideApprovalRequest,
  ) => Promise<StudioAnswer<StudioApproval>>;
  /** The person's connected apps in a thread. */
  readonly getStudioThreadConnections: (
    request: StudioThreadConnectionsRequest,
  ) => Promise<StudioAnswer<StudioThreadConnections>>;
  /**
   * On or off in this thread only, at once, also for an agent at work. `null` when it was saved,
   * and how the apps are now could not be read.
   */
  readonly setStudioThreadConnection: (
    request: StudioSetThreadConnectionRequest,
  ) => Promise<StudioAnswer<StudioThreadConnections | null>>;
  readonly addStudioConnectionToProject: (
    request: StudioAddConnectionToProjectRequest,
  ) => Promise<StudioAnswer<{ readonly added: true }>>;
  /** "Allow this for the thread", for an open question about an app's tool. */
  readonly allowStudioConnectionTool: (
    request: StudioAllowConnectionToolRequest,
  ) => Promise<StudioAnswer<StudioAllowedConnectionTool>>;
  /** Whether Full access covers the apps from now on, in every thread of this workspace. */
  readonly letStudioFullAccessUseApps: (
    request: StudioLetFullAccessUseAppsRequest,
  ) => Promise<StudioAnswer<StudioSettings>>;
  readonly answerStudioQuestion: (
    request: StudioAnswerQuestionRequest,
  ) => Promise<StudioAnswer<StudioAnswerQuestionResult>>;
  readonly answerStudioSend: (
    request: StudioAnswerSendRequest,
  ) => Promise<StudioAnswer<{ readonly send: StudioWorkspaceSend }>>;
  readonly sendStudioPassage: (
    request: StudioSendPassageRequest,
  ) => Promise<StudioAnswer<{ readonly send: StudioPassageSend }>>;
  readonly answerStudioSpaceEdit: (
    request: StudioAnswerSpaceEditRequest,
  ) => Promise<StudioAnswer<{ readonly edit: StudioSpaceEdit }>>;
  readonly decideStudioTalk: (
    request: StudioDecideTalkRequest,
  ) => Promise<StudioAnswer<StudioDecideTalkResult>>;
  readonly continueStudioChatWithMail: (
    request: StudioChatFolderRequest,
  ) => Promise<StudioAnswer<{ readonly continued: true }>>;
  readonly recoverStudioRun: (
    request: StudioRecoverRunRequest,
  ) => Promise<StudioAnswer<{ readonly run: StudioRun; readonly replayed: boolean }>>;
  readonly getStudioCapabilities: (
    refresh?: boolean,
  ) => Promise<ReadonlyArray<RunnerProviderCapability>>;
  readonly triggerStudioProviderAction: (
    request: StudioProviderActionRequest,
  ) => Promise<StudioAnswer<StudioProviderActionResult>>;
  readonly hasStudioAccountData: (accountId: string) => Promise<boolean>;
  readonly deleteStudioAccountData: (
    accountId: string,
  ) => Promise<StudioAnswer<{ readonly trashedAccount: boolean }>>;
  readonly pickStudioAttachments: (
    request: StudioPickAttachmentsRequest,
  ) => Promise<StudioAnswer<ReadonlyArray<StudioAttachmentRef>>>;
  readonly importStudioAttachments: (
    request: StudioImportDroppedFilesRequest,
  ) => Promise<StudioAnswer<ReadonlyArray<StudioAttachmentRef>>>;
  readonly importStudioSlidesImage: (
    request: StudioImportSlidesImageRequest,
  ) => Promise<StudioAnswer<StudioSlidesImageImport>>;
  readonly importStudioDocImage: (
    request: StudioImportDocImageRequest,
  ) => Promise<StudioAnswer<StudioDocImageImport>>;
  /** `null` for a file that is gone or not an image a doc takes. */
  readonly readStudioDocImage: (
    request: StudioReadDocImageRequest,
  ) => Promise<StudioAnswer<Uint8Array | null>>;
  readonly listStudioLibraryFiles: (
    request?: StudioListLibraryFilesRequest,
  ) => Promise<StudioAnswer<ReadonlyArray<StudioLibraryFile>>>;
  readonly searchStudioLibraryFiles: (
    request: StudioSearchLibraryFilesRequest,
  ) => Promise<StudioAnswer<ReadonlyArray<StudioLibrarySearchMatch>>>;
  readonly startNewStudioChatWithFile: (
    request: StudioStartNewChatWithFileRequest,
  ) => Promise<StudioAnswer<StudioStartNewChatWithFileResult>>;
  readonly listStudioLibraryFileVersions: (
    request: StudioListLibraryFileVersionsRequest,
  ) => Promise<StudioAnswer<ReadonlyArray<StudioLibraryFileVersion>>>;
  readonly restoreStudioLibraryFileVersion: (
    request: StudioRestoreLibraryFileVersionRequest,
  ) => Promise<StudioAnswer<StudioRestoreLibraryFileVersionResult>>;
  readonly openStudioLibraryFile: (
    request: StudioOpenLibraryFileRequest,
  ) => Promise<StudioAnswer<StudioOpenLibraryFileResult>>;
  readonly readStudioLibraryFilePreview: (
    request: StudioReadLibraryFilePreviewRequest,
  ) => Promise<StudioAnswer<StudioLibraryFilePreviewPayload>>;
  readonly revealStudioLibraryFile: (
    request: StudioRevealLibraryFileRequest,
  ) => Promise<StudioAnswer<StudioRevealLibraryFileResult>>;
  readonly saveStudioLibraryFileCopy: (
    request: StudioSaveLibraryFileCopyRequest,
  ) => Promise<StudioAnswer<StudioSaveLibraryFileCopyResult>>;
  readonly createStudioDocument: (
    request: StudioCreateDocumentIpcRequest,
  ) => Promise<StudioDocumentIpcAnswer<StudioDocumentCreateResult>>;
  readonly readStudioDocument: (
    request: StudioReadDocumentIpcRequest,
  ) => Promise<StudioDocumentIpcAnswer<StudioDocumentReadResult>>;
  readonly patchStudioDocument: (
    request: StudioPatchDocumentIpcRequest,
  ) => Promise<StudioDocumentIpcAnswer<StudioDocumentPatchResult>>;
  /** The runs whose changes on this whiteboard nobody kept or took back yet, newest first. */
  readonly listStudioBoardRuns: (
    request: StudioListBoardRunsRequest,
  ) => Promise<StudioAnswer<ReadonlyArray<StudioBoardRun>>>;
  readonly settleStudioBoardRun: (
    request: StudioSettleBoardRunRequest,
  ) => Promise<StudioDocumentIpcAnswer<StudioSettleBoardRunResult>>;
  /** Stops every run at work on this whiteboard, or waiting to start there, and no other. */
  readonly stopStudioBoardRuns: (
    request: StudioListBoardRunsRequest,
  ) => Promise<StudioAnswer<StudioStopBoardRunsResult>>;
  /** The agent runs that changed this private doc, the newest change first. */
  readonly listStudioDocRuns: (
    request: StudioListDocRunsRequest,
  ) => Promise<StudioAnswer<ReadonlyArray<StudioDocRun>>>;
  /** Takes back what an ended run changed on a private doc, but for what changed again since. */
  readonly undoStudioDocRun: (
    request: StudioDocRunRequest,
  ) => Promise<StudioDocumentIpcAnswer<StudioDocUndone>>;
  /** Closes a run's line over the doc; its reply in the thread still offers Undo. */
  readonly closeStudioDocRun: (request: StudioDocRunRequest) => Promise<StudioAnswer<null>>;
  readonly exportStudioDocument: (
    request: StudioExportDocumentIpcRequest,
  ) => Promise<StudioDocumentIpcAnswer<StudioDocumentExportResult>>;
  readonly saveStudioDocumentExport: (
    request: StudioSaveDocumentExportIpcRequest,
  ) => Promise<StudioAnswer<StudioSaveLibraryFileCopyResult>>;
  readonly importStudioSpreadsheetCopy: (
    request: StudioImportSpreadsheetCopyRequest,
  ) => Promise<StudioAnswer<StudioImportSpreadsheetCopyResult>>;
  readonly editStudioMarkdownFile: (
    request: StudioEditMarkdownFileRequest,
  ) => Promise<StudioAnswer<StudioEditMarkdownFileResult>>;
  readonly saveStudioDocumentExportToDownloads: (
    request: StudioSaveDocumentExportIpcRequest,
  ) => Promise<StudioDocumentIpcAnswer<StudioSavedExport>>;
  readonly showStudioDocumentExport: (
    request: StudioShowDocumentExportRequest,
  ) => Promise<StudioAnswer<{ readonly shown: boolean }>>;
  readonly createStudioProject: (
    request: StudioCreateProjectRequest,
  ) => Promise<StudioAnswer<StudioProject>>;
  readonly updateStudioProject: (
    request: StudioUpdateProjectRequest,
  ) => Promise<StudioAnswer<StudioProject>>;
  readonly archiveStudioProject: (
    projectId: string,
    expectedScope?: StudioScope,
  ) => Promise<StudioAnswer<StudioProject>>;
  /** One thread by its ID, settled or not, however many the window lists; `null` once it is deleted. */
  readonly findStudioChat: (
    chatId: string,
    expectedScope?: StudioScope,
  ) => Promise<StudioAnswer<StudioChat | null>>;
  readonly renameStudioChat: (
    request: StudioRenameChatRequest,
  ) => Promise<StudioAnswer<StudioChat>>;
  readonly reopenStudioChat: (
    chatId: string,
    expectedScope?: StudioScope,
  ) => Promise<StudioAnswer<StudioChat>>;
  /** The newest settled threads, of every project unless `view` says which. */
  readonly listArchivedStudioChats: (
    expectedScope?: StudioScope,
    view?: StudioSettledChatsView,
  ) => Promise<StudioAnswer<ReadonlyArray<StudioChat>>>;
  /** How many settled threads one project has, however many a list would show. */
  readonly countArchivedStudioChats: (
    projectId: string,
    expectedScope?: StudioScope,
  ) => Promise<StudioAnswer<number>>;
  readonly moveStudioChatToProject: (
    request: StudioMoveChatToProjectRequest,
  ) => Promise<StudioAnswer<StudioChat>>;
  readonly moveStudioFileToProject: (
    request: StudioMoveFileToProjectRequest,
  ) => Promise<StudioAnswer<StudioLibraryFile>>;
  readonly deleteStudioLibraryFile: (
    request: StudioDeleteLibraryFileRequest,
  ) => Promise<StudioAnswer<StudioLibraryFile>>;
  /** `null` when the person closed the picker without choosing. */
  readonly pickStudioCodebaseFolder: (
    request?: StudioPickCodebaseFolderRequest,
  ) => Promise<StudioAnswer<StudioPickedCodebaseFolder | null>>;
  readonly getNewStudioRepositoryOptions: (
    request?: StudioExpectedScopeGuard,
  ) => Promise<StudioAnswer<StudioNewRepositoryOptions>>;
  /** Asks the person where a new repository goes; `null` when they cancel. */
  readonly pickNewStudioRepositoryPlace: (
    request?: StudioExpectedScopeGuard,
  ) => Promise<StudioAnswer<{ readonly parentPath: string } | null>>;
  readonly createStudioRepository: (
    request: StudioCreateRepositoryRequest,
  ) => Promise<StudioAnswer<StudioCreateRepositoryResult>>;
  readonly attachStudioProjectCodebase: (
    request: StudioAttachProjectCodebaseRequest,
  ) => Promise<StudioAnswer<StudioProjectCodebase>>;
  readonly updateStudioProjectCodebase: (
    request: StudioUpdateProjectCodebaseRequest,
  ) => Promise<StudioAnswer<StudioProjectCodebase>>;
  readonly moveStudioCodebaseToProject: (
    request: StudioMoveCodebaseToProjectRequest,
  ) => Promise<StudioAnswer<StudioProjectCodebase>>;
  readonly detachStudioProjectCodebase: (
    request: StudioDetachProjectCodebaseRequest,
  ) => Promise<StudioAnswer<{ readonly detached: boolean }>>;
  readonly inspectStudioCodebaseRemoval: (
    request: StudioDetachProjectCodebaseRequest,
  ) => Promise<StudioAnswer<StudioCodebaseRemovalInfo>>;
  readonly removeStudioManagedCodebase: (
    request: StudioDetachProjectCodebaseRequest,
  ) => Promise<StudioAnswer<StudioRemoveManagedCodebaseResult>>;
  readonly revealStudioCodebaseFolder: (
    request: StudioDetachProjectCodebaseRequest,
  ) => Promise<StudioAnswer<{ readonly revealed: boolean }>>;
  readonly openStudioCodebaseInTerminal: (
    request: StudioDetachProjectCodebaseRequest,
  ) => Promise<StudioAnswer<{ readonly opened: boolean }>>;
  readonly pickStudioCodebaseStorageFolder: (
    request?: StudioPickCodebaseFolderRequest,
  ) => Promise<StudioAnswer<{ readonly rootPath: string } | null>>;
  readonly getStudioCodebaseStorageUsage: (
    request?: StudioPickCodebaseFolderRequest,
  ) => Promise<StudioAnswer<StudioCodebaseStorageUsage>>;
  /** The files Git ignores that new worktrees could get, by name only. */
  readonly findStudioPrivateFiles: (
    request: StudioFindPrivateFilesRequest,
  ) => Promise<StudioAnswer<StudioPrivateFilesFound>>;
  readonly setStudioChatExecutionTarget: (
    request: StudioSetChatExecutionTargetRequest,
  ) => Promise<StudioAnswer<StudioChat>>;
  readonly inspectStudioChatWorktree: (
    request: StudioChatFolderRequest,
  ) => Promise<StudioAnswer<StudioChatWorktreeInfo>>;
  /** Opens a terminal at the folder the thread works in. */
  readonly openStudioChatInTerminal: (
    request: StudioChatFolderRequest,
  ) => Promise<StudioAnswer<{ readonly opened: boolean }>>;
  /** Opens the folder the thread works in, in a code editor or the file manager. */
  readonly openStudioChatInEditor: (
    request: StudioChatFolderRequest,
  ) => Promise<StudioAnswer<{ readonly openedIn: "editor" | "file_manager" }>>;
  /** Shows the folder the thread works in, in Finder. */
  readonly revealStudioChatFolder: (
    request: StudioChatFolderRequest,
  ) => Promise<StudioAnswer<{ readonly revealed: boolean }>>;
  /** What the thread changed in its Git checkout; `hasGitRepo: false` without one. */
  readonly getStudioChatDiffSummary: (
    request: StudioChatFolderRequest,
  ) => Promise<StudioAnswer<StudioChatDiffSummary>>;
  readonly getStudioChatFileDiff: (
    request: StudioChatFileDiffRequest,
  ) => Promise<StudioAnswer<StudioChatFileDiff>>;
  readonly getStudioChatPrStatus: (
    request: StudioChatFolderRequest,
  ) => Promise<StudioAnswer<StudioChatPrStatus>>;
  readonly commitStudioChatChanges: (
    request: StudioCommitChatChangesRequest,
  ) => Promise<StudioAnswer<StudioCommitResult>>;
  readonly pushStudioChatBranch: (
    request: StudioChatFolderRequest,
  ) => Promise<StudioAnswer<StudioPushResult>>;
  readonly createStudioChatPr: (
    request: StudioCreateChatPrRequest,
  ) => Promise<StudioAnswer<StudioCreatePrResult>>;
  readonly mergeStudioChatPr: (
    request: StudioMergeChatPrRequest,
  ) => Promise<StudioAnswer<{ readonly merged: true }>>;
  /** Which of the thread's coding turns changed files and can be undone. */
  readonly listStudioChatTurnSnapshots: (
    request: StudioChatFolderRequest,
  ) => Promise<StudioAnswer<ReadonlyArray<StudioTurnSnapshotSummary>>>;
  /** Puts the thread's checkout back to how it was before one turn. */
  readonly undoStudioChatTurn: (
    request: StudioUndoChatTurnRequest,
  ) => Promise<StudioAnswer<StudioUndoChatTurnResult>>;
  readonly getStudioSettings: (
    expectedScope?: StudioScope,
  ) => Promise<StudioAnswer<StudioSettings>>;
  readonly updateStudioSettings: (
    request: StudioUpdateSettingsRequest,
  ) => Promise<StudioAnswer<StudioSettings>>;
  readonly onStudioChanged: (listener: (event: StudioChangedEvent) => void) => () => void;
  readonly onStudioInvalidated: (listener: (event: StudioInvalidatedEvent) => void) => () => void;
}
