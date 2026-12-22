import {
  type AuditContext,
  clearWorkspaceIcon,
  createWorkspace,
  Database,
  type DatabaseError,
  type DeletedWorkspace,
  deleteWorkspace,
  findWorkspaceIcon,
  findWorkspaceMember,
  listWorkspacesOf,
  estimateWorkspaceRetention,
  readWorkspaceStorage,
  renameWorkspace,
  type RetentionEstimate,
  setWorkspaceMessageRetention,
  setWorkspaceIcon,
  setWorkspaceLinkPreviews,
  type WorkspaceLinkPreviewsSet,
  type WorkspaceMessageRetentionSet,
  type WorkspaceMember,
  type WorkspaceOfMember,
  type WorkspaceStorageUse,
} from "@zeke/db";
import {
  InvalidWorkspaceRequest,
  WorkspaceActionNotAllowed,
  WorkspaceIconNotFound,
  type WorkspaceIconRefused,
  WorkspaceNotFound,
  WorkspacesUnavailable,
} from "@zeke/shared";
import type { RetentionChoice } from "@zeke/shared/messageRetention";
import { type WorkspaceIconKind, workspaceIconOf } from "@zeke/shared/workspaceIcons";
import { canChangeWorkspaceIcon } from "@zeke/shared/workspacePermissions";
import { Context, Duration, Effect, Option } from "effect";
import type { SignedInUser } from "./Auth.ts";
import { type FileStore, workspaceIconKindOfKey } from "./FileStore.ts";
import { emitSecurityLog } from "./securityLog.ts";
import {
  iconStoreUnavailable,
  putWorkspaceIcon,
  removeWorkspaceIconBytes,
  workspaceIconRefusalOf,
} from "./workspaceIconBytes.ts";

/**
 * A slow database is reported as unavailable after this timeout, the same
 * way `DatabaseHealth` reports one.
 */
const queryTimeout = Duration.seconds(10);

/** The one answer for "no such workspace" and "not your workspace". */
export const workspaceNotFound = new WorkspaceNotFound({
  message: "This workspace does not exist, or you are not a member of it.",
});

export const workspaceActionNotAllowed = new WorkspaceActionNotAllowed({
  message: "Your role in this workspace does not allow this.",
});

export const workspacesUnavailable = new WorkspacesUnavailable({
  message: "Workspaces are not available on this server right now.",
});

const iconNotFound = new WorkspaceIconNotFound({ message: "This workspace has no picture." });

/** Setting a guest's end date and creating a guest link both answer this. */
export const invalidGuestAccessEnd = new InvalidWorkspaceRequest({
  message: "Only a guest can have an end date, and it must be in the future.",
});

/** Logs why a workspace query failed, and reports workspaces as unavailable. */
const logFailure = (failure: string) =>
  Effect.logWarning(`A workspace query failed: ${failure}`).pipe(
    Effect.andThen(Effect.fail(workspacesUnavailable)),
  );

/**
 * Handlers for `Effect.catchTags` that turn a failed or slow query into
 * `WorkspacesUnavailable`. The log gets only a category, never the error
 * itself, which carries the SQL text and the driver's error. `Members.ts`
 * and `Invites.ts` use them too.
 */
export const databaseFailures = {
  DatabaseError: (error: DatabaseError) => logFailure(`${error.reason} failed`),
  TimeoutError: () => logFailure("timed out"),
};

/**
 * {@link databaseFailures} plus the answer for a person no longer in the
 * workspace: 404 `WorkspaceNotFound`, which tells the desktop app to drop
 * it. Used by `Conversations.ts` and `Docs.ts`.
 */
export const memberFailures = {
  ...databaseFailures,
  NotAWorkspaceMember: () => Effect.fail(workspaceNotFound),
};

/**
 * {@link databaseFailures} plus the answers every write that takes a
 * `WorkspaceMember` shares: a person no longer in the workspace is 404
 * `WorkspaceNotFound`, a role that may not do this is 403. Used here and in
 * `Members.ts` and `Invites.ts`.
 */
export const writeFailures = {
  ...databaseFailures,
  NotAWorkspaceMember: () => Effect.fail(workspaceNotFound),
  WorkspaceRoleNotAllowed: () => Effect.fail(workspaceActionNotAllowed),
};

/**
 * Runs a `@zeke/db` operation on `database`, timed out after
 * {@link queryTimeout}.
 */
export const runOn =
  (database: Database["Service"]) =>
  <A, E>(query: Effect.Effect<A, E, Database>) =>
    query.pipe(Effect.provideService(Database, database), Effect.timeout(queryTimeout));

/**
 * Workspaces for the signed-in person. The routes in `workspaceRoutes.ts`
 * use this service; `Server.ts` picks the implementation, and tests provide
 * their own.
 *
 * {@link Workspaces.memberOf} is the isolation rule on the server: every
 * route that names a workspace gets its `WorkspaceMember` from it, and later
 * features reuse it. The workspace, the member and the role always come from
 * our rows and the session, never from the request body.
 */
export class Workspaces extends Context.Service<
  Workspaces,
  {
    /** The person's workspaces, each with their own role, oldest first. */
    readonly list: (
      user: SignedInUser,
    ) => Effect.Effect<ReadonlyArray<WorkspaceOfMember>, WorkspacesUnavailable>;

    /** Creates a workspace with the person as its owner. */
    readonly create: (
      user: SignedInUser,
      name: string,
    ) => Effect.Effect<WorkspaceOfMember, WorkspacesUnavailable>;

    /**
     * Checks that the person is a member of the workspace `rawWorkspaceId`
     * names, the id exactly as the request path gave it, and returns their
     * membership. Fails with `WorkspaceNotFound` when the id is not shaped
     * like a uuid (`findWorkspaceMember` then never sends it to Postgres),
     * when the workspace does not exist, and when the person is not a
     * member: the three answers are the same.
     */
    readonly memberOf: (
      user: SignedInUser,
      rawWorkspaceId: string,
    ) => Effect.Effect<WorkspaceMember, WorkspaceNotFound | WorkspacesUnavailable>;

    /**
     * Renames the member's workspace. Fails with `WorkspaceActionNotAllowed`
     * unless the member is its owner, and with `WorkspaceNotFound` when they
     * are no longer a member.
     */
    readonly rename: (
      member: WorkspaceMember,
      name: string,
    ) => Effect.Effect<
      WorkspaceOfMember,
      WorkspaceNotFound | WorkspaceActionNotAllowed | WorkspacesUnavailable
    >;

    /**
     * Permanently deletes the workspace and everything in it, then its
     * picture's bytes; owners and admins only (`canDeleteWorkspace`).
     */
    readonly delete: (
      member: WorkspaceMember,
      audit?: AuditContext,
    ) => Effect.Effect<
      DeletedWorkspace,
      WorkspaceNotFound | WorkspaceActionNotAllowed | WorkspacesUnavailable
    >;

    /**
     * Turns the workspace's "Show link previews" on or off; owners and
     * admins only (`canChangeLinkPreviews`). `changed` says whether it moved.
     */
    readonly setLinkPreviews: (
      member: WorkspaceMember,
      on: boolean,
    ) => Effect.Effect<
      WorkspaceLinkPreviewsSet,
      WorkspaceNotFound | WorkspaceActionNotAllowed | WorkspacesUnavailable
    >;

    /**
     * Sets the workspace's "Keep messages"; owners and admins only
     * (`canChangeMessageRetention`). `changed` says whether it moved.
     */
    readonly setMessageRetention: (
      member: WorkspaceMember,
      keep: RetentionChoice,
    ) => Effect.Effect<
      WorkspaceMessageRetentionSet,
      WorkspaceNotFound | WorkspaceActionNotAllowed | WorkspacesUnavailable
    >;

    /**
     * What `keep` would delete now in the workspace's conversations and the
     * channels that follow it; owners and admins only.
     */
    readonly estimateMessageRetention: (
      member: WorkspaceMember,
      keep: RetentionChoice,
    ) => Effect.Effect<RetentionEstimate, WorkspaceActionNotAllowed | WorkspacesUnavailable>;

    /**
     * How much of the workspace's file storage its files hold, and its
     * pool; owners and admins only (`canSeeStorage`).
     */
    readonly storage: (
      member: WorkspaceMember,
    ) => Effect.Effect<WorkspaceStorageUse, WorkspaceActionNotAllowed | WorkspacesUnavailable>;

    /**
     * The workspace's picture, streamed from the store, with its kind (read
     * from its bytes when it was stored) and version; any member.
     */
    readonly icon: (member: WorkspaceMember) => Effect.Effect<
      {
        readonly kind: WorkspaceIconKind;
        readonly version: number;
        readonly body: ReadableStream<Uint8Array>;
      },
      WorkspaceIconNotFound | WorkspaceNotFound | WorkspacesUnavailable
    >;

    /**
     * Makes `bytes` the workspace's picture, checked by its bytes alone
     * (`workspaceIconOf`); owners and admins only (`canChangeWorkspaceIcon`).
     * New bytes go under a new key before the row names them, and the bytes
     * it replaced go after (`workspaceIconBytes.ts`).
     */
    readonly setIcon: (
      member: WorkspaceMember,
      bytes: Uint8Array,
    ) => Effect.Effect<
      WorkspaceOfMember,
      WorkspaceIconRefused | WorkspaceNotFound | WorkspaceActionNotAllowed | WorkspacesUnavailable
    >;

    /**
     * Removes the workspace's picture and its bytes; owners and admins only.
     * `changed` is `false` when it had none (it is still marked removed).
     */
    readonly clearIcon: (
      member: WorkspaceMember,
    ) => Effect.Effect<
      { readonly workspace: WorkspaceOfMember; readonly changed: boolean },
      WorkspaceNotFound | WorkspaceActionNotAllowed | WorkspacesUnavailable
    >;
  }
>()("@zeke/server/Workspaces") {
  /**
   * For a server without a database: a deployed stage other than `prod`. Sign-in
   * answers 503 there before any workspace route gets this far; if one ever
   * did, it answers 503 too.
   */
  static readonly unavailable = Workspaces.of({
    list: () => Effect.fail(workspacesUnavailable),
    create: () => Effect.fail(workspacesUnavailable),
    memberOf: () => Effect.fail(workspacesUnavailable),
    rename: () => Effect.fail(workspacesUnavailable),
    delete: () => Effect.fail(workspacesUnavailable),
    setLinkPreviews: () => Effect.fail(workspacesUnavailable),
    setMessageRetention: () => Effect.fail(workspacesUnavailable),
    estimateMessageRetention: () => Effect.fail(workspacesUnavailable),
    storage: () => Effect.fail(workspacesUnavailable),
    icon: () => Effect.fail(workspacesUnavailable),
    setIcon: () => Effect.fail(workspacesUnavailable),
    clearIcon: () => Effect.fail(workspacesUnavailable),
  });

  /**
   * For a server with a database, over the message files' store (which
   * keeps workspace pictures). A failed or slow query becomes
   * `WorkspacesUnavailable` (see `databaseFailures`).
   */
  static readonly fromDatabase = (database: Database["Service"], store: FileStore["Service"]) => {
    const run = runOn(database);
    const storeFailures = {
      FileStoreUnavailable: () => Effect.fail(iconStoreUnavailable),
    };

    return Workspaces.of({
      list: (user) => run(listWorkspacesOf(user.id)).pipe(Effect.catchTags(databaseFailures)),

      create: (user, name) =>
        run(createWorkspace({ name, userId: user.id })).pipe(Effect.catchTags(databaseFailures)),

      memberOf: (user, rawWorkspaceId) =>
        run(findWorkspaceMember({ workspaceId: rawWorkspaceId, userId: user.id })).pipe(
          Effect.catchTags({
            ...databaseFailures,
            NotAWorkspaceMember: () => Effect.fail(workspaceNotFound),
          }),
        ),

      rename: (member, name) =>
        run(renameWorkspace(member, name)).pipe(Effect.catchTags(writeFailures)),

      delete: (member, audit) =>
        run(deleteWorkspace(member, audit)).pipe(
          Effect.catchTags(writeFailures),
          Effect.tap((deleted) =>
            emitSecurityLog({
              actorId: member.userId,
              workspaceId: member.workspaceId,
              targetResourceId: member.workspaceId,
              action: "workspace.deleted",
              outcome: "success",
              correlationId: audit?.correlationId,
              metadata: {
                memberCount: deleted.memberUserIds.length,
                deletedDocCount: deleted.docIds.length,
              },
            }),
          ),
          Effect.tap((deleted) => removeWorkspaceIconBytes(store, deleted.iconKey)),
        ),

      setLinkPreviews: (member, on) =>
        run(setWorkspaceLinkPreviews(member, on)).pipe(Effect.catchTags(writeFailures)),

      setMessageRetention: (member, keep) =>
        run(setWorkspaceMessageRetention(member, keep)).pipe(Effect.catchTags(writeFailures)),

      estimateMessageRetention: (member, keep) =>
        run(estimateWorkspaceRetention(member, keep)).pipe(
          Effect.catchTags({
            ...databaseFailures,
            WorkspaceRoleNotAllowed: () => Effect.fail(workspaceActionNotAllowed),
          }),
        ),

      storage: (member) =>
        run(readWorkspaceStorage(member)).pipe(
          Effect.catchTags({
            ...databaseFailures,
            WorkspaceRoleNotAllowed: () => Effect.fail(workspaceActionNotAllowed),
          }),
        ),

      icon: (member) =>
        Effect.gen(function* () {
          const row = yield* run(findWorkspaceIcon(member)).pipe(
            Effect.catchTags({
              ...databaseFailures,
              NotAWorkspaceMember: () => Effect.fail(workspaceNotFound),
            }),
          );
          const kind = row.key === null ? undefined : workspaceIconKindOfKey(row.key);
          if (row.key === null || kind === undefined) {
            return yield* iconNotFound;
          }
          const body = yield* store.read(row.key, undefined).pipe(Effect.catchTags(storeFailures));
          if (Option.isNone(body)) {
            yield* Effect.logWarning(
              "A workspace's row named picture bytes the store did not have.",
            );
            return yield* iconNotFound;
          }
          return { kind, version: row.version, body: body.value };
        }),

      setIcon: (member, bytes) =>
        Effect.gen(function* () {
          const icon = workspaceIconOf(bytes);
          if ("problem" in icon) {
            return yield* workspaceIconRefusalOf(icon.problem);
          }
          // Asked again inside the write; this only keeps a member's bytes
          // out of the store.
          if (!canChangeWorkspaceIcon(member.role)) {
            return yield* workspaceActionNotAllowed;
          }
          const key = yield* putWorkspaceIcon(store, {
            workspaceId: member.workspaceId,
            kind: icon.kind,
            bytes,
          }).pipe(Effect.catchTags(storeFailures));
          const changed = yield* run(setWorkspaceIcon(member, key)).pipe(
            Effect.catchTags(writeFailures),
            // A database failure deletes nothing: the update may have committed.
            // Only definite non-commit refusals clean up the uploaded bytes.
            Effect.tapErrorTag("WorkspaceNotFound", () => removeWorkspaceIconBytes(store, key)),
            Effect.tapErrorTag("WorkspaceActionNotAllowed", () =>
              removeWorkspaceIconBytes(store, key),
            ),
          );
          yield* removeWorkspaceIconBytes(store, changed.replacedKey);
          return changed.workspace;
        }),

      clearIcon: (member) =>
        Effect.gen(function* () {
          const cleared = yield* run(clearWorkspaceIcon(member)).pipe(
            Effect.catchTags(writeFailures),
          );
          yield* removeWorkspaceIconBytes(store, cleared.replacedKey);
          return { workspace: cleared.workspace, changed: cleared.changed };
        }),
    });
  };
}
