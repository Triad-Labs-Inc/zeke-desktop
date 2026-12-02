import { assert, describe, it } from "@effect/vitest";
import { sql } from "drizzle-orm";
import { Cause, Clock, Effect, Exit } from "effect";
import { drizzleOf, inTransaction, toDatabaseError } from "../src/Database.ts";
import { microsTs } from "../src/historyBand.ts";
import {
  addConversationPeople,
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
} from "../src/messagePositions.ts";
import {
  addWorkspaceMemberForTests,
  channelRowsForTests,
  insertMessagesForTests,
  sequencesByPositionForTests,
  setMessagePositionForTests,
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
 * Postgres: the writers, the clamp against a clock that goes back, the
 * integers JavaScript holds exactly, and copied rows' even slots. The
 * migration's fill of existing rows is `messagePositionsMigration.test.ts`.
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

/** `rows` (in sequence order, at least one) ordered by position are ordered by sequence. */
const assertSequenceOrder = (
  rows: ReadonlyArray<{ readonly sequence: number; readonly position: number }>,
  label: string,
) => {
  assert.isAbove(rows.length, 0, label);
  assert.deepStrictEqual(
    sequencesByPositionForTests(rows),
    rows.map((row) => row.sequence),
    label,
  );
};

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
          assert.isTrue(rows.every((row) => row.position % 2 === 1));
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
    "a history copied into a new conversation keeps its positions, and both history lines come after",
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
          const withLine = yield* rowsOf(pair);
          assertSequenceOrder(withLine, "the original with its line");
        }),
      ),
    timeout * 3,
  );

  it.live(
    "in a new channel, position order is sequence order over every row",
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
            const rows = yield* rowsOf(channelId);
            assertSequenceOrder(rows, channelId);
          }
        }),
      ),
    timeout * 2,
  );
});

describe("the positions' plans", () => {
  it.live(
    "the next position is one probe at the end of the unique index, inside a send's insert and alone",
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
          assert.include(send, `"Index Name":"messages_channel_id_position_key"`);
          assert.include(send, `"Scan Direction":"Backward"`);
          assert.include(next, `"Index Name":"messages_channel_id_position_key"`);
          assert.include(next, `"Scan Direction":"Backward"`);
        }),
      ),
    planTestTimeout,
  );
});
