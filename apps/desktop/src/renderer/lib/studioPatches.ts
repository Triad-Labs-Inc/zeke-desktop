import type {
  RunnerProviderCapability,
  StudioActivityItem,
  StudioApproval,
  StudioAttachmentRef,
  StudioLibraryFile,
  StudioLibraryFileVersion,
  StudioMessage,
  StudioPermissionMode,
  StudioProject,
  StudioProjectCodebase,
  StudioRun,
  StudioSettings,
  StudioThreadMessage,
} from "@zeke/shared";
import type { StudioThreadQuestion } from "@zeke/shared/studioQuestions";
import type { StudioPausedTalk } from "@zeke/shared/studioThreadTalks";
import type { StudioChatDiffSummary } from "@zeke/shared/studioDiff";
import type { StudioChatPrStatus } from "@zeke/shared/studioPrLoop";
import type { StudioPendingHandoff, StudioRenameAmbiguityNotice } from "./studioStoreTypes.ts";
import { isTerminalRunStatus, upsertStudioActivity } from "@zeke/shared/studioState";
import type {
  RunnerSupervisorPhase,
  StudioChatPage,
  StudioChatSummary,
  StudioPatch,
  StudioRunWaits,
  StudioTurnSnapshotSummary,
} from "../../studioIpc.ts";

/**
 * Pure immutable patch reducers for Studio's scoped Zustand store.
 * Kept separate from `studioStore.ts` so every delta rule is easy to test and
 * keeps referential identity intact for untouched slices (narrow selectors).
 */

export interface ScopePatchTarget {
  readonly chats: ReadonlyArray<StudioChatSummary>;
  readonly activeRuns: ReadonlyArray<StudioRun>;
  readonly pendingApprovals: ReadonlyArray<StudioApproval>;
  readonly capabilities: ReadonlyArray<RunnerProviderCapability>;
  readonly runnerPhase: RunnerSupervisorPhase;
  readonly notice: string | null;
  readonly libraryFiles?: ReadonlyArray<StudioLibraryFile>;
  readonly fileVersionsById?: Readonly<Record<string, ReadonlyArray<StudioLibraryFileVersion>>>;
  readonly renameAmbiguitiesByFileId?: Readonly<Record<string, StudioRenameAmbiguityNotice>>;
  readonly projects?: ReadonlyArray<StudioProject>;
  readonly codebases?: ReadonlyArray<StudioProjectCodebase>;
  readonly archivedChatCount?: number;
  readonly heldMailByChat?: Readonly<Record<string, number>>;
  readonly questionsForPerson?: ReadonlyArray<StudioThreadMessage>;
  readonly pausedTalks?: ReadonlyArray<StudioPausedTalk>;
  readonly studioSettings?: StudioSettings;
  readonly runWaits?: StudioRunWaits;
}

/** Active projects in the order the sidebar lists them: by name, then age. */
export const sortStudioProjects = (
  projects: ReadonlyArray<StudioProject>,
): ReadonlyArray<StudioProject> =>
  projects.toSorted(
    (a, b) =>
      a.name.localeCompare(b.name, undefined, { sensitivity: "base" }) ||
      a.createdAt.localeCompare(b.createdAt) ||
      a.projectId.localeCompare(b.projectId),
  );

/** Adds or replaces `project`; an archived one leaves the list. */
export const upsertStudioProject = (
  projects: ReadonlyArray<StudioProject>,
  project: StudioProject,
): ReadonlyArray<StudioProject> => {
  const others = projects.filter((entry) => entry.projectId !== project.projectId);
  return project.archivedAt !== null ? others : sortStudioProjects([...others, project]);
};

/** Codebases in the order a project lists them: oldest first. */
export const sortStudioCodebases = (
  codebases: ReadonlyArray<StudioProjectCodebase>,
): ReadonlyArray<StudioProjectCodebase> =>
  codebases.toSorted(
    (a, b) => a.createdAt.localeCompare(b.createdAt) || a.codebaseId.localeCompare(b.codebaseId),
  );

/** Adds or replaces `codebase`. */
export const upsertStudioCodebase = (
  codebases: ReadonlyArray<StudioProjectCodebase>,
  codebase: StudioProjectCodebase,
): ReadonlyArray<StudioProjectCodebase> =>
  sortStudioCodebases([
    ...codebases.filter((entry) => entry.codebaseId !== codebase.codebaseId),
    codebase,
  ]);

/**
 * Prunes cached `fileVersionsById` and `renameAmbiguitiesByFileId` entries
 * against a fresh list of active library files, preserving referential identity
 * when no cached entries changed.
 */
export const pruneFileCachesForLibraryFiles = (
  libraryFiles: ReadonlyArray<StudioLibraryFile>,
  fileVersionsById: Readonly<Record<string, ReadonlyArray<StudioLibraryFileVersion>>>,
  renameAmbiguitiesByFileId: Readonly<Record<string, StudioRenameAmbiguityNotice>>,
): {
  readonly fileVersionsById: Readonly<Record<string, ReadonlyArray<StudioLibraryFileVersion>>>;
  readonly renameAmbiguitiesByFileId: Readonly<Record<string, StudioRenameAmbiguityNotice>>;
} => {
  const activeById = new Map<string, StudioLibraryFile>();
  for (const file of libraryFiles) {
    if (file.deletedAt === null) {
      activeById.set(file.fileId, file);
    }
  }

  let nextVersions = fileVersionsById;
  for (const [fileId, cached] of Object.entries(fileVersionsById)) {
    const active = activeById.get(fileId);
    if (active === undefined || cached[0]?.versionId !== active.latestVersionId) {
      if (nextVersions === fileVersionsById) {
        nextVersions = { ...fileVersionsById };
      }
      delete (nextVersions as Record<string, ReadonlyArray<StudioLibraryFileVersion>>)[fileId];
    }
  }

  let nextAmbiguities = renameAmbiguitiesByFileId;
  for (const fileId of Object.keys(renameAmbiguitiesByFileId)) {
    if (!activeById.has(fileId)) {
      if (nextAmbiguities === renameAmbiguitiesByFileId) {
        nextAmbiguities = { ...renameAmbiguitiesByFileId };
      }
      delete (nextAmbiguities as Record<string, StudioRenameAmbiguityNotice>)[fileId];
    }
  }

  return {
    fileVersionsById: nextVersions,
    renameAmbiguitiesByFileId: nextAmbiguities,
  };
};

const upsertLibraryFile = (
  files: ReadonlyArray<StudioLibraryFile>,
  incoming: StudioLibraryFile,
): ReadonlyArray<StudioLibraryFile> => {
  const without = files.filter((item) => item.fileId !== incoming.fileId);
  if (incoming.deletedAt !== null) {
    return without;
  }
  const next = [incoming, ...without];
  next.sort((a, b) => {
    const cmp = b.updatedAt.localeCompare(a.updatedAt);
    return cmp !== 0 ? cmp : a.fileId.localeCompare(b.fileId);
  });
  return next;
};

/**
 * The files each run's turn shows, after a file changed: a run that made a
 * version shows it first; a file every run already shows takes its new name
 * or size there too; a deleted file leaves every turn.
 */
export const upsertRunFile = (
  filesByRun: Readonly<Record<string, ReadonlyArray<StudioLibraryFile>>> | undefined,
  file: StudioLibraryFile,
  runId: string | null,
): Readonly<Record<string, ReadonlyArray<StudioLibraryFile>>> | undefined => {
  let next: Record<string, ReadonlyArray<StudioLibraryFile>> | undefined;
  for (const [id, files] of Object.entries(filesByRun ?? {})) {
    const madeByThisRun = id === runId && file.deletedAt === null;
    if (madeByThisRun || !files.some((entry) => entry.fileId === file.fileId)) {
      continue;
    }
    next ??= { ...filesByRun };
    next[id] =
      file.deletedAt !== null
        ? files.filter((entry) => entry.fileId !== file.fileId)
        : files.map((entry) => (entry.fileId === file.fileId ? file : entry));
  }
  if (runId !== null && file.deletedAt === null) {
    next ??= { ...filesByRun };
    const existing = next[runId] ?? [];
    next[runId] = [file, ...existing.filter((entry) => entry.fileId !== file.fileId)];
  }
  return next ?? filesByRun;
};

/** Chats in the order the store lists them: the one that changed last first. */
const sortChatSummaries = (
  chats: ReadonlyArray<StudioChatSummary>,
): ReadonlyArray<StudioChatSummary> =>
  chats.toSorted(({ chat: a }, { chat: b }) =>
    a.updatedAt === b.updatedAt
      ? a.chatId < b.chatId
        ? -1
        : 1
      : a.updatedAt > b.updatedAt
        ? -1
        : 1,
  );

const upsertActiveRun = (
  activeRuns: ReadonlyArray<StudioRun>,
  run: StudioRun,
): ReadonlyArray<StudioRun> => {
  const idx = activeRuns.findIndex((item) => item.runId === run.runId);
  if (isTerminalRunStatus(run.status)) {
    if (idx === -1) {
      return activeRuns;
    }
    return [...activeRuns.slice(0, idx), ...activeRuns.slice(idx + 1)];
  }
  if (idx === -1) {
    return [...activeRuns, run];
  }
  const next = activeRuns.slice();
  next[idx] = run;
  return next;
};

const upsertPendingApproval = (
  pendingApprovals: ReadonlyArray<StudioApproval>,
  approval: StudioApproval,
): ReadonlyArray<StudioApproval> => {
  const isNonTerminal = approval.status === "pending" || approval.status === "decided";
  const idx = pendingApprovals.findIndex((item) => item.approvalId === approval.approvalId);
  if (!isNonTerminal) {
    if (idx === -1) {
      return pendingApprovals;
    }
    return [...pendingApprovals.slice(0, idx), ...pendingApprovals.slice(idx + 1)];
  }
  if (idx === -1) {
    return [...pendingApprovals, approval];
  }
  const next = pendingApprovals.slice();
  next[idx] = approval;
  return next;
};

export const applyScopePatches = (
  current: ScopePatchTarget,
  patches: ReadonlyArray<StudioPatch>,
): {
  readonly next: ScopePatchTarget;
  readonly deletedChatIds: ReadonlyArray<string>;
  readonly settledChatIds: ReadonlyArray<string>;
  readonly capabilitiesChanged: boolean;
} => {
  let activeRuns = current.activeRuns;
  let pendingApprovals = current.pendingApprovals;
  let capabilities = current.capabilities;
  let runnerPhase = current.runnerPhase;
  let notice = current.notice;
  let libraryFiles = current.libraryFiles;
  let fileVersionsById = current.fileVersionsById;
  let renameAmbiguitiesByFileId = current.renameAmbiguitiesByFileId;
  let projects = current.projects;
  let codebases = current.codebases;
  let archivedChatCount = current.archivedChatCount;
  let heldMailByChat = current.heldMailByChat;
  let questionsForPerson = current.questionsForPerson;
  let pausedTalks = current.pausedTalks;
  let studioSettings = current.studioSettings;
  let runWaits = current.runWaits;
  let capabilitiesChanged = false;
  const deletedChatIds: Array<string> = [];
  const settledChatIds: Array<string> = [];
  // One event may change thousands of chats, so they are looked up by ID and sorted once.
  let chatsById: Map<string, StudioChatSummary> | null = null;
  const editedChats = (): Map<string, StudioChatSummary> =>
    (chatsById ??= new Map(current.chats.map((summary) => [summary.chat.chatId, summary])));

  for (const patch of patches) {
    switch (patch.kind) {
      case "chat_upserted":
        editedChats().set(patch.summary.chat.chatId, patch.summary);
        break;
      case "chat_deleted":
        editedChats().delete(patch.chatId);
        activeRuns = activeRuns.filter((run) => run.chatId !== patch.chatId);
        pendingApprovals = pendingApprovals.filter((a) => a.chatId !== patch.chatId);
        if (
          patch.detachLibraryFiles !== false &&
          libraryFiles !== undefined &&
          libraryFiles.some((file) => file.sourceChatId === patch.chatId)
        ) {
          libraryFiles = libraryFiles.map((file) =>
            file.sourceChatId === patch.chatId ? { ...file, sourceChatId: null } : file,
          );
        }
        questionsForPerson = questionsForPerson?.filter((q) => q.fromChatId !== patch.chatId);
        (patch.detachLibraryFiles === false ? settledChatIds : deletedChatIds).push(patch.chatId);
        break;
      case "run_upserted":
        activeRuns = upsertActiveRun(activeRuns, patch.run);
        break;
      case "approval_upserted":
        pendingApprovals = upsertPendingApproval(pendingApprovals, patch.approval);
        break;
      case "runner_state_changed":
        runnerPhase = patch.runnerPhase;
        notice = patch.notice;
        break;
      case "capabilities_updated":
        capabilities = patch.capabilities;
        capabilitiesChanged = true;
        break;
      case "runner_error":
        notice = patch.message;
        break;
      case "library_file_upserted":
        libraryFiles = upsertLibraryFile(libraryFiles ?? [], patch.file);
        if (fileVersionsById !== undefined) {
          const cachedVersions = fileVersionsById[patch.file.fileId];
          if (
            cachedVersions !== undefined &&
            (patch.file.deletedAt !== null ||
              cachedVersions[0]?.versionId !== patch.file.latestVersionId)
          ) {
            const nextVersions = { ...fileVersionsById };
            delete nextVersions[patch.file.fileId];
            fileVersionsById = nextVersions;
          }
        }
        if (
          renameAmbiguitiesByFileId !== undefined &&
          renameAmbiguitiesByFileId[patch.file.fileId] !== undefined
        ) {
          const nextAmbiguities = { ...renameAmbiguitiesByFileId };
          delete nextAmbiguities[patch.file.fileId];
          renameAmbiguitiesByFileId = nextAmbiguities;
        }
        break;
      case "library_file_rename_ambiguous":
        renameAmbiguitiesByFileId = {
          ...renameAmbiguitiesByFileId,
          [patch.fileId]: {
            fileId: patch.fileId,
            expectedName: patch.expectedName,
            candidateNames: patch.candidateNames,
            message: patch.message,
          },
        };
        break;
      case "project_upserted":
        projects = upsertStudioProject(projects ?? [], patch.project);
        // An archived project's codebases leave the lists with it.
        if (patch.project.archivedAt !== null && codebases !== undefined) {
          const projectId = patch.project.projectId;
          if (codebases.some((codebase) => codebase.projectId === projectId)) {
            codebases = codebases.filter((codebase) => codebase.projectId !== projectId);
          }
        }
        break;
      case "project_codebase_upserted":
        codebases = upsertStudioCodebase(codebases ?? [], patch.codebase);
        break;
      case "project_codebase_deleted":
        codebases = (codebases ?? []).filter(
          (codebase) => codebase.codebaseId !== patch.codebaseId,
        );
        break;
      case "archived_count_changed":
        archivedChatCount = patch.archivedChatCount;
        break;
      case "thread_mail_held":
        heldMailByChat = { ...heldMailByChat, [patch.chatId]: patch.count };
        break;
      case "questions_for_person":
        questionsForPerson = addQuestions(questionsForPerson ?? [], patch.questions);
        break;
      case "questions_closed":
        questionsForPerson = questionsForPerson?.filter((q) => !patch.questionIds.includes(q.id));
        break;
      case "paused_talks_changed":
        pausedTalks = patch.talks;
        break;
      case "turn_snapshot_updated":
        break;
      case "settings_changed":
        studioSettings = patch.settings;
        break;
      case "run_waits_changed":
        runWaits = patch.runWaits;
        break;
      case "text_delta":
      case "message_upserted":
      case "activity_appended":
      case "handoff_receipt_recorded":
      case "thread_messages_taken":
      case "thread_messages_stopped":
      case "thread_question_changed":
      case "thread_question_removed":
      case "workspace_send_changed":
      case "passage_sent":
      case "thread_message_sent":
        break;
    }
  }

  return {
    next: {
      chats: chatsById === null ? current.chats : sortChatSummaries([...editedChats().values()]),
      activeRuns,
      pendingApprovals,
      capabilities,
      runnerPhase,
      notice,
      ...(libraryFiles !== undefined ? { libraryFiles } : {}),
      ...(fileVersionsById !== undefined ? { fileVersionsById } : {}),
      ...(renameAmbiguitiesByFileId !== undefined ? { renameAmbiguitiesByFileId } : {}),
      ...(projects !== undefined ? { projects } : {}),
      ...(codebases !== undefined ? { codebases } : {}),
      ...(archivedChatCount !== undefined ? { archivedChatCount } : {}),
      ...(heldMailByChat !== undefined ? { heldMailByChat } : {}),
      ...(questionsForPerson !== undefined ? { questionsForPerson } : {}),
      ...(pausedTalks !== undefined ? { pausedTalks } : {}),
      ...(studioSettings !== undefined ? { studioSettings } : {}),
      ...(runWaits !== undefined ? { runWaits } : {}),
    },
    deletedChatIds,
    settledChatIds,
    capabilitiesChanged,
  };
};

/** The open questions with `added`, the oldest first, as a snapshot lists them. */
const addQuestions = (
  questions: ReadonlyArray<StudioThreadMessage>,
  added: ReadonlyArray<StudioThreadMessage>,
): ReadonlyArray<StudioThreadMessage> => {
  const ids = new Set(added.map(({ id }) => id));
  return [...questions.filter(({ id }) => !ids.has(id)), ...added].toSorted((a, b) =>
    a.createdAt < b.createdAt ? -1 : a.createdAt > b.createdAt ? 1 : 0,
  );
};

const upsertThreadQuestion = (
  questions: ReadonlyArray<StudioThreadQuestion>,
  changed: StudioThreadQuestion,
): ReadonlyArray<StudioThreadQuestion> => {
  const { id } = changed.question;
  return questions.some(({ question }) => question.id === id)
    ? questions.map((each) => (each.question.id === id ? changed : each))
    : [...questions, changed];
};

/**
 * The open pages with these chats put in, such as a thread that became
 * top-level when the one above it was deleted; `pages` when it has none of them.
 */
export const withPageChats = (
  pages: Readonly<Record<string, StudioChatPage>>,
  summaries: ReadonlyArray<StudioChatSummary>,
): Readonly<Record<string, StudioChatPage>> => {
  let next: Record<string, StudioChatPage> | null = null;
  for (const { chat } of summaries) {
    const page = (next ?? pages)[chat.chatId];
    if (page === undefined) continue;
    next ??= { ...pages };
    next[chat.chatId] = { ...page, chat };
  }
  return next ?? pages;
};

/** The same with the chats that `patches` change. */
export const withPatchedPageChats = (
  pages: Readonly<Record<string, StudioChatPage>>,
  patches: ReadonlyArray<StudioPatch>,
): Readonly<Record<string, StudioChatPage>> =>
  withPageChats(
    pages,
    patches.flatMap((patch) => (patch.kind === "chat_upserted" ? [patch.summary] : [])),
  );

const upsertSentMessage = (
  messages: ReadonlyArray<StudioThreadMessage>,
  message: StudioThreadMessage,
): ReadonlyArray<StudioThreadMessage> =>
  messages.some(({ id }) => id === message.id)
    ? messages.map((each) => (each.id === message.id ? message : each))
    : [...messages, message];

const upsertMessage = (
  messages: ReadonlyArray<StudioMessage>,
  message: StudioMessage,
): ReadonlyArray<StudioMessage> => {
  const idx = messages.findIndex((item) => item.messageId === message.messageId);
  if (idx === -1) {
    return [...messages, message];
  }
  const next = messages.slice();
  next[idx] = message;
  return next;
};

const applyTextDeltaToMessages = (
  messages: ReadonlyArray<StudioMessage>,
  patch: Extract<StudioPatch, { readonly kind: "text_delta" }>,
): ReadonlyArray<StudioMessage> => {
  const idx = messages.findIndex((item) => item.messageId === patch.messageId);
  if (idx === -1) {
    const created: StudioMessage = {
      messageId: patch.messageId,
      chatId: patch.chatId,
      runId: patch.runId,
      role: "assistant",
      content: patch.delta,
      attachments: [],
      finalized: false,
      createdAt: patch.createdAt,
      updatedAt: patch.createdAt,
    };
    return [...messages, created];
  }
  const existing = messages[idx]!;
  if (existing.finalized) {
    return messages;
  }
  const next = messages.slice();
  next[idx] = {
    ...existing,
    content: `${existing.content}${patch.delta}`,
    updatedAt: patch.createdAt,
  };
  return next;
};

const upsertRun = (runs: ReadonlyArray<StudioRun>, run: StudioRun): ReadonlyArray<StudioRun> => {
  const idx = runs.findIndex((item) => item.runId === run.runId);
  if (idx === -1) {
    return [...runs, run];
  }
  const next = runs.slice();
  next[idx] = run;
  return next;
};

const upsertApproval = (
  approvals: ReadonlyArray<StudioApproval>,
  approval: StudioApproval,
): ReadonlyArray<StudioApproval> => {
  const idx = approvals.findIndex((item) => item.approvalId === approval.approvalId);
  if (idx === -1) {
    return [...approvals, approval];
  }
  const next = approvals.slice();
  next[idx] = approval;
  return next;
};

export interface RemovableChatSlice {
  readonly chats: ReadonlyArray<StudioChatSummary>;
  readonly activeRuns: ReadonlyArray<StudioRun>;
  readonly pendingApprovals: ReadonlyArray<StudioApproval>;
  readonly selectedChatId: string | null;
  readonly selectedPermissionMode: StudioPermissionMode;
  readonly selectionFromChatTarget?: boolean;
  readonly selectionEpoch?: number;
  readonly chatPages: Readonly<Record<string, StudioChatPage>>;
  readonly chatRevisions: Readonly<Record<string, number>>;
  readonly chatLoading: Readonly<Record<string, boolean>>;
  readonly chatErrors: Readonly<Record<string, string | null>>;
  readonly dirtyChats: Readonly<Record<string, boolean>>;
  readonly draftsByChat: Readonly<Record<string, string>>;
  readonly pendingAttachmentsByChat?: Readonly<Record<string, ReadonlyArray<StudioAttachmentRef>>>;
  readonly diffSummaries?: Readonly<Record<string, StudioChatDiffSummary>>;
  readonly diffSummaryErrors?: Readonly<Record<string, string>>;
  readonly prStatuses?: Readonly<Record<string, StudioChatPrStatus>>;
  readonly turnSnapshots?: Readonly<
    Record<string, Readonly<Record<string, StudioTurnSnapshotSummary>>>
  >;
  readonly diffPane?: { readonly chatId: string; readonly filePath: string | null } | null;
  readonly prPanelChatId?: string | null;
  readonly filesDrawerChatId?: string | null;
  readonly pendingHandoff: StudioPendingHandoff | null;
  readonly loadingHandoffPreview: boolean;
}

/**
 * Pure helper shared by `deleteChat`, `applyChangedEvent("chat_deleted")`,
 * and `loadSnapshot` whenever chats are deleted. Resets `selectedPermissionMode` to
 * `newChatMode` (the sticky default; `"supervised"` when omitted) if `selectedChatId`
 * transitions from non-null to `null`, so the next new chat never inherits the
 * removed chat's mode.
 */
export const removeChatsFromState = (
  prev: RemovableChatSlice,
  chatIds: ReadonlyArray<string>,
  newChatMode: StudioPermissionMode = "supervised",
): {
  readonly patch: Partial<RemovableChatSlice>;
  readonly selectionCleared: boolean;
} => {
  if (chatIds.length === 0) {
    return { patch: {}, selectionCleared: false };
  }
  const idSet = new Set(chatIds);
  const nextPages = { ...prev.chatPages };
  const nextRevs = { ...prev.chatRevisions };
  const nextLoading = { ...prev.chatLoading };
  const nextErrors = { ...prev.chatErrors };
  const nextDirty = { ...prev.dirtyChats };
  const nextDrafts = { ...prev.draftsByChat };
  const nextPendingAttachments =
    prev.pendingAttachmentsByChat !== undefined ? { ...prev.pendingAttachmentsByChat } : undefined;
  const nextDiffSummaries =
    prev.diffSummaries !== undefined ? { ...prev.diffSummaries } : undefined;
  const nextDiffSummaryErrors =
    prev.diffSummaryErrors !== undefined ? { ...prev.diffSummaryErrors } : undefined;
  const nextPrStatuses = prev.prStatuses !== undefined ? { ...prev.prStatuses } : undefined;
  const nextTurnSnapshots =
    prev.turnSnapshots !== undefined ? { ...prev.turnSnapshots } : undefined;

  for (const id of idSet) {
    delete nextPages[id];
    delete nextRevs[id];
    delete nextLoading[id];
    delete nextErrors[id];
    delete nextDirty[id];
    delete nextDrafts[id];
    if (nextPendingAttachments !== undefined) {
      delete nextPendingAttachments[id];
    }
    if (nextDiffSummaries !== undefined) {
      delete nextDiffSummaries[id];
    }
    if (nextDiffSummaryErrors !== undefined) {
      delete nextDiffSummaryErrors[id];
    }
    if (nextPrStatuses !== undefined) {
      delete nextPrStatuses[id];
    }
    if (nextTurnSnapshots !== undefined) {
      delete nextTurnSnapshots[id];
    }
  }

  const selectionCleared = prev.selectedChatId !== null && idSet.has(prev.selectedChatId);
  const handoffCleared =
    selectionCleared || (prev.pendingHandoff != null && idSet.has(prev.pendingHandoff.chatId));
  const diffPaneCleared = prev.diffPane != null && idSet.has(prev.diffPane.chatId);
  const prPanelCleared = prev.prPanelChatId != null && idSet.has(prev.prPanelChatId);
  const filesDrawerCleared = prev.filesDrawerChatId != null && idSet.has(prev.filesDrawerChatId);
  return {
    selectionCleared,
    patch: {
      chats: prev.chats.filter((entry) => !idSet.has(entry.chat.chatId)),
      activeRuns: prev.activeRuns.filter((run) => !idSet.has(run.chatId)),
      pendingApprovals: prev.pendingApprovals.filter((a) => !idSet.has(a.chatId)),
      chatPages: nextPages,
      chatRevisions: nextRevs,
      chatLoading: nextLoading,
      chatErrors: nextErrors,
      dirtyChats: nextDirty,
      draftsByChat: nextDrafts,
      ...(nextPendingAttachments !== undefined
        ? { pendingAttachmentsByChat: nextPendingAttachments }
        : {}),
      ...(nextDiffSummaries !== undefined ? { diffSummaries: nextDiffSummaries } : {}),
      ...(nextDiffSummaryErrors !== undefined ? { diffSummaryErrors: nextDiffSummaryErrors } : {}),
      ...(nextPrStatuses !== undefined ? { prStatuses: nextPrStatuses } : {}),
      ...(nextTurnSnapshots !== undefined ? { turnSnapshots: nextTurnSnapshots } : {}),
      ...(diffPaneCleared ? { diffPane: null } : {}),
      ...(prPanelCleared ? { prPanelChatId: null } : {}),
      ...(filesDrawerCleared ? { filesDrawerChatId: null } : {}),
      selectedChatId: selectionCleared ? null : prev.selectedChatId,
      ...(selectionCleared
        ? { selectedPermissionMode: newChatMode, selectionFromChatTarget: false }
        : {}),
      ...(handoffCleared ? { pendingHandoff: null, loadingHandoffPreview: false } : {}),
    },
  };
};

const upsertActivity = (
  activitiesByRun: Readonly<Record<string, ReadonlyArray<StudioActivityItem>>>,
  runId: string,
  incoming: StudioActivityItem,
  realParentIds?: Set<string>,
): Readonly<Record<string, ReadonlyArray<StudioActivityItem>>> => {
  const existingList = activitiesByRun[runId] ?? [];
  const nextList = upsertStudioActivity(existingList, incoming, realParentIds);
  if (nextList === existingList) {
    return activitiesByRun;
  }
  return {
    ...activitiesByRun,
    [runId]: nextList,
  };
};

export const applyChatPatches = (
  page: StudioChatPage,
  patches: ReadonlyArray<StudioPatch>,
  nextRevision: number,
  realParentIdsByRun?: Map<string, Set<string>>,
): StudioChatPage => {
  let chat = page.chat;
  let messages = page.messages;
  let runs = page.runs;
  let approvals = page.approvals;
  let activities = page.activities;
  let handoffReceipts = page.handoffReceipts;
  let libraryFiles = page.libraryFiles;
  let filesByRun = page.filesByRun;
  let threadMessagesByRun = page.threadMessagesByRun;
  let stoppedMessagesByRun = page.stoppedMessagesByRun;
  let questions = page.questions;
  let sentThreadMessages = page.sentThreadMessages;
  let workspaceSends = page.workspaceSends;
  let passageSends = page.passageSends;
  let spaceEdits = page.spaceEdits;

  for (const patch of patches) {
    switch (patch.kind) {
      case "text_delta":
        messages = applyTextDeltaToMessages(messages, patch);
        break;
      case "message_upserted":
        messages = upsertMessage(messages, patch.message);
        break;
      case "run_upserted":
        runs = upsertRun(runs, patch.run);
        break;
      case "approval_upserted":
        approvals = upsertApproval(approvals, patch.approval);
        break;
      case "activity_appended": {
        let parentIds: Set<string> | undefined;
        if (realParentIdsByRun !== undefined) {
          parentIds = realParentIdsByRun.get(patch.runId);
          if (parentIds === undefined) {
            parentIds = new Set<string>();
            realParentIdsByRun.set(patch.runId, parentIds);
          }
        }
        activities = upsertActivity(activities, patch.runId, patch.item, parentIds);
        break;
      }
      case "handoff_receipt_recorded":
        handoffReceipts = { ...handoffReceipts, [patch.receipt.runId]: patch.receipt };
        break;
      case "thread_messages_taken":
        threadMessagesByRun = { ...threadMessagesByRun, [patch.runId]: patch.messages };
        break;
      case "thread_messages_stopped":
        stoppedMessagesByRun = { ...stoppedMessagesByRun, [patch.runId]: patch.count };
        break;
      case "thread_question_changed":
        questions = upsertThreadQuestion(questions ?? [], patch.question);
        break;
      case "thread_question_removed":
        questions = questions?.filter(({ question }) => question.id !== patch.questionId);
        break;
      case "thread_message_sent":
        sentThreadMessages = upsertSentMessage(sentThreadMessages ?? [], patch.message);
        break;
      case "passage_sent": {
        const { send } = patch;
        passageSends = [...(passageSends ?? []).filter(({ id }) => id !== send.id), send];
        break;
      }
      case "workspace_send_changed": {
        const { send } = patch;
        const isKnown = workspaceSends?.some(({ id }) => id === send.id) === true;
        workspaceSends = isKnown
          ? workspaceSends?.map((each) => (each.id === send.id ? send : each))
          : [...(workspaceSends ?? []), send];
        break;
      }
      case "space_edit_changed": {
        const { edit } = patch;
        const isKnown = spaceEdits?.some(({ id }) => id === edit.id) === true;
        spaceEdits = isKnown
          ? spaceEdits?.map((each) => (each.id === edit.id ? edit : each))
          : [...(spaceEdits ?? []), edit];
        break;
      }
      case "library_file_upserted":
        if (patch.file.sourceChatId === page.chatId) {
          libraryFiles = upsertLibraryFile(libraryFiles ?? [], patch.file);
        }
        filesByRun = upsertRunFile(filesByRun, patch.file, patch.runId ?? null);
        break;
      case "chat_upserted":
        if (patch.summary.chat.chatId === page.chatId) {
          chat = patch.summary.chat;
        }
        break;
      case "chat_deleted":
      case "runner_state_changed":
      case "capabilities_updated":
      case "runner_error":
      case "library_file_rename_ambiguous":
      case "project_upserted":
      case "project_codebase_upserted":
      case "project_codebase_deleted":
      case "archived_count_changed":
      case "thread_mail_held":
      case "questions_for_person":
      case "questions_closed":
      case "paused_talks_changed":
      case "turn_snapshot_updated":
      case "settings_changed":
      case "run_waits_changed":
        break;
    }
  }

  return {
    ...page,
    chatRevision: nextRevision,
    chat,
    messages,
    runs,
    approvals,
    activities,
    handoffReceipts,
    ...(libraryFiles !== undefined ? { libraryFiles } : {}),
    ...(filesByRun !== undefined ? { filesByRun } : {}),
    ...(threadMessagesByRun !== undefined ? { threadMessagesByRun } : {}),
    ...(stoppedMessagesByRun !== undefined ? { stoppedMessagesByRun } : {}),
    ...(questions !== undefined ? { questions } : {}),
    ...(sentThreadMessages !== undefined ? { sentThreadMessages } : {}),
    ...(workspaceSends !== undefined ? { workspaceSends } : {}),
    ...(passageSends !== undefined ? { passageSends } : {}),
    ...(spaceEdits !== undefined ? { spaceEdits } : {}),
  };
};

/**
 * Settled chats leave the lists of what is active. A page of one stays, as settled, for
 * whoever has it open, and so does what was typed and attached there for when it is reopened.
 */
export const settleChatsInState = (
  prev: RemovableChatSlice,
  chatIds: ReadonlyArray<string>,
): Partial<RemovableChatSlice> => {
  if (chatIds.length === 0) {
    return {};
  }
  const ids = new Set(chatIds);
  const chatPages = { ...prev.chatPages };
  for (const id of ids) {
    const page = chatPages[id];
    if (page !== undefined) {
      chatPages[id] = { ...page, chat: { ...page.chat, status: "archived" } };
    }
  }
  const { selectedChatId } = prev;
  const isOpenPage =
    selectedChatId !== null && ids.has(selectedChatId) && chatPages[selectedChatId] !== undefined;
  return {
    chats: prev.chats.filter(({ chat }) => !ids.has(chat.chatId)),
    activeRuns: prev.activeRuns.filter((run) => !ids.has(run.chatId)),
    pendingApprovals: prev.pendingApprovals.filter((approval) => !ids.has(approval.chatId)),
    chatPages,
    ...(prev.prPanelChatId != null && ids.has(prev.prPanelChatId) ? { prPanelChatId: null } : {}),
    ...(prev.pendingHandoff !== null && ids.has(prev.pendingHandoff.chatId)
      ? { pendingHandoff: null }
      : {}),
    // A switch of agents that is still being looked at must not ask about it any more.
    ...(isOpenPage
      ? { loadingHandoffPreview: false, selectionEpoch: (prev.selectionEpoch ?? 0) + 1 }
      : {}),
  };
};
