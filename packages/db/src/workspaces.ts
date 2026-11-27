import { and, asc, eq, exists } from "drizzle-orm";
import { Effect, Schema } from "effect";
import { Database, DatabaseError, drizzleOf, toDatabaseError } from "./Database.ts";
import { type WorkspaceRole, workspaceMembers, workspaces } from "./schema.ts";

/**
 * Workspaces and who belongs to them.
 *
 * The isolation rule (AGENTS.md design decision 1) lives here, in
 * {@link findWorkspaceMember}: it reads the caller's own row in
 * `workspace_members` and is the only way to get a {@link WorkspaceMember}.
 * Code outside this package cannot build one by hand.
 *
 * The rule for every later feature: an operation that touches a workspace's
 * data takes a `WorkspaceMember`, never a bare workspace id. Holding one
 * proves the membership was checked against our rows; the workspace, the
 * person and their role all come from it.
 */

/** A workspace as one person sees it: with their own role in it. */
export interface WorkspaceOfMember {
  readonly id: string;
  readonly name: string;
  readonly role: WorkspaceRole;
}

/**
 * Proof that a person is a member of a workspace, with their role, as our
 * rows said when it was read. Only {@link findWorkspaceMember} builds one.
 *
 * The class is not exported (`index.ts` exports its type only), so code
 * outside the package cannot call `new`. The `private declare` brand exists
 * only for TypeScript: it makes the type nominal, so a plain object with the
 * same fields cannot stand in for it.
 */
class WorkspaceMember {
  declare private readonly brand: never;

  readonly workspaceId: string;
  readonly userId: string;
  readonly role: WorkspaceRole;
  readonly workspaceName: string;

  constructor(fields: {
    readonly workspaceId: string;
    readonly userId: string;
    readonly role: WorkspaceRole;
    readonly workspaceName: string;
  }) {
    this.workspaceId = fields.workspaceId;
    this.userId = fields.userId;
    this.role = fields.role;
    this.workspaceName = fields.workspaceName;
    Object.freeze(this);
  }
}

export type { WorkspaceMember };

/**
 * The person is not a member of the workspace. It is the same error whether
 * the workspace does not exist or the person simply has no row in it, so a
 * caller cannot learn which workspaces exist.
 */
export class NotAWorkspaceMember extends Schema.TaggedError<
  NotAWorkspaceMember,
  { readonly brand: unique symbol }
>()("NotAWorkspaceMember", {}) {}

/** The member's role does not allow this operation. */
export class WorkspaceRoleNotAllowed extends Schema.TaggedError<
  WorkspaceRoleNotAllowed,
  { readonly brand: unique symbol }
>()("WorkspaceRoleNotAllowed", {}) {}

/**
 * The shape of a Postgres `uuid`. A value of another shape is not sent to
 * Postgres, which would fail the query with an error in place of an answer.
 */
const uuidShape = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * Wraps a failed transaction as a {@link DatabaseError}. The queries inside
 * already fail with one; the transaction itself fails with the driver's
 * `SqlError` when it cannot begin or commit, for example when no connection
 * opens. `toDatabaseError` reads the driver's error from `cause`.
 */
const transactionError = (error: DatabaseError | { readonly _tag: "SqlError" }) =>
  error instanceof DatabaseError ? error : toDatabaseError({ cause: error });

/**
 * Creates a workspace and makes `userId` its owner, in one transaction:
 * either both rows are written or neither is.
 */
export const createWorkspace = (input: {
  readonly name: string;
  readonly userId: string;
}): Effect.Effect<WorkspaceOfMember, DatabaseError, Database> =>
  Effect.gen(function* () {
    const drizzle = drizzleOf(yield* Database);
    return yield* drizzle
      .transaction((tx) =>
        Effect.gen(function* () {
          const [workspace] = yield* tx
            .insert(workspaces)
            .values({ name: input.name, createdBy: input.userId })
            .returning({ id: workspaces.id, name: workspaces.name })
            .pipe(Effect.mapError(toDatabaseError));
          if (workspace === undefined) {
            // `insert ... returning` gives back the row it wrote.
            return yield* Effect.die(new Error("Creating a workspace returned no row."));
          }
          yield* tx
            .insert(workspaceMembers)
            .values({ workspaceId: workspace.id, userId: input.userId, role: "owner" })
            .pipe(Effect.mapError(toDatabaseError));
          return { id: workspace.id, name: workspace.name, role: "owner" as const };
        }),
      )
      .pipe(Effect.mapError(transactionError));
  }).pipe(Effect.withSpan("createWorkspace"));

/**
 * The workspaces `userId` is a member of, each with their own role in it,
 * oldest first.
 */
export const listWorkspacesOf = (
  userId: string,
): Effect.Effect<ReadonlyArray<WorkspaceOfMember>, DatabaseError, Database> =>
  Effect.gen(function* () {
    const drizzle = drizzleOf(yield* Database);
    return yield* (
      drizzle
        .select({ id: workspaces.id, name: workspaces.name, role: workspaceMembers.role })
        .from(workspaceMembers)
        .innerJoin(workspaces, eq(workspaces.id, workspaceMembers.workspaceId))
        .where(eq(workspaceMembers.userId, userId))
        // The id breaks ties between workspaces created in the same instant.
        .orderBy(asc(workspaces.createdAt), asc(workspaces.id))
        .pipe(Effect.mapError(toDatabaseError))
    );
  }).pipe(Effect.withSpan("listWorkspacesOf"));

/**
 * The isolation check: reads `userId`'s row in `workspace_members` for
 * `workspaceId` and returns it as a {@link WorkspaceMember}.
 *
 * Fails with {@link NotAWorkspaceMember} when there is no such row, whether
 * the workspace does not exist or the person is not in it, and also when
 * `workspaceId` is not a uuid at all.
 */
export const findWorkspaceMember = (input: {
  readonly workspaceId: string;
  readonly userId: string;
}): Effect.Effect<WorkspaceMember, NotAWorkspaceMember | DatabaseError, Database> =>
  Effect.gen(function* () {
    if (!uuidShape.test(input.workspaceId)) {
      return yield* new NotAWorkspaceMember();
    }
    const drizzle = drizzleOf(yield* Database);
    const [row] = yield* drizzle
      .select({
        workspaceId: workspaceMembers.workspaceId,
        userId: workspaceMembers.userId,
        role: workspaceMembers.role,
        workspaceName: workspaces.name,
      })
      .from(workspaceMembers)
      .innerJoin(workspaces, eq(workspaces.id, workspaceMembers.workspaceId))
      .where(
        and(
          eq(workspaceMembers.workspaceId, input.workspaceId),
          eq(workspaceMembers.userId, input.userId),
        ),
      )
      .pipe(Effect.mapError(toDatabaseError));
    if (row === undefined) {
      return yield* new NotAWorkspaceMember();
    }
    return new WorkspaceMember(row);
  }).pipe(Effect.withSpan("findWorkspaceMember"));

/**
 * Renames the member's workspace. Only an owner may.
 *
 * `member` was read earlier in the request, so the update checks the owner
 * row again in the same statement: a person removed or demoted in between
 * cannot rename. When that check or the workspace is gone, it fails with
 * {@link NotAWorkspaceMember}.
 */
export const renameWorkspace = (
  member: WorkspaceMember,
  name: string,
): Effect.Effect<
  WorkspaceOfMember,
  WorkspaceRoleNotAllowed | NotAWorkspaceMember | DatabaseError,
  Database
> =>
  Effect.gen(function* () {
    if (member.role !== "owner") {
      return yield* new WorkspaceRoleNotAllowed();
    }
    const drizzle = drizzleOf(yield* Database);
    const [workspace] = yield* (
      drizzle
        .update(workspaces)
        // `updated_at` is stamped by the column's `$onUpdate`, with this
        // process's clock.
        .set({ name })
        .where(
          and(
            eq(workspaces.id, member.workspaceId),
            exists(
              drizzle
                .select({ userId: workspaceMembers.userId })
                .from(workspaceMembers)
                .where(
                  and(
                    eq(workspaceMembers.workspaceId, member.workspaceId),
                    eq(workspaceMembers.userId, member.userId),
                    eq(workspaceMembers.role, "owner"),
                  ),
                ),
            ),
          ),
        )
        .returning({ id: workspaces.id, name: workspaces.name })
        .pipe(Effect.mapError(toDatabaseError))
    );
    if (workspace === undefined) {
      return yield* new NotAWorkspaceMember();
    }
    return { id: workspace.id, name: workspace.name, role: member.role };
  }).pipe(Effect.withSpan("renameWorkspace"));
