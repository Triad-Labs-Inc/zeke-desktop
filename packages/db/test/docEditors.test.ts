import { assert, describe, it } from "@effect/vitest";
import { eq } from "drizzle-orm";
import { Effect } from "effect";
import { Database, drizzleOf, toDatabaseError } from "../src/Database.ts";
import {
  createDocInSpace,
  createSpace,
  getDoc,
  listDocs,
  projectDocBlocks,
  setSpaceMember,
  type DocProjectionResult,
} from "../src/index.ts";
import { users } from "../src/schema.ts";
import { makeSpaceTeam } from "./spaceFixtures.ts";
import { atLocalDatabase, timeout } from "./testDatabase.ts";

/**
 * Who made a doc's latest edit (`docs.edited_by_user_id`): what the
 * projection records, who it says should hear of a change, and that a doc
 * with nobody recorded reads as nobody, never its owner.
 */

const makeSpaceDoc = Effect.gen(function* () {
  const team = yield* makeSpaceTeam("Fernhill");
  const priya = yield* team.add("Priya Raman");
  const jonah = yield* team.add("Jonah Okafor");
  const outsider = yield* team.add("Outsider");
  const { space } = yield* createSpace(yield* team.memberOf(team.owner), { name: "Q1 planning" });
  const creator = yield* team.spaceOf(team.owner, space.id);
  yield* setSpaceMember(creator, { userId: priya, role: "edit" });
  yield* setSpaceMember(creator, { userId: jonah, role: "view" });
  const { doc } = yield* createDocInSpace(creator, { title: "Planning offsite notes" });
  let at = Date.now();
  const project = (editedByUserId?: string | null) =>
    projectDocBlocks({
      kind: "doc",
      workspaceId: team.workspaceId,
      docId: doc.id,
      formatVersion: 1,
      blocks: [{ blockId: "p", kind: "paragraph", text: `Edit ${at}` }],
      editedAt: new Date((at += 1000)),
      ...(editedByUserId === undefined ? {} : { editedByUserId }),
    });
  const editedByFor = (userId: string) =>
    Effect.gen(function* () {
      const details = yield* getDoc(yield* team.docOf(userId, doc.id));
      const listed = (yield* listDocs(yield* team.memberOf(userId))).docs.find(
        (each) => each.id === doc.id,
      );
      assert.deepStrictEqual(listed?.editedBy, details.editedBy);
      return details.editedBy;
    });
  return { team, priya, jonah, outsider, doc, project, editedByFor };
});

const editorChangedFor = (result: DocProjectionResult) =>
  result.kind === "updated" || result.kind === "unchanged" ? result.editorChangedFor : undefined;

describe("who made a doc's latest edit", () => {
  it.live(
    "is nobody for a new doc and one projected without an editor, never its owner",
    () =>
      atLocalDatabase(
        Effect.gen(function* () {
          const space = yield* makeSpaceDoc;
          assert.isNull(yield* space.editedByFor(space.team.owner));
          // A room from before editors were recorded leaves it as it was.
          const older = yield* space.project();
          assert.strictEqual(older.kind, "updated");
          assert.deepStrictEqual(editorChangedFor(older), []);
          assert.isNull(yield* space.editedByFor(space.team.owner));
          // A room that recorded nobody (a seeded copy) says so.
          assert.deepStrictEqual(editorChangedFor(yield* space.project(null)), []);
          assert.isNull(yield* space.editedByFor(space.priya));
        }),
      ),
    timeout,
  );

  it.live(
    "an edit by a second person changes it for everyone in the Space, told once per change",
    () =>
      atLocalDatabase(
        Effect.gen(function* () {
          const space = yield* makeSpaceDoc;
          const everyone = [space.team.owner, space.priya, space.jonah].toSorted();

          const first = yield* space.project(space.team.owner);
          assert.deepStrictEqual(editorChangedFor(first), everyone);
          for (const userId of everyone) {
            assert.deepStrictEqual(yield* space.editedByFor(userId), {
              userId: space.team.owner,
              name: "Owner",
            });
          }
          // The same person again: nobody is told.
          assert.deepStrictEqual(editorChangedFor(yield* space.project(space.team.owner)), []);

          const second = yield* space.project(space.priya);
          assert.deepStrictEqual(editorChangedFor(second), everyone);
          for (const userId of everyone) {
            assert.deepStrictEqual(yield* space.editedByFor(userId), {
              userId: space.priya,
              name: "Priya Raman",
            });
          }
          // An older snapshot changes nothing.
          const stale = yield* projectDocBlocks({
            kind: "doc",
            workspaceId: space.team.workspaceId,
            docId: space.doc.id,
            formatVersion: 1,
            blocks: [],
            editedAt: new Date(0),
            editedByUserId: space.team.owner,
          });
          assert.strictEqual(stale.kind, "stale");
          assert.strictEqual((yield* space.editedByFor(space.jonah))?.userId, space.priya);
        }),
      ),
    timeout,
  );

  it.live(
    "is nobody once that person's account is deleted, and a deleted editor never fails a projection",
    () =>
      atLocalDatabase(
        Effect.gen(function* () {
          const space = yield* makeSpaceDoc;
          yield* space.project(space.outsider);
          assert.strictEqual((yield* space.editedByFor(space.priya))?.userId, space.outsider);

          const drizzle = drizzleOf(yield* Database);
          yield* drizzle
            .delete(users)
            .where(eq(users.id, space.outsider))
            .pipe(Effect.mapError(toDatabaseError));
          assert.isNull(yield* space.editedByFor(space.priya));

          // A room that still names them: stored as nobody.
          const after = yield* space.project(space.outsider);
          assert.strictEqual(after.kind, "updated");
          assert.isNull(yield* space.editedByFor(space.priya));
        }),
      ),
    timeout,
  );
});
