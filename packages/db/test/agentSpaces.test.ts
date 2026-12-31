import { assert, describe, it } from "@effect/vitest";
import { eq, sql } from "drizzle-orm";
import { Effect } from "effect";
import { personalDocsQuery, spaceDocsQuery } from "../src/agentSpaces.ts";
import { Database, drizzleOf } from "../src/Database.ts";
import {
  type AgentDocPlace,
  type DocAccess,
  countSpaceDocsForAgent,
  createDoc,
  createDocComment,
  createDocInSpace,
  createSpace,
  createWorkspace,
  findAgentWorkspace,
  findDocAccess,
  findSpaceAccess,
  findWorkspaceMember,
  getSpaceDocForAgent,
  hasDocCopy,
  leaveSpace,
  listOpenDocCommentIds,
  listSpaceDocsForAgent,
  projectDocBlocks,
  makeDocPrivate,
  moveDocToSpace,
  removeWorkspaceMember,
  setDocCommentResolved,
  shareDoc,
} from "../src/index.ts";
import { docs } from "../src/schema.ts";
import {
  addWorkspaceMemberForTests,
  ageOAuthClientForTests,
  connectAgentForTests,
} from "../src/testing.ts";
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
 * Which documents a connected agent reaches, against the real local Postgres. Every tool over it
 * is tested in `apps/server/test/connectedAgentsSpaces.test.ts`.
 */

/** Ada is in Bob's workspace, with an app of hers connected to it. */
const makeTeam = (role: "member" | "guest" = "member") =>
  Effect.gen(function* () {
    const ada = yield* insertUser("Ada");
    const bob = yield* insertUser("Bob");
    const workspaceId = (yield* createWorkspace({ name: "Harbor", userId: bob })).id;
    yield* addWorkspaceMemberForTests({ workspaceId, userId: ada, role });
    const memberOf = (userId: string) => findWorkspaceMember({ workspaceId, userId });
    const clientId = `app-${crypto.randomUUID()}`;
    yield* ageOAuthClientForTests(clientId, 0);
    const connection = yield* connectAgentForTests({
      userId: ada,
      clientId,
      choice: { workspaces: [workspaceId], canSend: false, canEdit: false },
    });
    const agent = yield* findAgentWorkspace(connection, workspaceId);
    const makeSpace = (name: string, userIds: ReadonlyArray<string>) =>
      Effect.gen(function* () {
        const members = { userIds, role: "view" as const };
        const { space } = yield* createSpace(yield* memberOf(bob), { name, members });
        return yield* findSpaceAccess(yield* memberOf(bob), space.id);
      });
    return { ada, bob, workspaceId, memberOf, agent, makeSpace };
  });

const titled = (all: ReadonlyArray<{ readonly title: string }>) => all.map(({ title }) => title);

describe("the documents a connected agent reaches", () => {
  it.live(
    "are those in the person's Spaces and Personal, and no other is even counted",
    () =>
      atLocalDatabase(
        Effect.gen(function* () {
          const team = yield* makeTeam();
          const { agent, ada, bob } = team;
          const [ours, theirs] = [
            yield* team.makeSpace("Ours", [ada]),
            yield* team.makeSpace("Theirs", []),
          ];
          const inOurs = (yield* createDocInSpace(ours, { title: "Ours" })).doc.id;
          yield* createDocInSpace(theirs, { title: "Theirs" });
          const own = (yield* createDoc(yield* team.memberOf(ada), { title: "Her own" })).id;
          const shared = (yield* createDoc(yield* team.memberOf(bob), { title: "Shared" })).id;
          yield* shareDoc(yield* findDocAccess(yield* team.memberOf(bob), shared), {
            target: { kind: "user", userId: ada },
            role: "edit",
          });
          // Her own in another workspace, where this agent is not at work.
          const elsewhere = (yield* createWorkspace({ name: "Elsewhere", userId: ada })).id;
          const there = yield* findWorkspaceMember({ workspaceId: elsewhere, userId: ada });
          yield* createDoc(there, { title: "Far" });
          const get = (docId: string) =>
            Effect.gen(function* () {
              const access = yield* findDocAccess(yield* team.memberOf(ada), docId);
              return yield* getSpaceDocForAgent(agent, access);
            }).pipe(
              Effect.map(({ title, role, spaceName }) => [title, role, spaceName]),
              Effect.catchTag("NoDocAccess", () => Effect.succeed("none")),
            );
          const listed = yield* listSpaceDocsForAgent(agent, { limit: 10 });
          assert.deepStrictEqual(titled(listed.docs), ["Her own", "Ours"]);
          assert.isFalse(listed.hasMore);
          const counts = yield* countSpaceDocsForAgent(agent);
          assert.deepStrictEqual([[...counts.spaces], counts.personal], [[[ours.spaceId, 1]], 1]);
          const titlesIn = (place: AgentDocPlace) =>
            Effect.map(listSpaceDocsForAgent(agent, { place, limit: 10 }), (page) =>
              titled(page.docs),
            );
          assert.deepStrictEqual(yield* titlesIn("personal"), ["Her own"]);
          assert.deepStrictEqual(
            yield* titlesIn(yield* findSpaceAccess(yield* team.memberOf(ada), ours.spaceId)),
            ["Ours"],
          );
          assert.deepStrictEqual(yield* get(inOurs), ["Ours", "view", "Ours"]);
          assert.deepStrictEqual(yield* get(own), ["Her own", "edit", null]);
          assert.strictEqual(yield* get(shared), "none");
          // Bob's access opens nothing to Ada's agent.
          const closed = yield* listSpaceDocsForAgent(agent, { place: theirs, limit: 10 });
          assert.deepStrictEqual(closed.docs, []);

          const access = yield* findDocAccess(yield* team.memberOf(ada), inOurs);
          yield* leaveSpace(yield* findSpaceAccess(yield* team.memberOf(ada), ours.spaceId));
          assert.strictEqual(
            yield* getSpaceDocForAgent(agent, access).pipe(
              Effect.map(({ title }) => title),
              Effect.catchTag("NoDocAccess", () => Effect.succeed("none")),
            ),
            "none",
          );
          assert.strictEqual((yield* countSpaceDocsForAgent(agent)).spaces.size, 0);
        }),
      ),
    timeout,
  );

  it.live(
    "are a guest's own too, and nobody's once they left the workspace",
    () =>
      atLocalDatabase(
        Effect.gen(function* () {
          const team = yield* makeTeam("guest");
          const { agent, ada, bob } = team;
          const own = (yield* createDoc(yield* team.memberOf(ada), { title: "Her own" })).id;
          const access = yield* findDocAccess(yield* team.memberOf(ada), own);
          const all = Effect.gen(function* () {
            const { docs: listed } = yield* listSpaceDocsForAgent(agent, { limit: 10 });
            const { personal } = yield* countSpaceDocsForAgent(agent);
            const isOpen = yield* getSpaceDocForAgent(agent, access).pipe(
              Effect.as(true),
              Effect.catchTag("NoDocAccess", () => Effect.succeed(false)),
            );
            return [titled(listed), personal, isOpen];
          });
          assert.deepStrictEqual(yield* all, [["Her own"], 1, true]);
          yield* removeWorkspaceMember(yield* team.memberOf(bob), ada);
          assert.deepStrictEqual(yield* all, [[], 0, false]);
        }),
      ),
    timeout,
  );

  it.live(
    "are found where they are now, moved into a Space and out again",
    () =>
      atLocalDatabase(
        Effect.gen(function* () {
          const team = yield* makeTeam();
          const { agent, ada } = team;
          const member = yield* team.memberOf(ada);
          const { space } = yield* createSpace(member, { name: "Hers" });
          const own = (yield* createDoc(member, { title: "Her own" })).id;
          // By access read before the move too, as a call has it when the doc is moved meanwhile.
          const placeBy = (access: DocAccess) =>
            Effect.map(getSpaceDocForAgent(agent, access), ({ spaceId }) => spaceId);
          const inPersonal = yield* findDocAccess(member, own);
          assert.isNull(yield* placeBy(inPersonal));
          yield* moveDocToSpace(
            yield* findDocAccess(member, own),
            yield* findSpaceAccess(member, space.id),
          );
          const inSpace = yield* findDocAccess(member, own);
          assert.strictEqual(yield* placeBy(inSpace), space.id);
          assert.strictEqual(yield* placeBy(inPersonal), space.id);
          yield* makeDocPrivate(inSpace);
          assert.isNull(yield* placeBy(inPersonal));
          assert.isNull(yield* placeBy(inSpace));
        }),
      ),
    timeout,
  );

  it.live(
    "say whether anything of them was copied, and which comments are open, each of its own",
    () =>
      atLocalDatabase(
        Effect.gen(function* () {
          const team = yield* makeTeam();
          const ours = yield* team.makeSpace("Ours", []);
          const bob = yield* team.memberOf(team.bob);
          const make = Effect.gen(function* () {
            const { doc } = yield* createDocInSpace(ours, { title: "Doc" });
            return yield* findDocAccess(bob, doc.id);
          });
          const [text, cleared, untouched] = [yield* make, yield* make, yield* make];
          const project = (docId: string, blocks: ReadonlyArray<string>, snapshot?: Uint8Array) =>
            projectDocBlocks({
              workspaceId: team.workspaceId,
              docId,
              formatVersion: 1,
              kind: "doc",
              blocks: blocks.map((each) => ({ blockId: each, kind: "paragraph", text: each })),
              editedAt: new Date(),
              ...(snapshot === undefined ? {} : { snapshot }),
            });
          yield* project(text.docId, ["Hello"]);
          yield* project(cleared.docId, [], new Uint8Array([1]));
          assert.deepStrictEqual(yield* Effect.forEach([text, cleared, untouched], hasDocCopy), [
            true,
            true,
            false,
          ]);

          const comment = Effect.map(
            createDocComment(text, { body: "Hm", quote: "Hello" }),
            (made) => made.comment.id,
          );
          const [open, resolved] = [yield* comment, yield* comment];
          yield* setDocCommentResolved(text, resolved, true);
          assert.deepStrictEqual(yield* listOpenDocCommentIds(text), [open]);
          assert.deepStrictEqual(yield* listOpenDocCommentIds(cleared), []);
        }),
      ),
    timeout,
  );

  it.live(
    "come page by page, each once, those edited in the same millisecond too",
    () =>
      atLocalDatabase(
        Effect.gen(function* () {
          const team = yield* makeTeam();
          const ours = yield* team.makeSpace("Ours", [team.ada]);
          const ids: Array<string> = [];
          const ada = yield* team.memberOf(team.ada);
          for (let n = 0; n < 5; n += 1) {
            const title = `Doc ${n}`;
            const doc =
              n % 2 === 0
                ? (yield* createDocInSpace(ours, { title })).doc
                : yield* createDoc(ada, { title });
            ids.push(doc.id);
          }
          const drizzle = drizzleOf(yield* Database);
          for (const [at, id] of ids.slice(0, 4).entries()) {
            // A Date holds no microseconds, and Postgres does.
            const editedAt = `2026-12-30 10:00:00.123${at * 200}+00`;
            yield* drizzle
              .update(docs)
              .set({ editedAt: sql`${editedAt}::timestamptz` })
              .where(eq(docs.id, id));
          }
          const seen: Array<string> = [];
          let after: { readonly id: string; readonly editedAt: Date } | undefined;
          let hasMore = true;
          while (hasMore && seen.length < 10) {
            const page = yield* listSpaceDocsForAgent(team.agent, { limit: 1, after });
            seen.push(...page.docs.map(({ id }) => id));
            after = page.docs.at(-1);
            hasMore = page.hasMore;
          }
          assert.strictEqual(seen[0], ids[4]);
          assert.deepStrictEqual(seen.toSorted(), ids.toSorted());
        }),
      ),
    timeout,
  );

  it.live(
    "are found by Space or by owner, without reading the workspace's other documents",
    () =>
      atPlanDatabase(
        Effect.gen(function* () {
          const team = yield* makeTeam();
          const ours = yield* team.makeSpace("Ours", [team.ada]);
          const theirs = yield* team.makeSpace("Theirs", []);
          const drizzle = drizzleOf(yield* Database);
          const fill = (spaceId: string | null, count: number, ownerId = team.bob) =>
            drizzle.execute(sql`insert into ${docs} (workspace_id, owner_id, space_id, title)
              select ${team.workspaceId}::uuid, ${ownerId}, ${spaceId}::uuid, 'Doc ' || n
              from generate_series(1, ${count}::int) as n`);
          yield* fill(ours.spaceId, 50);
          yield* fill(theirs.spaceId, 4_000);
          yield* fill(null, 4_000);
          yield* fill(null, 50, team.ada);
          yield* analyzePlanDatabase;
          for (const query of [
            spaceDocsQuery(drizzle, team.agent, undefined, 20),
            personalDocsQuery(drizzle, team.agent, undefined, 20),
          ]) {
            const result = yield* drizzle.execute(
              sql`explain (analyze, format json) ${query.getSQL()}`,
            );
            const nodes = planNodes(decodeExplained(result.rows)[0]["QUERY PLAN"][0].Plan);
            const scans = nodes.filter((node) => node["Relation Name"] === "docs");
            assert.isAbove(scans.length, 0);
            assert.isAtMost(
              scans.reduce((total, node) => total + rowsVisited(node), 0),
              50,
            );
          }
          yield* drizzle.delete(docs).where(eq(docs.workspaceId, team.workspaceId));
        }),
      ),
    planTestTimeout,
  );
});
