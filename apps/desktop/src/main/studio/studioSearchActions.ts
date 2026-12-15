import type { StudioScope } from "@zeke/shared";
import { type StudioArtifactKind, studioArtifactKindForPath } from "@zeke/shared/studioFileUrls";
import { Effect } from "effect";
import type {
  StudioAnswer,
  StudioPrivateFileEntry,
  StudioPrivateFileFilter,
  StudioSearchFilesRequest,
} from "../../studioIpc.ts";
import type { ScopeArtifactWithChat } from "./store/studioApprovalsAndArtifacts.ts";
import type { StudioStoreService } from "./store/StudioStore.ts";
import type { StudioStoreError } from "./store/studioStoreErrors.ts";
import { storeErrorAnswer } from "./studioProjection.ts";

/**
 * Scoped Private Files listing and local FTS5 search for Agentic Studio.
 * Queries strictly inside the validated `(accountId, workspaceId)` SQLite
 * database so search hits can never cross account or workspace boundaries.
 */

const defaultSearchLimit = 200;
const maxSearchLimit = 500;

const filterByArtifactKind: Readonly<
  Record<StudioArtifactKind, Exclude<StudioPrivateFileFilter, "all">>
> = {
  pdf: "pdf",
  spreadsheet: "spreadsheet",
  csv: "spreadsheet",
  presentation: "presentation",
  markdown: "markdown",
  image: "image",
  code: "other",
  text: "other",
  other: "other",
};

export const privateFileFilterForKind = (
  kind: StudioArtifactKind,
): Exclude<StudioPrivateFileFilter, "all"> => filterByArtifactKind[kind];

export const matchesPrivateFileFilter = (
  kind: StudioArtifactKind,
  filter: StudioPrivateFileFilter,
): boolean => filter === "all" || privateFileFilterForKind(kind) === filter;

const toPrivateFileEntry = (
  item: ScopeArtifactWithChat,
  kind: StudioArtifactKind,
  snippet: string | null,
): StudioPrivateFileEntry => {
  const latestVersion = item.versions[0] ?? null;
  return {
    artifact: item.artifact,
    versions: item.versions,
    latestVersion,
    chatId: item.artifact.chatId,
    chatTitle: item.chatTitle,
    chatStatus: item.chatStatus,
    producingRunId: latestVersion?.runId ?? null,
    kind,
    snippet,
  };
};

export const searchStudioFilesInScope = (
  store: StudioStoreService,
  scope: StudioScope,
  request: Pick<StudioSearchFilesRequest, "query" | "filter" | "limit">,
  onStoreError?: (error: StudioStoreError) => void,
): Effect.Effect<StudioAnswer<ReadonlyArray<StudioPrivateFileEntry>>> =>
  Effect.gen(function* () {
    const trimmedQuery = request.query.trim();
    const safeLimit =
      request.limit !== undefined && Number.isFinite(request.limit)
        ? Math.max(1, Math.min(Math.trunc(request.limit), maxSearchLimit))
        : defaultSearchLimit;

    if (trimmedQuery.length === 0) {
      const allScoped = yield* store.listScopeArtifactsWithChats(scope, safeLimit, request.filter);
      const entries: Array<StudioPrivateFileEntry> = [];
      for (const item of allScoped) {
        const kind = studioArtifactKindForPath(item.artifact.relativePath);
        if (!matchesPrivateFileFilter(kind, request.filter)) {
          continue;
        }
        entries.push(toPrivateFileEntry(item, kind, null));
        if (entries.length >= safeLimit) {
          break;
        }
      }
      return { ok: true as const, data: entries };
    }

    const hits = yield* store.searchArtifacts(scope, trimmedQuery, safeLimit, request.filter);
    if (hits.length === 0) {
      return { ok: true as const, data: [] };
    }
    const hydratedRows = yield* store.listScopeArtifactsByIds(
      scope,
      hits.map((hit) => hit.artifactId),
    );
    const byArtifactId = new Map(hydratedRows.map((item) => [item.artifact.artifactId, item]));
    const entries: Array<StudioPrivateFileEntry> = [];

    for (const hit of hits) {
      const hydrated = byArtifactId.get(hit.artifactId);
      if (hydrated === undefined) {
        continue;
      }
      const kind = studioArtifactKindForPath(hydrated.artifact.relativePath);
      if (!matchesPrivateFileFilter(kind, request.filter)) {
        continue;
      }
      entries.push(toPrivateFileEntry(hydrated, kind, hit.snippet.length > 0 ? hit.snippet : null));
      if (entries.length >= safeLimit) {
        break;
      }
    }

    return { ok: true as const, data: entries };
  }).pipe(
    Effect.catch((error: StudioStoreError) => {
      onStoreError?.(error);
      return Effect.succeed<StudioAnswer<ReadonlyArray<StudioPrivateFileEntry>>>(
        storeErrorAnswer(error),
      );
    }),
  );
