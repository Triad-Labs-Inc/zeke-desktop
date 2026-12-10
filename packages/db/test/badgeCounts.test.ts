import { assert, describe, it } from "@effect/vitest";
import { channelToken, personToken } from "@zeke/shared/mentionTokens";
import { unreadCountCap } from "@zeke/shared/unreadCounts";
import { and, eq, sql } from "drizzle-orm";
import { Effect, Schema } from "effect";
import { badgeRowsQuery } from "../src/badgeCounts.ts";
import { Database, drizzleOf, inTransaction, toDatabaseError } from "../src/Database.ts";
import {
  addChannelMember,
  createWorkspace,
  findChannelAccess,
  findWorkspaceMember,
  hideConversation,
  listBadgeCounts,
  listChannelsOf,
  markChannelRead,
  removeWorkspaceMember,
  sendMessage,
  setChannelNotify,
  startConversation,
} from "../src/index.ts";
import { workspaceMembers, type WorkspaceRole } from "../src/schema.ts";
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
 * The app badge against the real local Postgres: unread direct messages
 * and unread channel mentions over every workspace of the person, the
 * Dock's rule, and only through their own active memberships.
 */

const makeWorkspace = (name: string, ownerId: string) =>
  Effect.gen(function* () {
    const workspace = yield* createWorkspace({ name, userId: ownerId });
    const add = (userId: string, role: WorkspaceRole = "member", accessEndsAt?: Date) =>
      addWorkspaceMemberForTests({
        workspaceId: workspace.id,
        userId,
        role,
        ...(accessEndsAt === undefined ? {} : { accessEndsAt }),
      });
    const memberOf = (userId: string) => findWorkspaceMember({ workspaceId: workspace.id, userId });
    const accessOf = (userId: string, channelId: string) =>
      Effect.flatMap(memberOf(userId), (member) => findChannelAccess(member, channelId));
    const generalId = (yield* listChannelsOf(yield* memberOf(ownerId)))[0]?.id ?? "";
    const send = (userId: string, channelId: string, text: string) =>
      Effect.gen(function* () {
        const sent = yield* sendMessage(yield* accessOf(userId, channelId), {
          clientMessageId: crypto.randomUUID(),
          text,
          reply: null,
        });
        return sent.message;
      });
    const conversationOf = (userId: string, withIds: ReadonlyArray<string>) =>
      Effect.map(
        Effect.flatMap(memberOf(userId), (member) => startConversation(member, withIds)),
        (started) => started.conversation.id,
      );
    return { id: workspace.id, add, memberOf, accessOf, generalId, send, conversationOf };
  });

const badgeOf = (userId: string) =>
  Effect.map(listBadgeCounts([userId]), (counts) => counts.get(userId));

describe("the app badge", () => {
  it.live(
    "counts unread direct messages and channel mentions over every workspace",
    () =>
      atLocalDatabase(
        Effect.gen(function* () {
          const ada = yield* insertUser("Ada");
          const bram = yield* insertUser("Bram");
          const acme = yield* makeWorkspace("Acme", ada);
          yield* acme.add(bram);
          const globex = yield* makeWorkspace("Globex", bram);
          yield* globex.add(ada);

          const dm = yield* acme.conversationOf(bram, [ada]);
          yield* acme.send(bram, dm, "one");
          yield* acme.send(bram, dm, "two");
          // A channel message counts only when it mentions Ada; her own never count.
          yield* acme.send(bram, acme.generalId, "plain");
          const mention = yield* acme.send(bram, acme.generalId, `${personToken(ada)} look`);
          yield* acme.send(ada, acme.generalId, `${personToken(bram)} mine`);
          yield* acme.send(ada, dm, "my reply");
          yield* globex.send(bram, globex.generalId, `${channelToken} news`);

          const both = yield* listBadgeCounts([ada, bram]);
          assert.strictEqual(both.get(ada), 4);
          // Ada's reply in the DM and her mention of him in Acme's general.
          assert.strictEqual(both.get(bram), 2);

          // A muted conversation counts only its mentions, as on the Dock.
          yield* setChannelNotify(yield* acme.accessOf(ada, dm), "nothing");
          assert.strictEqual(yield* badgeOf(ada), 2);
          yield* setChannelNotify(yield* acme.accessOf(ada, dm), "usual");
          assert.strictEqual(yield* badgeOf(ada), 4);

          // A muted channel still counts its mentions.
          yield* setChannelNotify(yield* acme.accessOf(ada, acme.generalId), "nothing");
          assert.strictEqual(yield* badgeOf(ada), 4);

          // Reading takes them off.
          yield* markChannelRead(yield* acme.accessOf(ada, acme.generalId), mention.sequence);
          assert.strictEqual(yield* badgeOf(ada), 3);

          // A hidden conversation is not listed, so it does not count until its next message.
          yield* hideConversation(yield* acme.accessOf(ada, dm));
          assert.strictEqual(yield* badgeOf(ada), 1);
          yield* acme.send(bram, dm, "three");
          assert.strictEqual(yield* badgeOf(ada), 4);
        }),
      ),
    timeout,
  );

  it.live(
    "reads only the person's own active memberships",
    () =>
      atLocalDatabase(
        Effect.gen(function* () {
          const ada = yield* insertUser("Ada");
          const bram = yield* insertUser("Bram");
          const grace = yield* insertUser("Grace");
          const nobody = yield* insertUser("Nobody");
          const acme = yield* makeWorkspace("Acme", bram);
          yield* acme.add(ada);
          yield* acme.add(grace, "guest", new Date(Date.now() + 60 * 60_000));
          const globex = yield* makeWorkspace("Globex", bram);
          yield* globex.add(ada);

          // A guest is in no channel by herself, and talks only with people she shares one with.
          yield* addChannelMember(yield* acme.accessOf(bram, acme.generalId), grace);
          const toGrace = yield* acme.conversationOf(bram, [grace]);
          yield* acme.send(bram, toGrace, "hi");
          yield* acme.send(bram, acme.generalId, `${channelToken} news`);
          yield* globex.send(bram, globex.generalId, `${personToken(ada)} news`);
          // Bram and Grace's conversation is not Ada's.
          assert.deepStrictEqual(
            [...(yield* listBadgeCounts([ada, grace, nobody])).entries()],
            [
              [ada, 2],
              [grace, 2],
              [nobody, 0],
            ],
          );

          // Removed from Globex: its mentions go with it.
          yield* removeWorkspaceMember(yield* globex.memberOf(bram), ada);
          assert.strictEqual(yield* badgeOf(ada), 1);

          // A guest whose end date passed counts nothing.
          const drizzle = drizzleOf(yield* Database);
          yield* drizzle
            .update(workspaceMembers)
            .set({ accessEndsAt: new Date(Date.now() - 60_000) })
            .where(
              and(eq(workspaceMembers.workspaceId, acme.id), eq(workspaceMembers.userId, grace)),
            );
          assert.strictEqual(yield* badgeOf(grace), 0);

          assert.strictEqual((yield* listBadgeCounts([])).size, 0);
        }),
      ),
    timeout,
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
const planNodes = (node: PlanNode): ReadonlyArray<PlanNode> => [
  node,
  ...(node.Plans ?? []).flatMap(planNodes),
];

describe("the app badge's query", () => {
  it.live(
    "stays bounded however far behind the person is, through the unread and mention indexes",
    () =>
      atPlanDatabase(
        Effect.gen(function* () {
          const ada = yield* insertUser("Ada");
          const bram = yield* insertUser("Bram");
          const acme = yield* makeWorkspace("Acme", ada);
          yield* acme.add(bram);
          const dm = yield* acme.conversationOf(bram, [ada]);
          for (const channelId of [acme.generalId, dm]) {
            yield* insertMessagesForTests({
              workspaceId: acme.id,
              channelId,
              authorUserId: bram,
              count: 3_000,
            });
          }
          yield* acme.send(bram, acme.generalId, `${personToken(ada)} look`);
          yield* analyzePlanDatabase;
          assert.strictEqual(yield* badgeOf(ada), unreadCountCap + 1);
          const drizzle = drizzleOf(yield* Database);
          const plan = yield* inTransaction(drizzle, (tx) =>
            Effect.gen(function* () {
              yield* tx.execute(sql`set local enable_seqscan = off`);
              const result = yield* tx.execute(
                sql`explain (analyze, format json) ${badgeRowsQuery(tx, [ada]).getSQL()}`,
              );
              return result.rows;
            }).pipe(Effect.mapError(toDatabaseError)),
          );
          const json = JSON.stringify(plan);
          assert.include(json, `"Index Name":"messages_unread_idx"`);
          assert.include(json, `"Index Name":"message_mentions_count_idx"`);
          const [
            {
              "QUERY PLAN": [explained],
            },
          ] = decodeExplained(plan);
          const scans = planNodes(explained.Plan).filter(
            (node) =>
              node["Relation Name"] === "messages" || node["Relation Name"] === "message_mentions",
          );
          assert.isNotEmpty(scans);
          for (const scan of scans) {
            assert.notStrictEqual(scan["Node Type"], "Seq Scan");
            assert.isAtMost(Number(scan["Actual Rows"]), unreadCountCap);
          }
        }),
      ),
    planTestTimeout,
  );
});
