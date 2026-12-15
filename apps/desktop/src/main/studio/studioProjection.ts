import {
  canonicalStudioActivityId,
  isTerminalRunStatus,
  type RunnerProviderCapability,
  type RunTarget,
  StudioActivityItem,
  type StudioApproval,
  type StudioArtifact,
  type StudioArtifactVersion,
  type StudioChat,
  type StudioProvider,
  type StudioRun,
  type StudioScope,
} from "@zeke/shared";
import { Effect, Option, Schema } from "effect";
import type {
  StudioAnswer,
  StudioArtifactActionRequest,
  StudioArtifactPreviewPayload,
  StudioArtifactWithVersions,
  StudioCancelRunRequest,
  StudioChatPage,
  StudioChatSummary,
  StudioCreateChatRequest,
  StudioDecideApprovalRequest,
  StudioPickedAttachments,
  StudioPrivateFileEntry,
  StudioProviderActionRequest,
  StudioProviderActionResult,
  StudioRecoverRunRequest,
  StudioSearchFilesRequest,
  StudioSnapshot,
  StudioStartRunRequest,
  StudioUpdateDraftRequest,
} from "../../studioIpc.ts";
import type { StudioStoreService } from "./store/StudioStore.ts";
import { studioScopeHash } from "./store/studioStoreFiles.ts";
import {
  StudioIdempotencyConflictError,
  StudioInvalidTransitionError,
  StudioNotFoundError,
  StudioStoreCorruptError,
  type StudioStoreError,
  StudioStoreIOError,
  StudioStoreVersionError,
} from "./store/studioStoreErrors.ts";
import type { StudioServedArtifact } from "./studioPreviewReader.ts";

/**
 * Pure projection builders, error formatters, and provider-setup constants
 * shared by `Studio.ts`.
 */

export interface StudioService {
  readonly getSnapshot: Effect.Effect<StudioSnapshot>;
  readonly getChatPage: (
    scope: StudioScope,
    chatId: string,
  ) => Effect.Effect<StudioAnswer<StudioChatPage>>;
  readonly createChat: (
    request: StudioCreateChatRequest,
  ) => Effect.Effect<StudioAnswer<StudioChat>>;
  readonly updateDraft: (
    request: StudioUpdateDraftRequest,
  ) => Effect.Effect<StudioAnswer<StudioChat>>;
  readonly archiveChat: (
    scope: StudioScope,
    chatId: string,
  ) => Effect.Effect<StudioAnswer<StudioChat>>;
  readonly deleteChat: (
    scope: StudioScope,
    chatId: string,
  ) => Effect.Effect<StudioAnswer<{ readonly deleted: boolean; readonly trashedFolder: boolean }>>;
  readonly setVisibleChat: (scope: StudioScope, chatId: string | null) => Effect.Effect<void>;
  readonly startRun: (
    request: StudioStartRunRequest,
  ) => Effect.Effect<StudioAnswer<{ readonly run: StudioRun; readonly replayed: boolean }>>;
  readonly cancelRun: (
    request: StudioCancelRunRequest,
  ) => Effect.Effect<StudioAnswer<{ readonly cancelled: boolean }>>;
  readonly decideApproval: (
    request: StudioDecideApprovalRequest,
  ) => Effect.Effect<StudioAnswer<StudioApproval>>;
  readonly recoverRun: (
    request: StudioRecoverRunRequest,
  ) => Effect.Effect<StudioAnswer<{ readonly run: StudioRun; readonly replayed: boolean }>>;
  readonly getCapabilities: (
    refresh?: boolean,
  ) => Effect.Effect<ReadonlyArray<RunnerProviderCapability>>;
  readonly triggerProviderAction: (
    request: StudioProviderActionRequest,
  ) => Effect.Effect<StudioAnswer<StudioProviderActionResult>>;
  readonly pickAttachments: (
    scope: StudioScope,
    chatId: string | null,
    lastTarget?: RunTarget | null,
  ) => Effect.Effect<StudioAnswer<StudioPickedAttachments>>;
  readonly restoreArtifactVersion: (
    request: StudioArtifactActionRequest,
  ) => Effect.Effect<
    StudioAnswer<{ readonly artifact: StudioArtifact; readonly version: StudioArtifactVersion }>
  >;
  readonly saveArtifactCopy: (
    request: StudioArtifactActionRequest,
  ) => Effect.Effect<StudioAnswer<{ readonly savedPath: string | null }>>;
  readonly revealArtifact: (
    request: StudioArtifactActionRequest,
  ) => Effect.Effect<StudioAnswer<{ readonly revealed: boolean }>>;
  readonly openArtifactExternal: (
    request: StudioArtifactActionRequest,
  ) => Effect.Effect<StudioAnswer<{ readonly opened: boolean }>>;
  readonly readArtifactPreview: (
    request: StudioArtifactActionRequest,
  ) => Effect.Effect<StudioAnswer<StudioArtifactPreviewPayload>>;
  readonly searchFiles: (
    request: StudioSearchFilesRequest,
  ) => Effect.Effect<StudioAnswer<ReadonlyArray<StudioPrivateFileEntry>>>;
  readonly rescanChatArtifacts: (
    scope: StudioScope,
    chatId: string,
  ) => Effect.Effect<StudioAnswer<{ readonly createdCount: number }>>;
  readonly hasAccountData: (accountId: string) => Effect.Effect<boolean>;
  readonly deleteAccountData: (
    accountId: string,
  ) => Effect.Effect<StudioAnswer<{ readonly trashedAccount: boolean }>>;
  readonly serveArtifact: (
    artifactId: string,
    versionNumber: number,
  ) => Effect.Effect<StudioServedArtifact>;
}

export const allowedProviderInstallUrls: Readonly<Record<StudioProvider, string>> = {
  "claude-code": "https://claude.ai/code",
  codex: "https://developers.openai.com/codex",
  antigravity: "https://antigravity.google/download",
};

export const fallbackInstallCommands: Readonly<Record<StudioProvider, string>> = {
  "claude-code": "curl -fsSL https://claude.ai/install.sh | bash",
  codex: "npm install -g @openai/codex",
  antigravity: "Download Antigravity (>= 1.5.1) from https://antigravity.google/download",
};

export const fallbackAuthCommands: Readonly<Record<StudioProvider, string>> = {
  "claude-code": "claude auth login",
  codex: "codex login",
  antigravity: "agy login",
};

export const scopeKeyOf = (scope: StudioScope): string =>
  studioScopeHash(scope.accountId, scope.workspaceId);

export const sameScope = (a: StudioScope | null, b: StudioScope | null): boolean =>
  a !== null && b !== null && a.accountId === b.accountId && a.workspaceId === b.workspaceId;

export const runStoreAnswer = <T>(
  effect: Effect.Effect<T, StudioStoreError>,
  onError?: (error: StudioStoreError) => void,
): Effect.Effect<StudioAnswer<T>> =>
  effect.pipe(
    Effect.map((data): StudioAnswer<T> => ({ ok: true, data })),
    Effect.catch((error) => {
      onError?.(error);
      return Effect.succeed<StudioAnswer<T>>(storeErrorAnswer(error));
    }),
  );

export const deriveChatTitle = (prompt: string): string => {
  const collapsed = prompt.replace(/\s+/g, " ").trim();
  if (collapsed.length === 0) {
    return "New conversation";
  }
  return collapsed.length <= 64 ? collapsed : `${collapsed.slice(0, 61)}...`;
};

/**
 * Formats a `StudioStoreError` into a calm, user-facing message.
 * Per `05_desktop-and-cache.md`, corrupt and newer-version database errors name
 * the intact file path so the user can recover it; other errors never leak paths.
 */
export const formatStudioStoreError = (error: StudioStoreError): string => {
  if (error instanceof StudioNotFoundError) {
    return `Studio ${error.entity} was not found.`;
  }
  if (error instanceof StudioIdempotencyConflictError) {
    return "This request conflicts with an earlier Studio command.";
  }
  if (error instanceof StudioInvalidTransitionError) {
    return `Cannot transition ${error.entity} from ${error.from} to ${error.to} (${error.reason}).`;
  }
  if (error instanceof StudioStoreCorruptError) {
    return `Studio storage at ${error.dbPath} could not be read (${error.reason}). The file was left intact for recovery.`;
  }
  if (error instanceof StudioStoreVersionError) {
    return `Studio storage at ${error.dbPath} uses a newer schema (v${error.foundVersion}, supported v${error.supportedVersion}). Update Zeke to open it.`;
  }
  if (error instanceof StudioStoreIOError) {
    return `Studio storage failed during ${error.operation}${error.code !== undefined ? ` (${error.code})` : ""}.`;
  }
  return "Studio storage operation failed.";
};

export const isRecoveryStoreError = (
  error: StudioStoreError,
): error is StudioStoreCorruptError | StudioStoreVersionError =>
  error instanceof StudioStoreCorruptError || error instanceof StudioStoreVersionError;

export const storeErrorAnswer = (error: StudioStoreError): StudioAnswer<never> => {
  if (error instanceof StudioNotFoundError) {
    return { ok: false, error: "not_found", message: formatStudioStoreError(error) };
  }
  if (
    error instanceof StudioIdempotencyConflictError ||
    error instanceof StudioInvalidTransitionError
  ) {
    return { ok: false, error: "invalid_state", message: formatStudioStoreError(error) };
  }
  return { ok: false, error: "internal_error", message: formatStudioStoreError(error) };
};

const decodeActivityOption = Schema.decodeUnknownOption(StudioActivityItem);

export const extractActivitiesForRun = (
  events: ReadonlyArray<{ readonly kind: string; readonly payload: unknown }>,
): ReadonlyArray<StudioActivityItem> => {
  const byId = new Map<string, StudioActivityItem>();
  const parentIds = new Set<string>();
  const orderedIds: Array<string> = [];
  for (const event of events) {
    if (event.kind !== "activity") {
      continue;
    }
    const decoded = decodeActivityOption(event.payload);
    if (Option.isNone(decoded)) {
      continue;
    }
    const item = decoded.value;
    const canonicalId = canonicalStudioActivityId(item.id);
    const isHeartbeatEvent = canonicalId !== item.id;
    const existing = byId.get(canonicalId);

    if (
      isHeartbeatEvent &&
      existing !== undefined &&
      (parentIds.has(canonicalId) || item.status === "running" || existing.status !== "running")
    ) {
      // Coalesce historical `<tool_use_id>-heartbeat-<n>` rows onto their parent activity
      // while still allowing a heartbeat-only activity to receive its terminal completion row.
      continue;
    }

    if (!isHeartbeatEvent) {
      parentIds.add(canonicalId);
    }

    if (existing === undefined) {
      orderedIds.push(canonicalId);
      byId.set(canonicalId, isHeartbeatEvent ? { ...item, id: canonicalId } : item);
      continue;
    }

    const { finishedAt: incomingFinishedAt, ...incomingBase } = item;
    const mergedDetail =
      item.detail !== undefined && item.detail !== null && item.detail.trim().length > 0
        ? item.detail
        : existing.detail;
    const mergedFinishedAt =
      item.status === "running" ? undefined : (incomingFinishedAt ?? existing.finishedAt);
    byId.set(canonicalId, {
      ...incomingBase,
      id: canonicalId,
      startedAt: existing.startedAt,
      ...(mergedDetail !== undefined ? { detail: mergedDetail } : {}),
      ...(mergedFinishedAt !== undefined ? { finishedAt: mergedFinishedAt } : {}),
    });
  }
  const items: Array<StudioActivityItem> = [];
  for (const id of orderedIds) {
    const item = byId.get(id);
    if (item !== undefined) {
      items.push(item);
    }
  }
  return items;
};

export const buildStudioChatSummaries = (
  store: StudioStoreService,
  scope: StudioScope,
): Effect.Effect<
  {
    readonly chats: ReadonlyArray<StudioChatSummary>;
    readonly pendingApprovalCount: number;
  },
  StudioStoreError
> =>
  Effect.gen(function* () {
    const allChats = yield* store.listChats(scope);
    const chats = allChats.filter((chat) => chat.status === "active");
    const summaries: Array<StudioChatSummary> = [];
    let totalPending = 0;

    for (const chat of chats) {
      const runs = yield* store.listRunsForChat(scope, chat.chatId);
      const approvals = yield* store.listPendingApprovalsForChat(scope, chat.chatId);
      const activeRun = runs.find((r) => !isTerminalRunStatus(r.status));
      const latestRun = runs.at(-1);
      const pendingApprovalCount = approvals.length;
      totalPending += pendingApprovalCount;
      summaries.push({
        chat,
        activeRunStatus: activeRun?.status ?? null,
        pendingApprovalCount,
        hasInterruptedRun: latestRun?.status === "interrupted",
      });
    }

    return { chats: summaries, pendingApprovalCount: totalPending };
  });

export const buildStudioChatPage = (
  store: StudioStoreService,
  scope: StudioScope,
  chatId: string,
  rev: number,
): Effect.Effect<StudioChatPage | null, StudioStoreError> =>
  Effect.gen(function* () {
    const chat = yield* store.getChat(scope, chatId);
    if (chat === undefined || chat.deletedAt !== null) {
      return null;
    }
    const messages = yield* store.listMessages(scope, chatId);
    const runs = yield* store.listRunsForChat(scope, chatId);
    const approvals: Array<StudioApproval> = [];
    const activitiesByRun: Record<string, ReadonlyArray<StudioActivityItem>> = {};
    for (const run of runs) {
      const [events, runApprovals] = yield* Effect.all([
        store.listRunEvents(scope, run.runId),
        store.listApprovalsForRun(scope, run.runId),
      ]);
      activitiesByRun[run.runId] = extractActivitiesForRun(events);
      approvals.push(...runApprovals);
    }
    const providerSessions = yield* store.listProviderSessionsForChat(scope, chatId);
    const [rawArtifacts, allVersions] = yield* Effect.all([
      store.listArtifacts(scope, chatId),
      store.listArtifactVersionsForChat(scope, chatId),
    ]);
    const versionsByArtifact = new Map<string, Array<StudioArtifactVersion>>();
    for (const version of allVersions) {
      const list = versionsByArtifact.get(version.artifactId);
      if (list !== undefined) {
        list.push(version);
      } else {
        versionsByArtifact.set(version.artifactId, [version]);
      }
    }
    const artifacts: Array<StudioArtifactWithVersions> = rawArtifacts.map((artifact) => ({
      artifact,
      versions: versionsByArtifact.get(artifact.artifactId) ?? [],
    }));
    return {
      revision: rev,
      scope,
      chat,
      messages,
      runs,
      activitiesByRun,
      approvals,
      providerSessions,
      artifacts,
    };
  });
