import type { StudioScope } from "@zeke/shared";
import { listedAppRules, studioProviders, unlistedAppRules } from "@zeke/shared";
import { Context, Effect, Layer, Predicate, Semaphore } from "effect";
import { randomBytes } from "node:crypto";
import {
  type ConnectionImportProblem,
  type ConnectionImportResult,
  type ConnectionImportReview,
  type NativeConnectionDuplicate,
  connectionImportLimits,
} from "../../../connectionImportsIpc.ts";
import type { OwnCopiesPlace } from "../../../connectionImportsIpc.ts";
import { requireTrustedRoot } from "../../studio/studioCodebases.ts";
import { StudioDirectories } from "../../studio/StudioDirectories.ts";
import { savedWorktreeFolder } from "../../studio/studioWorktrees.ts";
import type { StudioStoreError } from "../../studio/store/StudioStore.ts";
import {
  type ConnectionAccountGone,
  type ConnectionInvalid,
  type ConnectionLimitReached,
  ConnectionStore,
  type ConnectionStoreFailed,
} from "../ConnectionStore.ts";
import { shownPath } from "../local/localServerSheet.ts";
import { type StudioConnectionPorts, WorkspaceClosed } from "../studioConnectionPorts.ts";
import {
  type AgentSetupPlaces,
  type LinkedFolder,
  type LostFolder,
  readAgentSetups,
} from "./agentSetups.ts";
import {
  type FoundCandidate,
  importCandidatesOf,
  type ImportKnowledge,
} from "./importCandidates.ts";
import { nativeDuplicatesOf } from "./nativeDuplicates.ts";

/**
 * Brings over apps the person already set up in their coding agents, each one only after they
 * picked it. The agents' own files are read and never written, also after an import.
 *
 * Nothing found is kept between the review and the import: a pick's id is made from all that was
 * read, secret parts too, so the import reads again and finds the id only if nothing changed.
 */

/** What the open workspaces keep. All of it fails for one that is closed, and opens none. */
export interface ImportWorkspaces extends Pick<
  StudioConnectionPorts,
  "openProjects" | "codebasesOf" | "chatOf" | "createInProjects"
> {
  /** Whether the account is signed in and still has the workspace. */
  readonly isTheirs: (scope: StudioScope) => Effect.Effect<boolean>;
}

type LookFailed = ConnectionStoreFailed | StudioStoreError | WorkspaceClosed;

export interface ConnectionImportsService {
  /** Looks at the person's own level, and in the folders linked to `projectIds` and to Personal. */
  review(
    scope: StudioScope,
    projectIds: ReadonlyArray<string>,
  ): Effect.Effect<ConnectionImportReview, LookFailed>;
  /**
   * Adds each pick of a review of all the workspace's projects to this workspace: not signed in,
   * not trusted, and only for its projects.
   */
  import(
    scope: StudioScope,
    candidateIds: ReadonlyArray<string>,
  ): Effect.Effect<ReadonlyArray<ConnectionImportResult>, LookFailed>;
  /**
   * The projects that one of a review of all the workspace's projects is for, `null` for
   * everywhere; `undefined` once the agents' setups say anything else of it, or for one that is for
   * none.
   */
  placesOf(
    scope: StudioScope,
    candidateId: string,
  ): Effect.Effect<ReadonlyArray<string> | null | undefined, LookFailed>;
  /** The workspace's connections that an agent also has by itself, where `place` says. */
  nativeDuplicates(
    scope: StudioScope,
    place: OwnCopiesPlace,
  ): Effect.Effect<ReadonlyArray<NativeConnectionDuplicate>, LookFailed>;
  /** The whole path of a settings file that was shown here before, and of no other file. */
  shownFile(scope: StudioScope, file: string): string | undefined;
}

/** More settings files than anyone has; the map only must not grow for as long as Zeke is open. */
const maxShownFiles = 2_000;

/** What one workspace was shown is not for another. */
const keyOf = ({ accountId, workspaceId }: StudioScope, shown: string) =>
  JSON.stringify([accountId, workspaceId, shown]);

const noFolder = { projectId: null, codebaseId: null };

const makeConnectionImports = (
  places: AgentSetupPlaces,
  knowledge: ImportKnowledge,
  workspaces: ImportWorkspaces,
) =>
  Effect.gen(function* () {
    const connections = yield* ConnectionStore;
    const directories = yield* StudioDirectories;
    const markKey = randomBytes(32);
    const importing = Semaphore.makeUnsafe(1);
    const shownFiles = new Map<string, string>();

    /** As people read it. The window can only name a file that it was shown. */
    const show = (scope: StudioScope, file: string): string => {
      const shown = shownPath(file, places.home);
      if (shownFiles.size >= maxShownFiles) shownFiles.clear();
      shownFiles.set(keyOf(scope, shown), file);
      return shown;
    };

    /** Only folders the person linked here, and only where they linked them. `null` is Personal. */
    const linkedFolders = (scope: StudioScope, projectIds: ReadonlyArray<string | null>) =>
      Effect.gen(function* () {
        const folders: Array<LinkedFolder> = [];
        const lost: Array<LostFolder> = [];
        for (const projectId of new Set(projectIds)) {
          for (const codebase of yield* workspaces.codebasesOf(scope, projectId)) {
            const { codebaseId, rootPath } = codebase;
            const root = yield* requireTrustedRoot(codebase, directories, scope).pipe(
              Effect.orElseSucceed(() => null),
            );
            if (root === null) {
              lost.push({ projectId, codebaseId, rootPath });
            } else {
              folders.push({ projectId, codebaseId, root, linkedRoot: root });
            }
          }
        }
        return { folders, lost };
      });

    /** The folders that agents work in at `place`; `null` for a thread that uses no apps or can't run. */
    const foldersAt = (scope: StudioScope, place: OwnCopiesPlace) =>
      Effect.gen(function* () {
        if (place.kind === "connection") {
          const open = yield* workspaces.openProjects(scope);
          const everywhere = [...open.map(({ projectId }) => projectId), null];
          return (yield* linkedFolders(scope, everywhere)).folders;
        }
        const chat = place.kind === "thread" ? yield* workspaces.chatOf(scope, place.chatId) : null;
        if (chat === undefined || (chat !== null && chat.deletedAt !== null)) return null;
        if (chat?.access === "read_only") return null;
        const { projectId, codebaseId } = place.kind === "thread" ? (chat ?? noFolder) : place;
        if (codebaseId === null) return [];
        const { folders } = yield* linkedFolders(scope, [projectId]);
        const linked = folders.filter((one) => one.codebaseId === codebaseId);
        if (linked.length === 0) return null;
        if (chat === null || chat.executionMode !== "worktree" || chat.worktreePath === null) {
          return linked;
        }
        const { chatId, worktreePath } = chat;
        const scopeDir = directories.scopeDir(scope);
        const own = savedWorktreeFolder({ scopeDir, chatId, codebaseId, worktreePath });
        return own === null ? null : linked.map((one) => ({ ...one, root: own }));
      });

    const look = (scope: StudioScope, projectIds: ReadonlyArray<string>) =>
      Effect.gen(function* () {
        // What is for everywhere is for Personal too, so what its folders say counts.
        const linked = yield* linkedFolders(scope, [...projectIds, null]);
        const setups = yield* Effect.promise(() =>
          readAgentSetups(places, linked.folders, markKey, studioProviders, linked.lost),
        );
        const found = importCandidatesOf({
          servers: setups.servers,
          connections: yield* connections.list(scope.accountId),
          workspaceId: scope.workspaceId,
          projectIds,
          knowledge,
        });
        const moved = [...new Set(linked.lost.map(({ rootPath }) => rootPath))].map(
          (file): ConnectionImportProblem => ({ provider: null, file, problem: "folder_moved" }),
        );
        return { found, problems: [...moved, ...setups.problems] };
      });

    const lookInAll = (scope: StudioScope) =>
      workspaces.openProjects(scope).pipe(
        Effect.flatMap((open) =>
          look(
            scope,
            open.map(({ projectId }) => projectId),
          ),
        ),
      );

    const add = (
      scope: StudioScope,
      { appId, name, projectIds }: FoundCandidate["candidate"],
      server: NonNullable<FoundCandidate["server"]>,
    ) => {
      const create = (connectionId?: string) =>
        Effect.gen(function* () {
          // Reading all the settings, and waiting for another import, took its time.
          if (!(yield* workspaces.isTheirs(scope))) return yield* new WorkspaceClosed();
          return yield* connections.create(scope.accountId, {
            ...(connectionId === undefined ? {} : { connectionId }),
            appId,
            name,
            server,
            accountLabel: null,
            workspaceIds: [scope.workspaceId],
            rules: appId === null ? unlistedAppRules : listedAppRules,
            acceptedTools: {},
            catalog: [],
            isOnInNewThreads: true,
            stillAsksInFullAccess: false,
            trust: null,
            signIn: null,
          });
        });
      return projectIds === null
        ? create()
        : workspaces.createInProjects(scope, projectIds, create);
    };

    const importOne = (
      scope: StudioScope,
      candidateId: string,
      found: FoundCandidate | undefined,
    ): Effect.Effect<ConnectionImportResult> => {
      const refused = (reason: Extract<ConnectionImportResult, { _tag: "refused" }>["reason"]) =>
        ({ _tag: "refused", candidateId, reason }) as const;
      if (found === undefined) return Effect.succeed(refused("changed"));
      const { candidate, server } = found;
      if (candidate.existing !== null) return Effect.succeed(refused("already_connected"));
      if (candidate.blockedBy.length > 0) return Effect.succeed(refused("blocked"));
      if (server === null) return Effect.succeed(refused("incomplete"));
      return Effect.gen(function* (): Effect.fn.Return<
        ConnectionImportResult,
        LookFailed | ConnectionLimitReached | ConnectionAccountGone | ConnectionInvalid
      > {
        const open = (yield* workspaces.openProjects(scope)).map(({ projectId }) => projectId);
        // Archived since, a project would leave it with nowhere to be used.
        if (candidate.projectIds?.some((id) => !open.includes(id)) === true) {
          return refused("changed");
        }
        const { connectionId } = yield* add(scope, candidate, server);
        return { _tag: "added", candidateId, connectionId, needs: candidate.needs };
      }).pipe(
        Effect.catchTag("ConnectionLimitReached", () => Effect.succeed(refused("limit_reached"))),
        // A project archived between the look above and the save.
        Effect.catchTag("StudioNotFoundError", () => Effect.succeed(refused("changed"))),
        // One that can't be saved doesn't stop the rest, and says so by itself.
        Effect.orElseSucceed(() => refused("failed")),
      );
    };

    return ConnectionImports.of({
      review: (scope, projectIds) =>
        look(scope, projectIds).pipe(
          Effect.map(({ found, problems }) => ({
            candidates: found.map(({ candidate }) => ({
              ...candidate,
              sources: candidate.sources.map((source) => ({
                ...source,
                file: show(scope, source.file),
              })),
              server:
                Predicate.isTagged(candidate.server, "local") && candidate.server.folder !== null
                  ? {
                      ...candidate.server,
                      folder: shownPath(candidate.server.folder, places.home),
                    }
                  : candidate.server,
            })),
            problems: problems.map((one) => ({
              ...one,
              // A folder that isn't where it was linked is not one to show.
              file:
                one.problem === "folder_moved"
                  ? shownPath(one.file, places.home)
                  : show(scope, one.file),
            })),
          })),
        ),

      import: (scope, candidateIds) =>
        importing.withPermit(
          Effect.gen(function* () {
            const { found } = yield* lookInAll(scope);
            const picks = [...new Set(candidateIds)].slice(0, connectionImportLimits.maxPicks);
            return yield* Effect.forEach(picks, (candidateId) =>
              importOne(
                scope,
                candidateId,
                found.find(({ candidate }) => candidate.candidateId === candidateId),
              ),
            );
          }),
        ),

      placesOf: (scope, candidateId) =>
        Effect.map(lookInAll(scope), ({ found }) => {
          const projectIds = found.find(({ candidate }) => candidate.candidateId === candidateId)
            ?.candidate.projectIds;
          return projectIds?.length === 0 ? undefined : projectIds;
        }),

      nativeDuplicates: (scope, place) =>
        Effect.gen(function* () {
          const isThread = place.kind !== "connection";
          const wanted = (yield* connections.list(scope.accountId)).filter(
            ({ connectionId, workspaceIds }) =>
              workspaceIds.includes(scope.workspaceId) &&
              (isThread || connectionId === place.connectionId),
          );
          if (wanted.length === 0) return [];
          const inFolders = yield* foldersAt(scope, place);
          if (inFolders === null) return [];
          const providers = isThread ? [place.provider] : studioProviders;
          const setups = yield* Effect.promise(() =>
            readAgentSetups(places, inFolders, markKey, providers),
          );
          // An agent works in one folder at a time, and another one can turn off or replace what
          // the person has everywhere.
          const workingIn = [
            ...(isThread && inFolders.length > 0 ? [] : [null]),
            ...inFolders.map(({ codebaseId }) => codebaseId),
          ];
          const found = new Map<string, NativeConnectionDuplicate>();
          for (const codebaseId of workingIn) {
            const servers = setups.servers.filter(
              (one) => one.codebaseId === null || one.codebaseId === codebaseId,
            );
            for (const provider of providers) {
              for (const one of nativeDuplicatesOf(provider, wanted, servers)) {
                const { file, name } = one.source;
                found.set(JSON.stringify([one.connectionId, provider, file, name]), one);
              }
            }
          }
          return [...found.values()].map((one) => ({
            ...one,
            source: { ...one.source, file: show(scope, one.source.file) },
          }));
        }),

      shownFile: (scope, file) => shownFiles.get(keyOf(scope, file)),
    });
  });

export class ConnectionImports extends Context.Service<
  ConnectionImports,
  ConnectionImportsService
>()("@zeke/desktop/ConnectionImports") {
  /** `places` are the person's home folder and environment; the app gives the real ones. */
  static readonly layer = (
    places: AgentSetupPlaces,
    knowledge: ImportKnowledge,
    workspaces: ImportWorkspaces,
  ) => Layer.effect(ConnectionImports, makeConnectionImports(places, knowledge, workspaces));
}
