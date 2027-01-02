import {
  isTerminalRunStatus,
  type RunnerProviderCapability,
  sameStudioScope,
  StudioActivityItem,
  type StudioApproval,
  type StudioChat,
  StudioHandoffReceipt,
  type StudioLibraryFile,
  type StudioProject,
  type StudioProjectCodebase,
  type StudioRun,
  type StudioRunEvent,
  type StudioScope,
  type StudioSettings,
  type StudioThreadMessage,
  upsertStudioActivity,
} from "@zeke/shared";
import { studioWorktreeBoundMessage } from "@zeke/shared/studioState";
import { tellingRunOf } from "@zeke/shared/studioThreadProgress";
import { defaultStudioSettings, deriveStudioChatTitle } from "@zeke/shared/studioTitles";
import type { StudioThreadQuestion } from "@zeke/shared/studioQuestions";
import type { StudioPausedTalk } from "@zeke/shared/studioThreadTalks";
import { Effect, Option, Schema, Semaphore } from "effect";
import {
  type RunnerSupervisorPhase,
  type StudioAnswer,
  type StudioChangedEvent,
  type StudioChatPage,
  studioChatStream,
  type StudioChatSummary,
  type StudioErrorCode,
  type StudioInvalidatedEvent,
  type StudioInvalidationReason,
  type StudioPatch,
  type StudioRunWaits,
  type StudioSnapshot,
  type StudioStream,
  type StudioThreadMail,
} from "../../studioIpc.ts";
import type { CommittedRunEventDetail } from "./runnerEventCommitter.ts";
import {
  StudioIdempotencyConflictError,
  StudioInvalidInputError,
  StudioInvalidTransitionError,
  StudioNotFoundError,
  StudioStoreCorruptError,
  type StudioStoreError,
  StudioStoreIOError,
  type StudioStoreService,
  StudioStoreVersionError,
  studioScopeHash,
} from "./store/StudioStore.ts";
import type { ChangedQuestion } from "./store/studioThreadMailOps.ts";
import { studioMeasuredRunStatuses } from "./store/studioRunOps.ts";
import { threadBriefId } from "./studioThreadStart.ts";
import { isTakenBack } from "./studioWakeRules.ts";

/**
 * Projection builders, per-`(accountId, workspaceId, stream)` monotonic
 * revision tracking, and incremental patch emitters for Agentic Studio.
 *
 * Guarantees:
 * - Every `studioChanged` and `studioInvalidated` event carries a strictly
 *   contiguous `(baseRevision, nextRevision)` pair per `(scope, stream)`.
 * - Streaming `text_delta` and `activity_appended` commits emit bounded
 *   incremental patches directly for the active visible chat with ZERO SQLite
 *   re-reads.
 * - Background/hidden chats never trigger repeated SQLite reads; they coalesce
 *   to a single `studioInvalidated` (`background_chat_changed`) so hidden chats
 *   refresh once when selected.
 */

export const studioDisabledAnswer = () => ({
  ok: false as const,
  error: "disabled" as const,
  message: "Agentic Studio is currently disabled.",
});

export const buildEmptyStudioSnapshot = (args: {
  readonly enabled: boolean;
  readonly scope: StudioScope | null;
  readonly scopeRevision: number;
  readonly capabilities: ReadonlyArray<RunnerProviderCapability>;
  readonly runnerPhase: RunnerSupervisorPhase;
  readonly notice: string | null;
}): StudioSnapshot => ({
  enabled: args.enabled,
  scope: args.scope,
  scopeRevision: args.scopeRevision,
  chats: [],
  activeRuns: [],
  pendingApprovals: [],
  capabilities: args.capabilities,
  runnerPhase: args.runnerPhase,
  notice: args.notice,
  libraryFiles: [],
  projects: [],
  codebases: [],
  archivedChatCount: 0,
  settings: defaultStudioSettings,
});

export const scopeKeyOf = (scope: StudioScope): string =>
  studioScopeHash(scope.accountId, scope.workspaceId);

/** Phase 1 title: the first message without conversational filler (`studioTitles.ts`). */
export const deriveChatTitle = deriveStudioChatTitle;

export const isRecoveryStoreError = (error: StudioStoreError): boolean =>
  error instanceof StudioStoreCorruptError || error instanceof StudioStoreVersionError;

export const formatStudioStoreError = (
  error: StudioStoreError,
): { readonly error: StudioErrorCode; readonly message: string } => {
  if (error instanceof StudioNotFoundError) {
    return {
      error: "not_found",
      message:
        error.entity === "project_codebase"
          ? "That folder is no longer linked to this project."
          : `Studio ${error.entity} was not found.`,
    };
  }
  if (error instanceof StudioIdempotencyConflictError) {
    return {
      error: "idempotency_conflict",
      message: "A different request with the same identifier was already submitted.",
    };
  }
  if (error instanceof StudioInvalidTransitionError) {
    return {
      error: "invalid_state",
      message: `Cannot change ${error.entity} from ${error.from} to ${error.to}.`,
    };
  }
  if (error instanceof StudioInvalidInputError) {
    return {
      error: "invalid_request",
      message: error.reason === "worktree_bound" ? studioWorktreeBoundMessage : error.message,
    };
  }
  if (error instanceof StudioStoreCorruptError) {
    return {
      error: "storage_recovery_required",
      message: `Studio storage needs attention before opening (${error.dbPath}).`,
    };
  }
  if (error instanceof StudioStoreVersionError) {
    return {
      error: "storage_recovery_required",
      message: `Studio storage was created by a newer version of Zeke (${error.dbPath}).`,
    };
  }
  if (error instanceof StudioStoreIOError) {
    return {
      error: "storage_error",
      message: "Studio could not save to local storage. Try again.",
    };
  }
  return { error: "internal_error", message: "Studio encountered an unexpected error." };
};

export const runStoreAnswer = <A>(
  effect: Effect.Effect<A, StudioStoreError>,
  onStoreError?: (error: StudioStoreError) => void,
): Effect.Effect<StudioAnswer<A>> =>
  effect.pipe(
    Effect.map((data): StudioAnswer<A> => ({ ok: true, data })),
    Effect.catch((error) =>
      Effect.sync(() => {
        onStoreError?.(error);
        const formatted = formatStudioStoreError(error);
        return { ok: false as const, error: formatted.error, message: formatted.message };
      }),
    ),
  );

const decodeActivityOption = Schema.decodeUnknownOption(StudioActivityItem);
const decodeHandoffReceiptOption = Schema.decodeUnknownOption(StudioHandoffReceipt);

export const extractHandoffReceiptForRun = (
  events: ReadonlyArray<StudioRunEvent>,
): StudioHandoffReceipt | null => {
  let latest: StudioHandoffReceipt | null = null;
  for (const event of events) {
    if (event.kind !== "handoff_receipt") {
      continue;
    }
    const decoded = decodeHandoffReceiptOption(event.payload);
    if (Option.isSome(decoded)) {
      latest = decoded.value;
    }
  }
  return latest;
};

export const extractActivitiesForRun = (
  events: ReadonlyArray<StudioRunEvent>,
): ReadonlyArray<StudioActivityItem> => {
  let items: ReadonlyArray<StudioActivityItem> = [];
  const parentIds = new Set<string>();

  for (const event of events) {
    if (event.kind !== "activity") {
      continue;
    }
    const decoded = decodeActivityOption(event.payload);
    if (Option.isNone(decoded)) {
      continue;
    }
    items = upsertStudioActivity(items, decoded.value, parentIds);
  }

  return items;
};

/** `insideChatId` of a chat's summary, from the threads above it, its parent first. */
const listedAbove = (chat: StudioChat, above: Iterable<StudioChat>): string | undefined => {
  for (const { chatId, status } of above) {
    if (status === "active") return chatId === chat.parentChatId ? undefined : chatId;
  }
  return undefined;
};

const measuredRunStatuses: ReadonlySet<StudioRun["status"]> = new Set(studioMeasuredRunStatuses);

const workedMsOf = (runs: ReadonlyArray<StudioRun>): number =>
  runs.reduce(
    (sum, { status, startedAt, finishedAt }) =>
      startedAt === null || finishedAt === null || !measuredRunStatuses.has(status)
        ? sum
        : sum + Math.max(0, Date.parse(finishedAt) - Date.parse(startedAt)),
    0,
  );

export const summarizeChatFromRows = (
  chat: StudioChat,
  runs: ReadonlyArray<StudioRun>,
  pendingApprovals: ReadonlyArray<StudioApproval>,
  mail?: StudioThreadMail,
  insideChatId?: string,
  startedInChatId?: string,
): StudioChatSummary => {
  const activeRun = runs.find((run) => !isTerminalRunStatus(run.status));
  const latestRun = tellingRunOf(runs);
  const workedMs = workedMsOf(runs);
  return {
    chat,
    activeRunStatus: activeRun?.status ?? null,
    pendingApprovalCount: pendingApprovals.length,
    hasInterruptedRun: latestRun?.status === "interrupted",
    lastRunStatus: latestRun?.status ?? null,
    ...(workedMs === 0 ? {} : { workedMs }),
    ...(mail === undefined ? {} : { mail }),
    ...(insideChatId === undefined ? {} : { insideChatId }),
    ...(startedInChatId === undefined ? {} : { startedInChatId }),
  };
};

export const buildSingleChatSummary = (
  store: StudioStoreService,
  scope: StudioScope,
  chatId: string,
): Effect.Effect<StudioChatSummary | null, StudioStoreError> =>
  Effect.gen(function* () {
    const chat = yield* store.getChat(scope, chatId);
    if (chat === undefined || chat.deletedAt !== null || chat.status !== "active") {
      return null;
    }
    const [runs, pendingApprovals, mail] = yield* Effect.all([
      store.listRuns(scope, chatId),
      store.listApprovals(scope, { chatId, pendingOnly: true }),
      store.getThreadMail(scope, chatId),
    ]);
    const above = chat.parentChatId === null ? [] : yield* store.listChatAncestors(scope, chatId);
    const startedInChatId =
      chat.parentChatId === null && chat.spawnedByRunId !== null
        ? (yield* store.listSeparateStarters(scope)).get(chatId)
        : undefined;
    return summarizeChatFromRows(
      chat,
      runs,
      pendingApprovals,
      mail,
      listedAbove(chat, above),
      startedInChatId,
    );
  });

type StudioScopeRows = Pick<StudioSnapshot, "chats" | "activeRuns" | "pendingApprovals"> & {
  readonly archivedChatCount: number;
};

/** Every active chat's summary, in a few reads however many there are. */
const buildAllChatSummaries = (
  store: StudioStoreService,
  scope: StudioScope,
): Effect.Effect<StudioScopeRows, StudioStoreError> =>
  Effect.gen(function* () {
    const [
      allChats,
      activeRuns,
      pendingApprovals,
      latestStatusByChat,
      mailByChat,
      workedByChat,
      starters,
    ] = yield* Effect.all([
      store.listChats(scope),
      store.listActiveRuns(scope),
      store.listApprovals(scope, { pendingOnly: true }),
      store.listLatestRunStatusByChat(scope),
      store.listThreadMail(scope),
      store.listWorkedMsByChat(scope),
      store.listSeparateStarters(scope),
    ]);
    const activeChats = allChats.filter((chat) => chat.status === "active");
    const activeRunByChat = new Map<string, StudioRun>();
    for (const run of activeRuns) {
      if (!activeRunByChat.has(run.chatId)) {
        activeRunByChat.set(run.chatId, run);
      }
    }
    const pendingByChat = new Map<string, number>();
    for (const approval of pendingApprovals) {
      pendingByChat.set(approval.chatId, (pendingByChat.get(approval.chatId) ?? 0) + 1);
    }
    const byId = new Map(allChats.map((chat) => [chat.chatId, chat]));
    const threadsAbove = function* (chat: StudioChat): Generator<StudioChat> {
      // The first one listed ends it, so only settled ones are ever passed.
      const seen = new Set<string>();
      let next = chat.parentChatId;
      while (next !== null && !seen.has(next)) {
        const above = byId.get(next);
        if (above === undefined) return;
        seen.add(next);
        yield above;
        next = above.parentChatId;
      }
    };
    const chats = activeChats.map((chat): StudioChatSummary => {
      const insideChatId = listedAbove(chat, threadsAbove(chat));
      const lastRunStatus = latestStatusByChat.get(chat.chatId) ?? null;
      const mail = mailByChat.get(chat.chatId);
      const startedInChatId = starters.get(chat.chatId);
      const workedMs = workedByChat.get(chat.chatId);
      return {
        chat,
        activeRunStatus: activeRunByChat.get(chat.chatId)?.status ?? null,
        pendingApprovalCount: pendingByChat.get(chat.chatId) ?? 0,
        hasInterruptedRun: lastRunStatus === "interrupted",
        lastRunStatus,
        ...(workedMs === undefined ? {} : { workedMs }),
        ...(mail === undefined ? {} : { mail }),
        ...(insideChatId === undefined ? {} : { insideChatId }),
        ...(startedInChatId === undefined ? {} : { startedInChatId }),
      };
    });
    return {
      chats,
      activeRuns,
      pendingApprovals,
      archivedChatCount: allChats.length - activeChats.length,
    };
  });

/** From this many on, reading every chat at once is cheaper than each by itself. */
const manyChats = 8;

/**
 * The scope patches that bring several threads' rows up to date, for a change
 * in one thread that reaches others. One that is settled or gone gets none.
 */
export const buildChatSummaryPatches = (
  store: StudioStoreService,
  scope: StudioScope,
  chatIds: Iterable<string>,
): Effect.Effect<ReadonlyArray<StudioPatch>> => {
  const wanted = new Set(chatIds);
  const summaries: Effect.Effect<
    ReadonlyArray<StudioChatSummary | null>,
    StudioStoreError
  > = wanted.size < manyChats
    ? Effect.forEach(wanted, (chatId) =>
        buildSingleChatSummary(store, scope, chatId).pipe(Effect.orElseSucceed(() => null)),
      )
    : buildAllChatSummaries(store, scope).pipe(
        Effect.map(({ chats }) => chats.filter(({ chat }) => wanted.has(chat.chatId))),
      );
  return summaries.pipe(
    Effect.map((rows) =>
      rows.flatMap((summary): ReadonlyArray<StudioPatch> =>
        summary === null ? [] : [{ kind: "chat_upserted", summary }],
      ),
    ),
    Effect.orElseSucceed((): ReadonlyArray<StudioPatch> => []),
  );
};

/** The rows of the threads inside one that was settled or reopened: some count elsewhere now. */
export const buildPatchesInside = (
  store: StudioStoreService,
  scope: StudioScope,
  chatId: string,
): Effect.Effect<ReadonlyArray<StudioPatch>> =>
  store.listChatDescendants(scope, chatId).pipe(
    Effect.orElseSucceed((): ReadonlyArray<StudioChat> => []),
    Effect.flatMap((inside) =>
      buildChatSummaryPatches(
        store,
        scope,
        inside.map((chat) => chat.chatId),
      ),
    ),
  );

export const buildStudioScopeData = (
  store: StudioStoreService,
  scope: StudioScope,
): Effect.Effect<
  {
    readonly chats: ReadonlyArray<StudioChatSummary>;
    readonly activeRuns: ReadonlyArray<StudioRun>;
    readonly pendingApprovals: ReadonlyArray<StudioApproval>;
    readonly libraryFiles: ReadonlyArray<StudioLibraryFile>;
    readonly projects: ReadonlyArray<StudioProject>;
    readonly codebases: ReadonlyArray<StudioProjectCodebase>;
    readonly archivedChatCount: number;
    readonly settings: StudioSettings;
  },
  StudioStoreError
> =>
  Effect.gen(function* () {
    const [rows, libraryFiles, projects, codebases, settings] = yield* Effect.all([
      buildAllChatSummaries(store, scope),
      store.listLibraryFiles(scope),
      store.listProjects(scope),
      store.listCodebases(scope),
      store.getSettings(scope),
    ]);
    return { ...rows, libraryFiles, projects, codebases, settings };
  });

/** Most runs a page asks for the files of: the store reads at most this many at once. */
const maxFileRunsPerPage = 64;

/**
 * The live library files each run made or changed, newest first, for the
 * cards in its turn. A page with no runs, or a store that cannot answer,
 * shows no cards rather than failing.
 */
const listFilesByRun = (
  store: StudioStoreService,
  scope: StudioScope,
  runIds: ReadonlyArray<string>,
): Effect.Effect<Readonly<Record<string, ReadonlyArray<StudioLibraryFile>>>> => {
  const recentRunIds = runIds.slice(-maxFileRunsPerPage);
  if (recentRunIds.length === 0) {
    return Effect.succeed({});
  }
  return store.listActiveLibraryFilesTouchedByRuns(scope, recentRunIds, 128).pipe(
    Effect.map((touched) => {
      const byRun: Record<string, Array<StudioLibraryFile>> = {};
      for (const { runId, file } of touched) {
        const list = (byRun[runId] ??= []);
        if (!list.some((entry) => entry.fileId === file.fileId)) {
          list.push(file);
        }
      }
      return byRun;
    }),
    Effect.orElseSucceed(() => ({})),
  );
};

export const buildStudioChatPage = (
  store: StudioStoreService,
  scope: StudioScope,
  chatId: string,
  chatRevision: number,
): Effect.Effect<StudioChatPage | null, StudioStoreError> =>
  Effect.gen(function* () {
    const chat = yield* store.getChat(scope, chatId);
    if (chat === undefined || chat.deletedAt !== null) {
      return null;
    }
    const [
      messages,
      runs,
      approvals,
      libraryFiles,
      threadMessages,
      stoppedMessagesByRun,
      questions,
      sentThreadMessages,
      brief,
      settledThreadsByRun,
      workspaceSends,
      spaceEdits,
      passageSends,
    ] = yield* Effect.all([
      store.listMessages(scope, chatId),
      store.listRuns(scope, chatId),
      store.listApprovals(scope, { chatId }),
      store.listLibraryFiles(scope, { sourceChatId: chatId }),
      store.listDeliveredThreadMessages(scope, chatId),
      store.countStoppedThreadMessages(scope, chatId),
      store.listThreadQuestions(scope, chatId),
      store.listSentThreadMessages(scope, chatId),
      store.getThreadMessage(scope, threadBriefId(chatId)),
      store.listSettledThreadsStartedIn(scope, chatId),
      store.listWorkspaceSends(scope, chatId),
      store.listSpaceEdits(scope, chatId),
      store.listPassageSends(scope, chatId),
    ]);
    const threadMessagesByRun: Record<string, Array<StudioThreadMessage>> = {};
    for (const message of threadMessages) {
      if (message.deliveredRunId !== null) {
        (threadMessagesByRun[message.deliveredRunId] ??= []).push(message);
      }
    }
    const activities: Record<string, ReadonlyArray<StudioActivityItem>> = {};
    const handoffReceipts: Record<string, StudioHandoffReceipt> = {};
    const filesByRun = yield* listFilesByRun(
      store,
      scope,
      runs.map((run) => run.runId),
    );
    for (const run of runs) {
      const events = yield* store.listRunEvents(scope, run.runId);
      activities[run.runId] = extractActivitiesForRun(events);
      const receipt = extractHandoffReceiptForRun(events);
      if (receipt !== null) {
        handoffReceipts[run.runId] = receipt;
      }
    }
    return {
      scope,
      chatId,
      chatRevision,
      chat,
      messages,
      runs,
      approvals,
      activities,
      handoffReceipts,
      libraryFiles,
      filesByRun,
      threadMessagesByRun,
      stoppedMessagesByRun,
      questions,
      sentThreadMessages,
      settledThreadsByRun,
      workspaceSends,
      spaceEdits,
      passageSends,
      ...(brief?.kind === "brief" && brief.toChatId === chatId ? { brief } : {}),
    };
  });

export interface StudioProjectionDeps {
  readonly store: StudioStoreService;
  readonly listener: {
    readonly changed: (event: StudioChangedEvent) => Effect.Effect<void>;
    readonly invalidated: (event: StudioInvalidatedEvent) => Effect.Effect<void>;
  };
  readonly getCurrentScope: () => StudioScope | null;
  readonly getVisibleChatId: () => string | null;
  readonly isScopeOpen: (scopeKey: string) => boolean;
  /** How many messages wait for the person, by thread. */
  readonly heldMail?: (scope: StudioScope) => Readonly<Record<string, number>>;
  /** Hears what each snapshot gives the window, in order with the patches it is sent. */
  readonly onSnapshot?: (
    scope: StudioScope,
    given: {
      readonly questionsForPerson: ReadonlyArray<StudioThreadMessage>;
      readonly pausedTalks: ReadonlyArray<StudioPausedTalk>;
    },
  ) => void;
  /** No question needs a version of these files any more that one did, so it may go. */
  readonly onPicturesFreed?: (
    scope: StudioScope,
    fileIds: ReadonlyArray<string>,
  ) => Effect.Effect<void>;
}

const streamKey = (scope: StudioScope, stream: StudioStream): string =>
  `${scopeKeyOf(scope)}::${stream}`;

const hiddenChatKey = (scope: StudioScope, chatId: string): string =>
  `${scopeKeyOf(scope)}::${chatId}`;

export const makeStudioProjection = (deps: StudioProjectionDeps) => {
  const emitMutex = Semaphore.makeUnsafe(1);
  // Keyed by `<scopeKey>::<stream>` -> monotonic non-negative revision number.
  const revisions = new Map<string, number>();
  // Tracks hidden chats that already received a coarse `background_chat_changed`
  // invalidation so streaming tokens in hidden chats emit at most ONCE.
  const dirtyHiddenChats = new Set<string>();
  /** Questions that changed and that no thread was told of yet, by scope and ID. */
  const untoldQuestions = new Map<string, ReadonlyMap<string, ChangedQuestion>>();
  /** The versions kept for questions when last looked at, with their files, by scope. */
  const keptVersions = new Map<string, ReadonlyMap<string, string>>();

  const currentRevision = (scope: StudioScope, stream: StudioStream): number =>
    revisions.get(streamKey(scope, stream)) ?? 0;

  const advanceRevision = (
    scope: StudioScope,
    stream: StudioStream,
  ): { readonly baseRevision: number; readonly nextRevision: number } => {
    const key = streamKey(scope, stream);
    const baseRevision = revisions.get(key) ?? 0;
    const nextRevision = baseRevision + 1;
    revisions.set(key, nextRevision);
    return { baseRevision, nextRevision };
  };

  const resetScope = (scope: StudioScope): void => {
    untoldQuestions.delete(scopeKeyOf(scope));
    keptVersions.delete(scopeKeyOf(scope));
    const prefix = `${scopeKeyOf(scope)}::`;
    for (const key of Array.from(revisions.keys())) {
      if (key.startsWith(prefix)) {
        revisions.delete(key);
      }
    }
    for (const key of Array.from(dirtyHiddenChats.values())) {
      if (key.startsWith(prefix)) {
        dirtyHiddenChats.delete(key);
      }
    }
  };

  const clearHiddenDirty = (scope: StudioScope, chatId: string): void => {
    dirtyHiddenChats.delete(hiddenChatKey(scope, chatId));
  };

  const isActiveAndOpen = (scope: StudioScope): boolean =>
    sameStudioScope(deps.getCurrentScope(), scope) && deps.isScopeOpen(scopeKeyOf(scope));

  /**
   * Sends `patches`, with the row of every thread whose mail changed since the last time, and
   * then the questions that did to the threads that asked them.
   */
  const emitScope = (
    scope: StudioScope,
    readPatches: Effect.Effect<ReadonlyArray<StudioPatch>>,
  ): Effect.Effect<void> =>
    emitMutex.withPermits(1)(
      Effect.gen(function* () {
        if (!isActiveAndOpen(scope)) {
          if (deps.isScopeOpen(scopeKeyOf(scope))) yield* sendChangedQuestions(scope);
          return;
        }
        const patches = yield* readPatches;
        const changedMail = yield* deps.store
          .takeChangedThreadMail(scope)
          .pipe(Effect.orElseSucceed((): ReadonlyArray<string> => []));
        const all = [
          ...patches,
          ...(yield* buildChatSummaryPatches(deps.store, scope, changedMail)),
        ];
        if (all.length > 0) {
          const { baseRevision, nextRevision } = advanceRevision(scope, "scope");
          yield* deps.listener.changed({
            accountId: scope.accountId,
            workspaceId: scope.workspaceId,
            stream: "scope",
            baseRevision,
            nextRevision,
            patches: all,
          });
        }
        yield* sendChangedQuestions(scope);
      }),
    );

  const emitScopePatches = (
    scope: StudioScope,
    patches: ReadonlyArray<StudioPatch>,
  ): Effect.Effect<void> =>
    patches.length === 0 ? Effect.void : emitScope(scope, Effect.succeed(patches));

  /**
   * Sends what `readPatches` finds changed since the window was last told. Read and sent as one,
   * so a snapshot falls before both or after both. It must send nothing itself.
   */
  const emitScopeChanges = (
    scope: StudioScope,
    readPatches: Effect.Effect<ReadonlyArray<StudioPatch>>,
  ): Effect.Effect<void> => emitScope(scope, readPatches);

  /**
   * Brings the rows and questions of threads whose mail changed up to date. Any other scope
   * patch does it too, so only a change that none follows needs this.
   */
  const emitChangedThreadMail = (scope: StudioScope): Effect.Effect<void> =>
    emitScope(scope, Effect.succeed([]));

  /** The caller holds `emitMutex`. */
  const sendChatPatches = (
    scope: StudioScope,
    chatId: string,
    patches: ReadonlyArray<StudioPatch>,
  ): Effect.Effect<void> =>
    Effect.gen(function* () {
      if (patches.length === 0 || !isActiveAndOpen(scope)) {
        return;
      }
      const stream = studioChatStream(chatId);
      if (deps.getVisibleChatId() === chatId) {
        dirtyHiddenChats.delete(hiddenChatKey(scope, chatId));
        const { baseRevision, nextRevision } = advanceRevision(scope, stream);
        yield* deps.listener.changed({
          accountId: scope.accountId,
          workspaceId: scope.workspaceId,
          stream,
          baseRevision,
          nextRevision,
          patches,
        });
        return;
      }
      // Hidden chat: coalesce to ONE coarse invalidation until the user opens it.
      const key = hiddenChatKey(scope, chatId);
      if (dirtyHiddenChats.has(key)) {
        return;
      }
      dirtyHiddenChats.add(key);
      const { baseRevision, nextRevision } = advanceRevision(scope, stream);
      yield* deps.listener.invalidated({
        accountId: scope.accountId,
        workspaceId: scope.workspaceId,
        stream,
        baseRevision,
        nextRevision,
        reason: "background_chat_changed",
        chatId,
      });
    });

  const emitChatPatchesOrInvalidate = (
    scope: StudioScope,
    chatId: string,
    patches: ReadonlyArray<StudioPatch>,
  ): Effect.Effect<void> =>
    patches.length === 0
      ? Effect.void
      : emitMutex.withPermits(1)(sendChatPatches(scope, chatId, patches));

  /**
   * Lets go of pictures no question needs any more. One outlives its question's closing until the
   * run that closed it has ended, which changes no question, so any that is kept is looked at again.
   */
  const freePictures = (scope: StudioScope, hasChanges: boolean) =>
    Effect.gen(function* () {
      const scopeKey = scopeKeyOf(scope);
      const before = keptVersions.get(scopeKey);
      if (!hasChanges && before?.size === 0) return;
      const now = yield* deps.store.listVersionsKeptForQuestions(scope);
      keptVersions.set(scopeKey, now);
      const freed = [...(before ?? [])].flatMap(([versionId, fileId]) =>
        now.has(versionId) ? [] : [fileId],
      );
      if (freed.length > 0) {
        yield* deps.onPicturesFreed?.(scope, [...new Set(freed)]) ?? Effect.void;
      }
    });

  /**
   * Tells the threads that asked what changed about their questions, whatever changed it, and
   * lets go of the pictures none needs now, in a workspace that is not on show too.
   * Read and sent under `emitMutex`, so an older reading never comes last.
   */
  const sendChangedQuestions = (scope: StudioScope): Effect.Effect<void> =>
    Effect.gen(function* () {
      const changed: Array<StudioThreadQuestion> = [];
      const scopeKey = scopeKeyOf(scope);
      const untold = new Map(untoldQuestions.get(scopeKey));
      for (const each of yield* deps.store.takeChangedQuestions(scope)) {
        untold.set(each.questionId, each);
      }
      // The store tells each once, so they are kept here until all of them could be read.
      untoldQuestions.set(scopeKey, untold);
      for (const { questionId, askedBy } of untold.values()) {
        const question = yield* deps.store.getThreadQuestion(scope, questionId);
        if (question !== undefined) {
          changed.push(question);
        } else if (askedBy !== null) {
          const asker = yield* deps.store.getChat(scope, askedBy);
          if (asker !== undefined && asker.deletedAt === null) {
            // It went with the thread that was asked.
            yield* sendChatPatches(scope, asker.chatId, [
              { kind: "thread_question_removed", chatId: asker.chatId, questionId },
            ]);
          }
        }
      }
      yield* freePictures(scope, untold.size > 0);
      untoldQuestions.delete(scopeKey);
      // The window adds new ones in the order they come.
      for (const question of changed.toSorted((a, b) =>
        a.question.createdAt.localeCompare(b.question.createdAt),
      )) {
        const chatId = question.question.fromChatId;
        // Its thread is gone.
        if (chatId === null) continue;
        yield* sendChatPatches(scope, chatId, [
          { kind: "thread_question_changed", chatId, question },
        ]);
      }
    }).pipe(
      // The next change sends them, and the thread's next page has them.
      Effect.catch((error) =>
        Effect.logError(`Studio could not read changed questions: ${error["_tag"]}`),
      ),
    );

  const emitScopeInvalidated = (
    scope: StudioScope | null,
    reason: StudioInvalidationReason,
    chatId: string | null = null,
  ): Effect.Effect<void> =>
    emitMutex.withPermits(1)(
      Effect.gen(function* () {
        if (scope === null) {
          yield* deps.listener.invalidated({
            accountId: null,
            workspaceId: null,
            stream: "scope",
            baseRevision: 0,
            nextRevision: 0,
            reason,
            chatId,
          });
          return;
        }
        const stream: StudioStream = chatId !== null ? studioChatStream(chatId) : "scope";
        const { baseRevision, nextRevision } = advanceRevision(scope, stream);
        yield* deps.listener.invalidated({
          accountId: scope.accountId,
          workspaceId: scope.workspaceId,
          stream,
          baseRevision,
          nextRevision,
          reason,
          chatId,
        });
      }),
    );

  const emitSummaryAndScopePatches = (
    scope: StudioScope,
    chatId: string,
    extraPatches: ReadonlyArray<StudioPatch>,
  ): Effect.Effect<void> =>
    Effect.gen(function* () {
      if (!isActiveAndOpen(scope)) {
        return;
      }
      const summary = yield* buildSingleChatSummary(deps.store, scope, chatId).pipe(
        Effect.orElseSucceed(() => null),
      );
      const patches: Array<StudioPatch> = [...extraPatches];
      if (summary !== null) {
        patches.push({ kind: "chat_upserted", summary });
      }
      yield* emitScopePatches(scope, patches);
    });

  const emitCommittedDetail = (
    scope: StudioScope,
    chatId: string,
    runId: string,
    detail: CommittedRunEventDetail | undefined,
  ): Effect.Effect<void> =>
    Effect.gen(function* () {
      if (!isActiveAndOpen(scope) || detail === undefined) {
        return;
      }
      switch (detail.kind) {
        case "text_delta":
          // Hot path: ZERO SQLite reads; visible chat receives bounded delta, hidden chat coalesces invalidation.
          yield* emitChatPatchesOrInvalidate(scope, chatId, [
            {
              kind: "text_delta",
              chatId,
              runId,
              messageId: detail.messageId,
              delta: detail.delta,
              createdAt: detail.createdAt,
            },
          ]);
          return;
        case "activity_appended":
          yield* emitChatPatchesOrInvalidate(scope, chatId, [
            {
              kind: "activity_appended",
              chatId,
              runId,
              item: detail.item,
            },
          ]);
          return;
        case "provider_session_bound":
          return;
        case "run_updated": {
          const runPatch: StudioPatch = { kind: "run_upserted", run: detail.run };
          yield* emitChatPatchesOrInvalidate(scope, chatId, [runPatch]);
          yield* emitSummaryAndScopePatches(scope, chatId, [runPatch]);
          return;
        }
        case "approval_updated": {
          const patches: Array<StudioPatch> = [
            { kind: "approval_upserted", approval: detail.approval },
          ];
          if (detail.run !== undefined) {
            patches.push({ kind: "run_upserted", run: detail.run });
          }
          yield* emitChatPatchesOrInvalidate(scope, chatId, patches);
          yield* emitSummaryAndScopePatches(scope, chatId, patches);
          return;
        }
        case "run_finished": {
          const chatPatches: Array<StudioPatch> = [{ kind: "run_upserted", run: detail.run }];
          if (detail.assistantMessage !== null) {
            chatPatches.push({ kind: "message_upserted", message: detail.assistantMessage });
          }
          if (isTakenBack(detail.run)) {
            // Its model and access went with it, so the open page goes back to those before it.
            const summary = yield* buildSingleChatSummary(deps.store, scope, chatId).pipe(
              Effect.orElseSucceed(() => null),
            );
            if (summary !== null) chatPatches.push({ kind: "chat_upserted", summary });
          }
          const scopePatches: Array<StudioPatch> = [{ kind: "run_upserted", run: detail.run }];
          for (const approval of detail.settledApprovals) {
            const patch: StudioPatch = { kind: "approval_upserted", approval };
            chatPatches.push(patch);
            scopePatches.push(patch);
          }
          if (detail.stoppedRun !== undefined) {
            const patch: StudioPatch = { kind: "run_upserted", run: detail.stoppedRun };
            chatPatches.push(patch);
            scopePatches.push(patch);
          }
          yield* emitChatPatchesOrInvalidate(scope, chatId, chatPatches);
          yield* emitSummaryAndScopePatches(scope, chatId, scopePatches);
          return;
        }
        default: {
          const exhaustive: never = detail;
          void exhaustive;
        }
      }
    });

  const buildSnapshot = (args: {
    readonly scope: StudioScope;
    readonly capabilities: ReadonlyArray<RunnerProviderCapability>;
    readonly runnerPhase: RunnerSupervisorPhase;
    readonly notice: string | null;
    /** Read with the snapshot's revision, so a later patch is never older than it. */
    readonly runWaits: () => StudioRunWaits;
  }): Effect.Effect<StudioSnapshot, StudioStoreError> =>
    emitMutex.withPermits(1)(
      Effect.gen(function* () {
        const data = yield* buildStudioScopeData(deps.store, args.scope);
        const questionsForPerson = yield* deps.store.listOpenQuestionsForPerson(args.scope);
        const pausedTalks = yield* deps.store.listPausedTalks(args.scope);
        deps.onSnapshot?.(args.scope, { questionsForPerson, pausedTalks });
        return {
          enabled: true,
          scope: args.scope,
          scopeRevision: currentRevision(args.scope, "scope"),
          chats: data.chats,
          activeRuns: data.activeRuns,
          pendingApprovals: data.pendingApprovals,
          capabilities: args.capabilities,
          runnerPhase: args.runnerPhase,
          notice: args.notice,
          libraryFiles: data.libraryFiles,
          projects: data.projects,
          codebases: data.codebases,
          archivedChatCount: data.archivedChatCount,
          settings: data.settings,
          heldMailByChat: deps.heldMail?.(args.scope) ?? {},
          questionsForPerson,
          runWaits: args.runWaits(),
          pausedTalks,
        };
      }),
    );

  const loadChatPage = (
    scope: StudioScope,
    chatId: string,
  ): Effect.Effect<StudioChatPage | null, StudioStoreError> =>
    emitMutex.withPermits(1)(
      Effect.gen(function* () {
        const rev = currentRevision(scope, studioChatStream(chatId));
        const page = yield* buildStudioChatPage(deps.store, scope, chatId, rev);
        if (page !== null) {
          clearHiddenDirty(scope, chatId);
        }
        return page;
      }),
    );

  /** Notes the pictures a scope just opened keeps for questions, to know which it needs no more. */
  const scopeOpened = (scope: StudioScope): Effect.Effect<void> =>
    emitMutex.withPermits(1)(
      freePictures(scope, true).pipe(
        // The next change reads them.
        Effect.catch((error) =>
          Effect.logError(`Studio could not read the pictures of questions: ${error["_tag"]}`),
        ),
      ),
    );

  return {
    currentRevision,
    scopeOpened,
    resetScope,
    clearHiddenDirty,
    emitScopePatches,
    emitScopeChanges,
    emitChangedThreadMail,
    emitChatPatchesOrInvalidate,
    emitScopeInvalidated,
    emitSummaryAndScopePatches,
    emitCommittedDetail,
    buildSnapshot,
    loadChatPage,
  };
};

export type StudioProjection = ReturnType<typeof makeStudioProjection>;
