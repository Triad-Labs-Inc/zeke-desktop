import { assert, describe, it } from "@effect/vitest";
import { sql } from "drizzle-orm";
import { Effect } from "effect";
import { isReachedBy } from "../src/agentReach.ts";
import { Database, drizzleOf } from "../src/Database.ts";
import {
  addChannelMember,
  createChannel,
  createWorkspace,
  findAgentChannel,
  findAgentWorkspace,
  findChannelAccess,
  findWorkspaceMember,
  linkDiscoveredSlackDm,
  listAgentConversations,
  listConversationsOf,
  listPeopleForAgent,
  readNamesForAgent,
  removeChannelMember,
  searchMessagesForAgent,
  sendMessage,
  setAgentConversationOpen,
  startConversation,
} from "../src/index.ts";
import { searchMessagesStatement } from "../src/search.ts";
import {
  addWorkspaceMemberForTests,
  ageOAuthClientForTests,
  connectAgentForTests,
  insertMessagesForTests,
} from "../src/testing.ts";
import { matchSlackUser, setupTeamWithDmSync } from "./slackDmTesting.ts";
import {
  analyzePlanDatabase,
  atLocalDatabase,
  atPlanDatabase,
  decodeExplained,
  insertUser,
  planNodes,
  planTestTimeout,
  rowsVisited,
  timeout,
} from "./testDatabase.ts";

/**
 * What a connected agent reaches of its person's channels and conversations,
 * against the real local Postgres. Every tool over it is tested in
 * `apps/server/test/connectedAgentsTools.test.ts`.
 */

/** Another app of `userId`, connected to the workspace. */
const connectTo = (userId: string, workspaceId: string) =>
  Effect.gen(function* () {
    const clientId = `app-${crypto.randomUUID()}`;
    yield* ageOAuthClientForTests(clientId, 0);
    const connection = yield* connectAgentForTests({
      userId,
      clientId,
      choice: { workspaces: [workspaceId], canSend: false, canEdit: false },
    });
    return yield* findAgentWorkspace(connection, workspaceId);
  });

/** Ada is in Bob's workspace, with two apps of hers connected to it. */
const makeTeam = Effect.gen(function* () {
  const ada = yield* insertUser("Ada");
  const bob = yield* insertUser("Bob");
  const workspaceId = (yield* createWorkspace({ name: "Harbor", userId: bob })).id;
  yield* addWorkspaceMemberForTests({ workspaceId, userId: ada, role: "member" });
  const memberOf = (userId: string) => findWorkspaceMember({ workspaceId, userId });
  const accessOf = (userId: string, channelId: string) =>
    Effect.flatMap(memberOf(userId), (member) => findChannelAccess(member, channelId));
  const connect = connectTo(ada, workspaceId);
  const open = (name: string) =>
    Effect.gen(function* () {
      const { id } = yield* createChannel(yield* memberOf(bob), { name, visibility: "public" });
      return id;
    });
  const say = (channelId: string, text: string) =>
    Effect.gen(function* () {
      yield* sendMessage(yield* accessOf(bob, channelId), {
        clientMessageId: crypto.randomUUID(),
        text,
        reply: null,
      });
    });
  return { ada, bob, workspaceId, memberOf, accessOf, connect, open, say };
});

describe("what a connected agent reaches", () => {
  it.live(
    "is its person's own channels and the conversations opened to that very connection",
    () =>
      atLocalDatabase(
        Effect.gen(function* () {
          const team = yield* makeTeam;
          const agent = yield* team.connect;
          const other = yield* team.connect;
          const joined = yield* team.open("joined");
          yield* addChannelMember(yield* team.accessOf(team.bob, joined), team.ada);
          const never = yield* team.open("never");
          const started = yield* startConversation(yield* team.memberOf(team.bob), [team.ada]);
          const dm = started.conversation.id;
          for (const channelId of [joined, never, dm]) {
            yield* team.say(channelId, "needle");
          }
          yield* setAgentConversationOpen(agent, yield* team.accessOf(team.ada, dm), true);

          const reaches = (workspace: typeof agent, idOrName: string) =>
            findAgentChannel(workspace, idOrName).pipe(
              Effect.map(({ access }) => access.channelId),
              Effect.catchTag("NoChannelAccess", () => Effect.succeed("none")),
            );
          const searched = (workspace: typeof agent) =>
            Effect.map(searchMessagesForAgent(workspace, { text: "needle", limit: 10 }), (found) =>
              found.hits
                .flatMap((hit) => (hit.kind === "message" ? [hit.channelId] : []))
                .toSorted(),
            );
          const listed = (workspace: typeof agent) =>
            Effect.map(listAgentConversations(workspace), (all) => all.map(({ id }) => id));

          assert.strictEqual(yield* reaches(agent, joined), joined);
          assert.strictEqual(yield* reaches(agent, "joined"), joined);
          assert.strictEqual(yield* reaches(agent, dm), dm);
          assert.strictEqual(yield* reaches(other, dm), "none");
          for (const closed of [never, "never", crypto.randomUUID(), "", "\u0000", "%"]) {
            assert.strictEqual(yield* reaches(agent, closed), "none");
          }
          assert.deepStrictEqual(yield* searched(agent), [joined, dm].toSorted());
          assert.deepStrictEqual(yield* searched(other), [joined]);
          assert.deepStrictEqual(yield* listed(agent), [dm]);
          assert.deepStrictEqual(yield* listed(other), []);

          yield* removeChannelMember(yield* team.accessOf(team.bob, joined), team.ada);
          yield* setAgentConversationOpen(agent, yield* team.accessOf(team.ada, dm), false);
          assert.strictEqual(yield* reaches(agent, joined), "none");
          assert.strictEqual(yield* reaches(agent, dm), "none");
          assert.deepStrictEqual(yield* searched(agent), []);
        }),
      ),
    timeout,
  );

  it.live(
    "names a conversation as the person's own list does, the one another company reads in Slack too",
    () =>
      atLocalDatabase(
        Effect.gen(function* () {
          const team = yield* setupTeamWithDmSync();
          yield* matchSlackUser(team.ada, "UADA1", team.adaId);
          const agent = yield* connectTo(team.adaId, team.workspace.id);
          const outside = yield* linkDiscoveredSlackDm({
            workspaceId: team.workspace.id,
            actorUserId: team.adaId,
            actorSlackUserId: "UADA1",
            slackTeamId: team.teamId,
            slackChannelId: "D90ADAEXT",
            kind: "im",
            isExternal: true,
            createdAt: new Date(),
            participantSlackUserIds: ["UADA1", "UEXT1"],
          });
          assert.isDefined(outside);
          yield* startConversation(team.ada, [team.linusId]);
          yield* startConversation(team.ada, []);
          const own = yield* listConversationsOf(team.ada);
          assert.lengthOf(own, 3);
          for (const { id } of own) {
            yield* setAgentConversationOpen(agent, yield* findChannelAccess(team.ada, id), true);
          }
          const shown = (all: Effect.Success<ReturnType<typeof listAgentConversations>>) =>
            all
              .map(({ id, people, slackPeople, isNotes, slack }) => ({
                id,
                people,
                slackPeople: slackPeople.map(({ name, external, company }) => ({
                  name,
                  external,
                  company,
                })),
                isNotes,
                external: slack?.external,
              }))
              .toSorted((a, b) => a.id.localeCompare(b.id));
          const listed = yield* listAgentConversations(agent);
          assert.deepStrictEqual(shown(listed), shown(own));
          assert.deepStrictEqual(
            listed.filter(({ slack }) => slack?.external === true).map(({ id }) => id),
            [outside.channelId],
          );
          assert.lengthOf(
            listed.filter(({ isNotes }) => isNotes),
            1,
          );
        }),
      ),
    timeout,
  );

  it.live(
    "are, for a guest, only the people of their channels and of the conversations opened",
    () =>
      atLocalDatabase(
        Effect.gen(function* () {
          const team = yield* makeTeam;
          const { workspaceId, ada, bob } = team;
          const [gil, eve] = [yield* insertUser("Gil"), yield* insertUser("Eve")];
          yield* addWorkspaceMemberForTests({ workspaceId, userId: gil, role: "guest" });
          yield* addWorkspaceMemberForTests({ workspaceId, userId: eve, role: "member" });
          const room = yield* team.open("room");
          yield* addChannelMember(yield* team.accessOf(bob, room), gil);
          yield* addChannelMember(yield* team.accessOf(bob, room), ada);
          const { conversation } = yield* startConversation(yield* team.memberOf(gil), [ada]);
          yield* removeChannelMember(yield* team.accessOf(bob, room), ada);

          const agent = yield* connectTo(gil, workspaceId);
          const everyone = [ada, bob, eve, gil];
          const known = Effect.gen(function* () {
            const listed = yield* listPeopleForAgent(agent, { name: "", limit: 50 });
            const names = yield* readNamesForAgent(agent, [...everyone, "nobody", "\u0000"]);
            const ids = listed.hits.flatMap((hit) => (hit.kind === "person" ? [hit.userId] : []));
            assert.sameMembers([...names.keys()], ids);
            return [...names.values()].toSorted();
          });
          assert.deepStrictEqual(yield* known, ["Bob", "Gil"]);
          const access = yield* team.accessOf(gil, conversation.id);
          yield* setAgentConversationOpen(agent, access, true);
          assert.deepStrictEqual(yield* known, ["Ada", "Bob", "Gil"]);

          // A member is shown everyone, whatever is open.
          const ofAda = yield* team.connect;
          assert.strictEqual((yield* readNamesForAgent(ofAda, everyone)).size, 4);
        }),
      ),
    timeout,
  );

  it.live(
    "is searched through the word index once, for one workspace's messages",
    () =>
      atPlanDatabase(
        Effect.gen(function* () {
          const team = yield* makeTeam;
          const agent = yield* team.connect;
          const channels = 20;
          const perChannel = 50;
          for (let n = 1; n <= channels; n += 1) {
            const channelId = yield* team.open(`room-${n}`);
            // Half are Ada's; the others hold the word as well.
            if (n % 2 === 0) {
              yield* addChannelMember(yield* team.accessOf(team.bob, channelId), team.ada);
            }
            yield* insertMessagesForTests({
              workspaceId: team.workspaceId,
              channelId,
              authorUserId: team.bob,
              count: perChannel,
            });
          }
          for (let n = 1; n <= 4; n += 1) {
            const elsewhere = yield* makeTeam;
            yield* insertMessagesForTests({
              workspaceId: elsewhere.workspaceId,
              channelId: yield* elsewhere.open("room"),
              authorUserId: elsewhere.bob,
              count: 4_000,
            });
          }
          yield* analyzePlanDatabase;
          const drizzle = drizzleOf(yield* Database);
          const statement = searchMessagesStatement(
            agent.member,
            {
              tab: "messages",
              text: "message",
              hasFile: false,
              hasLink: false,
              fileType: "all",
              sort: "newest",
              limit: 20,
            },
            undefined,
            isReachedBy(agent),
          );
          if (statement === undefined) {
            return assert.fail("Free text always makes a statement.");
          }
          const result = yield* drizzle.execute(sql`explain (analyze, format json) ${statement}`);
          const nodes = planNodes(decodeExplained(result.rows)[0]["QUERY PLAN"][0].Plan);
          const wordScans = nodes.filter(
            (node) => node["Index Name"] === "messages_workspace_search_idx",
          );
          assert.lengthOf(wordScans, 1);
          assert.isAtMost(
            wordScans.reduce((total, node) => total + rowsVisited(node), 0),
            channels * perChannel,
          );
          const found = yield* searchMessagesForAgent(agent, { text: "message", limit: 50 });
          assert.lengthOf(found.hits, 50);
          return undefined;
        }),
      ),
    planTestTimeout,
  );
});
