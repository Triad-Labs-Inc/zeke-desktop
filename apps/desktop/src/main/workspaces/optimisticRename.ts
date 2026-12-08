import {
  NotSignedIn,
  type Workspace,
  WorkspaceName,
  WorkspaceNotFound,
  type WorkspaceView,
} from "@zeke/shared";
import { Effect, Option, Result, Schema, Semaphore } from "effect";
import { describeFailure } from "../accounts/accountSessions.ts";
import type { SignedInSession } from "../accounts/Accounts.ts";
import type { WorkspaceCallFailure } from "../ServerApi.ts";
import {
  previewWorkspaceRename,
  replaceRenamedWorkspace,
  revertWorkspaceRenameIfUnchanged,
  type StartedLoad,
  type WorkspaceLists,
} from "./workspaceLists.ts";

const decodeWorkspaceName = Schema.decodeOption(WorkspaceName);

interface PendingWorkspaceRename {
  generation: number;
  inFlight: number;
  readonly lock: Semaphore.Semaphore;
  aborted: boolean;
  lastOptimisticName: string | undefined;
  baseline:
    | {
        beforeName: string;
        droppedLoad: boolean;
      }
    | undefined;
}

export interface OptimisticRenameDeps {
  readonly clearNotice: Effect.Effect<void>;
  readonly clearNoticeQuietly: Effect.Effect<void>;
  readonly sessionFor: (accountId: string) => Effect.Effect<SignedInSession | undefined>;
  readonly modifyLists: <A>(
    modify: (state: WorkspaceLists) => readonly [A, WorkspaceLists],
  ) => Effect.Effect<A>;
  readonly renameOnServer: (
    token: string,
    workspaceId: string,
    name: string,
  ) => Effect.Effect<Workspace, WorkspaceCallFailure>;
  readonly actionFailed: (
    session: SignedInSession,
    failure: WorkspaceCallFailure,
    workspaceId: string,
  ) => Effect.Effect<void>;
  readonly putConfirmed: (
    session: SignedInSession,
    workspace: Workspace,
    put: typeof replaceRenamedWorkspace,
  ) => Effect.Effect<boolean>;
  readonly saveToCache: (accountId: string) => Effect.Effect<void>;
  readonly restartDroppedLoad: (session: SignedInSession) => Effect.Effect<void>;
  readonly forkLoads: (started: ReadonlyArray<StartedLoad>) => Effect.Effect<void>;
}

/**
 * Coordinates optimistic workspace renames: applies valid owner renames
 * immediately, serializes overlapping requests per workspace, preserves the
 * confirmed rollback baseline across rapid edits without clobbering concurrent
 * field changes, keeps unconfirmed pending names out of disk cache writes,
 * restarts any dropped in-flight list load on settle, and cleans up reliably on
 * interruption.
 */
export const makeOptimisticWorkspaceRename = (deps: OptimisticRenameDeps) =>
  Effect.gen(function* () {
    const pendingRenames = new Map<string, PendingWorkspaceRename>();
    const renameStartLock = yield* Semaphore.make(1);

    /** Replaces any unconfirmed optimistic workspace name with its confirmed baseline before caching. */
    const sanitizeForCache = (
      accountId: string,
      workspaces: ReadonlyArray<WorkspaceView>,
    ): ReadonlyArray<WorkspaceView> => {
      if (pendingRenames.size === 0) {
        return workspaces;
      }
      let changed = false;
      const sanitized = workspaces.map((workspace) => {
        const pending = pendingRenames.get(`${accountId}\0${workspace.id}`);
        if (
          pending?.baseline !== undefined &&
          pending.lastOptimisticName !== undefined &&
          workspace.name === pending.lastOptimisticName
        ) {
          changed = true;
          return { ...workspace, name: pending.baseline.beforeName };
        }
        return workspace;
      });
      return changed ? sanitized : workspaces;
    };

    const rename = (accountId: string, workspaceId: string, name: string): Effect.Effect<void> =>
      Effect.gen(function* () {
        yield* deps.clearNotice;
        const session = yield* deps.sessionFor(accountId);
        if (session === undefined) {
          return;
        }
        const parsedName = decodeWorkspaceName(name);
        const previewName = Option.isSome(parsedName) ? parsedName.value : undefined;
        const renameKey = `${accountId}\0${workspaceId}`;

        const acquire = Effect.gen(function* () {
          let current = pendingRenames.get(renameKey);
          if (current === undefined) {
            current = {
              generation: 0,
              inFlight: 0,
              lock: yield* Semaphore.make(1),
              aborted: false,
              lastOptimisticName: undefined,
              baseline: undefined,
            };
            pendingRenames.set(renameKey, current);
          }
          current.generation += 1;
          current.inFlight += 1;
          const generation = current.generation;

          if (previewName !== undefined && !current.aborted) {
            const previewed = yield* deps.modifyLists((state) =>
              previewWorkspaceRename(state, session, workspaceId, previewName),
            );
            if (previewed !== undefined) {
              if (
                current.baseline === undefined ||
                previewed.beforeName !== current.lastOptimisticName
              ) {
                current.baseline = {
                  beforeName: previewed.beforeName,
                  droppedLoad: (current.baseline?.droppedLoad ?? false) || previewed.droppedLoad,
                };
              } else if (previewed.droppedLoad) {
                current.baseline.droppedLoad = true;
              }
              current.lastOptimisticName = previewName;
            }
          }
          return { entry: current, generation };
        }).pipe(Semaphore.withPermit(renameStartLock));

        const release = ({ entry }: { readonly entry: PendingWorkspaceRename }) =>
          Effect.sync(() => {
            entry.inFlight -= 1;
            if (entry.inFlight === 0 && pendingRenames.get(renameKey) === entry) {
              pendingRenames.delete(renameKey);
            }
          });

        yield* Effect.acquireUseRelease(
          acquire,
          ({ entry, generation }) => {
            const isLatest = () =>
              pendingRenames.get(renameKey) === entry && entry.generation === generation;

            const rollback = (force: boolean) =>
              Effect.gen(function* () {
                if (!force && !isLatest()) {
                  return;
                }
                const { baseline, lastOptimisticName } = entry;
                if (baseline === undefined || lastOptimisticName === undefined) {
                  return;
                }
                entry.baseline = undefined;
                entry.lastOptimisticName = undefined;
                const restarted = yield* deps.modifyLists((state) =>
                  revertWorkspaceRenameIfUnchanged(
                    state,
                    session,
                    workspaceId,
                    lastOptimisticName,
                    baseline.beforeName,
                    baseline.droppedLoad,
                  ),
                );
                yield* deps.saveToCache(session.accountId);
                yield* deps.forkLoads(restarted);
              }).pipe(Semaphore.withPermit(renameStartLock));

            let settled = false;
            return Effect.gen(function* () {
              if (!isLatest() || entry.aborted) {
                settled = true;
                return;
              }
              const answer = yield* deps
                .renameOnServer(session.token, workspaceId, name)
                .pipe(Effect.result);
              settled = true;
              if (Result.isFailure(answer)) {
                const isNotSignedIn = answer.failure instanceof NotSignedIn;
                const isNotFound = answer.failure instanceof WorkspaceNotFound;
                const fatal = isNotSignedIn || isNotFound;
                if (fatal) {
                  entry.aborted = true;
                }
                if (!isLatest() && !fatal) {
                  yield* Effect.logWarning(
                    `A workspace action failed: ${describeFailure(answer.failure)}`,
                  );
                  return;
                }
                yield* deps.actionFailed(session, answer.failure, workspaceId);
                if (!isNotFound && (isLatest() || isNotSignedIn)) {
                  yield* rollback(isNotSignedIn);
                }
                return;
              }
              yield* Effect.gen(function* () {
                if (!isLatest()) {
                  if (entry.baseline !== undefined) {
                    entry.baseline.beforeName = answer.success.name;
                  } else {
                    entry.baseline = {
                      beforeName: answer.success.name,
                      droppedLoad: false,
                    };
                  }
                  return;
                }
                const shouldRestartLoad = entry.baseline?.droppedLoad ?? false;
                entry.baseline = undefined;
                entry.lastOptimisticName = undefined;
                yield* deps.clearNoticeQuietly;
                yield* deps.putConfirmed(session, answer.success, replaceRenamedWorkspace);
                if (shouldRestartLoad) {
                  yield* deps.restartDroppedLoad(session);
                }
              }).pipe(Semaphore.withPermit(renameStartLock));
            }).pipe(
              Semaphore.withPermit(entry.lock),
              Effect.onInterrupt(() => (settled ? Effect.void : rollback(false))),
            );
          },
          release,
        );
      });

    return { rename, sanitizeForCache } as const;
  });
