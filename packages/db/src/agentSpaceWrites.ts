import { eq, inArray, lt, sql } from "drizzle-orm";
import { type Duration, Effect, Schema } from "effect";
import { type AgentWorkspace, lockAgentWorkspace } from "./agentConnections.ts";
import { spaceDocsQuery } from "./agentSpaces.ts";
import { Database, drizzleOf, toDatabaseError } from "./Database.ts";
import { type DocAgentCallToOpen, openDocAgentCallChecked } from "./docAgentRuns.ts";
import { readSummary } from "./docReads.ts";
import { type DocAccess, NoDocAccess } from "./docs.ts";
import { agentCreatedDocs, docs } from "./schema.ts";
import { createDocInSpaceChecked, type DocToCreateInSpace } from "./spaceDocs.ts";
import { NoSpaceAccess, type SpaceAccess } from "./spaces.ts";

/**
 * What a connected agent writes in Spaces, as its person: Studio's own
 * operations, which lock the person's member row and read their role again,
 * and then, in the same transaction, whether the agent may still edit. So
 * nothing is created, and no call reaches a doc's room, after the person
 * turned editing off, disconnected the agent or left, or after an admin turned
 * agents off. The room itself changes a doc's text only once this has
 * committed: a call let through here is done, whatever is turned off meanwhile.
 *
 * Each waits for its locks and checks for `waitAtMost`, and stops there when its
 * caller stops. What comes after them has no limit: one that ran out while the
 * write is committed would call it not done, and nobody would be told of it. A
 * caller therefore holds off interruption, never with a timeout of its own.
 */

const whileWaiting =
  (waitAtMost: Duration.Input) =>
  <A, E, R>(checks: Effect.Effect<A, E, R>) =>
    Effect.interruptible(Effect.timeout(checks, waitAtMost));

const sweepPerRun = 5_000;

const isTheirs = (
  { member }: AgentWorkspace,
  access: { readonly workspaceId: string; readonly userId: string },
) => access.workspaceId === member.workspaceId && access.userId === member.userId;

/** `openDocAgentCall` for a connected agent. */
export const openDocCallAsAgent = (
  workspace: AgentWorkspace,
  access: DocAccess,
  input: DocAgentCallToOpen & { readonly waitAtMost: Duration.Input },
) =>
  isTheirs(workspace, access)
    ? openDocAgentCallChecked(access, input, (tx, locking) =>
        locking.pipe(
          Effect.tap(() => lockAgentWorkspace(tx, workspace, "canEdit")),
          whileWaiting(input.waitAtMost),
        ),
      ).pipe(Effect.withSpan("openDocCallAsAgent"))
    : Effect.fail(new NoDocAccess());

/**
 * The agent made this doc before, and may not open it now: it was deleted, or
 * is where the agent reads nothing, such as among the person's private docs.
 */
export class AgentDocMadeBefore extends Schema.TaggedError<
  AgentDocMadeBefore,
  { readonly brand: unique symbol }
>()("AgentDocMadeBefore", {}) {}

/**
 * `createDocInSpace` for a connected agent. Asked again with the same `id`,
 * it makes nothing more: it answers the doc it made before while the agent
 * may read that, else {@link AgentDocMadeBefore}. Two at once wait for each
 * other at the person's member row.
 */
export const createDocAsAgent = (
  workspace: AgentWorkspace,
  space: SpaceAccess,
  input: DocToCreateInSpace & { readonly id: string; readonly waitAtMost: Duration.Input },
) =>
  isTheirs(workspace, space)
    ? createDocInSpaceChecked(space, input, (tx, locking) =>
        Effect.gen(function* () {
          yield* locking;
          yield* lockAgentWorkspace(tx, workspace, "canEdit");
          const { workspaceId, userId } = space;
          const noted = yield* tx
            .insert(agentCreatedDocs)
            .values({ docId: input.id, workspaceId, connectionId: workspace.connection.id })
            .onConflictDoNothing()
            .returning({ docId: agentCreatedDocs.docId })
            .pipe(Effect.mapError(toDatabaseError));
          // The note of one made long ago is gone; the doc itself may not be.
          const [there] = yield* tx
            .select({ id: docs.id })
            .from(docs)
            .where(eq(docs.id, input.id))
            .pipe(Effect.mapError(toDatabaseError));
          if (noted.length > 0 && there === undefined) return null;
          const [open] = yield* spaceDocsQuery(tx, workspace, eq(docs.id, input.id), 1).pipe(
            Effect.mapError(toDatabaseError),
          );
          const known =
            open === undefined ? undefined : yield* readSummary(tx, workspaceId, userId, input.id);
          return known ?? (yield* new AgentDocMadeBefore());
        }).pipe(whileWaiting(input.waitAtMost)),
      ).pipe(Effect.withSpan("createDocAsAgent"))
    : Effect.fail(new NoSpaceAccess());

/**
 * Deletes the notes of docs that agents made over a month ago, the oldest
 * first and at most {@link sweepPerRun}; answers how many. No app sends a call
 * again after so long, and a doc that is still there is found without one.
 */
export const sweepAgentCreatedDocs = Effect.gen(function* () {
  const drizzle = drizzleOf(yield* Database);
  const old = drizzle
    .select({ docId: agentCreatedDocs.docId })
    .from(agentCreatedDocs)
    .where(lt(agentCreatedDocs.createdAt, sql`now() - interval '30 days'`))
    .orderBy(agentCreatedDocs.createdAt)
    .limit(sweepPerRun)
    .for("update", { skipLocked: true });
  const removed = yield* drizzle
    .delete(agentCreatedDocs)
    .where(inArray(agentCreatedDocs.docId, old))
    .returning({ docId: agentCreatedDocs.docId })
    .pipe(Effect.mapError(toDatabaseError));
  return removed.length;
}).pipe(Effect.withSpan("sweepAgentCreatedDocs"));
