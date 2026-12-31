import { and, eq, inArray, lt, sql } from "drizzle-orm";
import { type Duration, Effect, Schema } from "effect";
import { type AgentWorkspace, lockAgentWorkspace } from "./agentConnections.ts";
import { type AgentDocPlace, readDocForAgent } from "./agentSpaces.ts";
import {
  Database,
  drizzleOf,
  inTransaction,
  toDatabaseError,
  type Transaction,
} from "./Database.ts";
import {
  connectedAgentRunKey,
  type DocAgentCallToOpen,
  openDocAgentCallChecked,
} from "./docAgentRuns.ts";
import { readSummary } from "./docReads.ts";
import { type DocAccess, insertDoc, NoDocAccess, titleOrFail } from "./docs.ts";
import { agentWritesDone, docs } from "./schema.ts";
import { createDocInSpaceChecked, type DocToCreateInSpace } from "./spaceDocs.ts";
import { SpaceFolderNotFound } from "./spaceFolders.ts";
import { NoSpaceAccess } from "./spaces.ts";
import { lockActor } from "./workspaces.ts";

/**
 * What a connected agent writes in Spaces and in Personal, as its person: Studio's own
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

/** This very edit was done before, so long ago that nothing else is known of it. */
export class AgentEditDoneBefore extends Schema.TaggedError<
  AgentEditDoneBefore,
  { readonly brand: unique symbol }
>()("AgentEditDoneBefore", {}) {}

/**
 * `openDocAgentCall` for a connected agent, whose calls of one `turn` are one
 * run. The doc's row is locked when the notes are read, as it is when a run is
 * forgotten, so a call is found on record or noted.
 */
export const openDocCallAsAgent = (
  workspace: AgentWorkspace,
  access: DocAccess,
  {
    turn,
    waitAtMost,
    ...input
  }: Omit<DocAgentCallToOpen, "runKey"> & {
    readonly turn: number;
    readonly waitAtMost: Duration.Input;
  },
) =>
  isTheirs(workspace, access)
    ? openDocAgentCallChecked(
        access,
        { ...input, runKey: connectedAgentRunKey(workspace.connection.id, turn) },
        (tx, locking) =>
          Effect.gen(function* () {
            const locked = yield* locking;
            yield* lockAgentWorkspace(tx, workspace, "canEdit");
            const [noted] = yield* tx
              .select({ id: agentWritesDone.id })
              .from(agentWritesDone)
              .where(
                and(
                  eq(agentWritesDone.id, input.callId),
                  eq(agentWritesDone.connectionId, workspace.connection.id),
                ),
              )
              .pipe(Effect.mapError(toDatabaseError));
            return noted === undefined ? locked : yield* new AgentEditDoneBefore();
          }).pipe(whileWaiting(waitAtMost)),
      ).pipe(Effect.withSpan("openDocCallAsAgent"))
    : Effect.fail(new NoDocAccess());

/**
 * The agent made this doc before, and may not open it now: it was deleted, or
 * is where the agent reads nothing, such as in a Space the person left.
 */
export class AgentDocMadeBefore extends Schema.TaggedError<
  AgentDocMadeBefore,
  { readonly brand: unique symbol }
>()("AgentDocMadeBefore", {}) {}

type DocToCreateAsAgent = DocToCreateInSpace & {
  readonly id: string;
  readonly waitAtMost: Duration.Input;
};

/**
 * For the transaction that makes the doc, once it holds the person's member
 * row: whether the agent may still edit, and the doc when it was made before.
 */
const lockToCreate = <A, E>(
  tx: Transaction,
  workspace: AgentWorkspace,
  { id, waitAtMost }: DocToCreateAsAgent,
  locking: Effect.Effect<A, E>,
) =>
  Effect.gen(function* () {
    yield* locking;
    yield* lockAgentWorkspace(tx, workspace, "canEdit");
    const { workspaceId, userId } = workspace.member;
    const noted = yield* tx
      .insert(agentWritesDone)
      .values({ id, workspaceId, connectionId: workspace.connection.id })
      .onConflictDoNothing()
      .returning({ id: agentWritesDone.id })
      .pipe(Effect.mapError(toDatabaseError));
    // The note of one made long ago is gone; the doc itself may not be.
    const [there] = yield* tx
      .select({ docId: docs.id, spaceId: docs.spaceId })
      .from(docs)
      .where(eq(docs.id, id))
      .pipe(Effect.mapError(toDatabaseError));
    if (noted.length > 0 && there === undefined) return null;
    const open = there === undefined ? undefined : yield* readDocForAgent(tx, workspace, there);
    const known = open === undefined ? undefined : yield* readSummary(tx, workspaceId, userId, id);
    return known ?? (yield* new AgentDocMadeBefore());
  }).pipe(whileWaiting(waitAtMost));

const createInPersonal = (workspace: AgentWorkspace, input: DocToCreateAsAgent) =>
  Effect.gen(function* () {
    // Agents are told of no folders in Personal, so this one is a Space's.
    if (input.folderId !== undefined && input.folderId !== null) {
      return yield* new SpaceFolderNotFound();
    }
    const title = yield* titleOrFail(input.title ?? "");
    const { member } = workspace;
    return yield* inTransaction(drizzleOf(yield* Database), (tx) =>
      Effect.gen(function* () {
        const known = yield* lockToCreate(tx, workspace, input, lockActor(tx, member));
        if (known !== null) {
          return { doc: known, affectedUserIds: [] };
        }
        const doc = yield* insertDoc(tx, {
          id: input.id,
          workspaceId: member.workspaceId,
          ownerId: member.userId,
          folderId: null,
          spaceId: null,
          kind: input.kind,
          formatVersion: input.formatVersion,
          title,
        });
        return { doc, affectedUserIds: [member.userId] };
      }),
    );
  });

/**
 * `createDocInSpace` for a connected agent, or `createDoc` in Personal. Asked
 * again with the same `id`, it makes nothing more: it answers the doc it made
 * before while the agent may read that, wherever it is now, else
 * {@link AgentDocMadeBefore}. Two at once wait for each other at the person's
 * member row.
 */
export const createDocAsAgent = (
  workspace: AgentWorkspace,
  place: AgentDocPlace,
  input: DocToCreateAsAgent,
) =>
  Effect.gen(function* () {
    if (place === "personal") {
      return yield* createInPersonal(workspace, input);
    }
    if (!isTheirs(workspace, place)) {
      return yield* new NoSpaceAccess();
    }
    return yield* createDocInSpaceChecked(place, input, (tx, locking) =>
      lockToCreate(tx, workspace, input, locking),
    );
  }).pipe(Effect.withSpan("createDocAsAgent"));

/**
 * Deletes the notes of what agents did over a month ago, the oldest
 * first and at most {@link sweepPerRun}; answers how many. No app sends a call
 * again after so long, and a doc that is still there is found without one.
 */
export const sweepAgentWritesDone = Effect.gen(function* () {
  const drizzle = drizzleOf(yield* Database);
  const old = drizzle
    .select({ id: agentWritesDone.id })
    .from(agentWritesDone)
    .where(lt(agentWritesDone.createdAt, sql`now() - interval '30 days'`))
    .orderBy(agentWritesDone.createdAt)
    .limit(sweepPerRun)
    .for("update", { skipLocked: true });
  const removed = yield* drizzle
    .delete(agentWritesDone)
    .where(inArray(agentWritesDone.id, old))
    .returning({ id: agentWritesDone.id })
    .pipe(Effect.mapError(toDatabaseError));
  return removed.length;
}).pipe(Effect.withSpan("sweepAgentWritesDone"));
