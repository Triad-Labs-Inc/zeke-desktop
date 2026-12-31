import { canEditWithDocRole } from "@zeke/shared/docRules";
import { and, asc, desc, eq, inArray, isNotNull, isNull, lt, type SQL, sql } from "drizzle-orm";
import { Effect, Schema } from "effect";
import {
  Database,
  type DatabaseError,
  drizzleOf,
  inTransaction,
  type Transaction,
  toDatabaseError,
} from "./Database.ts";
import { type DocAccess, DocRoleNotAllowed, lockDocForEdit, NoDocAccess } from "./docs.ts";
import { readAudience } from "./docReads.ts";
import { DocPlaceChanged } from "./placeOrder.ts";
import {
  agentConnections,
  agentWritesDone,
  docAgentRunCalls,
  docAgentRuns,
  docs,
  users,
} from "./schema.ts";
import type { NotAWorkspaceMember } from "./workspaces.ts";
import { uuidShape } from "./workspaces.ts";

/**
 * What agents changed in a Space's docs, so that everyone there sees it and
 * any editor can undo it. Any other doc is
 * `NoDocAccess` here.
 *
 * The text of a doc is changed in its room, not here, so each change is in
 * two steps: a call is written down before the room is asked
 * ({@link openDocAgentCall}), and what the room did is settled after
 * ({@link settleDocAgentWork}). Settling asks for no edit right again and
 * skips what is settled: the doc already changed, and the record has to say
 * so whoever lost their access meanwhile and however often it is told.
 *
 * What changed is JSON only the server's caller reads. Everything here is
 * scoped by the doc of a `DocAccess`.
 */

/** Older runs are forgotten: what they changed stays, and can no longer be undone here. */
export const docAgentMaxRunsPerDoc = 30;
export const docAgentMaxBytesPerDoc = 8 * 1024 * 1024;
/** One run takes no more changes past either, since they could not be undone together. */
export const docAgentMaxBytesPerRun = 4 * 1024 * 1024;
export const docAgentMaxCallsPerRun = 500;

/** How long a call may be on its way to the room and back. */
const callInFlight = sql`interval '1 minute'`;
/** After this long an unsettled call is worth asking the room for. */
const callIsLate = sql`interval '5 seconds'`;

/** The run is not on this doc: an id that is not a uuid, of another doc, or one no longer kept. */
export class DocAgentRunNotFound extends Schema.TaggedError<
  DocAgentRunNotFound,
  { readonly brand: unique symbol }
>()("DocAgentRunNotFound", {}) {}

/** The run changed as much as can be undone at once. */
export class DocAgentRunFull extends Schema.TaggedError<
  DocAgentRunFull,
  { readonly brand: unique symbol }
>()("DocAgentRunFull", {}) {}

/** Someone else's call has this id. */
export class DocAgentCallIdTaken extends Schema.TaggedError<
  DocAgentCallIdTaken,
  { readonly brand: unique symbol }
>()("DocAgentCallIdTaken", {}) {}

export interface DocAgentPerson {
  readonly userId: string;
  readonly name: string;
}

export interface DocAgentRunRow {
  readonly id: string;
  readonly runKey: string;
  readonly agent: string;
  readonly person: DocAgentPerson | null;
  readonly summary: string;
  readonly changedAt: Date;
  readonly undone: {
    readonly result: string;
    readonly at: Date;
    readonly by: DocAgentPerson | null;
    readonly editors: ReadonlyArray<DocAgentPerson>;
    /** Whether someone who had edited what stays has no account any more. */
    readonly hasMissingEditor: boolean;
  } | null;
}

/** A call as the room did it. */
export interface DocAgentCallDone {
  readonly callId: string;
  readonly runId: string;
  readonly seq: number;
  readonly title: { readonly before: string; readonly after: string } | null;
  /** The JSON to keep; `isRenamed` says whether the title it gave is the doc's. */
  readonly changes: (isRenamed: boolean) => string;
}

/** An Undo as the room did it. */
export interface DocAgentUndoDone {
  readonly runId: string;
  readonly userId: string;
  /** The title to put back, if the doc still has the one the Undo read. */
  readonly title: { readonly read: string; readonly back: string } | null;
  readonly result: (isTitleBack: boolean) => string;
  readonly marks: string;
  readonly editorIds: ReadonlyArray<string>;
  /** Other runs' changes and marks, with the ids blocks have since this Undo. */
  readonly followChanges: (changes: string) => string;
  readonly followMarks: (marks: string) => string;
}

const byteLengthOf = (text: string): number => new TextEncoder().encode(text).length;

const requireSpaceDoc = ({ spaceId }: DocAccess) =>
  spaceId !== null ? Effect.void : Effect.fail(new NoDocAccess());

/** The doc's row locked and the right to edit it read again, for a doc agents may change only. */
const lockSpaceDocForEdit = (tx: Transaction, access: DocAccess) =>
  Effect.gen(function* () {
    yield* requireSpaceDoc(access);
    const locked = yield* lockDocForEdit(tx, access);
    yield* requireSpaceDoc(locked);
    return locked;
  });

const isRunOf = (access: DocAccess) =>
  and(eq(docAgentRuns.docId, access.docId), eq(docAgentRuns.workspaceId, access.workspaceId));

const isCallOf = (access: DocAccess) =>
  and(
    eq(docAgentRunCalls.docId, access.docId),
    eq(docAgentRunCalls.workspaceId, access.workspaceId),
  );

const isDocOf = (access: DocAccess) =>
  and(eq(docs.workspaceId, access.workspaceId), eq(docs.id, access.docId));

/** Locks the doc's row, asking for no right; `undefined` once the doc is gone. */
const lockDoc = (tx: Transaction, access: DocAccess) =>
  tx
    .select({ title: docs.title })
    .from(docs)
    .where(isDocOf(access))
    .for("update")
    .pipe(
      Effect.mapError(toDatabaseError),
      Effect.map(([row]) => row),
    );

const titleOf = (tx: Transaction, access: DocAccess) =>
  tx
    .select({ title: docs.title })
    .from(docs)
    .where(isDocOf(access))
    .pipe(
      Effect.mapError(toDatabaseError),
      Effect.map(([row]) => row?.title ?? ""),
    );

const readLockedDoc = (tx: Transaction, access: DocAccess) =>
  Effect.gen(function* () {
    const { formatVersion, readAtMicros, spaceId } = yield* lockSpaceDocForEdit(tx, access);
    return { read: { title: yield* titleOf(tx, access), formatVersion, readAtMicros }, spaceId };
  });

const connectedRunKeyPrefix = "agent:";

/** The run key of a connection's calls, which {@link noteAgentWrites} knows them by. */
export const connectedAgentRunKey = (connectionId: string, turn: number) =>
  `${connectedRunKeyPrefix}${connectionId}:${turn}`;

/**
 * Notes those of the calls `which` finds that are a connected agent's: the room
 * did them, their record is about to go, and the room forgets them too. Studio
 * gives its own run keys, so a key counts only for a connection of the run's
 * own person. Answers how many it noted.
 */
const noteAgentWrites = (tx: Transaction, which: SQL | undefined) =>
  tx
    .insert(agentWritesDone)
    .select(
      tx
        .select({
          id: docAgentRunCalls.callId,
          workspaceId: docAgentRunCalls.workspaceId,
          connectionId: agentConnections.id,
          createdAt: sql<Date>`now()`.as("created_at"),
        })
        .from(docAgentRunCalls)
        .innerJoin(docAgentRuns, eq(docAgentRuns.id, docAgentRunCalls.runId))
        .innerJoin(
          agentConnections,
          and(
            eq(agentConnections.userId, docAgentRuns.userId),
            sql`starts_with(${docAgentRuns.runKey}, ${connectedRunKeyPrefix}::text || ${agentConnections.id} || ':')`,
          ),
        )
        .where(which)
        .orderBy(agentConnections.id)
        // One that is ending meanwhile is waited for and passed over: its notes go with it.
        .for("key share", { of: agentConnections }),
    )
    .onConflictDoNothing()
    .returning({ id: agentWritesDone.id })
    .pipe(
      Effect.mapError(toDatabaseError),
      Effect.map((noted) => noted.length),
    );

/** Forgets runs whose every call is settled. */
const forgetRuns = (tx: Transaction, access: DocAccess, runIds: ReadonlyArray<string>) =>
  Effect.gen(function* () {
    if (runIds.length === 0) return;
    yield* noteAgentWrites(tx, and(isCallOf(access), inArray(docAgentRunCalls.runId, [...runIds])));
    yield* tx
      .delete(docAgentRuns)
      .where(and(isRunOf(access), inArray(docAgentRuns.id, [...runIds])))
      .pipe(Effect.mapError(toDatabaseError));
  });

/** Forgets the runs past the latest `runs` of the doc's; one with a call on its way stays. */
const forgetOldRuns = (tx: Transaction, access: DocAccess, runs: number) =>
  Effect.gen(function* () {
    const old = yield* tx
      .select({
        id: docAgentRuns.id,
        isWaiting: sql<boolean>`exists (
          select 1 from ${docAgentRunCalls}
          where ${docAgentRunCalls.runId} = ${docAgentRuns.id} and ${docAgentRunCalls.seq} is null
        )`,
      })
      .from(docAgentRuns)
      .where(isRunOf(access))
      .orderBy(desc(docAgentRuns.changedAt), desc(docAgentRuns.id))
      .offset(runs)
      .pipe(Effect.mapError(toDatabaseError));
    yield* forgetRuns(
      tx,
      access,
      old.flatMap(({ id, isWaiting }) => (isWaiting ? [] : [id])),
    );
  });

/** What the room is told of the doc, as read when the person's right to edit it was. */
export interface DocAgentDocRead {
  readonly title: string;
  readonly formatVersion: number;
  /** `DocAccess.readAtMicros`. */
  readonly readAtMicros: number;
}

export interface DocAgentCallOpened extends DocAgentDocRead {
  readonly runId: string;
  /**
   * What the call changed, once it is settled. The room must not be asked for
   * it again: it forgets old calls, and would do it anew with no record of it.
   */
  readonly settledChanges: string | null;
}

/**
 * Writes down that the person's agent is about to change the doc, and answers
 * the run the call is of. A call sent again finds its run; one whose run was
 * undone before the room did it goes to a new run. `spaceId` is the Space the
 * change is meant for: `DocPlaceChanged` once the doc is in another, whoever
 * may edit there, unless the call was settled before and changes nothing now.
 */
export const openDocAgentCall = (
  access: DocAccess,
  input: DocAgentCallToOpen,
): Effect.Effect<DocAgentCallOpened, OpenDocAgentCallError, Database> =>
  openDocAgentCallChecked(access, input, (_, locking) => locking);

export interface DocAgentCallToOpen {
  readonly callId: string;
  readonly runKey: string;
  readonly agent: string;
  readonly spaceId: string;
}

type DocLocking = ReturnType<typeof readLockedDoc>;

type OpenDocAgentCallError =
  | DocAgentRunFull
  | DocAgentCallIdTaken
  | DocPlaceChanged
  | DocRoleNotAllowed
  | NoDocAccess
  | NotAWorkspaceMember
  | DatabaseError;

/**
 * {@link openDocAgentCall} with a say in how it takes its locks, those of the
 * person's member row and the doc: when `lock` fails, no call is written down.
 * `index.ts` does not export it.
 */
export const openDocAgentCallChecked = <E>(
  access: DocAccess,
  input: DocAgentCallToOpen,
  lock: (tx: Transaction, locking: DocLocking) => Effect.Effect<Effect.Success<DocLocking>, E>,
): Effect.Effect<DocAgentCallOpened, OpenDocAgentCallError | E, Database> =>
  Effect.gen(function* () {
    const drizzle = drizzleOf(yield* Database);
    return yield* inTransaction(drizzle, (tx) =>
      Effect.gen(function* () {
        const { read: doc, spaceId } = yield* lock(tx, readLockedDoc(tx, access));
        const [known] = yield* tx
          .select({
            runId: docAgentRunCalls.runId,
            changes: docAgentRunCalls.changes,
            userId: docAgentRuns.userId,
            undoneAt: docAgentRuns.undoneAt,
          })
          .from(docAgentRunCalls)
          .innerJoin(docAgentRuns, eq(docAgentRuns.id, docAgentRunCalls.runId))
          .where(and(isCallOf(access), eq(docAgentRunCalls.callId, input.callId)))
          .pipe(Effect.mapError(toDatabaseError));
        if (known !== undefined && known.userId !== access.userId) {
          return yield* new DocAgentCallIdTaken();
        }
        if (known !== undefined && known.changes !== null) {
          return { ...doc, runId: known.runId, settledChanges: known.changes };
        }
        if (spaceId !== input.spaceId.toLowerCase()) {
          return yield* new DocPlaceChanged();
        }
        if (known !== undefined && known.undoneAt === null) {
          return { ...doc, runId: known.runId, settledChanges: null };
        }

        const [open] = yield* tx
          .select({ id: docAgentRuns.id })
          .from(docAgentRuns)
          .where(
            and(
              isRunOf(access),
              eq(docAgentRuns.userId, access.userId),
              eq(docAgentRuns.runKey, input.runKey),
              isNull(docAgentRuns.undoneAt),
            ),
          )
          .pipe(Effect.mapError(toDatabaseError));
        let runId = open?.id;
        if (runId === undefined) {
          yield* forgetOldRuns(tx, access, docAgentMaxRunsPerDoc - 1);
          const [made] = yield* tx
            .insert(docAgentRuns)
            .values({
              workspaceId: access.workspaceId,
              docId: access.docId,
              userId: access.userId,
              runKey: input.runKey,
              agent: input.agent,
            })
            .returning({ id: docAgentRuns.id })
            .pipe(Effect.mapError(toDatabaseError));
          if (made === undefined) {
            return yield* Effect.die(new Error("An agent's run was not inserted."));
          }
          runId = made.id;
        } else {
          const [size] = yield* tx
            .select({
              calls: sql<number>`count(*)::int`,
              bytes: sql<number>`coalesce(sum(${docAgentRunCalls.byteLength}), 0)::int`,
            })
            .from(docAgentRunCalls)
            .where(eq(docAgentRunCalls.runId, runId))
            .pipe(Effect.mapError(toDatabaseError));
          if (
            (size?.calls ?? 0) >= docAgentMaxCallsPerRun ||
            (size?.bytes ?? 0) >= docAgentMaxBytesPerRun
          ) {
            return yield* new DocAgentRunFull();
          }
        }
        yield* tx
          .insert(docAgentRunCalls)
          .values({
            docId: access.docId,
            callId: input.callId,
            workspaceId: access.workspaceId,
            runId,
          })
          .onConflictDoUpdate({
            target: [docAgentRunCalls.docId, docAgentRunCalls.callId],
            set: { runId, createdAt: sql`now()` },
          })
          .pipe(Effect.mapError(toDatabaseError));
        return { ...doc, runId, settledChanges: null };
      }),
    );
  }).pipe(Effect.withSpan("openDocAgentCall"));

/**
 * Forgets calls that are not settled, and a run that has no other. The room did
 * not do them, or, with `areDone`, did them for a run that is gone: a connected
 * agent's are noted then, and the answer is whether any was. With `onlyOld`,
 * only those that can no longer be on their way to the room.
 */
export const dropDocAgentCalls = (
  access: DocAccess,
  callIds: ReadonlyArray<string>,
  options: { readonly onlyOld?: boolean; readonly areDone?: boolean } = {},
): Effect.Effect<boolean, DatabaseError, Database> =>
  Effect.gen(function* () {
    if (callIds.length === 0) return false;
    const drizzle = drizzleOf(yield* Database);
    return yield* inTransaction(drizzle, (tx) =>
      Effect.gen(function* () {
        // As opening a call does: a run must not go while a call is being added to it.
        yield* lockDoc(tx, access);
        const areToGo = and(
          isCallOf(access),
          inArray(docAgentRunCalls.callId, [...callIds]),
          isNull(docAgentRunCalls.seq),
          options.onlyOld === true
            ? lt(docAgentRunCalls.createdAt, sql`now() - ${callInFlight}`)
            : undefined,
        );
        const noted = options.areDone === true ? yield* noteAgentWrites(tx, areToGo) : 0;
        const dropped = yield* tx
          .delete(docAgentRunCalls)
          .where(areToGo)
          .returning({ runId: docAgentRunCalls.runId })
          .pipe(Effect.mapError(toDatabaseError));
        if (dropped.length === 0) return false;
        yield* tx
          .delete(docAgentRuns)
          .where(
            and(
              isRunOf(access),
              inArray(
                docAgentRuns.id,
                dropped.map(({ runId }) => runId),
              ),
              sql`not exists (select 1 from ${docAgentRunCalls} where ${docAgentRunCalls.runId} = ${docAgentRuns.id})`,
            ),
          )
          .pipe(Effect.mapError(toDatabaseError));
        return noted > 0;
      }),
    );
  }).pipe(Effect.withSpan("dropDocAgentCalls"));

/** What is on record of a call: `unsettled` while it is not known here what the room did. */
export type DocAgentCallRecord =
  | { readonly kind: "settled" }
  | { readonly kind: "unsettled"; readonly isInFlight: boolean }
  | { readonly kind: "none" };

/** What is on record of the person's own call; somebody else's is `none`, as one that never was. */
export const readDocAgentCall = (
  access: DocAccess,
  callId: string,
): Effect.Effect<DocAgentCallRecord, NoDocAccess | DatabaseError, Database> =>
  Effect.gen(function* () {
    yield* requireSpaceDoc(access);
    if (!uuidShape.test(callId)) return { kind: "none" } as const;
    const [call] = yield* drizzleOf(yield* Database)
      .select({
        seq: docAgentRunCalls.seq,
        isInFlight: sql<boolean>`${docAgentRunCalls.createdAt} >= now() - ${callInFlight}`,
      })
      .from(docAgentRunCalls)
      .innerJoin(docAgentRuns, eq(docAgentRuns.id, docAgentRunCalls.runId))
      .where(
        and(
          isCallOf(access),
          eq(docAgentRunCalls.callId, callId),
          eq(docAgentRuns.userId, access.userId),
        ),
      )
      .pipe(Effect.mapError(toDatabaseError));
    if (call === undefined) return { kind: "none" } as const;
    return call.seq === null
      ? ({ kind: "unsettled", isInFlight: call.isInFlight } as const)
      : ({ kind: "settled" } as const);
  }).pipe(Effect.withSpan("readDocAgentCall"));

export interface DocAgentWorkSettled {
  readonly title: string;
  readonly isRenamed: boolean;
  /** Whether anything was not settled before. */
  readonly isChanged: boolean;
  /** Everyone who has the doc, for the live notice. */
  readonly audienceUserIds: ReadonlyArray<string>;
}

/**
 * Settles what the room did: `calls`, and then `undos`, each oldest first.
 * What is settled already, or no longer kept, is skipped. `summarize` makes a run's summary
 * from the changes of its calls, oldest first.
 */
export const settleDocAgentWork = (
  access: DocAccess,
  done: {
    readonly calls: ReadonlyArray<DocAgentCallDone>;
    readonly undos: ReadonlyArray<DocAgentUndoDone>;
  },
  summarize: (changes: ReadonlyArray<string>) => string,
): Effect.Effect<DocAgentWorkSettled, NoDocAccess | DatabaseError, Database> =>
  Effect.gen(function* () {
    const drizzle = drizzleOf(yield* Database);
    return yield* inTransaction(drizzle, (tx) =>
      Effect.gen(function* () {
        const doc = yield* lockDoc(tx, access);
        if (doc === undefined) {
          return yield* new NoDocAccess();
        }
        let { title } = doc;
        const changedRuns = new Set<string>();
        for (const call of done.calls) {
          const isRenamed = call.title !== null && call.title.before === title;
          const changes = call.changes(isRenamed);
          const settled = yield* tx
            .update(docAgentRunCalls)
            .set({ seq: call.seq, changes, byteLength: byteLengthOf(changes) })
            .where(
              and(
                isCallOf(access),
                eq(docAgentRunCalls.callId, call.callId),
                eq(docAgentRunCalls.runId, call.runId),
                isNull(docAgentRunCalls.seq),
              ),
            )
            .returning({ runId: docAgentRunCalls.runId })
            .pipe(Effect.mapError(toDatabaseError));
          if (settled.length === 0) continue;
          changedRuns.add(call.runId);
          if (isRenamed && call.title !== null) title = call.title.after;
        }
        for (const runId of changedRuns) {
          const rows = yield* tx
            .select({ changes: docAgentRunCalls.changes })
            .from(docAgentRunCalls)
            .where(and(eq(docAgentRunCalls.runId, runId), isNotNull(docAgentRunCalls.seq)))
            .orderBy(asc(docAgentRunCalls.seq))
            .pipe(Effect.mapError(toDatabaseError));
          yield* tx
            .update(docAgentRuns)
            .set({
              summary: summarize(
                rows.flatMap(({ changes }) => (changes === null ? [] : [changes])),
              ),
              changedAt: sql`now()`,
            })
            .where(and(isRunOf(access), eq(docAgentRuns.id, runId)))
            .pipe(Effect.mapError(toDatabaseError));
        }
        if (changedRuns.size > 0) {
          yield* forgetLargeRuns(tx, access, [...changedRuns]);
        }

        let hasUndone = false;
        for (const undo of done.undos) {
          const isTitleBack = undo.title !== null && undo.title.read === title;
          const settled = yield* tx
            .update(docAgentRuns)
            .set({
              undoneAt: sql`now()`,
              undoneByUserId: sql`(select ${users.id} from ${users} where ${users.id} = ${undo.userId})`,
              undone: undo.result(isTitleBack),
              undoneMarks: undo.marks,
              undoneEditorIds: [...undo.editorIds],
            })
            .where(
              and(isRunOf(access), eq(docAgentRuns.id, undo.runId), isNull(docAgentRuns.undoneAt)),
            )
            .returning({ id: docAgentRuns.id })
            .pipe(Effect.mapError(toDatabaseError));
          if (settled.length === 0) continue;
          hasUndone = true;
          if (isTitleBack && undo.title !== null) title = undo.title.back;
          yield* followInOthers(tx, access, undo);
        }
        if (title !== doc.title) {
          yield* tx
            .update(docs)
            .set({ title })
            .where(isDocOf(access))
            .pipe(Effect.mapError(toDatabaseError));
        }
        const isChanged = changedRuns.size > 0 || hasUndone;
        return {
          title,
          isRenamed: title !== doc.title,
          isChanged,
          audienceUserIds: isChanged
            ? yield* readAudience(tx, access.workspaceId, access.docId)
            : [],
        };
      }),
    );
  }).pipe(Effect.withSpan("settleDocAgentWork"));

/** Forgets the doc's oldest runs until what is kept fits; never one of `runIds`, nor one with a call on its way. */
const forgetLargeRuns = (tx: Transaction, access: DocAccess, runIds: ReadonlyArray<string>) =>
  Effect.gen(function* () {
    const sizes = yield* tx
      .select({
        runId: docAgentRunCalls.runId,
        bytes: sql<number>`coalesce(sum(${docAgentRunCalls.byteLength}), 0)::int`,
        isWaiting: sql<boolean>`bool_or(${docAgentRunCalls.seq} is null)`,
      })
      .from(docAgentRunCalls)
      .innerJoin(docAgentRuns, eq(docAgentRuns.id, docAgentRunCalls.runId))
      .where(isCallOf(access))
      .groupBy(docAgentRunCalls.runId, docAgentRuns.changedAt)
      .orderBy(asc(docAgentRuns.changedAt))
      .pipe(Effect.mapError(toDatabaseError));
    let total = sizes.reduce((sum, { bytes }) => sum + bytes, 0);
    const gone: Array<string> = [];
    for (const { runId, bytes, isWaiting } of sizes) {
      if (total <= docAgentMaxBytesPerDoc) break;
      if (isWaiting || runIds.includes(runId)) continue;
      gone.push(runId);
      total -= bytes;
    }
    yield* forgetRuns(tx, access, gone);
  });

/** What is on record of the doc's other runs, brought up to where `undo` left the doc. */
const followInOthers = (tx: Transaction, access: DocAccess, undo: DocAgentUndoDone) =>
  Effect.gen(function* () {
    const calls = yield* tx
      .select({
        callId: docAgentRunCalls.callId,
        runId: docAgentRunCalls.runId,
        changes: docAgentRunCalls.changes,
      })
      .from(docAgentRunCalls)
      .where(and(isCallOf(access), isNotNull(docAgentRunCalls.seq)))
      .pipe(Effect.mapError(toDatabaseError));
    for (const { callId, runId, changes } of calls) {
      if (changes === null || runId === undo.runId) continue;
      const now = undo.followChanges(changes);
      if (now === changes) continue;
      yield* tx
        .update(docAgentRunCalls)
        .set({ changes: now, byteLength: byteLengthOf(now) })
        .where(and(isCallOf(access), eq(docAgentRunCalls.callId, callId)))
        .pipe(Effect.mapError(toDatabaseError));
    }
    const undone = yield* tx
      .select({ id: docAgentRuns.id, marks: docAgentRuns.undoneMarks })
      .from(docAgentRuns)
      .where(and(isRunOf(access), isNotNull(docAgentRuns.undoneMarks)))
      .pipe(Effect.mapError(toDatabaseError));
    for (const { id, marks } of undone) {
      if (marks === null || id === undo.runId) continue;
      const now = undo.followMarks(marks);
      if (now === marks) continue;
      yield* tx
        .update(docAgentRuns)
        .set({ undoneMarks: now })
        .where(and(isRunOf(access), eq(docAgentRuns.id, id)))
        .pipe(Effect.mapError(toDatabaseError));
    }
  });

type RunsDb = Transaction | ReturnType<typeof drizzleOf>;

/** The doc's runs that changed something, the latest first, or the one with `runId`. */
export const docAgentRunsQuery = (db: RunsDb, access: DocAccess, runId?: string) =>
  db
    .select({
      id: docAgentRuns.id,
      runKey: docAgentRuns.runKey,
      agent: docAgentRuns.agent,
      userId: docAgentRuns.userId,
      summary: docAgentRuns.summary,
      changedAt: docAgentRuns.changedAt,
      undone: docAgentRuns.undone,
      undoneAt: docAgentRuns.undoneAt,
      undoneByUserId: docAgentRuns.undoneByUserId,
      undoneEditorIds: docAgentRuns.undoneEditorIds,
    })
    .from(docAgentRuns)
    .where(
      and(
        isRunOf(access),
        isNotNull(docAgentRuns.summary),
        runId === undefined ? undefined : eq(docAgentRuns.id, runId),
      ),
    )
    .orderBy(desc(docAgentRuns.changedAt), desc(docAgentRuns.id));

const readRuns = (db: RunsDb, access: DocAccess, runId?: string) =>
  Effect.gen(function* () {
    const rows = yield* docAgentRunsQuery(db, access, runId).pipe(Effect.mapError(toDatabaseError));
    const people = yield* readPeople(
      db,
      rows.flatMap(({ userId, undoneByUserId, undoneEditorIds }) => [
        userId,
        undoneByUserId,
        ...undoneEditorIds,
      ]),
    );
    const personOf = (userId: string | null) =>
      userId === null ? null : (people.get(userId) ?? null);
    return rows.map((row): DocAgentRunRow => {
      const editors = row.undoneEditorIds.flatMap((id) => personOf(id) ?? []);
      return {
        id: row.id,
        runKey: row.runKey,
        agent: row.agent,
        person: personOf(row.userId),
        summary: row.summary ?? "",
        changedAt: row.changedAt,
        undone:
          row.undone === null || row.undoneAt === null
            ? null
            : {
                result: row.undone,
                at: row.undoneAt,
                by: personOf(row.undoneByUserId),
                editors,
                hasMissingEditor: editors.length < row.undoneEditorIds.length,
              },
      };
    });
  });

const readPeople = (db: RunsDb, userIds: ReadonlyArray<string | null>) =>
  Effect.gen(function* () {
    const ids = [...new Set(userIds.filter((id) => id !== null))];
    if (ids.length === 0) return new Map<string, DocAgentPerson>();
    const rows = yield* db
      .select({ userId: users.id, name: users.name })
      .from(users)
      .where(inArray(users.id, ids))
      .pipe(Effect.mapError(toDatabaseError));
    return new Map(rows.map((row) => [row.userId, row]));
  });

/**
 * The names of people who wrote in the doc, by the user ids its room gave;
 * in the order given, without accounts that are gone.
 */
export const readDocAgentPeople = (
  access: DocAccess,
  userIds: ReadonlyArray<string>,
): Effect.Effect<ReadonlyArray<DocAgentPerson>, NoDocAccess | DatabaseError, Database> =>
  Effect.gen(function* () {
    yield* requireSpaceDoc(access);
    const people = yield* readPeople(drizzleOf(yield* Database), userIds);
    return userIds.flatMap((id) => people.get(id) ?? []);
  }).pipe(Effect.withSpan("readDocAgentPeople"));

/** The doc's runs, the latest first, and its calls that should be settled by now and are not. */
export const listDocAgentRuns = (
  access: DocAccess,
): Effect.Effect<
  { readonly runs: ReadonlyArray<DocAgentRunRow>; readonly lateCallIds: ReadonlyArray<string> },
  NoDocAccess | DatabaseError,
  Database
> =>
  Effect.gen(function* () {
    yield* requireSpaceDoc(access);
    const drizzle = drizzleOf(yield* Database);
    const late = yield* drizzle
      .select({ callId: docAgentRunCalls.callId })
      .from(docAgentRunCalls)
      .where(
        and(
          isCallOf(access),
          isNull(docAgentRunCalls.seq),
          lt(docAgentRunCalls.createdAt, sql`now() - ${callIsLate}`),
        ),
      )
      .pipe(Effect.mapError(toDatabaseError));
    return {
      runs: yield* readRuns(drizzle, access),
      lateCallIds: late.map(({ callId }) => callId),
    };
  }).pipe(Effect.withSpan("listDocAgentRuns"));

export interface DocAgentRunDetailRow {
  readonly run: DocAgentRunRow;
  /** The changes of its calls, oldest first; none of one that was undone. */
  readonly changes: ReadonlyArray<string>;
  /** Where what stays is, of a run that was undone. */
  readonly undoneMarks: string | null;
}

export const getDocAgentRun = (
  access: DocAccess,
  runId: string,
): Effect.Effect<
  DocAgentRunDetailRow,
  DocAgentRunNotFound | NoDocAccess | DatabaseError,
  Database
> =>
  Effect.gen(function* () {
    yield* requireSpaceDoc(access);
    if (!uuidShape.test(runId)) {
      return yield* new DocAgentRunNotFound();
    }
    const drizzle = drizzleOf(yield* Database);
    const [run] = yield* readRuns(drizzle, access, runId);
    if (run === undefined) {
      return yield* new DocAgentRunNotFound();
    }
    if (run.undone !== null) {
      const [row] = yield* drizzle
        .select({ marks: docAgentRuns.undoneMarks })
        .from(docAgentRuns)
        .where(and(isRunOf(access), eq(docAgentRuns.id, runId)))
        .pipe(Effect.mapError(toDatabaseError));
      return { run, changes: [], undoneMarks: row?.marks ?? null };
    }
    const calls = yield* drizzle
      .select({ changes: docAgentRunCalls.changes })
      .from(docAgentRunCalls)
      .where(
        and(isCallOf(access), eq(docAgentRunCalls.runId, run.id), isNotNull(docAgentRunCalls.seq)),
      )
      .orderBy(asc(docAgentRunCalls.seq))
      .pipe(Effect.mapError(toDatabaseError));
    return {
      run,
      changes: calls.flatMap(({ changes }) => (changes === null ? [] : [changes])),
      undoneMarks: null,
    };
  }).pipe(Effect.withSpan("getDocAgentRun"));

/** What the room needs to undo a run. */
export interface DocAgentUndoInput extends DocAgentDocRead {
  readonly isUndone: boolean;
  /** Every settled call on the doc, of the runs that were undone too, oldest first. */
  readonly calls: ReadonlyArray<{
    readonly callId: string;
    readonly runId: string;
    readonly seq: number;
    readonly changes: string;
  }>;
  readonly undoneRunIds: ReadonlyArray<string>;
}

/** Reads what undoing `runId` takes, for someone who may edit the doc now. */
export const readDocAgentUndo = (
  access: DocAccess,
  runId: string,
): Effect.Effect<
  DocAgentUndoInput,
  DocAgentRunNotFound | DocRoleNotAllowed | NoDocAccess | NotAWorkspaceMember | DatabaseError,
  Database
> =>
  Effect.gen(function* () {
    yield* requireSpaceDoc(access);
    if (!canEditWithDocRole(access.docRole)) {
      return yield* new DocRoleNotAllowed();
    }
    if (!uuidShape.test(runId)) {
      return yield* new DocAgentRunNotFound();
    }
    const drizzle = drizzleOf(yield* Database);
    return yield* inTransaction(drizzle, (tx) =>
      Effect.gen(function* () {
        const { read: doc } = yield* readLockedDoc(tx, access);
        const runs = yield* tx
          .select({ id: docAgentRuns.id, undoneAt: docAgentRuns.undoneAt })
          .from(docAgentRuns)
          .where(isRunOf(access))
          .pipe(Effect.mapError(toDatabaseError));
        const run = runs.find(({ id }) => id === runId.toLowerCase());
        if (run === undefined) {
          return yield* new DocAgentRunNotFound();
        }
        const undoneRunIds = runs.flatMap(({ id, undoneAt }) => (undoneAt === null ? [] : [id]));
        if (run.undoneAt !== null) {
          return { ...doc, isUndone: true, calls: [], undoneRunIds };
        }
        const calls = yield* tx
          .select({
            callId: docAgentRunCalls.callId,
            runId: docAgentRunCalls.runId,
            seq: docAgentRunCalls.seq,
            changes: docAgentRunCalls.changes,
          })
          .from(docAgentRunCalls)
          .where(and(isCallOf(access), isNotNull(docAgentRunCalls.seq)))
          .orderBy(asc(docAgentRunCalls.seq))
          .pipe(Effect.mapError(toDatabaseError));
        return {
          ...doc,
          isUndone: false,
          calls: calls.flatMap(({ seq, changes, ...call }) =>
            seq === null || changes === null ? [] : [{ ...call, seq, changes }],
          ),
          undoneRunIds,
        };
      }),
    );
  }).pipe(Effect.withSpan("readDocAgentUndo"));
