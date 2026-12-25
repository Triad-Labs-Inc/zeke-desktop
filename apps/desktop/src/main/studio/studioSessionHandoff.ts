import {
  capPermissionMode,
  clampPermissionModeToSupported,
  isTerminalRunStatus,
  studioProviderPermissionModes,
  type RunTarget,
  type StudioActivityItem,
  type StudioHandoffPreview,
  type StudioHandoffReceipt,
  type StudioLibraryFile,
  type StudioMessage,
  type StudioPermissionMode,
  type StudioProvider,
  type StudioProviderSession,
  type StudioRun,
  type StudioScope,
  type StudioThreadMessage,
} from "@zeke/shared";
import type { StudioThreadQuestion } from "@zeke/shared/studioQuestions";
import { Effect } from "effect";
import type { StudioAnswer, StudioHandoffPreviewRequest } from "../../studioIpc.ts";
import type { RunnerSupervisorService } from "./RunnerSupervisor.ts";
import type { StudioStoreError, StudioStoreService } from "./store/StudioStore.ts";
import {
  buildStudioHandoffPackage,
  buildStudioHandoffReceipt,
  computeStudioHandoffPreview,
  findLastEligibleRun,
  type StudioHandoffArtifactRef,
  type StudioHandoffDocumentRef,
  wrapPromptWithHandoff,
} from "./studioContextHandoff.ts";
import {
  extractActivitiesForRun,
  runStoreAnswer,
  scopeKeyOf,
  type StudioProjection,
} from "./studioProjection.ts";

/**
 * Provider session compatibility checks, mismatched-session retirement,
 * handoff preview computation, and bounded conversation-history handoff /
 * resume-fallback prompts for Studio run dispatch.
 */

export interface ProviderSessionPolicy {
  readonly expectedConfigDir?: string | null;
  readonly minCredentialGeneration: number;
  readonly minSessionUpdatedAt?: string | null;
  /**
   * The folder this run works in. A session bound in another folder (another
   * checkout, worktree, or the managed chat folder) is never resumed here.
   */
  readonly expectedWorkDir?: string;
}

export const isSessionCompatible = (
  session: StudioProviderSession,
  policy: ProviderSessionPolicy,
): boolean => {
  if (session.credentialGeneration < policy.minCredentialGeneration) {
    return false;
  }
  if (policy.expectedConfigDir !== undefined && session.configDir !== policy.expectedConfigDir) {
    return false;
  }
  if (
    policy.expectedWorkDir !== undefined &&
    session.workDir !== undefined &&
    session.workDir !== null &&
    session.workDir !== policy.expectedWorkDir
  ) {
    return false;
  }
  if (
    policy.minSessionUpdatedAt !== undefined &&
    policy.minSessionUpdatedAt !== null &&
    session.updatedAt < policy.minSessionUpdatedAt
  ) {
    return false;
  }
  return true;
};

export const selectCompatibleSessions = (
  sessions: ReadonlyArray<StudioProviderSession>,
  provider: StudioProvider,
  providerInstanceId: string,
  policy: ProviderSessionPolicy,
): {
  readonly reusable: StudioProviderSession | undefined;
  readonly mismatched: ReadonlyArray<StudioProviderSession>;
} => {
  const candidates = sessions.filter(
    (session) =>
      session.provider === provider &&
      session.providerInstanceId === providerInstanceId &&
      session.status !== "retired" &&
      session.nativeSessionRef !== null,
  );
  let reusable: StudioProviderSession | undefined;
  const mismatched: Array<StudioProviderSession> = [];
  for (const candidate of candidates) {
    if (isSessionCompatible(candidate, policy)) {
      if (reusable === undefined) {
        reusable = candidate;
      }
    } else {
      mismatched.push(candidate);
    }
  }
  return { reusable, mismatched };
};

export const loadActivitiesByRunChecked = (
  store: StudioStoreService,
  scope: StudioScope,
  runs: ReadonlyArray<StudioRun>,
): Effect.Effect<{
  readonly ok: boolean;
  readonly activitiesByRun: Readonly<Record<string, ReadonlyArray<StudioActivityItem>>>;
}> =>
  Effect.gen(function* () {
    const map: Record<string, ReadonlyArray<StudioActivityItem>> = {};
    let ok = true;
    for (const run of runs) {
      const evResult = yield* store.listRunEvents(scope, run.runId).pipe(
        Effect.map((events) => ({ ok: true as const, events })),
        Effect.orElseSucceed(() => ({ ok: false as const, events: [] as const })),
      );
      if (!evResult.ok) {
        ok = false;
        continue;
      }
      const activities = extractActivitiesForRun(evResult.events);
      if (activities.length > 0) {
        map[run.runId] = activities;
      }
    }
    return { ok, activitiesByRun: map };
  });

export const loadActivitiesByRun = (
  store: StudioStoreService,
  scope: StudioScope,
  runs: ReadonlyArray<StudioRun>,
): Effect.Effect<Readonly<Record<string, ReadonlyArray<StudioActivityItem>>>> =>
  loadActivitiesByRunChecked(store, scope, runs).pipe(Effect.map((res) => res.activitiesByRun));

const maxHandoffDocumentsList = 8;

const isNativeStudioDocumentFile = (file: StudioLibraryFile): boolean => {
  const lower = file.relativePath.toLowerCase();
  return lower.endsWith(".slides.json") || lower.endsWith(".sheets.json");
};

const loadHandoffDocumentsAndArtifacts = (
  store: Pick<
    Partial<StudioStoreService>,
    "getLibraryFile" | "listActiveLibraryFilesTouchedByRuns" | "listLibraryFiles"
  >,
  scope: StudioScope,
  chatId: string,
  runs: ReadonlyArray<StudioRun>,
  messages: ReadonlyArray<StudioMessage>,
  activitiesByRun: Readonly<Record<string, ReadonlyArray<StudioActivityItem>>>,
  currentRunId: string | null = null,
): Effect.Effect<{
  readonly artifactsByRun: Readonly<Record<string, ReadonlyArray<StudioHandoffArtifactRef>>>;
  readonly studioDocuments: ReadonlyArray<StudioHandoffDocumentRef>;
}> =>
  Effect.gen(function* () {
    if (store.listLibraryFiles === undefined) {
      return { artifactsByRun: {}, studioDocuments: [] };
    }
    const currentRunIdx =
      currentRunId !== null ? runs.findIndex((run) => run.runId === currentRunId) : -1;
    const priorRuns =
      currentRunIdx >= 0
        ? runs.slice(0, currentRunIdx)
        : currentRunId !== null
          ? runs.filter((run) => run.runId !== currentRunId)
          : runs;
    const terminalPriorRuns = priorRuns.filter((run) => isTerminalRunStatus(run.status));
    const terminalPriorRunIds = new Set(terminalPriorRuns.map((run) => run.runId));

    const cutoffIndex =
      currentRunId !== null ? messages.findIndex((msg) => msg.runId === currentRunId) : -1;
    const candidateMessages = cutoffIndex >= 0 ? messages.slice(0, cutoffIndex) : messages;

    const runsWithAssistantOutput = new Set<string>();
    for (const msg of candidateMessages) {
      if (msg.role === "assistant" && msg.runId !== null && msg.content.trim().length > 0) {
        runsWithAssistantOutput.add(msg.runId);
      }
    }

    const [chatFilesRaw, runTouchedEntries] = yield* Effect.all([
      store
        .listLibraryFiles(scope, { sourceChatId: chatId, includeDeleted: false, limit: 16 })
        .pipe(Effect.orElseSucceed(() => [] as ReadonlyArray<StudioLibraryFile>)),
      terminalPriorRunIds.size > 0 && store.listActiveLibraryFilesTouchedByRuns !== undefined
        ? store
            .listActiveLibraryFilesTouchedByRuns(scope, Array.from(terminalPriorRunIds), 64)
            .pipe(
              Effect.orElseSucceed(
                () =>
                  [] as ReadonlyArray<{
                    readonly runId: string;
                    readonly file: StudioLibraryFile;
                  }>,
              ),
            )
        : Effect.succeed(
            [] as ReadonlyArray<{ readonly runId: string; readonly file: StudioLibraryFile }>,
          ),
    ]);

    const runsWithArtifacts = new Set<string>();
    for (const entry of runTouchedEntries) {
      if (entry.file.deletedAt === null && terminalPriorRunIds.has(entry.runId)) {
        runsWithArtifacts.add(entry.runId);
      }
    }

    // Match `buildStudioHandoffPackage`'s exact run-eligibility rules so cancelled/failed
    // turns without assistant output or recorded work never leak their attachments.
    const eligibleRunIds = new Set<string>();
    for (const run of terminalPriorRuns) {
      const hasWork =
        (activitiesByRun[run.runId]?.length ?? 0) > 0 ||
        runsWithArtifacts.has(run.runId) ||
        (run.plan !== null && run.plan.steps.length > 0);
      if (run.status === "completed" || runsWithAssistantOutput.has(run.runId) || hasWork) {
        eligibleRunIds.add(run.runId);
      }
    }

    const eligibleMessages = candidateMessages.filter(
      (msg) => msg.runId === null || eligibleRunIds.has(msg.runId),
    );
    const eligibleMessageSet = new Set(eligibleMessages);
    const eligibleAttachedIds = new Set<string>();
    for (const msg of eligibleMessages) {
      for (const att of msg.attachments) {
        if (typeof att.fileId === "string" && att.fileId.length > 0) {
          eligibleAttachedIds.add(att.fileId);
        }
      }
    }
    const excludedIneligibleAttachmentIds = new Set<string>();
    for (const msg of messages) {
      if (eligibleMessageSet.has(msg)) {
        continue;
      }
      for (const att of msg.attachments) {
        if (
          typeof att.fileId === "string" &&
          att.fileId.length > 0 &&
          !eligibleAttachedIds.has(att.fileId)
        ) {
          excludedIneligibleAttachmentIds.add(att.fileId);
        }
      }
    }

    const artifactsByRun: Record<string, Array<StudioHandoffArtifactRef>> = {};
    const runTouchedFilesById = new Map<string, StudioLibraryFile>();
    const seenArtifactKeys = new Set<string>();
    for (const entry of runTouchedEntries) {
      if (entry.file.deletedAt !== null || !eligibleRunIds.has(entry.runId)) {
        continue;
      }
      const dedupeKey = `${entry.runId}:${entry.file.fileId}`;
      if (!seenArtifactKeys.has(dedupeKey)) {
        seenArtifactKeys.add(dedupeKey);
        const list = artifactsByRun[entry.runId] ?? [];
        list.push({
          label: entry.file.relativePath || entry.file.displayName,
          fileId: entry.file.fileId,
        });
        artifactsByRun[entry.runId] = list;
      }
      if (!runTouchedFilesById.has(entry.file.fileId)) {
        runTouchedFilesById.set(entry.file.fileId, entry.file);
      }
    }

    const chatOwnedIds = new Set<string>();
    const conversationFilesById = new Map<string, StudioLibraryFile>();
    for (const file of chatFilesRaw) {
      if (file.deletedAt !== null || conversationFilesById.has(file.fileId)) {
        continue;
      }
      // Unsent composer attachments and attachments from cancelled/future turns must never
      // enter `[Studio documents: ...]` unless sent in an eligible message or touched by a run.
      if (
        file.origin === "attachment" &&
        !eligibleAttachedIds.has(file.fileId) &&
        !runTouchedFilesById.has(file.fileId)
      ) {
        continue;
      }
      if (
        excludedIneligibleAttachmentIds.has(file.fileId) &&
        !runTouchedFilesById.has(file.fileId)
      ) {
        continue;
      }
      chatOwnedIds.add(file.fileId);
      conversationFilesById.set(file.fileId, file);
    }

    // Include files explicitly attached in eligible prior messages of this conversation.
    if (eligibleAttachedIds.size > 0 && store.getLibraryFile !== undefined) {
      for (const fileId of eligibleAttachedIds) {
        if (conversationFilesById.has(fileId) || runTouchedFilesById.has(fileId)) {
          continue;
        }
        const attached = yield* store
          .getLibraryFile(scope, fileId)
          .pipe(Effect.orElseSucceed(() => undefined));
        if (attached !== undefined && attached.deletedAt === null) {
          conversationFilesById.set(attached.fileId, attached);
        }
      }
    }

    const allConversationDocs: Array<StudioLibraryFile> = [];
    const seenDocIds = new Set<string>();
    for (const file of [...runTouchedFilesById.values(), ...conversationFilesById.values()]) {
      if (!seenDocIds.has(file.fileId)) {
        seenDocIds.add(file.fileId);
        allConversationDocs.push(file);
      }
    }
    if (allConversationDocs.length === 0) {
      return { artifactsByRun, studioDocuments: [] };
    }

    // Prioritize documents touched by eligible runs first (including standalone docs edited
    // in this chat even when the chat owns 12+ other files), then chat-owned/attached native docs.
    const runTouchedNativeDocs = allConversationDocs.filter(
      (file) => runTouchedFilesById.has(file.fileId) && isNativeStudioDocumentFile(file),
    );
    const otherChatNativeDocs = allConversationDocs.filter(
      (file) =>
        !runTouchedFilesById.has(file.fileId) &&
        chatOwnedIds.has(file.fileId) &&
        isNativeStudioDocumentFile(file),
    );
    const attachedNativeDocs = allConversationDocs.filter(
      (file) =>
        !runTouchedFilesById.has(file.fileId) &&
        !chatOwnedIds.has(file.fileId) &&
        isNativeStudioDocumentFile(file),
    );
    const nonNativeDocs = allConversationDocs.filter((file) => !isNativeStudioDocumentFile(file));

    const studioDocuments: ReadonlyArray<StudioHandoffDocumentRef> = [
      ...runTouchedNativeDocs,
      ...otherChatNativeDocs,
      ...attachedNativeDocs,
      ...nonNativeDocs,
    ]
      .slice(0, maxHandoffDocumentsList)
      .map((file) => ({
        fileId: file.fileId,
        displayName: file.displayName,
        relativePath: file.relativePath,
      }));

    return { artifactsByRun, studioDocuments };
  });

/**
 * Authoritative admission-time permission ceiling enforcement: never widens
 * permissions on a cross-provider handoff and fails closed to `supervised` if
 * prior chat history cannot be read reliably.
 */
export const computeAdmissionEffectiveTarget = (deps: {
  readonly store: StudioStoreService;
  readonly scope: StudioScope;
  readonly chatId: string;
  readonly clientRequestId: string;
  readonly target: RunTarget;
}): Effect.Effect<RunTarget> =>
  Effect.gen(function* () {
    const requestedPermissionMode = deps.target.options.permissionMode;
    let effectivePermissionMode = requestedPermissionMode;
    const priorRunsResult = yield* deps.store.listRuns(deps.scope, deps.chatId).pipe(
      Effect.map((runs) => ({ ok: true as const, runs })),
      Effect.orElseSucceed(() => ({ ok: false as const, runs: [] as ReadonlyArray<StudioRun> })),
    );
    if (!priorRunsResult.ok) {
      effectivePermissionMode = "supervised";
    } else if (priorRunsResult.runs.some((r) => r.target.provider !== deps.target.provider)) {
      const existingReplayRun = priorRunsResult.runs.find(
        (r) => r.clientRequestId === deps.clientRequestId,
      );
      const [priorMessagesResult, activitiesResult] = yield* Effect.all([
        deps.store.listMessages(deps.scope, deps.chatId).pipe(
          Effect.map((messages) => ({ ok: true as const, messages })),
          Effect.orElseSucceed(() => ({ ok: false as const, messages: [] as const })),
        ),
        loadActivitiesByRunChecked(deps.store, deps.scope, priorRunsResult.runs),
      ]);
      if (!priorMessagesResult.ok || !activitiesResult.ok) {
        effectivePermissionMode = "supervised";
      } else {
        const previousEligibleRun = findLastEligibleRun(
          priorRunsResult.runs,
          priorMessagesResult.messages,
          {
            excludeRunId: existingReplayRun?.runId ?? null,
            activitiesByRun: activitiesResult.activitiesByRun,
            includeQueued: true,
          },
        );
        if (
          previousEligibleRun !== null &&
          previousEligibleRun.target.provider !== deps.target.provider
        ) {
          effectivePermissionMode = capPermissionMode(
            requestedPermissionMode,
            previousEligibleRun.target.options.permissionMode,
          );
        }
      }
    }
    // A mode the target harness cannot enforce narrows here, so the stored run
    // records the mode that actually ran.
    effectivePermissionMode = clampPermissionModeToSupported(
      effectivePermissionMode,
      studioProviderPermissionModes[deps.target.provider],
    );
    return effectivePermissionMode === requestedPermissionMode
      ? deps.target
      : {
          ...deps.target,
          options: {
            ...deps.target.options,
            permissionMode: effectivePermissionMode,
          },
        };
  });

/**
 * Pure wrapper kept for direct callers/tests that pass raw messages without run
 * metadata; delegates to the canonical bounded `buildStudioHandoffPackage`.
 */
export const buildResumeFallbackPrompt = (
  messages: ReadonlyArray<StudioMessage>,
  currentRunId: string,
  currentPrompt: string,
  runs: ReadonlyArray<StudioRun> = [],
): string | null => {
  const pkg = buildStudioHandoffPackage({
    currentRunId,
    reusableProviderSessionId: null,
    runs,
    messages,
  });
  return pkg.promptBlock !== null ? wrapPromptWithHandoff(pkg.promptBlock, currentPrompt) : null;
};

/**
 * Computes a preview of what will transfer, what will be omitted, and whether
 * permissions will be preserved or narrowed when switching providers mid-chat.
 */
export const previewChatHandoff = (deps: {
  readonly store: Pick<
    StudioStoreService,
    "getChat" | "listRuns" | "listMessages" | "listProviderSessionsForChat" | "listRunEvents"
  > &
    Partial<
      Pick<
        StudioStoreService,
        | "getLibraryFile"
        | "listActiveLibraryFilesTouchedByRuns"
        | "listDeliveredThreadMessages"
        | "listLibraryFiles"
        | "listThreadQuestions"
      >
    >;
  readonly scope: StudioScope;
  readonly request: StudioHandoffPreviewRequest;
  readonly policy: ProviderSessionPolicy;
  readonly onStoreError: (scope: StudioScope, error: StudioStoreError) => void;
}): Effect.Effect<StudioAnswer<StudioHandoffPreview>> =>
  Effect.gen(function* () {
    const chatAnswer = yield* runStoreAnswer(
      deps.store.getChat(deps.scope, deps.request.chatId),
      (err) => deps.onStoreError(deps.scope, err),
    );
    if (!chatAnswer.ok) {
      return chatAnswer;
    }
    const chat = chatAnswer.data;
    if (chat === undefined || chat.deletedAt !== null || chat.status !== "active") {
      return {
        ok: false as const,
        error: "not_found" as const,
        message: "Studio conversation was not found.",
      };
    }

    const historyAnswer = yield* runStoreAnswer(
      Effect.gen(function* () {
        const [runs, messages, sessions, threadMessages, questions] = yield* Effect.all([
          deps.store.listRuns(deps.scope, deps.request.chatId),
          deps.store.listMessages(deps.scope, deps.request.chatId),
          deps.store.listProviderSessionsForChat(deps.scope, deps.request.chatId),
          deps.store.listDeliveredThreadMessages?.(deps.scope, deps.request.chatId) ??
            Effect.succeed([]),
          deps.store.listThreadQuestions?.(deps.scope, deps.request.chatId) ?? Effect.succeed([]),
        ]);
        const activitiesByRun: Record<string, ReadonlyArray<StudioActivityItem>> = {};
        const eventLists = yield* Effect.all(
          runs.map((run) => deps.store.listRunEvents(deps.scope, run.runId)),
        );
        for (let i = 0; i < runs.length; i += 1) {
          const run = runs[i];
          const events = eventLists[i];
          if (run === undefined || events === undefined) {
            continue;
          }
          const activities = extractActivitiesForRun(events);
          if (activities.length > 0) {
            activitiesByRun[run.runId] = activities;
          }
        }
        return { runs, messages, sessions, threadMessages, questions, activitiesByRun };
      }),
      (err) => deps.onStoreError(deps.scope, err),
    );
    if (!historyAnswer.ok) {
      return historyAnswer;
    }
    const { runs, messages, sessions, threadMessages, questions, activitiesByRun } =
      historyAnswer.data;
    const { reusable } = selectCompatibleSessions(
      sessions,
      deps.request.target.provider,
      deps.request.target.providerInstanceId,
      deps.policy,
    );

    const { artifactsByRun, studioDocuments } = yield* loadHandoffDocumentsAndArtifacts(
      deps.store,
      deps.scope,
      deps.request.chatId,
      runs,
      messages,
      activitiesByRun,
    );

    // Preview the MAXIMUM possible transfer (`reusableProviderSessionId: null`) so
    // a runtime resume fallback can never transfer more history than the user approved.
    const preview = computeStudioHandoffPreview({
      target: deps.request.target,
      runs,
      messages,
      activitiesByRun,
      artifactsByRun,
      studioDocuments,
      threadMessages,
      questions,
      reusableProviderSessionId: null,
    });
    const finalPreview: StudioHandoffPreview =
      reusable !== undefined && preview.required
        ? {
            ...preview,
            omittedDetails: [
              ...preview.omittedDetails,
              "If the existing session resumes cleanly, only newer turns since its last reply will be sent",
            ],
          }
        : preview;
    return { ok: true as const, data: finalPreview };
  });

export const persistAndEmitHandoffReceipt = (deps: {
  readonly store: Pick<StudioStoreService, "appendRunEvent">;
  readonly projection: Pick<StudioProjection, "emitChatPatchesOrInvalidate" | "emitScopePatches">;
  readonly knownOpenScopes: ReadonlyMap<string, StudioScope>;
  readonly scope: StudioScope;
  readonly chatId: string;
  readonly receipt: StudioHandoffReceipt;
}): Effect.Effect<boolean> =>
  Effect.gen(function* () {
    const sKey = scopeKeyOf(deps.scope);
    const retryDelaysMs = [25, 50, 100] as const;
    let saved = false;
    for (let attempt = 0; attempt <= retryDelaysMs.length; attempt += 1) {
      if (!deps.knownOpenScopes.has(sKey)) {
        return false;
      }
      const outcome = yield* deps.store
        .appendRunEvent(deps.scope, {
          runId: deps.receipt.runId,
          kind: "handoff_receipt",
          payload: deps.receipt,
        })
        .pipe(
          Effect.as("saved" as const),
          Effect.catch((error) =>
            Effect.succeed(
              error["_tag"] === "StudioStoreIOError"
                ? ("retryable" as const)
                : ("permanent" as const),
            ),
          ),
        );
      if (outcome === "saved") {
        saved = true;
        break;
      }
      if (outcome === "permanent") {
        break;
      }
      const delay = retryDelaysMs[attempt];
      if (delay !== undefined) {
        yield* Effect.sleep(delay);
      }
    }
    if (!saved) {
      yield* Effect.logError(
        `Studio failed to persist handoff receipt ${deps.receipt.receiptId} for run ${deps.receipt.runId}.`,
      );
      if (deps.knownOpenScopes.has(sKey)) {
        const errorPatch = {
          kind: "runner_error" as const,
          chatId: deps.chatId,
          runId: deps.receipt.runId,
          code: "handoff_receipt_persist_failed",
          message: "Could not save the context handoff receipt for this turn.",
        };
        yield* deps.projection.emitChatPatchesOrInvalidate(deps.scope, deps.chatId, [errorPatch]);
        yield* deps.projection.emitScopePatches(deps.scope, [errorPatch]);
      }
      return false;
    }
    if (deps.knownOpenScopes.has(sKey)) {
      yield* deps.projection.emitChatPatchesOrInvalidate(deps.scope, deps.chatId, [
        { kind: "handoff_receipt_recorded", chatId: deps.chatId, receipt: deps.receipt },
      ]);
    }
    return true;
  });

export interface PendingFallbackReceipt {
  readonly expectedProviderSessionId: string;
  readonly receipt: StudioHandoffReceipt;
  readonly resumeReceipt?: StudioHandoffReceipt | null;
}

export interface ResolvedRunSessionAndPrompts {
  readonly reusable: StudioProviderSession | undefined;
  readonly effectiveTarget: RunTarget;
  readonly targetPersistFailed: boolean;
  readonly dispatchPrompt: string;
  readonly fallbackPrompt: string | null;
  readonly immediateReceipt: StudioHandoffReceipt | null;
  readonly pendingFallbackReceipt: PendingFallbackReceipt | null;
}

/**
 * Aligns runner credential generation if needed, selects any compatible saved
 * native session (retiring mismatched ones in SQLite and Runner), and computes
 * `dispatchPrompt`, `fallbackPrompt`, and durable handoff receipts.
 */
export const resolveSessionAndPrompts = (deps: {
  readonly store: StudioStoreService;
  readonly supervisor: Pick<RunnerSupervisorService, "retireSessions">;
  readonly scope: StudioScope;
  readonly chatId: string;
  readonly runId: string;
  readonly prompt: string;
  /** Whether the prompt holds messages from other threads, beside or without the person's words. */
  readonly hasThreadMail?: boolean;
  readonly target: RunTarget;
  readonly requestedPermissionMode?: StudioPermissionMode;
  readonly resumeGeneration: number;
  readonly policy: ProviderSessionPolicy;
  /** Where this run works; sessions bound elsewhere are retired instead of resumed. */
  readonly workDir?: string;
  readonly ensureRunnerSynced?: (provider: StudioProvider) => Effect.Effect<void>;
}): Effect.Effect<ResolvedRunSessionAndPrompts> =>
  Effect.gen(function* () {
    const { provider, providerInstanceId, model } = deps.target;
    if (deps.ensureRunnerSynced !== undefined) {
      yield* deps.ensureRunnerSynced(provider);
    }

    const sessions = yield* deps.store
      .listProviderSessionsForChat(deps.scope, deps.chatId)
      .pipe(Effect.orElseSucceed(() => [] as const));

    const { reusable, mismatched } = selectCompatibleSessions(
      sessions,
      provider,
      providerInstanceId,
      deps.workDir !== undefined ? { ...deps.policy, expectedWorkDir: deps.workDir } : deps.policy,
    );

    if (mismatched.length > 0) {
      const retiredConfigDirs = new Set<string | null>();
      const supervisorRetireGens = new Map<string | null, number>();

      for (const stale of mismatched) {
        const isWrongConfigDir =
          deps.policy.expectedConfigDir !== undefined &&
          stale.configDir !== deps.policy.expectedConfigDir;

        if (isWrongConfigDir) {
          if (!retiredConfigDirs.has(stale.configDir)) {
            retiredConfigDirs.add(stale.configDir);
            yield* deps.store
              .retireProviderSessions(deps.scope, {
                provider,
                configDir: stale.configDir,
              })
              .pipe(Effect.orElseSucceed(() => 0));
          }
          const prevGen = supervisorRetireGens.get(stale.configDir) ?? 0;
          supervisorRetireGens.set(
            stale.configDir,
            Math.max(prevGen, deps.policy.minCredentialGeneration, stale.credentialGeneration + 1),
          );
        } else {
          yield* deps.store
            .upsertProviderSession(deps.scope, {
              providerSessionId: stale.providerSessionId,
              chatId: stale.chatId,
              provider: stale.provider,
              providerInstanceId: stale.providerInstanceId,
              nativeSessionRef: stale.nativeSessionRef,
              configDir: stale.configDir,
              credentialGeneration: stale.credentialGeneration,
              status: "retired",
            })
            .pipe(Effect.orElseSucceed(() => undefined));
          const prevGen = supervisorRetireGens.get(stale.configDir) ?? 0;
          supervisorRetireGens.set(
            stale.configDir,
            Math.max(prevGen, deps.policy.minCredentialGeneration),
          );
        }
      }

      for (const [configDir, credentialGeneration] of supervisorRetireGens) {
        yield* deps.supervisor.retireSessions({
          provider,
          configDir,
          credentialGeneration,
        });
      }
    }

    const runsResult = yield* deps.store.listRuns(deps.scope, deps.chatId).pipe(
      Effect.map((list) => ({ ok: true as const, list })),
      Effect.orElseSucceed(() => ({ ok: false as const, list: [] as ReadonlyArray<StudioRun> })),
    );
    const runs = runsResult.list;
    let historyReadFailed = !runsResult.ok;

    const priorRuns = runs.filter((r) => r.runId !== deps.runId);
    if (!historyReadFailed && priorRuns.length === 0) {
      return {
        reusable,
        effectiveTarget: deps.target,
        targetPersistFailed: false,
        dispatchPrompt: deps.prompt,
        fallbackPrompt: null,
        immediateReceipt: null,
        pendingFallbackReceipt: null,
      };
    }

    const [messagesResult, mailResult, activitiesResult] = yield* Effect.all([
      deps.store.listMessages(deps.scope, deps.chatId).pipe(
        Effect.map((list) => ({ ok: true as const, list })),
        Effect.orElseSucceed(() => ({
          ok: false as const,
          list: [] as ReadonlyArray<StudioMessage>,
        })),
      ),
      Effect.all([
        deps.store.listDeliveredThreadMessages(deps.scope, deps.chatId),
        deps.store.listThreadQuestions(deps.scope, deps.chatId),
      ]).pipe(
        Effect.map(([list, questions]) => ({ ok: true as const, list, questions })),
        Effect.orElseSucceed(() => ({
          ok: false as const,
          list: [] as ReadonlyArray<StudioThreadMessage>,
          questions: [] as ReadonlyArray<StudioThreadQuestion>,
        })),
      ),
      loadActivitiesByRunChecked(deps.store, deps.scope, priorRuns),
    ]);
    const handoffDocs = yield* loadHandoffDocumentsAndArtifacts(
      deps.store,
      deps.scope,
      deps.chatId,
      runs,
      messagesResult.list,
      activitiesResult.activitiesByRun,
      deps.runId,
    );
    if (!messagesResult.ok || !mailResult.ok || !activitiesResult.ok) {
      historyReadFailed = true;
    }
    const messages = messagesResult.list;
    const activitiesByRun = activitiesResult.activitiesByRun;
    const { artifactsByRun, studioDocuments } = handoffDocs;

    const previousRun = findLastEligibleRun(runs, messages, {
      excludeRunId: deps.runId,
      activitiesByRun,
    });
    const isCrossProviderSwitch =
      previousRun !== null && previousRun.target.provider !== deps.target.provider;
    const previousPermissionMode = previousRun?.target.options.permissionMode ?? null;

    // Authoritative dispatch-time permission ceiling recheck:
    // - Fail closed to `supervised` if prior history could not be read reliably.
    // - If queued work ahead of this run was cancelled/failed without output and
    //   exposed an earlier cross-provider run with narrower access, narrow and
    //   durably persist the effective target before dispatch.
    const effectivePermissionMode: StudioPermissionMode = historyReadFailed
      ? "supervised"
      : clampPermissionModeToSupported(
          isCrossProviderSwitch && previousPermissionMode !== null
            ? capPermissionMode(deps.target.options.permissionMode, previousPermissionMode)
            : deps.target.options.permissionMode,
          studioProviderPermissionModes[deps.target.provider],
        );
    const effectiveTarget: RunTarget =
      effectivePermissionMode === deps.target.options.permissionMode
        ? deps.target
        : {
            ...deps.target,
            options: {
              ...deps.target.options,
              permissionMode: effectivePermissionMode,
            },
          };

    let targetPersistFailed = false;
    if (effectiveTarget !== deps.target) {
      const persisted = yield* deps.store
        .updateRunTarget(deps.scope, deps.runId, effectiveTarget)
        .pipe(
          Effect.as(true),
          Effect.orElseSucceed(() => false),
        );
      if (!persisted) {
        targetPersistFailed = true;
      }
    }

    const requestedMode = deps.requestedPermissionMode ?? deps.target.options.permissionMode;
    const permissionNarrowed = effectivePermissionMode !== requestedMode;

    const fullPackage = buildStudioHandoffPackage({
      currentRunId: deps.runId,
      reusableProviderSessionId: null,
      runs,
      messages,
      activitiesByRun,
      artifactsByRun,
      studioDocuments,
      threadMessages: mailResult.list,
      questions: mailResult.questions,
    });
    const withHistory = (historyBlock: string): string =>
      wrapPromptWithHandoff(historyBlock, deps.prompt, deps.hasThreadMail !== true);

    if (reusable !== undefined) {
      const deltaPackage = buildStudioHandoffPackage({
        currentRunId: deps.runId,
        reusableProviderSessionId: reusable.providerSessionId,
        runs,
        messages,
        activitiesByRun,
        artifactsByRun,
        studioDocuments,
        threadMessages: mailResult.list,
        questions: mailResult.questions,
      });
      const dispatchPrompt =
        deltaPackage.promptBlock !== null ? withHistory(deltaPackage.promptBlock) : deps.prompt;
      const fallbackPrompt =
        fullPackage.promptBlock !== null ? withHistory(fullPackage.promptBlock) : null;

      const resumeReceipt =
        isCrossProviderSwitch && deltaPackage.promptBlock !== null
          ? buildStudioHandoffReceipt({
              runId: deps.runId,
              kind: "cross_provider_handoff",
              fromProvider: previousRun.target.provider,
              fromModel: previousRun.target.model,
              toProvider: provider,
              toModel: model,
              previousPermissionMode,
              effectivePermissionMode,
              permissionNarrowed,
              pkg: deltaPackage,
            })
          : null;

      // Always classify runtime fallback receipts as `resume_fallback` so audit
      // history distinguishes a failed-resume expansion from a normal delta handoff.
      // Defer `resumeReceipt` until `ProviderSessionBound` confirms native resume succeeded
      // so a fallback never leaves behind a stale `cross_provider_handoff` receipt.
      const pendingFallbackReceipt: PendingFallbackReceipt | null =
        fullPackage.promptBlock !== null
          ? {
              expectedProviderSessionId: reusable.providerSessionId,
              receipt: buildStudioHandoffReceipt({
                runId: deps.runId,
                kind: "resume_fallback",
                fromProvider: previousRun?.target.provider ?? null,
                fromModel: previousRun?.target.model ?? null,
                toProvider: provider,
                toModel: model,
                previousPermissionMode,
                effectivePermissionMode,
                permissionNarrowed,
                pkg: fullPackage,
              }),
              ...(resumeReceipt !== null ? { resumeReceipt } : {}),
            }
          : null;

      return {
        reusable,
        effectiveTarget,
        targetPersistFailed,
        dispatchPrompt,
        fallbackPrompt,
        immediateReceipt: pendingFallbackReceipt === null ? resumeReceipt : null,
        pendingFallbackReceipt,
      };
    }

    // Whenever no reusable native session exists (cross-provider switch, explicit
    // recovery, retired session after recheck/disconnect/CLI upgrade, or prior turn
    // without a bound session), pass bounded conversation history and record a receipt.
    const shouldSendBoundedHandoff =
      fullPackage.promptBlock !== null &&
      (isCrossProviderSwitch ||
        deps.resumeGeneration > 0 ||
        mismatched.length > 0 ||
        previousRun !== null);
    const dispatchPrompt =
      shouldSendBoundedHandoff && fullPackage.promptBlock !== null
        ? withHistory(fullPackage.promptBlock)
        : deps.prompt;

    const immediateReceipt =
      shouldSendBoundedHandoff && fullPackage.promptBlock !== null
        ? buildStudioHandoffReceipt({
            runId: deps.runId,
            kind: isCrossProviderSwitch ? "cross_provider_handoff" : "resume_fallback",
            fromProvider: previousRun?.target.provider ?? null,
            fromModel: previousRun?.target.model ?? null,
            toProvider: provider,
            toModel: model,
            previousPermissionMode,
            effectivePermissionMode,
            permissionNarrowed,
            pkg: fullPackage,
          })
        : null;

    return {
      reusable: undefined,
      effectiveTarget,
      targetPersistFailed,
      dispatchPrompt,
      fallbackPrompt: null,
      immediateReceipt,
      pendingFallbackReceipt: null,
    };
  });
