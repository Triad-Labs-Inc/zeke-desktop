import { assert, describe, it } from "@effect/vitest";
import { and, eq, sql } from "drizzle-orm";
import { Effect } from "effect";
import { Database, drizzleOf, inTransaction, toDatabaseError } from "../src/Database.ts";
import {
  addChannelMember,
  createChannel,
  createDoc,
  createWorkspace,
  findChannelAccess,
  findDocAccess,
  findWorkspaceMember,
  projectDocBlocks,
  type SearchDocHitDetails,
  searchWorkspace,
  shareDoc,
  type WorkspaceSearchQuery,
} from "../src/index.ts";
import { type WorkspaceRole, workspaceMembers } from "../src/schema.ts";
import { addWorkspaceMemberForTests } from "../src/testing.ts";
import { searchDocsStatement } from "../src/searchDocs.ts";
import { type DocKind, docKinds as allDocKinds, olderClientDocKinds } from "@zeke/shared/docRules";
import { searchTextParts } from "@zeke/shared/searchQuery";
import {
  analyzePlanDatabase,
  atLocalDatabase,
  atPlanDatabase,
  decodeExplained,
  insertUser,
  type PlanNode,
  planNodes,
  planTestTimeout,
  timeout,
} from "./testDatabase.ts";

/**
 * The Docs tab of workspace search against the real local Postgres: words
 * and phrases in the readable copy and the title, only the docs the
 * person has now (a workspace owner or admin never finds someone else's
 * Private doc), `in:` and `from:`, the channels a hit names, and both
 * orders paged without gaps or repeats.
 */

const user = (userId: string) => ({ kind: "user", userId }) as const;
const channel = (channelId: string) => ({ kind: "channel", channelId }) as const;

const makeTeam = (name = "Searchfield") =>
  Effect.gen(function* () {
    const founder = yield* insertUser(`${name} founder`);
    const workspace = yield* createWorkspace({ name, userId: founder });
    const add = (userName: string, role: WorkspaceRole = "member") =>
      Effect.gen(function* () {
        const userId = yield* insertUser(userName);
        yield* addWorkspaceMemberForTests({ workspaceId: workspace.id, userId, role });
        return userId;
      });
    const memberOf = (userId: string) => findWorkspaceMember({ workspaceId: workspace.id, userId });
    /** A doc of `userId`'s titled `title` whose readable copy is `blocks`, as its owner's access. */
    const write = (
      userId: string,
      title: string,
      blocks: ReadonlyArray<string>,
      editedAt = new Date(),
    ) =>
      Effect.gen(function* () {
        const member = yield* memberOf(userId);
        const doc = yield* createDoc(member, { title });
        yield* projectDocBlocks({
          kind: "doc",
          workspaceId: workspace.id,
          docId: doc.id,
          formatVersion: 1,
          blocks: blocks.map((text, index) => ({ blockId: `b${index}`, kind: "paragraph", text })),
          editedAt,
        });
        return yield* findDocAccess(member, doc.id);
      });
    const channelOf = (userId: string, channelName: string, members: ReadonlyArray<string>) =>
      Effect.gen(function* () {
        const member = yield* memberOf(userId);
        const created = yield* createChannel(member, { name: channelName, visibility: "private" });
        const access = yield* findChannelAccess(member, created.id);
        for (const other of members) {
          yield* addChannelMember(access, other);
        }
        return created.id;
      });
    const search = (userId: string, input: Partial<WorkspaceSearchQuery> = {}) =>
      Effect.flatMap(memberOf(userId), (member) =>
        searchWorkspace(member, {
          tab: "docs",
          text: "",
          hasFile: false,
          hasLink: false,
          fileType: "all",
          sort: "newest",
          limit: 50,
          ...input,
        }),
      );
    const hitsOf = (userId: string, input: Partial<WorkspaceSearchQuery> = {}) =>
      Effect.map(search(userId, input), (results) =>
        results.hits.filter((hit): hit is SearchDocHitDetails => hit.kind === "doc"),
      );
    const idsOf = (userId: string, input: Partial<WorkspaceSearchQuery> = {}) =>
      Effect.map(hitsOf(userId, input), (hits) => hits.map((hit) => hit.docId));
    return { workspace, founder, add, memberOf, write, channelOf, search, hitsOf, idsOf };
  });

describe("searching docs", () => {
  it.live(
    "finds words by their start and phrases in the readable copy, and words of the title",
    () =>
      atLocalDatabase(
        Effect.gen(function* () {
          const team = yield* makeTeam();
          const maya = yield* team.add("Maya");
          const doc = yield* team.write(maya, "Quarterly roadmap", [
            "An introduction.",
            "We will deploy the payments service in March.",
          ]);

          const [hit] = yield* team.hitsOf(maya, { text: "dep" });
          assert.strictEqual(hit?.docId, doc.docId);
          assert.strictEqual(hit?.title, "Quarterly roadmap");
          assert.strictEqual(hit?.excerpt, "We will deploy the payments service in March.");
          assert.isFalse(hit?.excerptCutBefore);
          assert.isFalse(hit?.excerptCut);
          assert.strictEqual(hit?.role, "edit");
          assert.isTrue(hit?.isOwner);
          assert.isFalse(hit?.isShared);
          assert.strictEqual(hit?.ownerId, maya);
          assert.strictEqual(hit?.ownerName, "Maya");
          assert.deepStrictEqual(hit?.sharedChannelNames, []);

          assert.deepStrictEqual(yield* team.idsOf(maya, { text: '"payments service"' }), [
            doc.docId,
          ]);
          assert.deepStrictEqual(yield* team.idsOf(maya, { text: '"service payments"' }), []);
          assert.deepStrictEqual(yield* team.idsOf(maya, { text: "deploy april" }), []);

          // A title match shows the doc's first block.
          const [byTitle] = yield* team.hitsOf(maya, { text: "roadmap" });
          assert.strictEqual(byTitle?.docId, doc.docId);
          assert.strictEqual(byTitle?.excerpt, "An introduction.");

          // A long block is cut around the match.
          const long = yield* team.write(maya, "Notes", [
            `${"filler ".repeat(60)}needle ${"tail ".repeat(60)}`,
          ]);
          const [cut] = yield* team.hitsOf(maya, { text: "needle" });
          assert.strictEqual(cut?.docId, long.docId);
          assert.include(cut?.excerpt, "needle");
          assert.isTrue(cut?.excerptCutBefore);
          assert.isTrue(cut?.excerptCut);

          // No free text, channel or owner finds nothing.
          assert.deepStrictEqual(yield* team.idsOf(maya), []);
        }),
      ),
    timeout,
  );

  it.live(
    "finds words split over the title and the body or over two blocks, but keeps a phrase whole",
    () =>
      atLocalDatabase(
        Effect.gen(function* () {
          const team = yield* makeTeam();
          const maya = yield* team.add("Maya");
          const titled = yield* team.write(maya, "Payments", ["An intro.", "The March rollout."]);
          const split = yield* team.write(maya, "Plans", [
            "Payments first.",
            "Then March comes.",
            "Rollout later.",
          ]);

          // Each word in the title or any block: both docs match.
          assert.sameMembers(yield* team.idsOf(maya, { text: "payments march" }), [
            titled.docId,
            split.docId,
          ]);
          // The excerpt is still the best matching block, not the first.
          const [titleHit] = (yield* team.hitsOf(maya, { text: "payments march" })).filter(
            (hit) => hit.docId === titled.docId,
          );
          assert.strictEqual(titleHit?.excerpt, "The March rollout.");
          // A word missing everywhere still finds nothing.
          assert.deepStrictEqual(yield* team.idsOf(maya, { text: "payments april" }), []);

          // A quoted phrase stays within one block or the title.
          assert.deepStrictEqual(yield* team.idsOf(maya, { text: '"march rollout"' }), [
            titled.docId,
          ]);
          assert.deepStrictEqual(yield* team.idsOf(maya, { text: '"march rollout" payments' }), [
            titled.docId,
          ]);
          assert.deepStrictEqual(yield* team.idsOf(maya, { text: '"comes rollout"' }), []);

          // Relevant order still ranks across the spread terms.
          assert.sameMembers(
            yield* team.idsOf(maya, { text: "payments march", sort: "relevant" }),
            [titled.docId, split.docId],
          );

          // A term with no lexeme asks for nothing; the others still count.
          assert.sameMembers(yield* team.idsOf(maya, { text: "payments ½" }), [
            titled.docId,
            split.docId,
          ]);
          assert.sameMembers(yield* team.idsOf(maya, { text: 'rollout "½"', sort: "relevant" }), [
            titled.docId,
            split.docId,
          ]);
          // Only such terms find nothing, as the other tabs.
          assert.deepStrictEqual(yield* team.idsOf(maya, { text: "½" }), []);
          assert.deepStrictEqual(yield* team.idsOf(maya, { text: '"½"' }), []);
        }),
      ),
    timeout,
  );

  it.live(
    "never finds someone's Private doc for the workspace owner, an admin or another member",
    () =>
      atLocalDatabase(
        Effect.gen(function* () {
          const team = yield* makeTeam();
          const maya = yield* team.add("Maya");
          const admin = yield* team.add("Ada", "admin");
          const eli = yield* team.add("Eli");
          const doc = yield* team.write(maya, "Secret plan", ["The secret launch date."]);
          assert.deepStrictEqual(yield* team.idsOf(maya, { text: "secret" }), [doc.docId]);
          for (const other of [team.founder, admin, eli]) {
            assert.deepStrictEqual(yield* team.idsOf(other, { text: "secret" }), []);
            assert.deepStrictEqual(yield* team.idsOf(other, { authorUserId: maya }), []);
          }
        }),
      ),
    timeout,
  );

  it.live(
    "finds a doc shared with someone or with a channel they are in, at any role, and nobody else",
    () =>
      atLocalDatabase(
        Effect.gen(function* () {
          const team = yield* makeTeam();
          const maya = yield* team.add("Maya", "admin");
          const eli = yield* team.add("Eli");
          const cora = yield* team.add("Cora");
          const vic = yield* team.add("Vic");
          const bram = yield* team.add("Bram");
          const olive = yield* team.add("Olive");
          const gina = yield* team.add("Gina", "guest");
          const ops = yield* team.channelOf(maya, "ops", [bram, gina]);
          const doc = yield* team.write(maya, "Launch", ["Launch checklist for the team."]);
          yield* shareDoc(doc, { target: user(eli), role: "edit" });
          yield* shareDoc(doc, { target: user(cora), role: "comment" });
          yield* shareDoc(doc, { target: user(vic), role: "view" });
          yield* shareDoc(doc, { target: channel(ops), role: "view" });

          const roles = [
            [eli, "edit"],
            [cora, "comment"],
            [vic, "view"],
            [bram, "view"],
            [gina, "view"],
          ] as const;
          for (const [userId, role] of roles) {
            const [hit] = yield* team.hitsOf(userId, { text: "checklist" });
            assert.strictEqual(hit?.docId, doc.docId, userId);
            assert.strictEqual(hit?.role, role);
            assert.isFalse(hit?.isOwner);
            assert.isTrue(hit?.isShared);
          }
          assert.deepStrictEqual(yield* team.idsOf(olive, { text: "checklist" }), []);
          assert.deepStrictEqual(yield* team.idsOf(team.founder, { text: "checklist" }), []);

          // A guest whose end date passed finds nothing, even with a member
          // row read before it passed: the statement checks it again.
          const ginaMember = yield* team.memberOf(gina);
          yield* drizzleOf(yield* Database)
            .update(workspaceMembers)
            .set({ accessEndsAt: new Date(Date.now() - 60_000) })
            .where(
              and(
                eq(workspaceMembers.workspaceId, team.workspace.id),
                eq(workspaceMembers.userId, gina),
              ),
            );
          const expired = yield* searchWorkspace(ginaMember, {
            tab: "docs",
            text: "checklist",
            hasFile: false,
            hasLink: false,
            fileType: "all",
            sort: "newest",
            limit: 50,
          });
          assert.deepStrictEqual(expired.hits, []);
        }),
      ),
    timeout,
  );

  it.live(
    "keeps in: to a channel the person is in, from: to an owner, and names only channels they may know of",
    () =>
      atLocalDatabase(
        Effect.gen(function* () {
          const team = yield* makeTeam();
          const maya = yield* team.add("Maya");
          const bram = yield* team.add("Bram");
          const eli = yield* team.add("Eli");
          const ops = yield* team.channelOf(maya, "ops", [bram]);
          const design = yield* team.channelOf(maya, "design", []);
          const shared = yield* team.write(maya, "Ops runbook", ["Rotate the keys."]);
          yield* shareDoc(shared, { target: channel(ops), role: "comment" });
          yield* shareDoc(shared, { target: channel(design), role: "view" });
          yield* shareDoc(shared, { target: user(eli), role: "view" });
          const other = yield* team.write(maya, "Other", ["Rotate the tyres."]);
          yield* shareDoc(other, { target: user(bram), role: "view" });

          assert.deepStrictEqual(yield* team.idsOf(bram, { channelId: ops }), [shared.docId]);
          assert.deepStrictEqual(yield* team.idsOf(bram, { channelId: ops, text: "rotate" }), [
            shared.docId,
          ]);
          // Eli has the doc but is not in ops: in:ops tells Eli nothing.
          assert.deepStrictEqual(yield* team.idsOf(eli, { channelId: ops }), []);
          // Bram is not in design, which holds the doc too.
          assert.deepStrictEqual(yield* team.idsOf(bram, { channelId: design }), []);
          assert.deepStrictEqual(yield* team.idsOf(maya, { channelId: design }), [shared.docId]);

          assert.deepStrictEqual(
            (yield* team.idsOf(bram, { authorUserId: maya })).toSorted(),
            [shared.docId, other.docId].toSorted(),
          );
          assert.deepStrictEqual(yield* team.idsOf(bram, { authorUserId: eli }), []);

          const namesOf = (userId: string) =>
            Effect.map(team.hitsOf(userId, { text: "runbook" }), (hits) =>
              hits.map((hit) => hit.sharedChannelNames),
            );
          assert.deepStrictEqual(yield* namesOf(maya), [["design", "ops"]]);
          assert.deepStrictEqual(yield* namesOf(bram), [["ops"]]);
          assert.deepStrictEqual(yield* namesOf(eli), [[]]);
        }),
      ),
    timeout,
  );

  it.live(
    "orders by newest edit or best match, and pages either way without gaps or repeats",
    () =>
      atLocalDatabase(
        Effect.gen(function* () {
          const team = yield* makeTeam();
          const maya = yield* team.add("Maya");
          const start = Date.parse("2026-11-01T10:00:00.000Z");
          const docIds: Array<string> = [];
          for (let index = 0; index < 7; index++) {
            const doc = yield* team.write(
              maya,
              index === 2 ? "Alpha plan" : `Doc ${index}`,
              [`${"alpha ".repeat(index % 3 === 0 ? 4 : 1)}and more words ${index}`],
              new Date(start + index * 60_000),
            );
            docIds.push(doc.docId);
          }
          const newest = yield* team.idsOf(maya, { text: "alpha" });
          assert.deepStrictEqual(newest, docIds.toReversed());

          for (const sort of ["newest", "relevant"] as const) {
            const whole = yield* team.idsOf(maya, { text: "alpha", sort });
            assert.strictEqual(whole.length, 7);
            const paged: Array<string> = [];
            let cursor: WorkspaceSearchQuery["cursor"];
            for (let page = 0; page < 10; page++) {
              const results = yield* team.search(maya, { text: "alpha", sort, limit: 2, cursor });
              paged.push(...results.hits.flatMap((hit) => (hit.kind === "doc" ? [hit.docId] : [])));
              if (results.nextCursor === null) {
                break;
              }
              if (sort === "relevant") {
                assert.isNotNull(results.nextCursor.rank);
              } else {
                assert.isNull(results.nextCursor.rank);
              }
              cursor = results.nextCursor;
            }
            assert.deepStrictEqual(paged, whole, sort);
          }

          // A title match, or more matches in the text, ranks above one match in the text.
          const relevant = yield* team.idsOf(maya, { text: "alpha", sort: "relevant" });
          assert.deepStrictEqual(
            relevant.slice(4).toSorted(),
            docIds.filter((_, index) => [1, 4, 5].includes(index)).toSorted(),
          );
        }),
      ),
    timeout,
  );
});

const indexesOf = (nodes: ReadonlyArray<PlanNode>) =>
  nodes.flatMap((node) => (node["Index Name"] === undefined ? [] : [node["Index Name"]]));

const seqScansOf = (nodes: ReadonlyArray<PlanNode>, relation: string) =>
  nodes.filter((node) => node["Node Type"] === "Seq Scan" && node["Relation Name"] === relation);

describe("the Docs tab's plan", () => {
  it.live(
    "finds the person's docs through their entries and matches words through doc_blocks_search_idx",
    () =>
      atPlanDatabase(
        Effect.gen(function* () {
          const team = yield* makeTeam();
          const grace = yield* team.add("Grace");
          const maya = yield* team.add("Maya");
          // Thousands of Grace's docs of a few blocks each, two hundred of
          // them shared with Maya, and a few of those with the word she
          // looks for.
          const drizzle = drizzleOf(yield* Database);
          yield* drizzle.execute(
            sql`insert into docs (workspace_id, owner_id, title)
              select ${team.workspace.id}::uuid, ${grace}, 'Doc ' || n
              from generate_series(1, 4000) as n`,
          );
          yield* drizzle.execute(
            sql`insert into doc_blocks (workspace_id, doc_id, block_id, kind, position, text)
              select doc.workspace_id, doc.id, 'b' || position, 'paragraph', position,
                case when position = 2 and substr(doc.title, 5)::int % 100 = 0
                  then 'the needle is here'
                  else 'plain words of block ' || position end
              from docs as doc cross join generate_series(0, 4) as position
              where doc.workspace_id = ${team.workspace.id}::uuid`,
          );
          yield* drizzle.execute(
            sql`insert into doc_access (workspace_id, doc_id, user_id, role)
              select workspace_id, id, ${maya}, 'comment' from docs
              where workspace_id = ${team.workspace.id}::uuid
                and substr(title, 5)::int % 20 = 0`,
          );
          // Linus has an entry on every doc: rows of another person's
          // that Maya's search must not walk.
          const linus = yield* team.add("Linus");
          yield* drizzle.execute(
            sql`insert into doc_access (workspace_id, doc_id, user_id, role)
              select workspace_id, id, ${linus}, 'view' from docs
              where workspace_id = ${team.workspace.id}::uuid`,
          );
          yield* analyzePlanDatabase;
          const query: WorkspaceSearchQuery = {
            tab: "docs",
            text: "needle",
            hasFile: false,
            hasLink: false,
            fileType: "all",
            sort: "relevant",
            limit: 20,
          };
          const explain = (userId: string, text = query.text, kinds?: ReadonlyArray<DocKind>) =>
            Effect.gen(function* () {
              const statement = searchDocsStatement(
                yield* team.memberOf(userId),
                { ...query, text },
                searchTextParts(text),
                kinds ?? allDocKinds,
              );
              if (statement === undefined) {
                return assert.fail("Free text always makes a statement.");
              }
              return yield* inTransaction(drizzle, (tx) =>
                Effect.gen(function* () {
                  const result = yield* tx.execute(
                    sql`explain (analyze, format json) ${statement}`,
                  );
                  return planNodes(decodeExplained(result.rows)[0]["QUERY PLAN"][0].Plan);
                }).pipe(Effect.mapError(toDatabaseError)),
              );
            });

          // Maya reaches few docs: her entries, through their index, then
          // each doc's blocks; never every doc or block of the workspace.
          const mayas = yield* explain(maya);
          assert.include(indexesOf(mayas), "doc_access_workspace_id_user_id_idx");
          assert.include(indexesOf(mayas), "doc_blocks_workspace_id_doc_id_position_idx");
          assert.deepStrictEqual(seqScansOf(mayas, "doc_blocks"), []);
          assert.deepStrictEqual(seqScansOf(mayas, "docs"), []);
          // Grace reaches every doc: the word's few blocks and titles, through their GIN indexes.
          const graces = yield* explain(grace);
          assert.include(indexesOf(graces), "doc_blocks_search_idx");
          assert.include(indexesOf(graces), "docs_title_search_idx");
          assert.deepStrictEqual(seqScansOf(graces, "doc_blocks"), []);
          // Every term of several words and a phrase reads through them too.
          const gracesMany = yield* explain(grace, 'needle here "the needle"');
          assert.include(indexesOf(gracesMany), "doc_blocks_search_idx");
          assert.include(indexesOf(gracesMany), "docs_title_search_idx");
          assert.deepStrictEqual(seqScansOf(gracesMany, "doc_blocks"), []);
          // An older client's search (prose docs only) reads the same way.
          const mayasProse = yield* explain(maya, query.text, olderClientDocKinds);
          assert.include(indexesOf(mayasProse), "doc_access_workspace_id_user_id_idx");
          assert.deepStrictEqual(seqScansOf(mayasProse, "doc_blocks"), []);
          assert.deepStrictEqual(seqScansOf(mayasProse, "docs"), []);
          const gracesProse = yield* explain(grace, query.text, olderClientDocKinds);
          assert.include(indexesOf(gracesProse), "doc_blocks_search_idx");
          assert.deepStrictEqual(seqScansOf(gracesProse, "doc_blocks"), []);

          assert.lengthOf(yield* team.idsOf(maya, { text: "needle" }), 40);
          assert.lengthOf(yield* team.idsOf(grace, { text: "needle", limit: 50 }), 40);
        }),
      ),
    planTestTimeout,
  );
});
