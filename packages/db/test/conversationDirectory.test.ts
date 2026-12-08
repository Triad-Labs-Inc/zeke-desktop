import { assert, describe, it } from "@effect/vitest";
import { eq, sql } from "drizzle-orm";
import { Effect, Schema } from "effect";
import { drizzleOf, inTransaction, toDatabaseError } from "../src/Database.ts";
import { conversationRowsQuery, previewWindowSize } from "../src/conversations.ts";
import {
  createWorkspace,
  Database,
  deleteMessage,
  findChannelAccess,
  findWorkspaceMember,
  hideConversation,
  listConversationDirectory,
  listConversationsOf,
  listUnlistedConversationIds,
  removeWorkspaceMember,
  sendMessage,
  startConversation,
} from "../src/index.ts";
import { messages, type WorkspaceRole, workspaces } from "../src/schema.ts";
import { addWorkspaceMemberForTests, insertMessagesForTests } from "../src/testing.ts";
import {
  analyzePlanDatabase,
  atLocalDatabase,
  atPlanDatabase,
  insertUser,
  planTestTimeout,
  timeout,
} from "./testDatabase.ts";

/**
 * The DMs list (`listConversationDirectory`) against the real local
 * Postgres: every conversation a person can reach, hidden ones included,
 * split from the ones Home lists, each with its last entry, and nothing
 * that is not theirs or that the workspace no longer keeps.
 */

const inAnHour = () => new Date(Date.now() + 60 * 60_000);
const aMinuteAgo = () => new Date(Date.now() - 60_000);

const makeTeam = Effect.gen(function* () {
  const owner = yield* insertUser("Owner");
  const workspace = yield* createWorkspace({ name: "Team", userId: owner });
  const add = (name: string, role: WorkspaceRole, accessEndsAt?: Date) =>
    Effect.gen(function* () {
      const userId = yield* insertUser(name);
      yield* addWorkspaceMemberForTests({
        workspaceId: workspace.id,
        userId,
        role,
        ...(accessEndsAt === undefined ? {} : { accessEndsAt }),
      });
      return userId;
    });
  const ada = yield* add("Ada Lovelace", "member");
  const grace = yield* add("Grace Hopper", "member");
  const linus = yield* add("Linus", "member");
  const memberOf = (userId: string) => findWorkspaceMember({ workspaceId: workspace.id, userId });
  const accessOf = (userId: string, channelId: string) =>
    Effect.flatMap(memberOf(userId), (member) => findChannelAccess(member, channelId));
  const start = (userId: string, others: ReadonlyArray<string>) =>
    Effect.map(
      Effect.flatMap(memberOf(userId), (member) => startConversation(member, others)),
      (started) => started.conversation.id,
    );
  const send = (userId: string, channelId: string, text: string) =>
    Effect.map(
      Effect.flatMap(accessOf(userId, channelId), (access) =>
        sendMessage(access, { clientMessageId: crypto.randomUUID(), text, reply: null }),
      ),
      (sent) => sent.message.id,
    );
  const directoryOf = (userId: string) =>
    Effect.flatMap(memberOf(userId), (member) => listConversationDirectory(member));
  return {
    workspaceId: workspace.id,
    owner,
    ada,
    grace,
    linus,
    add,
    memberOf,
    accessOf,
    start,
    send,
    directoryOf,
  };
});

/** Moves a message back in time, straight in the table. */
const age = (messageId: string, interval: string) =>
  Effect.gen(function* () {
    const drizzle = drizzleOf(yield* Database);
    yield* drizzle
      .update(messages)
      .set({ createdAt: sql`now() - ${interval}::interval` })
      .where(eq(messages.id, messageId));
  });

describe("listConversationDirectory", () => {
  it.live(
    "lists every reachable conversation, hidden ones apart, and agrees with the list and the unlisted ids",
    () =>
      atLocalDatabase(
        Effect.gen(function* () {
          const team = yield* makeTeam;
          const withGrace = yield* team.start(team.ada, [team.grace]);
          yield* team.send(team.grace, withGrace, "older");
          const withLinus = yield* team.start(team.ada, [team.linus]);
          yield* team.send(team.ada, withLinus, "newer");
          yield* hideConversation(yield* team.accessOf(team.ada, withGrace));
          // Empty and started by someone else: in nobody's directory but theirs.
          const emptyFromOwner = yield* team.start(team.owner, [team.ada]);
          // Not Ada's at all.
          const notHers = yield* team.start(team.grace, [team.linus]);
          yield* team.send(team.grace, notHers, "private");
          const notes = (yield* team.directoryOf(team.ada)).listed[0]?.id;

          const directory = yield* team.directoryOf(team.ada);
          const listedIds = directory.listed.map((conversation) => conversation.id);
          const hiddenIds = directory.hidden.map((conversation) => conversation.id);
          assert.deepStrictEqual(hiddenIds, [withGrace]);
          assert.isTrue(listedIds.includes(withLinus));
          assert.isFalse(listedIds.includes(emptyFromOwner));
          assert.isFalse([...listedIds, ...hiddenIds].includes(notHers));
          assert.isTrue(directory.hidden.every((conversation) => conversation.isHidden));
          assert.isTrue(directory.listed.every((conversation) => !conversation.isHidden));
          // The same split as Home's list and the unlisted ids.
          const member = yield* team.memberOf(team.ada);
          const homeIds = (yield* listConversationsOf(member)).map((entry) => entry.id);
          assert.deepStrictEqual(listedIds, homeIds);
          assert.deepStrictEqual(
            yield* listUnlistedConversationIds(member, homeIds),
            hiddenIds.toSorted(),
          );
          assert.isDefined(notes);
          assert.strictEqual(directory.listed[0]?.isNotes, true);
        }),
      ),
    timeout,
  );

  it.live("reads each last entry: author, self, mentions, files and deleted messages", () =>
    atLocalDatabase(
      Effect.gen(function* () {
        const team = yield* makeTeam;
        const pair = yield* team.start(team.ada, [team.grace]);
        const group = yield* team.start(team.ada, [team.grace, team.linus]);
        const filesOnly = yield* team.start(team.ada, [team.owner]);
        const emptyStarted = yield* team.start(team.ada, [team.linus]);
        yield* team.send(team.grace, pair, "first");
        yield* team.send(team.ada, pair, "*Bold* hello <@" + team.grace + ">");
        yield* team.send(team.linus, group, "kept");
        const doomed = yield* team.send(team.grace, group, "secret words");
        // A deleted message with no reply is hidden: the one before it shows.
        yield* deleteMessage(yield* team.accessOf(team.grace, group), { messageId: doomed });
        const fileMessage = yield* team.send(team.owner, filesOnly, "x");
        const drizzle = drizzleOf(yield* Database);
        yield* drizzle
          .update(messages)
          .set({ text: "", fileCount: 2 })
          .where(eq(messages.id, fileMessage));

        const directory = yield* team.directoryOf(team.ada);
        const byId = (id: string) =>
          directory.listed.find((conversation) => conversation.id === id)?.lastEntryPreview;
        assert.deepStrictEqual(byId(pair), {
          kind: "message",
          text: "Bold hello @Grace Hopper",
          authorName: "Ada Lovelace",
          isSelf: true,
        });
        assert.deepStrictEqual(byId(group), {
          kind: "message",
          text: "kept",
          authorName: "Linus",
          isSelf: false,
        });
        assert.deepStrictEqual(byId(filesOnly), {
          kind: "file",
          text: "Shared 2 files",
          authorName: "Owner",
          isSelf: false,
        });
        assert.isNull(byId(emptyStarted));
        // Nobody else sees the deleted words, in any preview.
        assert.notInclude(JSON.stringify(directory), "secret words");
      }),
    ),
  );

  it.live("never previews a message older than what the workspace keeps now", () =>
    atLocalDatabase(
      Effect.gen(function* () {
        const team = yield* makeTeam;
        const pair = yield* team.start(team.ada, [team.grace]);
        const old = yield* team.send(team.grace, pair, "expired words");
        yield* age(old, "10 days");
        const drizzle = drizzleOf(yield* Database);
        yield* drizzle
          .update(workspaces)
          .set({ messageRetention: "7d" })
          .where(eq(workspaces.id, team.workspaceId));
        const preview = (yield* team.directoryOf(team.ada)).listed.find(
          (conversation) => conversation.id === pair,
        )?.lastEntryPreview;
        assert.isNull(preview);
        const recent = yield* team.send(team.grace, pair, "fresh");
        assert.isString(recent);
        const after = (yield* team.directoryOf(team.ada)).listed.find(
          (conversation) => conversation.id === pair,
        )?.lastEntryPreview;
        assert.strictEqual(after?.text, "fresh");
      }),
    ),
  );

  it.live("brings a hidden conversation back to the list with its next message", () =>
    atLocalDatabase(
      Effect.gen(function* () {
        const team = yield* makeTeam;
        const pair = yield* team.start(team.ada, [team.grace]);
        yield* team.send(team.grace, pair, "hi");
        yield* hideConversation(yield* team.accessOf(team.ada, pair));
        assert.deepStrictEqual(
          (yield* team.directoryOf(team.ada)).hidden.map((conversation) => conversation.id),
          [pair],
        );
        yield* team.send(team.grace, pair, "back again");
        const directory = yield* team.directoryOf(team.ada);
        assert.deepStrictEqual(directory.hidden, []);
        const back = directory.listed.find((conversation) => conversation.id === pair);
        assert.strictEqual(back?.isHidden, false);
        assert.strictEqual(back?.lastEntryPreview?.text, "back again");
      }),
    ),
  );

  it.live("answers nothing to an expired guest or someone no longer in the workspace", () =>
    atLocalDatabase(
      Effect.gen(function* () {
        const team = yield* makeTeam;
        const guest = yield* team.add("Guest", "guest", inAnHour());
        const pair = yield* team.start(team.owner, [team.ada]);
        yield* team.send(team.owner, pair, "hi");
        const staleGuest = yield* team.memberOf(guest);
        const staleAda = yield* team.memberOf(team.ada);
        const drizzle = drizzleOf(yield* Database);
        yield* drizzle.execute(
          sql`update workspace_members set access_ends_at = ${aMinuteAgo()}
            where workspace_id = ${team.workspaceId} and user_id = ${guest}`,
        );
        assert.deepStrictEqual(yield* listConversationDirectory(staleGuest), {
          listed: [],
          hidden: [],
        });
        yield* removeWorkspaceMember(yield* team.memberOf(team.owner), team.ada);
        assert.deepStrictEqual(yield* listConversationDirectory(staleAda), {
          listed: [],
          hidden: [],
        });
      }),
    ),
  );
});

/** A node of an `explain (analyze, format json)` plan, with what the test reads. */
interface PlanNode {
  readonly "Node Type": string;
  readonly "Relation Name"?: string;
  readonly "Actual Rows"?: number;
  readonly Plans?: ReadonlyArray<PlanNode>;
}
const PlanNode: Schema.Codec<PlanNode> = Schema.Struct({
  "Node Type": Schema.String,
  "Relation Name": Schema.optionalKey(Schema.String),
  "Actual Rows": Schema.optionalKey(Schema.Number),
  Plans: Schema.optionalKey(Schema.Array(Schema.suspend(() => PlanNode))),
});
const decodeExplained = Schema.decodeUnknownSync(
  Schema.Tuple([
    Schema.Struct({ "QUERY PLAN": Schema.Tuple([Schema.Struct({ Plan: PlanNode })]) }),
  ]),
);

/** Every node of a plan, depth first. */
const planNodes = (node: PlanNode): ReadonlyArray<PlanNode> => [
  node,
  ...(node.Plans ?? []).flatMap(planNodes),
];

describe("the DMs list's last entry read", () => {
  it.live(
    "walks at most a window of a quiet conversation's tombstones, through messages_main_list_idx",
    () =>
      atPlanDatabase(
        Effect.gen(function* () {
          const team = yield* makeTeam;
          const pair = yield* team.start(team.ada, [team.grace]);
          yield* team.send(team.grace, pair, "long ago");
          // A quiet conversation: thousands of expired messages the sweep
          // turned into tombstones, on top of one old message.
          yield* insertMessagesForTests({
            workspaceId: team.workspaceId,
            channelId: pair,
            authorUserId: team.grace,
            count: 5_000,
            ageDays: 30,
          });
          const drizzle = drizzleOf(yield* Database);
          yield* drizzle.execute(
            sql`update messages set deleted_at = now(), text = ''
              where channel_id = ${pair}::uuid and text like 'Message %'`,
          );
          yield* drizzle
            .update(workspaces)
            .set({ messageRetention: "7d" })
            .where(eq(workspaces.id, team.workspaceId));
          yield* analyzePlanDatabase;
          const member = yield* team.memberOf(team.ada);
          const plan = yield* inTransaction(drizzle, (tx) =>
            Effect.gen(function* () {
              yield* tx.execute(sql`set local enable_seqscan = off`);
              const query = conversationRowsQuery(tx, member.workspaceId, member.userId, undefined);
              const result = yield* tx.execute(
                sql`explain (analyze, format json) ${query.getSQL()}`,
              );
              return result.rows;
            }).pipe(Effect.mapError(toDatabaseError)),
          );
          const json = JSON.stringify(plan);
          assert.include(json, `"Index Name":"messages_main_list_idx"`);
          const [
            {
              "QUERY PLAN": [explained],
            },
          ] = decodeExplained(plan);
          const messageScans = planNodes(explained.Plan).filter(
            (node) => node["Relation Name"] === "messages",
          );
          assert.isNotEmpty(messageScans);
          for (const scan of messageScans) {
            assert.notStrictEqual(scan["Node Type"], "Seq Scan");
            assert.isAtMost(Number(scan["Actual Rows"]), previewWindowSize);
          }
          // And the expired words never show.
          const preview = (yield* team.directoryOf(team.ada)).listed.find(
            (conversation) => conversation.id === pair,
          )?.lastEntryPreview;
          assert.isNull(preview);
        }),
      ),
    planTestTimeout,
  );
});
