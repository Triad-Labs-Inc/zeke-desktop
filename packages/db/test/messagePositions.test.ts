import { assert, describe, it } from "@effect/vitest";
import { sql } from "drizzle-orm";
import { Cause, Clock, Effect, Exit, Fiber } from "effect";
import { drizzleOf, inTransaction, toDatabaseError } from "../src/Database.ts";
import { microsTs } from "../src/historyBand.ts";
import {
  addConversationPeople,
  backfillMessagePositions,
  createChannel,
  createWorkspace,
  Database,
  deleteMessage,
  editMessage,
  findChannelAccess,
  findWorkspaceMember,
  sendMessage,
  setReaction,
  startConversation,
} from "../src/index.ts";
import {
  checkedPosition,
  copiedPositions,
  largestPositionStatement,
  livePositionSql,
  mendWalkStatement,
  outsideBandStatement,
} from "../src/messagePositions.ts";
import {
  addWorkspaceMemberForTests,
  channelRowsForTests,
  clearMessagePositionForTests,
  expirePositionLeaseForTests,
  forgetPositionsForTests,
  markOrphanBandRowsForTests,
  positionOrderForTests,
  insertMessagesForTests,
  positionStateForTests,
  setMessagePositionForTests,
  setMessageTimeForTests,
} from "../src/testing.ts";
import {
  analyzePlanDatabase,
  atLocalDatabase,
  atPlanDatabase,
  insertUser,
  planTestTimeout,
  timeout,
} from "./testDatabase.ts";

/**
 * Messages' positions (`messagePositions.ts`) against the real local
 * Postgres: the writers in channels made ready, the clamp against a clock
 * that goes back, the integers JavaScript holds exactly, copied rows'
 * even slots, and the backfill of a channel from before positions.
 */

/** A workspace with its owner, a member and someone else, and a channel of theirs. */
const makeTeam = Effect.gen(function* () {
  const owner = yield* insertUser("Owner");
  const workspace = yield* createWorkspace({ name: "Positions", userId: owner });
  const add = (name: string) =>
    Effect.gen(function* () {
      const userId = yield* insertUser(name);
      yield* addWorkspaceMemberForTests({ workspaceId: workspace.id, userId, role: "member" });
      return userId;
    });
  const member = yield* add("Member");
  const other = yield* add("Other");
  const memberOf = (userId: string) => findWorkspaceMember({ workspaceId: workspace.id, userId });
  const accessOf = (userId: string, channelId: string) =>
    Effect.flatMap(memberOf(userId), (workspaceMember) =>
      findChannelAccess(workspaceMember, channelId),
    );
  const channelId = (yield* createChannel(yield* memberOf(owner), {
    name: "positions",
    visibility: "public",
  })).id;
  const send = (text: string, options: { readonly parent?: string; readonly to?: string } = {}) =>
    Effect.flatMap(accessOf(owner, options.to ?? channelId), (access) =>
      sendMessage(access, {
        clientMessageId: crypto.randomUUID(),
        text,
        reply:
          options.parent === undefined
            ? null
            : { parentMessageId: options.parent, alsoInChannel: false },
      }),
    );
  return {
    workspaceId: workspace.id,
    owner,
    member,
    other,
    channelId,
    memberOf,
    accessOf,
    send,
  };
});

const rowsOf = (channelId: string) => channelRowsForTests(channelId);

/** Every row has a position, and ordering by position orders by sequence (rows come by sequence). */
const assertSequenceOrder = (
  rows: ReadonlyArray<{ readonly sequence: number; readonly position: number | null }>,
  label: string,
) => {
  assert.isAbove(rows.length, 0, label);
  const order = positionOrderForTests(rows);
  assert.isTrue(order.allPlaced, `${label}: every row has a position`);
  assert.isTrue(order.distinct, `${label}: no position twice`);
  assert.deepStrictEqual(order.byPosition, order.bySequence, `${label}: position order`);
};

/** Today's rule one row after another: `pos_i = greatest(2 * created_µs + 1, pos_{i-1} + 2)`. */
const stepRule = (micros: ReadonlyArray<string>) => {
  let previous = -1n;
  return micros.map((value) => {
    const c = 2n * BigInt(value) + 1n;
    const position = c > previous + 2n ? c : previous + 2n;
    previous = position;
    return Number(position);
  });
};

/** A clock at `millis`, with the live clock's sleeps (the pool's timeouts keep working). */
const clockAt = (live: Clock.Clock, millis: () => number): Clock.Clock => ({
  currentTimeMillisUnsafe: millis,
  currentTimeMillis: Effect.sync(millis),
  currentTimeNanosUnsafe: () => BigInt(millis()) * 1_000_000n,
  currentTimeNanos: Effect.sync(() => BigInt(millis()) * 1_000_000n),
  monotonicTimeNanosUnsafe: () => live.monotonicTimeNanosUnsafe(),
  monotonicTimeNanos: live.monotonicTimeNanos,
  sleep: (duration) => live.sleep(duration),
});

/**
 * Runs the backfill of `workspaceId` for exactly one batch: its clock's
 * milliseconds move a second at every read, past a budget of 1.5 seconds
 * after the batch.
 */
const oneBatch = (workspaceId: string, batchSize: number) =>
  Effect.gen(function* () {
    const live = yield* Clock.Clock;
    let now = Date.now();
    // Only the deadline's reads step: spans and the rest read the live nanoseconds.
    const stepped = () => {
      now += 1000;
      return now;
    };
    const stepping: Clock.Clock = {
      currentTimeMillisUnsafe: stepped,
      currentTimeMillis: Effect.sync(stepped),
      currentTimeNanosUnsafe: () => live.currentTimeNanosUnsafe(),
      currentTimeNanos: live.currentTimeNanos,
      monotonicTimeNanosUnsafe: () => live.monotonicTimeNanosUnsafe(),
      monotonicTimeNanos: live.monotonicTimeNanos,
      sleep: (duration) => live.sleep(duration),
    };
    return yield* backfillMessagePositions({
      budgetMillis: 1500,
      batchSize,
      onlyWorkspaceIds: [workspaceId],
    }).pipe(Effect.provideService(Clock.Clock, stepping));
  });

/** Whether checking `value` as a position dies. */
const dies = (value: string | number | bigint) =>
  Effect.gen(function* () {
    const exit = yield* Effect.exit(checkedPosition(value));
    return Exit.isFailure(exit) && Cause.hasDies(exit.cause);
  });

describe("messages' positions", () => {
  it.live(
    "sends and replies in a new channel take odd positions that rise in sequence order, also sent at once, by the clock",
    () =>
      atLocalDatabase(
        Effect.gen(function* () {
          const team = yield* makeTeam;
          const first = yield* team.send("first");
          yield* team.send("a reply", { parent: first.message.id });
          yield* Effect.all(
            Array.from({ length: 20 }, (_, index) => team.send(`at once ${index}`)),
            { concurrency: "unbounded" },
          );
          yield* team.send("last");
          const rows = yield* rowsOf(team.channelId);
          assert.lengthOf(rows, 23);
          assertSequenceOrder(rows, "the channel");
          assert.isTrue(rows.every((row) => (row.position ?? 0) % 2 === 1));
          // Twice the microseconds of now, plus one: within a minute of this clock.
          const last = rows.at(-1)?.position ?? 0;
          assert.isBelow(Math.abs((last - 1) / 2000 - Date.now()), 60_000);
        }),
      ),
    timeout * 3,
  );

  it.live("edits, deletes and reactions never move a position", () =>
    atLocalDatabase(
      Effect.gen(function* () {
        const team = yield* makeTeam;
        const kept = yield* team.send("kept");
        const edited = yield* team.send("edited");
        const deleted = yield* team.send("deleted");
        const before = yield* rowsOf(team.channelId);
        const access = yield* team.accessOf(team.owner, team.channelId);
        yield* editMessage(access, { messageId: edited.message.id, text: "edited again" });
        yield* setReaction(access, { messageId: kept.message.id, emoji: "👍", on: true });
        yield* deleteMessage(access, { messageId: deleted.message.id });
        yield* team.send("after");
        const after = yield* rowsOf(team.channelId);
        assert.deepStrictEqual(
          after.slice(0, 3).map((row) => [row.id, row.position]),
          before.map((row) => [row.id, row.position]),
        );
        assert.isNotNull(after[2]?.deletedAt);
        assertSequenceOrder(after, "after the changes");
      }),
    ),
  );

  it.live(
    "a clock that jumps back never gives a position below one written: the next is the largest plus 2",
    () =>
      atLocalDatabase(
        Effect.gen(function* () {
          const team = yield* makeTeam;
          const live = yield* Clock.Clock;
          const now = Date.now() + 60_000;
          const at = (millis: number) => (effect: Effect.Effect<unknown, unknown, Database>) =>
            effect.pipe(
              Effect.provideService(
                Clock.Clock,
                clockAt(live, () => millis),
              ),
            );
          yield* at(now)(team.send("on time"));
          // The server's clock jumps an hour back.
          yield* at(now - 3_600_000)(team.send("an hour back"));
          yield* at(now - 3_600_000)(team.send("still back"));
          yield* at(now + 1)(team.send("a moment later"));
          const positions = (yield* rowsOf(team.channelId)).map((row) => row.position);
          const onTime = 2 * now * 1000 + 1;
          assert.deepStrictEqual(positions, [
            onTime,
            onTime + 2,
            onTime + 4,
            2 * (now + 1) * 1000 + 1,
          ]);
        }),
      ),
  );

  it.live(
    "a position crossing into JavaScript is checked: past 2^53 - 1 a send dies and saves nothing",
    () =>
      atLocalDatabase(
        Effect.gen(function* () {
          assert.strictEqual(yield* checkedPosition("9007199254740991"), Number.MAX_SAFE_INTEGER);
          assert.strictEqual(yield* checkedPosition(3_500_000_000_000_001n), 3_500_000_000_000_001);
          assert.isTrue(yield* dies("9007199254740992"));
          assert.isTrue(yield* dies(2 ** 53));
          assert.isTrue(yield* dies(0));
          assert.isTrue(yield* dies("-3"));
          assert.isTrue(yield* dies("not a number"));

          const team = yield* makeTeam;
          const sent = yield* team.send("near the edge");
          yield* setMessagePositionForTests(sent.message.id, String(Number.MAX_SAFE_INTEGER));
          const exit = yield* Effect.exit(team.send("past the edge"));
          assert.isTrue(Exit.isFailure(exit) && Cause.hasDies(exit.cause));
          assert.lengthOf(yield* rowsOf(team.channelId), 1);
        }),
      ),
  );

  it.live(
    "a copied Slack message takes the even slot its ts names, held below the link's place, stepping down past a taken one in order",
    () =>
      atLocalDatabase(
        Effect.gen(function* () {
          const team = yield* makeTeam;
          yield* team.send("live");
          const taken = yield* team.send("holds an even slot");
          const micros = BigInt(Date.now() - 86_400_000) * 1000n;
          yield* setMessagePositionForTests(taken.message.id, String(2n * micros));
          const top = Number(2n * BigInt(Date.now()) * 1000n + 1n);
          const drizzle = drizzleOf(yield* Database);
          const positions = yield* inTransaction(drizzle, (tx) =>
            copiedPositions(tx, { workspaceId: team.workspaceId, channelId: team.channelId }, top, [
              microsTs(micros),
              microsTs(micros - 1n),
              // A ts later than the link's place (Slack's clock ahead): held below it.
              microsTs(BigInt(Date.now() + 3_600_000) * 1000n),
            ]),
          );
          assert.deepStrictEqual(positions, [
            Number(2n * micros - 2n),
            Number(2n * micros - 4n),
            top - 1,
          ]);

          // Held at the link's place (posted after the link, or Slack's clock
          // ahead), in sequence order: the later takes the higher slot.
          const ahead = BigInt(Date.now() + 3_600_000) * 1000n;
          const scope = { workspaceId: team.workspaceId, channelId: team.channelId };
          const held = yield* inTransaction(drizzle, (tx) =>
            copiedPositions(tx, scope, top, [microsTs(ahead), microsTs(ahead + 5n)]),
          );
          assert.deepStrictEqual(held, [top - 3, top - 1]);
          // A held parent and its reply copied in one call: the reply above it,
          // and a message before the link below both, at its own time.
          const thread = yield* inTransaction(drizzle, (tx) =>
            copiedPositions(tx, scope, top, [
              microsTs(micros - 10n),
              microsTs(ahead + 100n),
              microsTs(ahead + 200n),
            ]),
          );
          assert.deepStrictEqual(thread, [Number(2n * (micros - 10n)), top - 3, top - 1]);
        }),
      ),
  );

  it.live(
    "a history copied into a new conversation keeps its positions, and both history lines come after; one copied between two backfill batches copies none and waits for the backfill",
    () =>
      atLocalDatabase(
        Effect.gen(function* () {
          const team = yield* makeTeam;
          const started = yield* startConversation(yield* team.memberOf(team.owner), [team.member]);
          const pair = started.conversation.id;
          const parent = yield* team.send("one", { to: pair });
          yield* team.send("a reply", { to: pair, parent: parent.message.id });
          yield* team.send("two", { to: pair });
          const original = yield* rowsOf(pair);
          const added = yield* addConversationPeople(
            yield* team.accessOf(team.owner, pair),
            [team.other],
            "shared",
          );
          const copy = yield* rowsOf(added.conversation.id);
          assert.deepStrictEqual(
            copy.slice(0, 3).map((row) => [row.sequence, row.position]),
            original.map((row) => [row.sequence, row.position]),
          );
          assertSequenceOrder(copy, "the new conversation");
          assertSequenceOrder(yield* rowsOf(pair), "the original with its line");

          // A conversation from before positions: its copy waits with it.
          const third = yield* insertUser("Third");
          yield* addWorkspaceMemberForTests({
            workspaceId: team.workspaceId,
            userId: third,
            role: "member",
          });
          yield* forgetPositionsForTests(pair);
          // Half backfilled when it is copied: some rows placed, some not.
          yield* oneBatch(team.workspaceId, 2);
          const half = yield* rowsOf(pair);
          assert.isTrue(half.some((row) => row.position !== null));
          assert.isTrue(half.some((row) => row.position === null));
          const later = yield* addConversationPeople(
            yield* team.accessOf(team.owner, pair),
            [team.other, third],
            "shared",
          );
          assert.isTrue(
            (yield* rowsOf(later.conversation.id)).every((row) => row.position === null),
          );
          assert.isFalse((yield* positionStateForTests(later.conversation.id)).positionsReady);
          const run = yield* backfillMessagePositions({
            budgetMillis: 60_000,
            onlyWorkspaceIds: [team.workspaceId],
          });
          assert.strictEqual(run.channelsReady, 2);
          for (const channelId of [pair, later.conversation.id]) {
            const rows = yield* rowsOf(channelId);
            assertSequenceOrder(rows, "after the backfill");
            assert.deepStrictEqual(
              rows.map((row) => row.position),
              stepRule(rows.map((row) => row.createdMicros)),
            );
            assert.isTrue((yield* positionStateForTests(channelId)).positionsReady);
          }
        }),
      ),
    timeout * 3,
  );

  it.live(
    "in channels made since positions came, position order is sequence order over every row",
    () =>
      atLocalDatabase(
        Effect.gen(function* () {
          const team = yield* makeTeam;
          const parent = yield* team.send("parent");
          yield* team.send("reply", { parent: parent.message.id });
          yield* Effect.flatMap(team.accessOf(team.owner, team.channelId), (access) =>
            sendMessage(access, {
              clientMessageId: crypto.randomUUID(),
              text: "also in the channel",
              reply: { parentMessageId: parent.message.id, alsoInChannel: true },
            }),
          );
          yield* insertMessagesForTests({
            workspaceId: team.workspaceId,
            channelId: team.channelId,
            authorUserId: team.owner,
            count: 30,
          });
          const gone = yield* team.send("deleted");
          yield* deleteMessage(yield* team.accessOf(team.owner, team.channelId), {
            messageId: gone.message.id,
          });
          yield* team.send("after a delete");
          const notes = (yield* startConversation(yield* team.memberOf(team.owner), []))
            .conversation.id;
          yield* team.send("a note", { to: notes });
          const pair = (yield* startConversation(yield* team.memberOf(team.owner), [team.member]))
            .conversation.id;
          yield* team.send("hello", { to: pair });
          const added = yield* addConversationPeople(
            yield* team.accessOf(team.owner, pair),
            [team.other],
            "shared",
          );
          for (const channelId of [team.channelId, notes, pair, added.conversation.id]) {
            assertSequenceOrder(yield* rowsOf(channelId), channelId);
            assert.isTrue((yield* positionStateForTests(channelId)).positionsReady);
          }
        }),
      ),
    timeout * 2,
  );
});

describe("the positions backfill", () => {
  it.live(
    "gives a channel from before positions today's rule, row after row, batch after batch, with sends between batches, then makes it ready",
    () =>
      atLocalDatabase(
        Effect.gen(function* () {
          const team = yield* makeTeam;
          const sent = [];
          for (const words of ["a", "b", "c", "d", "e", "f"]) {
            sent.push(yield* team.send(words));
          }
          yield* team.send("a reply", { parent: sent[0]?.message.id ?? "" });
          // Times as a server whose clock went back would have written them.
          const base = Date.now() - 86_400_000;
          const times = [base, base + 5, base - 3_600_000, base - 3_600_000, base + 2_000, base];
          for (const [index, time] of times.entries()) {
            yield* setMessageTimeForTests(sent[index]?.message.id ?? "", new Date(time));
          }
          yield* forgetPositionsForTests(team.channelId);
          assert.isTrue((yield* rowsOf(team.channelId)).every((row) => row.position === null));

          const first = yield* oneBatch(team.workspaceId, 2);
          assert.deepStrictEqual([first.batches, first.channelsReady, first.timeUp], [1, 0, true]);
          const progress = (yield* positionStateForTests(team.channelId)).progress;
          assert.deepStrictEqual(
            [progress?.phase, progress?.rank, progress?.throughSequence],
            ["outside-band", 2, 2],
          );
          // Sends go on meanwhile, with no position: the channel is not ready.
          yield* team.send("between batches");
          for (let round = 0; round < 20; round += 1) {
            if ((yield* positionStateForTests(team.channelId)).positionsReady) {
              break;
            }
            yield* oneBatch(team.workspaceId, 2);
            if (round === 1) {
              yield* team.send("between later batches");
            }
          }
          const state = yield* positionStateForTests(team.channelId);
          assert.isTrue(state.positionsReady);
          assert.isNull(state.progress);
          const rows = yield* rowsOf(team.channelId);
          assert.lengthOf(rows, 9);
          assert.deepStrictEqual(
            rows.map((row) => row.position),
            stepRule(rows.map((row) => row.createdMicros)),
          );
          assertSequenceOrder(rows, "after the backfill");

          // From now on every send places its own, after them.
          yield* team.send("ready now");
          assertSequenceOrder(yield* rowsOf(team.channelId), "after a send");
        }),
      ),
    timeout * 3,
  );

  it.live("two runs at once: one holds the channel, and the positions are the same", () =>
    atLocalDatabase(
      Effect.gen(function* () {
        const team = yield* makeTeam;
        for (let index = 0; index < 12; index += 1) {
          yield* team.send(`message ${index}`);
        }
        yield* forgetPositionsForTests(team.channelId);
        const run = () =>
          backfillMessagePositions({
            budgetMillis: 60_000,
            batchSize: 1,
            onlyWorkspaceIds: [team.workspaceId],
          });
        const left = yield* Effect.forkChild(run());
        const right = yield* Effect.forkChild(run());
        const runs = [yield* Fiber.join(left), yield* Fiber.join(right)];
        assert.strictEqual(
          runs.reduce((sum, done) => sum + done.channelsReady, 0),
          1,
        );
        const rows = yield* rowsOf(team.channelId);
        assert.deepStrictEqual(
          rows.map((row) => row.position),
          stepRule(rows.map((row) => row.createdMicros)),
        );
        assert.isTrue((yield* positionStateForTests(team.channelId)).positionsReady);
      }),
    ),
  );

  it.live(
    "mends a ready channel with a row that has no position (a Worker from before positions): not ready, every position back to null, then placed again",
    () =>
      atLocalDatabase(
        Effect.gen(function* () {
          const team = yield* makeTeam;
          const sent: Array<{ readonly message: { readonly id: string } }> = [];
          for (let index = 0; index < 5; index += 1) {
            sent.push(yield* team.send(`message ${index}`));
          }
          // An old Worker's send: no position, in a channel that is ready.
          yield* clearMessagePositionForTests(sent[4]?.message.id ?? "");
          const run = yield* backfillMessagePositions({
            budgetMillis: 60_000,
            onlyWorkspaceIds: [team.workspaceId],
          });
          assert.deepStrictEqual([run.mended, run.channelsReady], [1, 1]);
          const rows = yield* rowsOf(team.channelId);
          assert.deepStrictEqual(
            rows.map((row) => row.position),
            stepRule(rows.map((row) => row.createdMicros)),
          );
          assert.isTrue((yield* positionStateForTests(team.channelId)).positionsReady);
          // Nothing left to mend.
          const again = yield* backfillMessagePositions({
            budgetMillis: 60_000,
            onlyWorkspaceIds: [team.workspaceId],
          });
          assert.deepStrictEqual([again.mended, again.batches], [0, 0]);
        }),
      ),
  );

  it.live(
    "finds a ready channel to mend however many channels wait for their backfill, whatever their ids",
    () =>
      atLocalDatabase(
        Effect.gen(function* () {
          const team = yield* makeTeam;
          const ids = [team.channelId];
          for (const name of ["one", "two", "three"]) {
            const id = (yield* createChannel(yield* team.memberOf(team.owner), {
              name,
              visibility: "public",
            })).id;
            ids.push(id);
          }
          const sorted = ids.toSorted();
          const ready = sorted.at(-1) ?? "";
          for (const id of ids) {
            yield* team.send(`in ${id}`, { to: id });
          }
          // More waiting channels than the limit, all with lower ids.
          for (const id of sorted.slice(0, -1)) {
            yield* forgetPositionsForTests(id);
          }
          const [row] = yield* rowsOf(ready);
          yield* clearMessagePositionForTests(row?.id ?? "");
          const run = yield* backfillMessagePositions({
            budgetMillis: 60_000,
            onlyWorkspaceIds: [team.workspaceId],
            mendLimit: 2,
          });
          assert.deepStrictEqual([run.mended, run.channelsReady], [1, 4]);
          for (const id of ids) {
            assertSequenceOrder(yield* rowsOf(id), id);
            assert.isTrue((yield* positionStateForTests(id)).positionsReady);
          }
        }),
      ),
    timeout * 2,
  );

  it.live(
    "places copied rows whose copy is gone by their time in sequence order, and starts a channel again when one turns up behind the first pass",
    () =>
      atLocalDatabase(
        Effect.gen(function* () {
          const team = yield* makeTeam;
          const sent: Array<{ readonly message: { readonly id: string } }> = [];
          for (let index = 0; index < 6; index += 1) {
            sent.push(yield* team.send(`message ${index}`));
          }
          const id = (index: number) => sent[index]?.message.id ?? "";
          // Band rows of a copy deleted with its link row: no band to sit in.
          yield* markOrphanBandRowsForTests([id(2), id(3)]);
          yield* forgetPositionsForTests(team.channelId);
          const run = yield* backfillMessagePositions({
            budgetMillis: 60_000,
            onlyWorkspaceIds: [team.workspaceId],
          });
          assert.strictEqual(run.channelsReady, 1);
          let rows = yield* rowsOf(team.channelId);
          assertSequenceOrder(rows, "with orphaned rows");
          assert.deepStrictEqual(
            rows.map((row) => row.position),
            stepRule(rows.map((row) => row.createdMicros)),
          );

          // One orphaned behind the first pass (its copy deleted mid-way).
          yield* forgetPositionsForTests(team.channelId);
          yield* oneBatch(team.workspaceId, 3);
          yield* clearMessagePositionForTests(id(0));
          yield* markOrphanBandRowsForTests([id(0)]);
          let restarted = 0;
          for (let round = 0; round < 20; round += 1) {
            if ((yield* positionStateForTests(team.channelId)).positionsReady) {
              break;
            }
            const done = yield* oneBatch(team.workspaceId, 3);
            restarted += done.restarted;
            if (done.restarted > 0) {
              // Started again from nothing; its lease runs out before the next run.
              assert.isTrue((yield* rowsOf(team.channelId)).every((row) => row.position === null));
              yield* expirePositionLeaseForTests(team.channelId);
            }
          }
          assert.strictEqual(restarted, 1);
          rows = yield* rowsOf(team.channelId);
          assertSequenceOrder(rows, "after starting again");
          assert.isTrue((yield* positionStateForTests(team.channelId)).positionsReady);
        }),
      ),
    timeout * 2,
  );

  it.live(
    "the next position is one probe at the end of the unique index, and a batch walks only the rows without one",
    () =>
      atPlanDatabase(
        Effect.gen(function* () {
          const team = yield* makeTeam;
          yield* insertMessagesForTests({
            workspaceId: team.workspaceId,
            channelId: team.channelId,
            authorUserId: team.owner,
            count: 3_000,
          });
          const older = (yield* createChannel(yield* team.memberOf(team.owner), {
            name: "older",
            visibility: "public",
          })).id;
          yield* insertMessagesForTests({
            workspaceId: team.workspaceId,
            channelId: older,
            authorUserId: team.owner,
            count: 3_000,
          });
          yield* forgetPositionsForTests(older);
          yield* analyzePlanDatabase;
          const drizzle = drizzleOf(yield* Database);
          const plan = (statement: ReturnType<typeof sql>) =>
            drizzle
              .execute(sql`explain (format json) ${statement}`)
              .pipe(Effect.map((result) => JSON.stringify(result.rows)));
          const scope = { workspaceId: team.workspaceId, channelId: team.channelId };
          // What a send runs inside its insert, and what a step's rows read.
          const send = yield* plan(sql`select ${livePositionSql(scope, 0n)}`).pipe(
            Effect.mapError(toDatabaseError),
          );
          const next = yield* plan(largestPositionStatement(scope)).pipe(
            Effect.mapError(toDatabaseError),
          );
          const batch = yield* plan(
            outsideBandStatement(
              { workspaceId: team.workspaceId, channelId: older },
              { throughSequence: 0, rank: 0, runningMax: "1" },
              5000,
            ),
          ).pipe(Effect.mapError(toDatabaseError));
          assert.include(send, `"Index Name":"messages_channel_id_position_key"`);
          assert.include(send, `"Scan Direction":"Backward"`);
          assert.include(next, `"Index Name":"messages_channel_id_position_key"`);
          assert.include(next, `"Scan Direction":"Backward"`);
          assert.include(batch, `"Index Name":"messages_position_missing_idx"`);
          // The mend's walk: one probe of the partial index per channel.
          const walk = yield* plan(mendWalkStatement([team.workspaceId])).pipe(
            Effect.mapError(toDatabaseError),
          );
          assert.include(walk, `"Index Name":"messages_position_missing_idx"`);
        }),
      ),
    planTestTimeout,
  );
});
