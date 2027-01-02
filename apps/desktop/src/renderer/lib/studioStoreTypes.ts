import type {
  RunnerProviderCapability,
  RunTarget,
  StudioApproval,
  StudioApprovalDecision,
  StudioAttachmentRef,
  StudioChat,
  StudioDocumentAssetRef,
  StudioExecutionMode,
  StudioHandoffPreview,
  StudioLibraryFile,
  StudioLibraryFileVersion,
  StudioLibrarySearchMatch,
  StudioPermissionMode,
  StudioPickedCodebaseFolder,
  StudioProject,
  StudioPrivateFilesChoice,
  StudioProjectCodebase,
  StudioProvider,
  StudioReasoningEffort,
  StudioRun,
  StudioScope,
  StudioSettings,
  StudioThreadMessage,
} from "@zeke/shared";
import type { StudioPausedTalk, StudioTalkDecision } from "@zeke/shared/studioThreadTalks";
import type {
  StudioDocumentKind,
  StudioDocumentPatchRequest,
} from "@zeke/shared/studioDocumentContracts";
import type { StudioBoardBody } from "@zeke/shared/studioBoards";
import type { StudioChatDiffSummary, StudioChatFileDiff } from "@zeke/shared/studioDiff";
import type { StudioChatPrStatus, StudioPrMergeMethod } from "@zeke/shared/studioPrLoop";
import type { StudioPrivateFilesFound } from "@zeke/shared/studioPrivateFiles";
import { sameStudioScope } from "@zeke/shared/studioState";
import { defaultStudioSettings } from "@zeke/shared/studioTitles";
import type {
  RunnerSupervisorPhase,
  StudioAnswer,
  StudioChangedEvent,
  StudioChatPage,
  StudioChatSummary,
  StudioChatWorktreeInfo,
  StudioCodebaseRemovalInfo,
  StudioCodebaseStorageUsage,
  StudioCreateRepositoryRequest,
  StudioCreateRepositoryResult,
  StudioNewRepositoryOptions,
  StudioCommitResult,
  StudioCreatePrResult,
  StudioTurnSnapshotSummary,
  StudioUndoChatTurnResult,
  StudioDeleteChatOptions,
  StudioDocumentIpcAnswer,
  StudioDocumentPatchResult,
  StudioDocImageImport,
  StudioErrorCode,
  StudioImportDocImageRequest,
  StudioImportSlidesImageRequest,
  StudioInvalidatedEvent,
  StudioLibraryFilePreviewPayload,
  StudioCliUpdate,
  StudioProviderActionKind,
  StudioProviderActionResult,
  StudioRecoverMode,
  StudioRemoveManagedCodebaseResult,
  StudioRestoreLibraryFileVersionResult,
  StudioRunWaits,
  StudioSavedExport,
  StudioSettledChatsView,
  StudioSlidesImageImport,
  StudioStopThreadRequest,
  StudioStopThreadResult,
  StudioUpdateSettingsRequest,
  StudioZekeApi,
  StudioAnswerSendRequest,
  StudioSendPassageRequest,
  StudioAnswerSpaceEditRequest,
  StudioQuestionReply,
} from "../../studioIpc.ts";
import type { DownloadFormat } from "../../downloadFormats.ts";
import type { SlidesPresenterZekeApi } from "../../slidesPresenterIpc.ts";
import type { StudioBoardAskAnswer, StudioBoardAskInput } from "./studioBoardAskActions.ts";
import {
  clampPermissionModeForProvider,
  type LastModelByProvider,
  type StickyModelOptionsMap,
} from "./studioModels.ts";

/**
 * State, action, and initial-slice definitions for Studio's scoped Zustand store.
 */

export { sameStudioScope };

/** Where an unsent new thread in no project keeps its draft and attachments. */
export const newChatDraftKey = "__new__";

/**
 * Where a message box keeps its draft and attachments: its thread's own place
 * or, for a new thread, one per project, so words written for one project are
 * never sent into another.
 */
export const draftKeyOf = (chatId: string | null, newChatProjectId: string | null): string =>
  chatId ??
  (newChatProjectId === null ? newChatDraftKey : `${newChatDraftKey}:${newChatProjectId}`);

export const makeClientRequestId = (): string => {
  if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
    return crypto.randomUUID();
  }
  return `req-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
};

export interface StudioPendingHandoff {
  readonly chatId: string;
  readonly prompt: string;
  readonly rawDraft: string;
  readonly target: RunTarget;
  readonly preview: StudioHandoffPreview;
}

export interface StudioRenameAmbiguityNotice {
  readonly fileId: string;
  readonly expectedName: string;
  readonly candidateNames: ReadonlyArray<string>;
  readonly message: string;
}

/** Which attached codebase a thread works in, and how. */
export interface StudioExecutionTarget {
  readonly codebaseId: string | null;
  readonly executionMode: StudioExecutionMode;
}

/** A codebase action's outcome: its data, or the plain message to show in place. */
export type StudioCodebaseResult<T> =
  { readonly ok: true; readonly data: T } | { readonly ok: false; readonly message: string };

/** The diff viewer beside a coding thread, and the changed file it shows. */
export interface StudioDiffPaneTarget {
  readonly chatId: string;
  /** `null` shows the first changed file. */
  readonly filePath: string | null;
}

/** `project` is a project's home page (`studio-project-home.tsx`). */
export type StudioActiveView = "chats" | "files" | "codebases" | "project";

/** What a single project's sidebar lists: its threads, or its files. */
export type StudioSidebarPane = "threads" | "files";

/** The sidebar's active list, or the Settled drawer of archived threads. */
export type StudioSidebarMode = "active" | "settled";

/** A saved version of a private whiteboard. */
export interface StudioBoardFile {
  readonly versionNumber: number | null;
  readonly title: string;
  readonly body: StudioBoardBody;
  readonly assets: ReadonlyArray<StudioDocumentAssetRef>;
}

export type StudioFilesUiFilter =
  "all" | "docs" | "slides" | "sheets" | "whiteboards" | "images" | "code" | "pdf" | "recent";

export interface StudioPreviewDisclosure {
  readonly fileId: string;
  readonly versionNumber: number | null;
  readonly title: string;
  readonly warnings: ReadonlyArray<string>;
}

export interface StudioPreviewTarget {
  readonly fileId: string;
  /** `null` tracks live `current/`; positive integer previews that historical version snapshot. */
  readonly versionNumber: number | null;
}

export type StudioPreviewLoadState =
  | { readonly status: "idle" }
  | {
      readonly status: "loading";
      readonly fileId: string;
      readonly versionNumber: number | null;
    }
  | {
      readonly status: "ready";
      readonly payload: StudioLibraryFilePreviewPayload;
    }
  | {
      readonly status: "error";
      readonly fileId: string;
      readonly versionNumber: number | null;
      readonly code: StudioErrorCode;
      readonly message: string;
    };

/** The steps one Set up click can go through, in order. */
export type StudioSetupStep = "install" | "sign_in";

export interface StudioProviderSetupState {
  readonly steps: ReadonlyArray<StudioSetupStep>;
  /** The step at work, or the one that failed when `error` is set. */
  readonly step: StudioSetupStep;
  readonly error: string | null;
}

/** What the last check for a newer version of one CLI found, and an update at work. */
export interface StudioProviderUpdateState extends StudioCliUpdate {
  readonly updating: boolean;
  readonly error: string | null;
}

export interface StudioStoreState {
  readonly scope: StudioScope | null;
  readonly scopeGeneration: number;
  readonly visible: boolean;
  readonly enabled: boolean;
  readonly loadingSnapshot: boolean;
  readonly snapshotLoaded: boolean;
  readonly snapshotError: string | null;
  readonly scopeRevision: number;
  readonly chats: ReadonlyArray<StudioChatSummary>;
  readonly activeRuns: ReadonlyArray<StudioRun>;
  readonly pendingApprovals: ReadonlyArray<StudioApproval>;
  readonly capabilities: ReadonlyArray<RunnerProviderCapability>;
  readonly runnerPhase: RunnerSupervisorPhase;
  readonly notice: string | null;
  /** Active projects, by name. */
  readonly projects: ReadonlyArray<StudioProject>;
  /** Folders attached to the active projects, oldest first within each. */
  readonly codebases: ReadonlyArray<StudioProjectCodebase>;
  readonly archivedChatCount: number;
  /** How many messages wait in a thread until the person is there, by thread. */
  readonly heldMailByChat: Readonly<Record<string, number>>;
  /** What threads asked the person and still wait to hear, oldest first; `fromChatId` asks. */
  readonly questionsForPerson: ReadonlyArray<StudioThreadMessage>;
  /** Threads that went back and forth for long, and wait for the person to say whether to go on. */
  readonly pausedTalks: ReadonlyArray<StudioPausedTalk>;
  readonly studioSettings: StudioSettings;
  /** Why queued runs have not begun yet, by run. */
  readonly runWaits: StudioRunWaits;
  /** The project the sidebar is narrowed to, or `null` for All projects. */
  readonly selectedProjectId: string | null;
  readonly sidebarPane: StudioSidebarPane;
  readonly sidebarMode: StudioSidebarMode;
  /** The settled (archived) threads read so far, newest first; `null` before any. */
  readonly settledChats: ReadonlyArray<StudioChat> | null;
  readonly settledLoading: boolean;
  /** The project a new thread starts in when its first message is sent. */
  readonly newChatProjectId: string | null;
  /** The codebase a new thread works in, and how; `null` and `project_only` for none. */
  readonly newChatCodebaseId: string | null;
  readonly newChatExecutionMode: StudioExecutionMode;
  readonly selectedChatId: string | null;
  readonly chatPages: Readonly<Record<string, StudioChatPage>>;
  readonly chatRevisions: Readonly<Record<string, number>>;
  readonly chatLoading: Readonly<Record<string, boolean>>;
  readonly chatErrors: Readonly<Record<string, string | null>>;
  readonly dirtyChats: Readonly<Record<string, boolean>>;
  readonly draftsByChat: Readonly<Record<string, string>>;
  readonly pendingAttachmentsByChat: Readonly<Record<string, ReadonlyArray<StudioAttachmentRef>>>;
  /**
   * Which connected apps the person turned on or off for a thread main can't save that for yet, by
   * draft and connection. Saved before its next message starts, so a run never has more.
   */
  readonly appChoicesByDraft: Readonly<Record<string, Readonly<Record<string, boolean>>>>;
  readonly libraryFiles: ReadonlyArray<StudioLibraryFile>;
  readonly fileVersionsById: Readonly<Record<string, ReadonlyArray<StudioLibraryFileVersion>>>;
  readonly renameAmbiguitiesByFileId: Readonly<Record<string, StudioRenameAmbiguityNotice>>;
  readonly activeView: StudioActiveView;
  readonly previewTarget: StudioPreviewTarget | null;
  readonly previewState: StudioPreviewLoadState;
  readonly previewDisclosure: StudioPreviewDisclosure | null;
  /** What each Git-backed thread changed, as last read; a thread without one has none yet. */
  readonly diffSummaries: Readonly<Record<string, StudioChatDiffSummary>>;
  /** Last diff-summary read failure per thread, cleared once a read succeeds. */
  readonly diffSummaryErrors: Readonly<Record<string, string>>;
  /** Pull request status per thread, as the PR panel last read it. */
  readonly prStatuses: Readonly<Record<string, StudioChatPrStatus>>;
  /** Per Git-backed thread, its coding turns that can be undone, by run. */
  readonly turnSnapshots: Readonly<
    Record<string, Readonly<Record<string, StudioTurnSnapshotSummary>>>
  >;
  /** The diff viewer in the right pane; it and the file preview never show together. */
  readonly diffPane: StudioDiffPaneTarget | null;
  /** The thread whose Commit & PR panel is open in the right pane. */
  readonly prPanelChatId: string | null;
  /** The thread whose Thread files drawer is open in the right pane. */
  readonly filesDrawerChatId: string | null;
  /** The doc a New doc just made: its title takes the caret when its editor opens. */
  readonly pendingTitleFocusFileId: string | null;
  /** The doc Edit just opened: its text takes the caret when its editor opens. */
  readonly pendingTextFocusFileId: string | null;
  readonly fileSearchQuery: string;
  readonly fileSearchFilter: StudioFilesUiFilter;
  readonly fileSearchResults: ReadonlyArray<StudioLibrarySearchMatch> | null;
  readonly fileSearchLoading: boolean;
  readonly fileSearchError: string | null;
  readonly selectedProvider: StudioProvider;
  readonly selectedModel: string;
  readonly selectedReasoningEffort: StudioReasoningEffort | undefined;
  readonly selectedModelOptions: Readonly<Record<string, string>>;
  readonly selectedPermissionMode: StudioPermissionMode;
  /** Sticky per-scope mode new chats start in; non-Full-access composer picks and Settings › Studio update it. */
  readonly defaultPermissionMode: StudioPermissionMode;
  /** Whether the one-time Full access confirmation was accepted in this scope. */
  readonly fullAccessAcknowledged: boolean;
  /** The person said no to Full access covering their apps, so that question need not come back. */
  readonly keepsAskingAboutApps: boolean;
  /** Whether this scope finished first-run setup by an explicit choice. */
  readonly onboardingCompleted: boolean;
  readonly favorites: ReadonlyArray<string>;
  readonly stickyEfforts: Readonly<Record<string, StudioReasoningEffort>>;
  readonly stickyModelOptions: StickyModelOptionsMap;
  readonly lastModels: LastModelByProvider;
  readonly userPickedModel: boolean;
  /** True while the current model/options came from a restored chat's `lastTarget`. */
  readonly selectionFromChatTarget: boolean;
  readonly selectionEpoch: number;
  readonly busyAction: boolean;
  readonly sending: boolean;
  readonly loadingHandoffPreview: boolean;
  readonly pendingHandoff: StudioPendingHandoff | null;
  readonly actionError: string | null;
  /** One-click setup at work, or why it last failed; none otherwise. Shared by every card for the provider. */
  readonly providerSetup: Readonly<Partial<Record<StudioProvider, StudioProviderSetupState>>>;
  /** Filled only when the person asks. It is about this Mac, so it outlives a workspace switch. */
  readonly providerUpdates: Readonly<Partial<Record<StudioProvider, StudioProviderUpdateState>>>;
}

export type StudioDownloadsExportAnswer =
  | { readonly ok: true; readonly saved: StudioSavedExport }
  | { readonly ok: false; readonly message: string };

export type StudioQuestionOutcome =
  | { readonly kind: "saved" }
  /** It may be tried again. */
  | { readonly kind: "failed"; readonly reason: string }
  /** The window went to another workspace first, so a refusal says nothing about the answer. */
  | { readonly kind: "left" };

/** `isUnsure`: nobody could say whether it arrived. */
export type StudioPassageOutcome =
  | Exclude<StudioQuestionOutcome, { readonly kind: "failed" }>
  | { readonly kind: "failed"; readonly reason: string; readonly isUnsure: boolean };

export interface StudioStoreActions {
  readonly setScope: (nextScope: StudioScope | null) => void;
  readonly setVisible: (visible: boolean) => void;
  readonly loadSnapshot: () => Promise<void>;
  readonly loadChatPage: (chatId: string) => Promise<void>;
  readonly selectChat: (chatId: string | null) => Promise<void>;
  /**
   * Opens a new-thread draft. `projectId` picks its project; missing uses
   * the project the sidebar is narrowed to, if any.
   */
  readonly startNewChat: (projectId?: string | null, target?: StudioExecutionTarget) => void;
  readonly setDraft: (chatId: string | null, text: string) => void;
  readonly flushDraft: (chatId: string) => Promise<void>;
  readonly setModelSelection: (provider: StudioProvider, model: string) => void;
  readonly setModelOption: (optionId: string, valueId: string) => void;
  readonly setReasoningEffort: (effort: StudioReasoningEffort) => void;
  /** Sets the current thread's mode; non-Full-access picks also update the sticky default for new threads. */
  readonly setPermissionMode: (mode: StudioPermissionMode) => void;
  readonly acknowledgeFullAccess: () => void;
  /**
   * Finishes first-run setup for this scope and, when given, starts with that
   * provider's default model.
   */
  readonly completeOnboarding: (provider?: StudioProvider) => void;
  readonly setRunTarget: (target: RunTarget) => void;
  readonly toggleFavorite: (provider: StudioProvider, model: string) => void;
  readonly triggerProviderAction: (
    provider: StudioProvider,
    action: StudioProviderActionKind,
  ) => Promise<StudioProviderActionResult | null>;
  /** Installs what is missing, then signs in. Safe to call again after a failure. */
  readonly setUpProvider: (provider: StudioProvider) => Promise<void>;
  /** Stops setup at work, or clears why it failed. */
  readonly cancelProviderSetup: (provider: StudioProvider) => void;
  /** Reads every installed CLI's version again and looks up its newest one. */
  readonly checkProviderUpdates: () => Promise<void>;
  /** Lets the CLI update itself, once a check has found something newer. */
  readonly updateProvider: (provider: StudioProvider) => Promise<void>;
  readonly cancelProviderUpdate: (provider: StudioProvider) => void;
  /** Passes on the code pasted for a running sign-in: `null` once taken, else why not. */
  readonly submitSignInCode: (provider: StudioProvider, code: string) => Promise<string | null>;
  /** Signs the CLI itself out: `null` once done, else the reason it did not. */
  readonly signOutProvider: (provider: StudioProvider) => Promise<string | null>;
  readonly sendPrompt: (
    prompt: string,
    targetOverride?: RunTarget,
    options?: {
      /**
       * `false` for words written elsewhere (the Spaces page): what
       * waits in the message box is neither sent nor cleared. `true` when left out.
       */
      readonly fromMessageBox?: boolean;
    },
  ) => Promise<boolean>;
  /** Turns a connected app on or off for the draft's thread, once it starts. */
  readonly chooseAppForDraft: (draftKey: string, connectionId: string, isOn: boolean) => void;
  /** Turns a connected app on or off for a thread there is. A message sent meanwhile waits for it. */
  readonly saveAppChoice: (
    request: Parameters<StudioZekeApi["setStudioThreadConnection"]>[0],
  ) => ReturnType<StudioZekeApi["setStudioThreadConnection"]>;
  /** Main has the person's choice now, or can't have it. */
  readonly forgetAppChoice: (draftKey: string, connectionId: string) => void;
  /** "Allow this for the thread"; whether that was saved, or `null` when nothing was allowed. */
  readonly allowAppTool: (runId: string, approvalId: string) => Promise<boolean | null>;
  /**
   * The person's yes to Full access covering their apps, or that yes taken back; whether it was
   * saved. Why not goes to `onFailed`, or without one to Studio's own notice.
   */
  readonly letFullAccessUseApps: (
    mayUseApps: boolean,
    onFailed?: (message: string) => void,
  ) => Promise<boolean>;
  readonly setKeepsAskingAboutApps: (keepsAsking: boolean) => void;
  readonly requestHandoffOrSend: (rawPrompt: string) => Promise<boolean>;
  readonly confirmHandoff: () => Promise<boolean>;
  readonly cancelHandoff: () => void;
  /** Asks an agent about the open whiteboard, in the chat beside it or a new one, which then opens there. */
  readonly askAboutBoard: (
    input: StudioBoardAskInput,
    boardScope: StudioScope,
  ) => Promise<StudioBoardAskAnswer>;
  /** Ends one run, such as a message still in the queue. */
  readonly cancelRun: (runId: string) => Promise<void>;
  /** Stops a thread with everything inside it, and says how much that was; `null` when it could not. */
  readonly stopThread: (
    chatId: string,
    /** The task it is aimed at, when it is; past that by now, the person is told so. */
    seen?: StudioStopThreadRequest["seen"],
    isForAll?: boolean,
  ) => Promise<StudioStopThreadResult | null>;
  /** Moves a thread, with everything inside it, under another one, or out to the top (`null`). */
  readonly moveThread: (chatId: string, parentChatId: string | null) => Promise<void>;
  /** Whether the answer was saved. */
  readonly decideApproval: (
    runId: string,
    approvalId: string,
    decision: StudioApprovalDecision,
  ) => Promise<boolean>;
  /** Lets a run that waits for its AI account's usage limit go now. */
  readonly tryHeldRunNow: (runId: string) => Promise<void>;
  /** Lets a thread read the messages that wait for the person. */
  readonly continueWithMail: (chatId: string) => Promise<void>;
  /** Says whether threads that went on for long may keep going. */
  readonly decideTalk: (talk: StudioPausedTalk, decision: StudioTalkDecision) => Promise<void>;
  /**
   * Sends the person's answer to a question, or Skip. Whoever asks shows the
   * outcome; the page's own error line does not.
   */
  readonly answerQuestion: (
    questionId: string,
    reply: StudioQuestionReply,
  ) => Promise<StudioQuestionOutcome>;
  /** The same for a message an agent wants to send as the person. */
  readonly answerSend: (
    sendId: string,
    action: StudioAnswerSendRequest["action"],
  ) => Promise<StudioQuestionOutcome>;
  /** Sends one passage of a reply to a channel or direct message. */
  readonly sendPassage: (
    request: Omit<StudioSendPassageRequest, "expectedScope">,
  ) => Promise<StudioPassageOutcome>;
  /** And for a change an agent wants to make to a doc in a Space. */
  readonly answerSpaceEdit: (
    editId: string,
    action: StudioAnswerSpaceEditRequest["action"],
  ) => Promise<StudioQuestionOutcome>;
  readonly recoverRun: (chatId: string, runId: string, mode: StudioRecoverMode) => Promise<void>;
  readonly archiveChat: (chatId: string) => Promise<void>;
  readonly deleteChat: (chatId: string, options?: StudioDeleteChatOptions) => Promise<void>;
  readonly pickAttachments: () => Promise<ReadonlyArray<StudioAttachmentRef>>;
  readonly importAttachments: (
    files: ReadonlyArray<File>,
  ) => Promise<ReadonlyArray<StudioAttachmentRef>>;
  readonly removePendingAttachment: (chatId: string | null, relativePath: string) => void;
  readonly refreshLibraryFiles: () => Promise<void>;
  readonly startNewChatWithFile: (fileId: string) => Promise<StudioChat | null>;
  readonly listFileVersions: (fileId: string) => Promise<ReadonlyArray<StudioLibraryFileVersion>>;
  readonly restoreFileVersion: (
    fileId: string,
    versionNumber: number,
  ) => Promise<StudioRestoreLibraryFileVersionResult | null>;
  readonly openLibraryFile: (fileId: string, versionNumber?: number) => Promise<boolean>;
  readonly revealLibraryFile: (fileId: string, versionNumber?: number) => Promise<boolean>;
  readonly saveLibraryFileCopy: (fileId: string, versionNumber?: number) => Promise<boolean>;
  /** Saves what is open, then downloads the file in a format of its kind where the person picks. */
  readonly saveDocumentExport: (
    fileId: string,
    format: DownloadFormat,
    versionNumber?: number,
    sheetId?: string,
  ) => Promise<boolean>;
  /** Opens the Zeke doc with a Markdown file's words, made now or before, ready to type in. */
  readonly editMarkdownFile: (fileId: string, contentSha256: string) => Promise<void>;
  readonly importSpreadsheetCopy: (
    fileId: string,
    versionNumber?: number,
  ) => Promise<StudioLibraryFile | null>;
  readonly dismissPreviewDisclosure: () => void;
  /** Copies a picture for a slide into `docScope`'s library, or refuses; the deck declares it when it next saves. */
  readonly importSlidesImage: (
    request: Pick<StudioImportSlidesImageRequest, "name" | "bytes">,
    docScope: StudioScope | undefined,
  ) => Promise<StudioAnswer<StudioSlidesImageImport>>;
  /** One of a private whiteboard's pictures as a `data:` address; rejects when it is gone. */
  readonly readBoardPicture: (libraryFileId: string, docScope: StudioScope) => Promise<string>;
  /**
   * The picture in exactly that version of a library file, for a question
   * card. Rejects when it is gone, is too large, is no PNG, JPEG, GIF or
   * WebP by its bytes, or the workspace changed meanwhile.
   */
  readonly readLibraryPicture: (
    fileId: string,
    versionNumber: number,
    docScope: StudioScope,
  ) => Promise<Blob>;
  /** The newest saved version of a private whiteboard; `null` when it cannot be read. */
  readonly readLatestBoard: (
    fileId: string,
    docScope: StudioScope,
  ) => Promise<StudioBoardFile | null>;
  /** Adds a new private whiteboard holding `contents` and opens it; answers why not, or `null`. */
  readonly duplicateBoard: (
    title: string,
    contents: Pick<StudioBoardFile, "body" | "assets">,
  ) => Promise<string | null>;
  /**
   * Says that the last changes to the closed document `title` were not saved:
   * a newer app's file is never written over, or saving failed.
   */
  readonly reportUnsaved: (
    title: string,
    docScope: StudioScope,
    why: "newer-app" | "failed",
  ) => void;
  /**
   * Copies an image for a private doc or whiteboard into `docScope`'s library,
   * or refuses; the document declares it when it next saves.
   */
  readonly importDocImage: (
    request: Pick<StudioImportDocImageRequest, "name" | "bytes">,
    docScope: StudioScope | undefined,
  ) => Promise<StudioAnswer<StudioDocImageImport>>;
  /**
   * Starts a new private doc (or, with `kind`, a deck or a sheet) in the
   * library and opens it, entirely on this computer; answers its file id,
   * or `null` when it could not be made.
   */
  readonly createPrivateDoc: (kind?: StudioDocumentKind) => Promise<string | null>;
  /**
   * Picks files on this computer and copies them into the private library,
   * into `projectId` when given; answers how many were added.
   */
  readonly importLibraryFiles: (projectId?: string | null) => Promise<number>;
  /** Takes a file out of the private library (its versions stay on disk). */
  readonly deleteLibraryFile: (fileId: string) => Promise<boolean>;
  /** Takes several files out of the private library; answers the ids that were deleted. */
  readonly deleteLibraryFiles: (fileIds: ReadonlyArray<string>) => Promise<ReadonlyArray<string>>;
  /**
   * Whether the editor of `fileId` takes the caret into its title: once,
   * for the doc New doc just made.
   */
  readonly takeTitleFocus: (fileId: string) => boolean;
  /** The same for the text of a doc Edit just opened. */
  readonly takeTextFocus: (fileId: string) => boolean;
  /**
   * Saves a version. `docScope` is the workspace the document was opened
   * in, when the editor knows it: a save never lands in another one.
   */
  readonly patchDocument: (
    request: StudioDocumentPatchRequest,
    docScope?: StudioScope,
  ) => Promise<StudioDocumentIpcAnswer<StudioDocumentPatchResult>>;
  /** Exports to the Downloads folder; the answer names the file and how to show it. */
  readonly exportDocumentToDownloads: (
    fileId: string,
    format: DownloadFormat,
    versionNumber?: number,
  ) => Promise<StudioDownloadsExportAnswer>;
  /** Shows an export from `exportDocumentToDownloads` in Finder. */
  readonly showDocumentExport: (exportId: string) => Promise<void>;
  /** Presenter view's calls, from the window API the store was made with. */
  readonly slidesPresenter: () => SlidesPresenterZekeApi | undefined;
  readonly setActiveView: (view: StudioActiveView) => void;
  readonly openFilePreview: (fileId: string, versionNumber?: number | null) => Promise<void>;
  /**
   * Reloads the open live preview in place, without a loading state. Ends
   * once the pane holds the newest content, or that could not be read.
   */
  readonly refreshLivePreview: (fileId: string) => Promise<void>;
  readonly closeFilePreview: () => void;
  readonly openSourceChat: (
    chatId: string,
    options?: { readonly previewFileId?: string; readonly versionNumber?: number | null },
  ) => Promise<void>;
  readonly setFileSearchQuery: (query: string) => void;
  readonly setFileSearchFilter: (filter: StudioFilesUiFilter) => void;
  readonly searchLibraryFiles: (
    queryOverride?: string,
    filterOverride?: StudioFilesUiFilter,
  ) => Promise<void>;
  readonly refreshCapabilities: (force?: boolean) => Promise<void>;
  readonly dismissError: () => void;
  /** Narrows the sidebar to a project and opens its home; `null` shows All projects. */
  readonly selectProject: (projectId: string | null) => void;
  readonly openProjectHome: (projectId: string) => void;
  readonly setSidebarPane: (pane: StudioSidebarPane) => void;
  readonly openSettled: () => void;
  /**
   * Reads the newest settled threads of `view` into `settledChats`, and says
   * whether it has older ones; `null` when they cannot be read.
   */
  readonly refreshSettled: (
    view?: StudioSettledChatsView,
  ) => Promise<{ readonly hasMore: boolean } | null>;
  /** How many settled threads a project has; `null` when that cannot be read. */
  readonly countSettled: (projectId: string) => Promise<number | null>;
  readonly closeSettled: () => void;
  readonly createProject: (input: {
    readonly name: string;
    readonly tintIndex?: number;
    readonly instructions?: string;
  }) => Promise<StudioProject | null>;
  readonly updateProject: (
    projectId: string,
    patch: { readonly name?: string; readonly tintIndex?: number; readonly instructions?: string },
  ) => Promise<boolean>;
  readonly archiveProject: (projectId: string) => Promise<void>;
  /** Renames a thread; the new title is kept over any generated one. */
  readonly renameChat: (chatId: string, title: string) => Promise<boolean>;
  readonly reopenChat: (chatId: string) => Promise<void>;
  readonly deleteSettledChat: (chatId: string, options?: StudioDeleteChatOptions) => Promise<void>;
  readonly moveChatToProject: (chatId: string, projectId: string | null) => Promise<void>;
  readonly moveFileToProject: (fileId: string, projectId: string | null) => Promise<void>;
  /** Moves several library files to `projectId` (or no project); answers the ids that moved. */
  readonly moveFilesToProject: (
    fileIds: ReadonlyArray<string>,
    projectId: string | null,
  ) => Promise<ReadonlyArray<string>>;
  readonly updateStudioSettings: (
    patch: Omit<StudioUpdateSettingsRequest, "expectedScope">,
  ) => Promise<boolean>;
  /** Sets the sticky mode new threads start in, as the composer's pill does. */
  readonly setDefaultPermissionMode: (mode: StudioPermissionMode) => void;
  /** Opens the system folder picker; answers what Main found, or `null` when closed. */
  /** Asks the person for a folder, or takes the one of a repo linked to another project. */
  readonly pickCodebaseFolder: (
    linkedCodebaseId?: string,
  ) => Promise<StudioCodebaseResult<StudioPickedCodebaseFolder | null>>;
  readonly newRepositoryOptions: () => Promise<StudioCodebaseResult<StudioNewRepositoryOptions>>;
  readonly pickNewRepositoryPlace: () => Promise<
    StudioCodebaseResult<{ readonly parentPath: string } | null>
  >;
  readonly createRepository: (
    input: Omit<StudioCreateRepositoryRequest, "expectedScope">,
  ) => Promise<StudioCodebaseResult<StudioCreateRepositoryResult>>;
  readonly attachProjectCodebase: (input: {
    readonly projectId: string | null;
    readonly rootPath: string;
    readonly setupCommand: string | null;
    readonly setupApproved: boolean;
    readonly privateFiles?: StudioPrivateFilesChoice;
  }) => Promise<StudioCodebaseResult<StudioProjectCodebase>>;
  readonly updateProjectCodebase: (
    codebaseId: string,
    patch: {
      readonly setupCommand?: string | null;
      readonly setupApproved?: boolean;
      readonly privateFiles?: StudioPrivateFilesChoice;
    },
  ) => Promise<StudioCodebaseResult<StudioProjectCodebase>>;
  /** The private files new worktrees of a just-picked folder or an attached codebase could get. */
  readonly findPrivateFiles: (
    where: { readonly rootPath: string } | { readonly codebaseId: string },
  ) => Promise<StudioCodebaseResult<StudioPrivateFilesFound>>;
  readonly moveCodebaseToProject: (
    codebaseId: string,
    projectId: string | null,
  ) => Promise<StudioCodebaseResult<StudioProjectCodebase>>;
  /** Removes the folder from its project; the folder itself is never touched. */
  readonly detachProjectCodebase: (codebaseId: string) => Promise<StudioCodebaseResult<boolean>>;
  readonly inspectCodebaseRemoval: (
    codebaseId: string,
  ) => Promise<StudioCodebaseResult<StudioCodebaseRemovalInfo>>;
  /** Moves a Studio-managed (cloned or created) codebase folder to Trash and removes it. */
  readonly removeManagedCodebase: (
    codebaseId: string,
  ) => Promise<StudioCodebaseResult<StudioRemoveManagedCodebaseResult>>;
  readonly revealCodebaseFolder: (codebaseId: string) => Promise<StudioCodebaseResult<boolean>>;
  readonly openCodebaseInTerminal: (codebaseId: string) => Promise<StudioCodebaseResult<boolean>>;
  readonly pickCodebaseStorageFolder: () => Promise<
    StudioCodebaseResult<{ readonly rootPath: string } | null>
  >;
  readonly getCodebaseStorageUsage: () => Promise<StudioCodebaseResult<StudioCodebaseStorageUsage>>;
  /** Where the open thread works, or the new-thread draft when none is open. */
  readonly setExecutionTarget: (target: StudioExecutionTarget) => Promise<void>;
  /** What a thread's worktree holds, for the delete dialog; `null` when it can't be read. */
  readonly inspectChatWorktree: (chatId: string) => Promise<StudioChatWorktreeInfo | null>;
  readonly openChatInTerminal: (chatId: string) => Promise<void>;
  readonly openChatInEditor: (chatId: string) => Promise<void>;
  readonly revealChatFolder: (chatId: string) => Promise<void>;
  /** Reads what a thread changed again; one read per thread at a time. */
  readonly refreshDiffSummary: (chatId: string) => Promise<StudioChatDiffSummary | null>;
  readonly loadFileDiff: (
    chatId: string,
    filePath: string,
  ) => Promise<StudioCodebaseResult<StudioChatFileDiff>>;
  /** Opens the diff viewer beside the thread (closing a file preview or the PR panel). */
  readonly openDiffPane: (chatId: string, filePath?: string | null) => void;
  readonly selectDiffFile: (filePath: string) => void;
  readonly closeDiffPane: () => void;
  readonly openPrPanel: (chatId: string) => void;
  readonly closePrPanel: () => void;
  /** Opens the right-side Thread files drawer (closing any other right pane). */
  readonly openFilesDrawer: (chatId: string) => void;
  readonly closeFilesDrawer: () => void;
  readonly refreshPrStatus: (chatId: string) => Promise<StudioCodebaseResult<StudioChatPrStatus>>;
  readonly commitChatChanges: (
    chatId: string,
    message: string,
  ) => Promise<StudioCodebaseResult<StudioCommitResult>>;
  readonly pushChatBranch: (chatId: string) => Promise<StudioCodebaseResult<boolean>>;
  readonly createChatPr: (
    chatId: string,
    input: {
      readonly title: string;
      readonly body: string;
      readonly baseBranch?: string;
      readonly draft: boolean;
    },
  ) => Promise<StudioCodebaseResult<StudioCreatePrResult>>;
  /** Merges only with the head the person confirmed; `confirmed` is always sent `true`. */
  readonly mergeChatPr: (
    chatId: string,
    input: {
      readonly prNumber: number;
      readonly expectedHeadSha: string;
      readonly method: StudioPrMergeMethod;
    },
  ) => Promise<StudioCodebaseResult<boolean>>;
  /** Reads which of a Git-backed thread's coding turns changed files and can be undone. */
  readonly refreshTurnSnapshots: (chatId: string) => Promise<void>;
  /**
   * Puts the thread's checkout back to how it was before `runId`'s turn.
   * Answers `needsConfirmation` when files changed since, until `confirmed`.
   */
  readonly undoChatTurn: (
    chatId: string,
    runId: string,
    confirmed: boolean,
  ) => Promise<StudioCodebaseResult<StudioUndoChatTurnResult>>;
  readonly applyChangedEvent: (event: StudioChangedEvent) => void;
  readonly applyInvalidatedEvent: (event: StudioInvalidatedEvent) => void;
  readonly resetForTests: () => void;
}

export type StudioStoreSlice = StudioStoreState & { readonly actions: StudioStoreActions };

export type StudioApiProvider = () => StudioZekeApi | undefined;

export const initialScopedFields = (): Omit<
  StudioStoreState,
  | "scope"
  | "scopeGeneration"
  | "visible"
  | "enabled"
  | "capabilities"
  | "runnerPhase"
  | "providerUpdates"
> => ({
  loadingSnapshot: false,
  snapshotLoaded: false,
  snapshotError: null,
  scopeRevision: 0,
  chats: [],
  activeRuns: [],
  pendingApprovals: [],
  notice: null,
  projects: [],
  codebases: [],
  archivedChatCount: 0,
  heldMailByChat: {},
  questionsForPerson: [],
  pausedTalks: [],
  studioSettings: defaultStudioSettings,
  runWaits: {},
  selectedProjectId: null,
  sidebarPane: "threads",
  sidebarMode: "active",
  settledChats: null,
  settledLoading: false,
  newChatProjectId: null,
  newChatCodebaseId: null,
  newChatExecutionMode: "project_only",
  selectedChatId: null,
  chatPages: {},
  chatRevisions: {},
  chatLoading: {},
  chatErrors: {},
  dirtyChats: {},
  draftsByChat: {},
  pendingAttachmentsByChat: {},
  appChoicesByDraft: {},
  libraryFiles: [],
  fileVersionsById: {},
  renameAmbiguitiesByFileId: {},
  activeView: "chats",
  previewTarget: null,
  previewState: { status: "idle" },
  previewDisclosure: null,
  diffSummaries: {},
  diffSummaryErrors: {},
  prStatuses: {},
  turnSnapshots: {},
  diffPane: null,
  prPanelChatId: null,
  filesDrawerChatId: null,
  pendingTitleFocusFileId: null,
  pendingTextFocusFileId: null,
  fileSearchQuery: "",
  fileSearchFilter: "all",
  fileSearchResults: null,
  fileSearchLoading: false,
  fileSearchError: null,
  selectedProvider: "claude-code",
  selectedModel: "claude-sonnet-4-6",
  selectedReasoningEffort: "medium",
  selectedModelOptions: {},
  selectedPermissionMode: "supervised",
  defaultPermissionMode: "supervised",
  fullAccessAcknowledged: false,
  keepsAskingAboutApps: false,
  onboardingCompleted: false,
  favorites: [],
  stickyEfforts: {},
  stickyModelOptions: {},
  lastModels: {},
  userPickedModel: false,
  selectionFromChatTarget: false,
  selectionEpoch: 0,
  busyAction: false,
  sending: false,
  loadingHandoffPreview: false,
  pendingHandoff: null,
  actionError: null,
  providerSetup: {},
});

/**
 * The mode a new chat or draft starts in: the sticky default, narrowed to what
 * the selected harness can enforce.
 */
export const newChatPermissionMode = (
  state: Pick<StudioStoreState, "defaultPermissionMode" | "selectedProvider" | "capabilities">,
  provider: StudioProvider = state.selectedProvider,
): StudioPermissionMode =>
  clampPermissionModeForProvider(state.defaultPermissionMode, provider, state.capabilities);

/**
 * Returns `patch` with `selectedPermissionMode` corrected for the state it
 * produces: a new-chat draft whose harness changed starts again from the sticky
 * default, and otherwise the mode is only narrowed to what the selected harness
 * supports. Used wherever the provider or capabilities can change underneath
 * the selection.
 */
export const withSupportedPermissionMode = <P extends Partial<StudioStoreState>>(
  prev: StudioStoreState,
  patch: P,
): P | (P & { readonly selectedPermissionMode: StudioPermissionMode }) => {
  const merged = { ...prev, ...patch };
  const mode =
    merged.selectedChatId === null && merged.selectedProvider !== prev.selectedProvider
      ? merged.selectedPermissionMode === "full_access"
        ? clampPermissionModeForProvider(
            "full_access",
            merged.selectedProvider,
            merged.capabilities,
          )
        : newChatPermissionMode(merged)
      : clampPermissionModeForProvider(
          merged.selectedPermissionMode,
          merged.selectedProvider,
          merged.capabilities,
        );
  return mode === merged.selectedPermissionMode
    ? patch
    : { ...patch, selectedPermissionMode: mode };
};

export const initialStudioStoreState = (): StudioStoreState => ({
  scope: null,
  scopeGeneration: 0,
  visible: false,
  enabled: false,
  capabilities: [],
  runnerPhase: "idle",
  providerUpdates: {},
  ...initialScopedFields(),
});
