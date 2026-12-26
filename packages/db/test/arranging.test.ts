import { assert, describe, it } from "@effect/vitest";
import { byOrder } from "@zeke/shared/docOrder";
import { eq, sql } from "drizzle-orm";
import { Effect } from "effect";
import { drizzleOf, toDatabaseError } from "../src/Database.ts";
import {
  arrangeDoc,
  arrangeDocFolder,
  arrangeSpace,
  arrangeSpaceFolder,
  createDoc,
  createDocFolder,
  createDocInSpace,
  createSpace,
  createSpaceFolder,
  Database,
  deleteDoc,
  deleteDocFolder,
  deleteSpace,
  deleteSpaceFolder,
  deleteWorkspace,
  DocFolderNameNotValid,
  DocFolderNotFound,
  DocNotShareable,
  DocPlaceChanged,
  DocRoleNotAllowed,
  getDoc,
  getSpace,
  leaveSpace,
  listDocs,
  listSpaceDocs,
  listSpaces,
  makeDocPrivate,
  moveDocToFolder,
  moveDocToSpace,
  moveDocToSpaceFolder,
  NoDocAccess,
  NoSpaceAccess,
  NotAWorkspaceMember,
  type PlacedRef,
  removeWorkspaceMember,
  renameSpaceFolder,
  setSpaceMember,
  shareDoc,
  SpaceFolderNotFound,
  SpaceRoleNotAllowed,
  updateSpace,
} from "../src/index.ts";
import { type DocPlace, placeDocsQuery } from "../src/placeOrder.ts";
import { docFolders, docs, spaceFolders, spaceMembers } from "../src/schema.ts";
import { makeSpaceTeam } from "./spaceFixtures.ts";
import {
  analyzePlanDatabase,
  atLocalDatabase,
  atPlanDatabase,
  decodeExplained,
  planNodes,
  planTestTimeout,
  rowsVisited,
  timeout,
} from "./testDatabase.ts";

/**
 * The order of docs, folders and Spaces, and folders in Spaces, against the
 * real local Postgres: who may arrange what, what each move does to the
 * place, and several people at once.
 */

const doc = (id: string): PlacedRef => ({ kind: "doc", id });
const folder = (id: string): PlacedRef => ({ kind: "folder", id });

/** Any write, tried for its refusal alone. */
type Attempt = Effect.Effect<unknown, unknown, Database>;

interface Listed {
  readonly id: string;
  readonly position: string | null;
  readonly createdAt: Date;
}

const named = (folders: ReadonlyArray<{ readonly name: string }>) =>
  folders.map((each) => each.name);

/** The ids of what shows in one place, in its order. */
const inOrder = (items: ReadonlyArray<Listed>) =>
  items
    .map((item) => ({ ...item, createdAt: item.createdAt.toISOString() }))
    .toSorted(byOrder)
    .map((item) => item.id);

/** A team with a Space its creator made, and one person for each role in it. */
const makeSpace = Effect.gen(function* () {
  const team = yield* makeSpaceTeam("Fernhill");
  const admin = yield* team.add("Grace", "admin");
  const creator = yield* team.add("Ada");
  const editor = yield* team.add("Bram");
  const commenter = yield* team.add("Cleo");
  const viewer = yield* team.add("Dina");
  const outsider = yield* team.add("Eli");
  const { space } = yield* createSpace(yield* team.memberOf(creator), { name: "Specs" });
  const access = yield* team.spaceOf(creator, space.id);
  yield* setSpaceMember(access, { userId: editor, role: "edit" });
  yield* setSpaceMember(access, { userId: commenter, role: "comment" });
  yield* setSpaceMember(access, { userId: viewer, role: "view" });
  const people = [creator, editor, commenter, viewer].toSorted();
  const create = (userId: string, title: string, folderId?: string) =>
    Effect.gen(function* () {
      const made = yield* createDocInSpace(yield* team.spaceOf(userId, space.id), {
        title,
        ...(folderId === undefined ? {} : { folderId }),
      });
      return made.doc.id;
    });
  /** What `userId` sees in a place of the Space: its top, or one folder. */
  const orderFor = (userId: string, folderId: string | null = null) =>
    Effect.gen(function* () {
      const seen = yield* team.spaceOf(userId, space.id);
      const listed = yield* listSpaceDocs(seen);
      const { folders } = yield* getSpace(seen);
      return inOrder([
        ...listed.filter((each) => each.spaceFolderId === folderId),
        ...(folderId === null ? folders : []),
      ]);
    });
  return {
    team,
    admin,
    creator,
    editor,
    commenter,
    viewer,
    outsider,
    people,
    spaceId: space.id,
    access,
    create,
    orderFor,
  };
});

/** What `userId` sees among their own docs and folders outside Spaces, or in one of the folders. */
const ownOrder = (
  team: Effect.Success<ReturnType<typeof makeSpaceTeam>>,
  userId: string,
  folderId: string | null = null,
) =>
  Effect.gen(function* () {
    const list = yield* listDocs(yield* team.memberOf(userId));
    return inOrder([
      ...list.docs.filter(
        (each) => each.isOwner && each.spaceId === null && each.folderId === folderId,
      ),
      ...(folderId === null ? list.folders : []),
    ]);
  });

const changeTimes = (docId: string) =>
  Effect.gen(function* () {
    const [row] = yield* drizzleOf(yield* Database)
      .select({ updatedAt: docs.updatedAt, editedAt: docs.editedAt })
      .from(docs)
      .where(eq(docs.id, docId))
      .pipe(Effect.mapError(toDatabaseError));
    return { updatedAt: row?.updatedAt.getTime(), editedAt: row?.editedAt.getTime() };
  });

describe("the order of a person's own docs and folders", () => {
  it.live(
    "starts with the newest on top and changes only for its owner, leaving the edit times alone",
    () =>
      atLocalDatabase(
        Effect.gen(function* () {
          const team = yield* makeSpaceTeam("Fernhill");
          const ada = yield* team.add("Ada");
          const bram = yield* team.add("Bram");
          const member = yield* team.memberOf(ada);
          const one = (yield* createDoc(member, { title: "One" })).id;
          const two = (yield* createDoc(member, { title: "Two" })).id;
          const ops = (yield* createDocFolder(member, { name: "Ops" })).id;
          const three = (yield* createDoc(member, { title: "Three" })).id;
          assert.deepStrictEqual(yield* ownOrder(team, ada), [three, ops, two, one]);

          const before = yield* changeTimes(three);
          const moved = yield* arrangeDoc(yield* team.docOf(ada, three), { after: doc(two) });
          assert.strictEqual(moved.doc.id, three);
          assert.isString(moved.doc.position);
          assert.deepStrictEqual(moved.docsChangedFor, [ada]);
          assert.deepStrictEqual(moved.spacesChangedFor, []);
          assert.deepStrictEqual(yield* ownOrder(team, ada), [ops, two, three, one]);
          assert.deepStrictEqual(yield* changeTimes(three), before);

          const arranged = yield* arrangeDocFolder(member, { folderId: ops, after: doc(one) });
          assert.strictEqual(arranged.folder.name, "Ops");
          assert.deepStrictEqual(arranged.docsChangedFor, [ada]);
          assert.deepStrictEqual(yield* ownOrder(team, ada), [two, three, one, ops]);
          yield* arrangeDoc(yield* team.docOf(ada, one), { after: folder(ops) });
          assert.deepStrictEqual(yield* ownOrder(team, ada), [two, three, ops, one]);
          yield* arrangeDocFolder(member, { folderId: ops.toUpperCase(), after: null });
          assert.deepStrictEqual(yield* ownOrder(team, ada), [ops, two, three, one]);

          // Dropped where it is: nobody hears of it.
          const still = yield* arrangeDoc(yield* team.docOf(ada, two), {
            after: folder(ops.toUpperCase()),
          });
          assert.deepStrictEqual(still.docsChangedFor, []);

          // A new one goes above everything placed.
          const four = (yield* createDoc(member, { title: "Four" })).id;
          assert.deepStrictEqual(yield* ownOrder(team, ada), [four, ops, two, three, one]);

          // Shared with Bram, who may edit it: he sees neither its place nor may change it.
          yield* shareDoc(yield* team.docOf(ada, two), {
            target: { kind: "user", userId: bram },
            role: "edit",
          });
          const asBram = yield* team.docOf(bram, two);
          assert.isNull((yield* getDoc(asBram)).position);
          assert.instanceOf(
            yield* arrangeDoc(asBram, { after: null }).pipe(Effect.flip),
            DocRoleNotAllowed,
          );
          assert.deepStrictEqual(yield* ownOrder(team, ada), [four, ops, two, three, one]);

          // Nobody else reaches the folder, the workspace's owner included.
          for (const other of [bram, team.owner]) {
            assert.instanceOf(
              yield* arrangeDocFolder(yield* team.memberOf(other), {
                folderId: ops,
                after: null,
              }).pipe(Effect.flip),
              DocFolderNotFound,
            );
          }
          assert.instanceOf(
            yield* arrangeDocFolder(member, { folderId: "not-a-uuid", after: null }).pipe(
              Effect.flip,
            ),
            DocFolderNotFound,
          );
          const gone = yield* team.docOf(ada, one);
          yield* removeWorkspaceMember(yield* team.memberOf(team.owner), ada);
          assert.instanceOf(
            yield* arrangeDoc(gone, { after: null }).pipe(Effect.flip),
            NotAWorkspaceMember,
          );
        }),
      ),
    timeout,
  );

  it.live(
    "keeps a shared doc in its folder and place, and moves it between folders without unsharing it",
    () =>
      atLocalDatabase(
        Effect.gen(function* () {
          const team = yield* makeSpaceTeam("Fernhill");
          const ada = yield* team.add("Ada");
          const bram = yield* team.add("Bram");
          const member = yield* team.memberOf(ada);
          const ops = (yield* createDocFolder(member, { name: "Ops" })).id;
          const plans = (yield* createDocFolder(member, { name: "Plans" })).id;
          const first = (yield* createDoc(member, { title: "First", folderId: ops })).id;
          const second = (yield* createDoc(member, { title: "Second", folderId: ops })).id;
          const inPlans = (yield* createDoc(member, { title: "Other", folderId: plans })).id;
          const access = yield* team.docOf(ada, first);
          yield* arrangeDoc(access, { after: null });
          yield* shareDoc(access, { target: { kind: "user", userId: bram }, role: "view" });
          assert.deepStrictEqual(yield* ownOrder(team, ada, ops), [first, second]);

          const before = yield* changeTimes(first);
          const moved = yield* moveDocToFolder(access, { folderId: plans });
          assert.strictEqual(moved.folderId, plans);
          assert.isTrue(moved.isShared);
          assert.deepStrictEqual(
            moved.sharedPeople.map((person) => person.userId),
            [bram],
          );
          assert.strictEqual((yield* getDoc(yield* team.docOf(bram, first))).role, "view");
          // On top of the folder, though it is older than what was there.
          assert.deepStrictEqual(yield* ownOrder(team, ada, plans), [first, inPlans]);
          assert.deepStrictEqual(yield* changeTimes(first), before);

          // Into the folder it is in: it keeps its place.
          yield* arrangeDoc(access, { after: doc(inPlans) });
          yield* moveDocToFolder(access, { folderId: plans });
          assert.deepStrictEqual(yield* ownOrder(team, ada, plans), [inPlans, first]);

          // Made private again, still in its place.
          yield* makeDocPrivate(access);
          assert.deepStrictEqual(yield* ownOrder(team, ada, plans), [inPlans, first]);

          yield* moveDocToFolder(access, { folderId: null });
          assert.deepStrictEqual(yield* ownOrder(team, ada), [first, plans, ops]);
          yield* deleteDocFolder(member, { folderId: plans });
          assert.deepStrictEqual(yield* ownOrder(team, ada), [inPlans, first, ops]);
          const { docs: listed } = yield* listDocs(member);
          assert.isNull(listed.find((each) => each.id === inPlans)?.position);
        }),
      ),
    timeout,
  );

  it.live(
    "refuses a neighbour that is not in the same place, with one answer for every reason",
    () =>
      atLocalDatabase(
        Effect.gen(function* () {
          const space = yield* makeSpace;
          const { team, creator, outsider } = space;
          const member = yield* team.memberOf(creator);
          const own = (yield* createDoc(member, { title: "Own" })).id;
          const other = (yield* createDoc(member, { title: "Other" })).id;
          const ops = (yield* createDocFolder(member, { name: "Ops" })).id;
          const inOps = (yield* createDoc(member, { title: "In ops", folderId: ops })).id;
          const inSpace = yield* space.create(creator, "In the Space");
          const theirs = (yield* createDoc(yield* team.memberOf(outsider), { title: "Eli's" })).id;
          const access = yield* team.docOf(creator, own);
          const elsewhere: ReadonlyArray<PlacedRef> = [
            doc(own),
            doc(inOps),
            doc(inSpace),
            doc(theirs),
            doc(crypto.randomUUID()),
            doc("not-a-uuid"),
            doc("nul\u0000"),
            folder(other),
          ];
          for (const after of elsewhere) {
            assert.instanceOf(
              yield* arrangeDoc(access, { after }).pipe(Effect.flip),
              DocPlaceChanged,
              JSON.stringify(after),
            );
          }
          assert.instanceOf(
            yield* arrangeDocFolder(member, { folderId: ops, after: doc(inOps) }).pipe(Effect.flip),
            DocPlaceChanged,
          );
          assert.instanceOf(
            yield* arrangeDoc(yield* team.docOf(creator, inSpace), { after: doc(own) }).pipe(
              Effect.flip,
            ),
            DocPlaceChanged,
          );
          assert.deepStrictEqual(yield* ownOrder(team, creator), [ops, other, own]);
        }),
      ),
    timeout,
  );
});

describe("the order in a Space", () => {
  it.live(
    "is shared: editors change it for everyone, others are refused, and strangers see nothing",
    () =>
      atLocalDatabase(
        Effect.gen(function* () {
          const space = yield* makeSpace;
          const { team, creator, editor, viewer, people } = space;
          const one = yield* space.create(creator, "One");
          const two = yield* space.create(creator, "Two");
          const { folder: made } = yield* createSpaceFolder(space.access, { name: "Drafts" });
          const three = yield* space.create(editor, "Three");
          assert.deepStrictEqual(yield* space.orderFor(viewer), [three, made.id, two, one]);

          // An editor places a doc they do not own.
          const before = yield* changeTimes(one);
          const moved = yield* arrangeDoc(yield* team.docOf(editor, one), { after: doc(three) });
          assert.deepStrictEqual(moved.docsChangedFor, people);
          // The folder it went above has a key now, and it comes with the Spaces list.
          assert.deepStrictEqual(moved.spacesChangedFor, people);
          for (const person of people) {
            assert.deepStrictEqual(yield* space.orderFor(person), [three, one, made.id, two]);
          }
          assert.deepStrictEqual(yield* changeTimes(one), before);

          const down = yield* arrangeDoc(yield* team.docOf(editor, one), { after: doc(two) });
          assert.deepStrictEqual([down.docsChangedFor, down.spacesChangedFor], [people, []]);
          const folderMoved = yield* arrangeSpaceFolder(
            yield* team.spaceOf(editor, space.spaceId),
            {
              folderId: made.id,
              after: doc(one),
            },
          );
          assert.deepStrictEqual(
            [folderMoved.docsChangedFor, folderMoved.spacesChangedFor],
            [[], people],
          );
          assert.deepStrictEqual(yield* space.orderFor(viewer), [three, two, one, made.id]);

          for (const reader of [space.commenter, viewer]) {
            const access = yield* team.spaceOf(reader, space.spaceId);
            const asReader = yield* team.docOf(reader, one);
            const attempts: ReadonlyArray<Attempt> = [
              arrangeDoc(asReader, { after: null }),
              moveDocToSpaceFolder(asReader, { folderId: made.id }),
              arrangeSpaceFolder(access, { folderId: made.id, after: null }),
              createSpaceFolder(access, { name: "Mine" }),
              renameSpaceFolder(access, { folderId: made.id, name: "Mine" }),
              deleteSpaceFolder(access, { folderId: made.id }),
            ];
            for (const attempt of attempts) {
              assert.instanceOf(yield* Effect.flip(attempt), SpaceRoleNotAllowed);
            }
          }
          for (const stranger of [team.owner, space.admin, space.outsider]) {
            assert.instanceOf(yield* team.docOf(stranger, one).pipe(Effect.flip), NoDocAccess);
            assert.instanceOf(
              yield* team.spaceOf(stranger, space.spaceId).pipe(Effect.flip),
              NoSpaceAccess,
            );
            assert.deepStrictEqual(yield* listSpaces(yield* team.memberOf(stranger)), []);
          }

          // Proofs read before the person left are checked again under the lock.
          const staleDoc = yield* team.docOf(editor, one);
          const staleSpace = yield* team.spaceOf(editor, space.spaceId);
          yield* leaveSpace(staleSpace);
          assert.instanceOf(
            yield* arrangeDoc(staleDoc, { after: null }).pipe(Effect.flip),
            NoDocAccess,
          );
          assert.instanceOf(
            yield* moveDocToSpaceFolder(staleDoc, { folderId: made.id }).pipe(Effect.flip),
            NoDocAccess,
          );
          assert.instanceOf(
            yield* createSpaceFolder(staleSpace, { name: "Late" }).pipe(Effect.flip),
            NoSpaceAccess,
          );
          assert.deepStrictEqual(yield* space.orderFor(viewer), [three, two, one, made.id]);
        }),
      ),
    timeout,
  );

  it.live(
    "moves a doc that changed Spaces since its access was read, and refuses to arrange it",
    () =>
      atLocalDatabase(
        Effect.gen(function* () {
          const space = yield* makeSpace;
          const { team, creator } = space;
          const { space: other } = yield* createSpace(yield* team.memberOf(creator), {
            name: "Other",
          });
          const moving = yield* space.create(creator, "Moving");
          const inFirst = yield* team.docOf(creator, moving);
          const toOther = yield* team.spaceOf(creator, other.id);
          yield* moveDocToSpace(inFirst, toOther);
          // Sent again, it is there already.
          assert.deepStrictEqual((yield* moveDocToSpace(inFirst, toOther)).affectedUserIds, []);
          const { space: third } = yield* createSpace(yield* team.memberOf(creator), {
            name: "Third",
          });
          // The access says the first Space, the doc is in the other: the move is still what was asked.
          const toThird = yield* moveDocToSpace(inFirst, yield* team.spaceOf(creator, third.id));
          assert.strictEqual(toThird.doc.spaceId, third.id);
          assert.isNull((yield* makeDocPrivate(inFirst)).doc.spaceId);
          yield* moveDocToSpace(yield* team.docOf(creator, moving), toOther);
          assert.instanceOf(
            yield* arrangeDoc(inFirst, { after: null }).pipe(Effect.flip),
            DocPlaceChanged,
          );
          const inOther = yield* team.docOf(creator, moving);
          yield* makeDocPrivate(inOther);
          // Out already: Private is what was asked.
          assert.isNull((yield* makeDocPrivate(inOther)).doc.spaceId);
          assert.instanceOf(
            yield* arrangeDoc(inOther, { after: null }).pipe(Effect.flip),
            DocPlaceChanged,
          );
          const own = yield* team.docOf(creator, moving);
          yield* moveDocToSpace(own, space.access);
          assert.instanceOf(
            yield* arrangeDoc(own, { after: null }).pipe(Effect.flip),
            DocPlaceChanged,
          );
        }),
      ),
    timeout,
  );
});

describe("folders in a Space", () => {
  it.live(
    "are made, renamed and deleted by its editors, keeping their documents",
    () =>
      atLocalDatabase(
        Effect.gen(function* () {
          const space = yield* makeSpace;
          const { team, creator, editor, viewer, people } = space;
          const asEditor = yield* team.spaceOf(editor, space.spaceId);
          const created = yield* createSpaceFolder(asEditor, { name: "  Drafts  " });
          assert.strictEqual(created.folder.name, "Drafts");
          assert.isNull(created.folder.position);
          assert.deepStrictEqual(created.spacesChangedFor, people);
          assert.deepStrictEqual(created.docsChangedFor, []);
          const drafts = created.folder.id;
          for (const name of ["", "  ", "x".repeat(101), "nul\u0000"]) {
            for (const attempt of [
              createSpaceFolder(asEditor, { name }),
              renameSpaceFolder(asEditor, { folderId: drafts, name }),
            ]) {
              assert.instanceOf(yield* Effect.flip(attempt), DocFolderNameNotValid);
            }
          }

          const inside = yield* space.create(creator, "Inside", drafts.toUpperCase());
          const loose = yield* space.create(creator, "Loose");
          // Any editor puts any document of the Space in one, on top.
          const before = yield* changeTimes(loose);
          const moved = yield* moveDocToSpaceFolder(yield* team.docOf(editor, loose), {
            folderId: drafts,
          });
          assert.strictEqual(moved.doc.spaceFolderId, drafts);
          assert.isNull(moved.doc.folderId);
          assert.deepStrictEqual(moved.docsChangedFor, people);
          assert.deepStrictEqual(yield* space.orderFor(viewer, drafts), [loose, inside]);
          assert.deepStrictEqual(yield* space.orderFor(viewer), [drafts]);
          assert.deepStrictEqual(yield* changeTimes(loose), before);
          const again = yield* moveDocToSpaceFolder(yield* team.docOf(editor, loose), {
            folderId: drafts,
          });
          assert.deepStrictEqual(again.docsChangedFor, []);

          // Out and in again: on top, though the other one is newer.
          yield* moveDocToSpaceFolder(yield* team.docOf(editor, inside), { folderId: null });
          yield* moveDocToSpaceFolder(yield* team.docOf(editor, inside), { folderId: drafts });
          assert.deepStrictEqual(yield* space.orderFor(viewer, drafts), [inside, loose]);

          // Everyone in the Space sees the folder, from every read of a Space.
          const renamed = yield* renameSpaceFolder(asEditor, { folderId: drafts, name: "Ideas" });
          assert.strictEqual(renamed.folder.name, "Ideas");
          assert.deepStrictEqual(renamed.spacesChangedFor, people);
          for (const person of people) {
            const [listed] = yield* listSpaces(yield* team.memberOf(person));
            assert.deepStrictEqual(named(listed?.folders ?? []), ["Ideas"]);
          }
          assert.deepStrictEqual(named((yield* getSpace(space.access)).folders), ["Ideas"]);
          assert.deepStrictEqual(
            named((yield* updateSpace(space.access, { name: "Specs" })).space.folders),
            ["Ideas"],
          );
          assert.deepStrictEqual(
            named(
              (yield* setSpaceMember(space.access, { userId: viewer, role: "view" })).space.folders,
            ),
            ["Ideas"],
          );

          const deleted = yield* deleteSpaceFolder(asEditor, { folderId: drafts.toUpperCase() });
          assert.strictEqual(deleted.id, drafts);
          assert.deepStrictEqual(deleted.docsChangedFor, people);
          assert.deepStrictEqual(deleted.spacesChangedFor, people);
          assert.deepStrictEqual(yield* space.orderFor(viewer), [loose, inside]);
          assert.deepStrictEqual(yield* changeTimes(loose), before);
          assert.instanceOf(
            yield* deleteSpaceFolder(asEditor, { folderId: drafts }).pipe(Effect.flip),
            SpaceFolderNotFound,
          );
        }),
      ),
    timeout,
  );

  it.live(
    "are only ever the Space's own, whatever id a client sends",
    () =>
      atLocalDatabase(
        Effect.gen(function* () {
          const space = yield* makeSpace;
          const { team, creator } = space;
          const member = yield* team.memberOf(creator);
          const { space: other } = yield* createSpace(member, { name: "Other" });
          const otherAccess = yield* team.spaceOf(creator, other.id);
          const elsewhere = (yield* createSpaceFolder(otherAccess, { name: "Elsewhere" })).folder
            .id;
          const personal = (yield* createDocFolder(member, { name: "Mine" })).id;
          const inSpace = yield* space.create(creator, "In the Space");
          const outside = yield* createDoc(member, { title: "Outside" });
          const docAccess = yield* team.docOf(creator, inSpace);
          const outsideAccess = yield* team.docOf(creator, outside.id);
          for (const folderId of [elsewhere, personal, crypto.randomUUID(), "not-a-uuid"]) {
            const attempts: ReadonlyArray<Attempt> = [
              moveDocToSpaceFolder(docAccess, { folderId }),
              createDocInSpace(space.access, { folderId }),
              moveDocToSpace(outsideAccess, space.access, { folderId }),
              moveDocToSpace(docAccess, space.access, { folderId }),
              renameSpaceFolder(space.access, { folderId, name: "Taken" }),
              arrangeSpaceFolder(space.access, { folderId, after: null }),
              deleteSpaceFolder(space.access, { folderId }),
            ];
            for (const attempt of attempts) {
              assert.instanceOf(yield* Effect.flip(attempt), SpaceFolderNotFound);
            }
          }
          // A Space's folder is no folder for a doc outside it, and the other way round.
          assert.instanceOf(
            yield* moveDocToFolder(outsideAccess, { folderId: elsewhere }).pipe(Effect.flip),
            DocFolderNotFound,
          );
          assert.instanceOf(
            yield* moveDocToFolder(docAccess, { folderId: personal }).pipe(Effect.flip),
            DocNotShareable,
          );
          assert.instanceOf(
            yield* moveDocToSpaceFolder(outsideAccess, { folderId: elsewhere }).pipe(Effect.flip),
            DocNotShareable,
          );
          assert.isNull((yield* getDoc(outsideAccess)).spaceId);
          assert.deepStrictEqual(yield* space.orderFor(creator), [inSpace]);
        }),
      ),
    timeout,
  );
});

describe("a doc someone moved while another person arranges it", () => {
  it.live(
    "goes nowhere when it is not in the place it was dropped in, on top or after an item",
    () =>
      atLocalDatabase(
        Effect.gen(function* () {
          const space = yield* makeSpace;
          const { team, creator, editor, spaceId } = space;
          const drafts = (yield* createSpaceFolder(space.access, { name: "Drafts" })).folder.id;
          const inDrafts = yield* space.create(creator, "In drafts", drafts);
          const one = yield* space.create(creator, "One");
          const moving = yield* space.create(creator, "Moving");
          const top = { spaceId, folderId: null };
          // Bram dragged it to the top of the list; Ada put it in Drafts first.
          const bram = yield* team.docOf(editor, moving);
          yield* moveDocToSpaceFolder(yield* team.docOf(creator, moving), { folderId: drafts });
          yield* arrangeDoc(yield* team.docOf(creator, moving), { after: doc(inDrafts) });
          for (const after of [null, doc(one), doc(inDrafts)]) {
            assert.instanceOf(
              yield* arrangeDoc(bram, { after, place: top }).pipe(Effect.flip),
              DocPlaceChanged,
            );
          }
          assert.deepStrictEqual(yield* space.orderFor(editor, drafts), [inDrafts, moving]);

          // Where it is, in any case of letters, it is arranged; and with no place named, as before.
          const here = { spaceId: spaceId.toUpperCase(), folderId: drafts.toUpperCase() };
          yield* arrangeDoc(bram, { after: null, place: here });
          assert.deepStrictEqual(yield* space.orderFor(editor, drafts), [moving, inDrafts]);
          yield* arrangeDoc(bram, { after: doc(inDrafts) });
          assert.deepStrictEqual(yield* space.orderFor(editor, drafts), [inDrafts, moving]);

          // A person's own: another folder, or a Space by now.
          const member = yield* team.memberOf(creator);
          const ops = (yield* createDocFolder(member, { name: "Ops" })).id;
          const own = (yield* createDoc(member, { title: "Own", folderId: ops })).id;
          const ownTop = { spaceId: null, folderId: null };
          assert.instanceOf(
            yield* arrangeDoc(yield* team.docOf(creator, own), {
              after: null,
              place: ownTop,
            }).pipe(Effect.flip),
            DocPlaceChanged,
          );
          yield* arrangeDoc(yield* team.docOf(creator, own), {
            after: null,
            place: { spaceId: null, folderId: ops },
          });
          yield* moveDocToSpace(yield* team.docOf(creator, own), space.access);
          assert.instanceOf(
            yield* arrangeDoc(yield* team.docOf(creator, own), {
              after: null,
              place: ownTop,
            }).pipe(Effect.flip),
            DocPlaceChanged,
          );
        }),
      ),
    timeout,
  );

  it.live(
    "stays in its folder when it is in another Space than the one it was taken out of a folder in",
    () =>
      atLocalDatabase(
        Effect.gen(function* () {
          const space = yield* makeSpace;
          const { team, creator, editor, spaceId } = space;
          const drafts = (yield* createSpaceFolder(space.access, { name: "Drafts" })).folder.id;
          const moving = yield* space.create(creator, "Moving", drafts);
          const { space: made } = yield* createSpace(yield* team.memberOf(creator), {
            name: "Other",
          });
          const other = yield* team.spaceOf(creator, made.id);
          yield* setSpaceMember(other, { userId: editor, role: "edit" });
          const later = (yield* createSpaceFolder(other, { name: "Later" })).folder.id;
          yield* moveDocToSpace(yield* team.docOf(creator, moving), other, { folderId: later });
          const bram = yield* team.docOf(editor, moving);
          assert.instanceOf(
            yield* moveDocToSpaceFolder(bram, { folderId: null, spaceId }).pipe(Effect.flip),
            DocPlaceChanged,
          );
          assert.strictEqual((yield* getDoc(bram)).spaceFolderId, later);
          const out = yield* moveDocToSpaceFolder(bram, {
            folderId: null,
            spaceId: made.id.toUpperCase(),
          });
          assert.isNull(out.doc.spaceFolderId);
        }),
      ),
    timeout,
  );
});

describe("moving a doc between places", () => {
  it.live(
    "puts it on top of the new one and out of its old folder, every way there is",
    () =>
      atLocalDatabase(
        Effect.gen(function* () {
          const space = yield* makeSpace;
          const { team, creator, people } = space;
          const member = yield* team.memberOf(creator);
          const ops = (yield* createDocFolder(member, { name: "Ops" })).id;
          const moving = (yield* createDoc(member, { title: "Moving", folderId: ops })).id;
          const drafts = (yield* createSpaceFolder(space.access, { name: "Drafts" })).folder.id;
          const inDrafts = yield* space.create(creator, "In drafts", drafts);
          const top = yield* space.create(creator, "Top");
          const access = () => team.docOf(creator, moving);
          yield* arrangeDoc(yield* access(), { after: null });

          const intoFolder = yield* moveDocToSpace(yield* access(), space.access, {
            folderId: drafts,
          });
          assert.strictEqual(intoFolder.doc.spaceFolderId, drafts);
          assert.isNull(intoFolder.doc.folderId);
          assert.deepStrictEqual(yield* space.orderFor(creator, drafts), [moving, inDrafts]);

          // An older app names no folder: nothing changes for a doc already there.
          const same = yield* moveDocToSpace(yield* access(), space.access);
          assert.deepStrictEqual(same.affectedUserIds, []);
          assert.strictEqual(same.doc.spaceFolderId, drafts);
          const toTop = yield* moveDocToSpace(yield* access(), space.access, { folderId: null });
          assert.deepStrictEqual(toTop.affectedUserIds, people);
          assert.deepStrictEqual(toTop.changedUserIds, []);
          assert.deepStrictEqual(yield* space.orderFor(creator), [moving, top, drafts]);

          // Into another Space without a folder, from a folder.
          yield* moveDocToSpaceFolder(yield* access(), { folderId: drafts });
          const { space: other } = yield* createSpace(member, { name: "Other" });
          const moved = yield* moveDocToSpace(
            yield* access(),
            yield* team.spaceOf(creator, other.id),
          );
          assert.isNull(moved.doc.spaceFolderId);

          // Out of a Space's folder, on top of the owner's docs.
          yield* moveDocToSpace(yield* access(), space.access, { folderId: drafts });
          const newer = (yield* createDoc(member, { title: "Newer" })).id;
          const { doc: madePrivate } = yield* makeDocPrivate(yield* access());
          assert.isNull(madePrivate.spaceFolderId);
          assert.deepStrictEqual(yield* ownOrder(team, creator), [moving, newer, ops]);

          // Deleting the Space takes its folders and leaves every document to its owner.
          yield* moveDocToSpace(yield* access(), space.access, { folderId: drafts });
          yield* arrangeDoc(yield* access(), { after: doc(inDrafts) });
          yield* deleteSpace(space.access);
          for (const docId of [moving, inDrafts, top]) {
            const kept = yield* getDoc(yield* team.docOf(creator, docId));
            assert.deepStrictEqual(
              [kept.spaceId, kept.spaceFolderId, kept.position],
              [null, null, null],
            );
          }
          const left = yield* drizzleOf(yield* Database)
            .select({ id: spaceFolders.id })
            .from(spaceFolders)
            .where(eq(spaceFolders.id, drafts))
            .pipe(Effect.mapError(toDatabaseError));
          assert.deepStrictEqual(left, []);
        }),
      ),
    timeout,
  );

  it.live(
    "leaves the old place behind when a Worker from before the order moves it",
    () =>
      atLocalDatabase(
        Effect.gen(function* () {
          const space = yield* makeSpace;
          const { team, creator } = space;
          const member = yield* team.memberOf(creator);
          const drizzle = drizzleOf(yield* Database);
          const { space: other } = yield* createSpace(member, { name: "Other" });
          const drafts = (yield* createSpaceFolder(space.access, { name: "Drafts" })).folder.id;
          const ops = (yield* createDocFolder(member, { name: "Ops" })).id;
          const plans = (yield* createDocFolder(member, { name: "Plans" })).id;
          /** That Worker's update: it names neither `position` nor `space_folder_id`. */
          const older = (docId: string, set: ReturnType<typeof sql>) =>
            drizzle
              .execute(sql`update ${docs} set ${set}, updated_at = now() where id = ${docId}::uuid`)
              .pipe(Effect.mapError(toDatabaseError));
          const placedAt = (docId: string) =>
            older(docId, sql`position = 'a5'`).pipe(Effect.as(docId));
          const own = (title: string, folderId: string | null) =>
            Effect.flatMap(createDoc(member, { title, folderId }), (made) => placedAt(made.id));
          const inSpace = (title: string, folderId?: string) =>
            Effect.flatMap(space.create(creator, title, folderId), placedAt);
          const placeOf = (docId: string) =>
            Effect.gen(function* () {
              const now = yield* getDoc(yield* team.docOf(creator, docId));
              return [now.spaceId, now.spaceFolderId, now.folderId, now.position];
            });

          // Into a Space, from an own folder and from the top.
          for (const folderId of [ops, null]) {
            const moving = yield* own("In", folderId);
            yield* older(moving, sql`space_id = ${space.spaceId}::uuid, folder_id = null`);
            assert.deepStrictEqual(yield* placeOf(moving), [space.spaceId, null, null, null]);
          }
          // Between Spaces, and made private, from a folder and from the top.
          for (const folderId of [drafts, undefined]) {
            const across = yield* inSpace("Across", folderId);
            yield* older(across, sql`space_id = ${other.id}::uuid, folder_id = null`);
            assert.deepStrictEqual(yield* placeOf(across), [other.id, null, null, null]);
            const out = yield* inSpace("Out", folderId);
            yield* older(out, sql`space_id = null`);
            assert.deepStrictEqual(yield* placeOf(out), [null, null, null, null]);
          }
          // Between own folders; into the one it is in, or renamed, it keeps its place.
          const between = yield* own("Between", ops);
          yield* older(between, sql`folder_id = ${ops}::uuid`);
          yield* older(between, sql`title = 'Renamed'`);
          assert.deepStrictEqual(yield* placeOf(between), [null, null, ops, "a5"]);
          yield* older(between, sql`folder_id = ${plans}::uuid`);
          assert.deepStrictEqual(yield* placeOf(between), [null, null, plans, null]);

          // Deleting an own folder: its docs out, then the row.
          const inPlans = yield* own("In plans", plans);
          yield* older(between, sql`position = 'a6'`);
          const run = (statement: ReturnType<typeof sql>) =>
            drizzle.execute(statement).pipe(Effect.mapError(toDatabaseError));
          yield* run(sql`update ${docs} set folder_id = null where folder_id = ${plans}::uuid`);
          yield* run(sql`delete from ${docFolders} where id = ${plans}::uuid`);
          for (const docId of [between, inPlans]) {
            assert.deepStrictEqual(yield* placeOf(docId), [null, null, null, null]);
          }

          // Deleting a Space with folders: its docs out, then the row.
          const last = [yield* inSpace("Top"), yield* inSpace("Inside", drafts)];
          yield* run(
            sql`update ${docs} set space_id = null where space_id = ${space.spaceId}::uuid`,
          );
          yield* run(sql`delete from spaces where id = ${space.spaceId}::uuid`);
          for (const docId of last) {
            assert.deepStrictEqual(yield* placeOf(docId), [null, null, null, null]);
          }
        }),
      ),
    timeout,
  );

  it.live(
    "goes with the workspace when it is deleted",
    () =>
      atLocalDatabase(
        Effect.gen(function* () {
          const space = yield* makeSpace;
          const drafts = (yield* createSpaceFolder(space.access, { name: "Drafts" })).folder.id;
          yield* space.create(space.creator, "Inside", drafts);
          const deleted = yield* deleteWorkspace(yield* space.team.memberOf(space.team.owner));
          assert.strictEqual(deleted.docIds.length, 1);
        }),
      ),
    timeout,
  );
});

describe("the order of a person's own list of Spaces", () => {
  it.live(
    "is each member's own, whatever their role",
    () =>
      atLocalDatabase(
        Effect.gen(function* () {
          const space = yield* makeSpace;
          const { team, creator, viewer, outsider } = space;
          const member = yield* team.memberOf(creator);
          const listed = (userId: string) =>
            Effect.gen(function* () {
              return inOrder(yield* listSpaces(yield* team.memberOf(userId)));
            });
          const second = (yield* createSpace(member, {
            name: "Second",
            members: { userIds: [viewer], role: "view" },
          })).space.id;
          const third = (yield* createSpace(member, {
            name: "Third",
            members: { userIds: [viewer], role: "view" },
          })).space.id;
          const first = space.spaceId;
          assert.deepStrictEqual(yield* listed(viewer), [third, second, first]);

          const asViewer = yield* team.spaceOf(viewer, first);
          assert.isTrue(yield* arrangeSpace(asViewer, { afterSpaceId: third.toUpperCase() }));
          assert.isFalse(yield* arrangeSpace(asViewer, { afterSpaceId: third }));
          assert.deepStrictEqual(yield* listed(viewer), [third, first, second]);
          assert.deepStrictEqual(yield* listed(creator), [third, second, first]);
          assert.isString((yield* getSpace(asViewer)).position);
          assert.isNull((yield* getSpace(space.access)).position);
          // An older app lists them by name still.
          assert.deepStrictEqual(
            (yield* listSpaces(yield* team.memberOf(viewer))).map((each) => each.name),
            ["Second", "Specs", "Third"],
          );
          // Renaming a Space answers the renamer's own place, not another's.
          yield* arrangeSpace(space.access, { afterSpaceId: null });
          assert.strictEqual(
            (yield* updateSpace(space.access, { name: "Specs" })).space.position,
            (yield* getSpace(space.access)).position,
          );

          const { space: hidden } = yield* createSpace(yield* team.memberOf(outsider), {
            name: "Hidden",
          });
          for (const afterSpaceId of [hidden.id, first, crypto.randomUUID(), "not-a-uuid"]) {
            assert.instanceOf(
              yield* arrangeSpace(asViewer, { afterSpaceId }).pipe(Effect.flip),
              DocPlaceChanged,
            );
          }
          yield* leaveSpace(asViewer);
          assert.instanceOf(
            yield* arrangeSpace(asViewer, { afterSpaceId: null }).pipe(Effect.flip),
            NoSpaceAccess,
          );
          assert.deepStrictEqual(yield* listed(viewer), [third, second]);
        }),
      ),
    timeout,
  );
});

describe("several people arranging at once", () => {
  it.live(
    "move docs between the same two Spaces in opposite directions without deadlock",
    () =>
      atLocalDatabase(
        Effect.gen(function* () {
          const space = yield* makeSpace;
          const { team, creator, editor } = space;
          for (let round = 0; round < 10; round += 1) {
            const spaceNamed = (name: string) =>
              Effect.map(
                Effect.flatMap(team.memberOf(creator), (member) =>
                  createSpace(member, { name, members: { userIds: [editor], role: "edit" } }),
                ),
                (made) => made.space.id,
              );
            const [a, b] = [yield* spaceNamed("A"), yield* spaceNamed("B")];
            const createIn = (userId: string, spaceId: string) =>
              Effect.flatMap(team.spaceOf(userId, spaceId), (access) =>
                Effect.map(createDocInSpace(access, {}), (made) => made.doc.id),
              );
            // Nobody placed any of them, and each one moved goes above the other's: with two
            // docs only one of the moves writes a key to the other's doc.
            const x = yield* createIn(creator, a);
            const z = yield* createIn(editor, b);
            const w = yield* createIn(creator, a);
            const [ofX, toB] = [yield* team.docOf(creator, x), yield* team.spaceOf(creator, b)];
            const [ofZ, toA] = [yield* team.docOf(editor, z), yield* team.spaceOf(editor, a)];
            yield* Effect.all([moveDocToSpace(ofX, toB), moveDocToSpace(ofZ, toA)], {
              concurrency: "unbounded",
            });
            const idsIn = (spaceId: string) =>
              Effect.map(Effect.flatMap(team.spaceOf(creator, spaceId), listSpaceDocs), inOrder);
            assert.deepStrictEqual([yield* idsIn(a), yield* idsIn(b)], [[z, w], [x]]);
          }
        }),
      ),
    timeout * 3,
  );

  it.live(
    "leave or lose a Space at once without deadlock, each doc whole",
    () =>
      atLocalDatabase(
        Effect.gen(function* () {
          const space = yield* makeSpace;
          const { team, creator, editor } = space;
          const creatorMember = yield* team.memberOf(creator);
          for (let round = 0; round < 8; round += 1) {
            const { space: made } = yield* createSpace(creatorMember, {
              name: "Going",
              members: { userIds: [editor], role: "edit" },
            });
            const going = yield* team.spaceOf(creator, made.id);
            const asEditor = yield* team.spaceOf(editor, made.id);
            const ids: Array<string> = [];
            for (let n = 0; n < 6; n += 1) {
              const { doc: created } = yield* createDocInSpace(n % 2 === 0 ? going : asEditor, {});
              ids.push(created.id);
            }
            const ofNth = (n: number) => team.docOf(n % 2 === 0 ? creator : editor, ids[n] ?? "");
            const [first, second, third, fourth] = [
              yield* ofNth(0),
              yield* ofNth(1),
              yield* ofNth(2),
              yield* ofNth(3),
            ];
            yield* Effect.all(
              [
                makeDocPrivate(first),
                makeDocPrivate(second),
                makeDocPrivate(third),
                moveDocToSpace(fourth, yield* team.spaceOf(editor, space.spaceId)),
                arrangeDoc(fourth, { after: null }).pipe(
                  // Out of the Space, or the Space gone, before its turn.
                  Effect.catchTags({
                    NoDocAccess: () => Effect.void,
                    DocPlaceChanged: () => Effect.void,
                  }),
                ),
                deleteSpace(going),
              ],
              { concurrency: "unbounded" },
            );
            for (const [n, id] of ids.entries()) {
              const kept = yield* getDoc(yield* team.docOf(n % 2 === 0 ? creator : editor, id));
              assert.isTrue(kept.spaceId === null || (n === 3 && kept.spaceId === space.spaceId));
              assert.isNull(kept.spaceFolderId);
            }
          }
        }),
      ),
    timeout * 3,
  );

  it.live(
    "never lose or repeat an item, and leave no two on one key",
    () =>
      atLocalDatabase(
        Effect.gen(function* () {
          const space = yield* makeSpace;
          const { team, creator, editor } = space;
          const made: Array<string> = [];
          for (let n = 0; n < 6; n += 1) {
            made.push(yield* space.create(n % 2 === 0 ? creator : editor, `Doc ${n}`));
          }
          const drafts = (yield* createSpaceFolder(space.access, { name: "Drafts" })).folder.id;
          const drop = (userId: string, docId: string, after: PlacedRef | null) =>
            Effect.flatMap(team.docOf(userId, docId), (access) => arrangeDoc(access, { after }));
          for (let round = 0; round < 6; round += 1) {
            const at = (n: number) => made[(round + n) % made.length] ?? "";
            const created = yield* Effect.all(
              [
                drop(creator, at(0), doc(at(3))),
                drop(editor, at(1), doc(at(3))),
                drop(editor, at(2), null),
                arrangeSpaceFolder(space.access, { folderId: drafts, after: doc(at(3)) }),
                space.create(editor, `Made ${round}`),
              ],
              { concurrency: "unbounded" },
            );
            made.push(created[4]);
            const order = yield* space.orderFor(creator);
            assert.deepStrictEqual(order.toSorted(), [...made, drafts].toSorted());
            // Whoever came last sits right after the one all three went after.
            const next = order[order.indexOf(at(3)) + 1] ?? "";
            assert.include([at(0), at(1), drafts], next);
          }
          const listed = yield* listSpaceDocs(space.access);
          const keys = listed.flatMap((each) => (each.position === null ? [] : [each.position]));
          assert.strictEqual(new Set(keys).size, keys.length);
        }),
      ),
    timeout * 3,
  );

  it.live(
    "never give a doc that left meanwhile a key of the place it left, nor deadlock",
    () =>
      atLocalDatabase(
        Effect.gen(function* () {
          const space = yield* makeSpace;
          const { team, creator, editor } = space;
          for (let round = 0; round < 8; round += 1) {
            const drafts = (yield* createSpaceFolder(space.access, { name: "Drafts" })).folder.id;
            const leaving = yield* space.create(creator, "Leaving", drafts);
            const staying = yield* space.create(creator, "Staying", drafts);
            const deleting = yield* space.create(creator, "Deleting", drafts);
            const [asEditor, own, member] = [
              yield* team.docOf(editor, staying),
              yield* team.docOf(creator, leaving),
              yield* team.memberOf(creator),
            ];
            yield* Effect.all(
              [
                // Gives a key to everything in the folder below its new place.
                arrangeDoc(asEditor, { after: null }),
                makeDocPrivate(own),
                deleteDoc(member, deleting),
                moveDocToSpaceFolder(asEditor, { folderId: null }),
              ],
              { concurrency: "unbounded" },
            );
            const left = yield* getDoc(yield* team.docOf(creator, leaving));
            assert.deepStrictEqual([left.spaceId, left.spaceFolderId], [null, null]);
            assert.strictEqual((yield* ownOrder(team, creator))[0], leaving);
            assert.deepStrictEqual(yield* space.orderFor(creator, drafts), []);
            yield* deleteSpaceFolder(space.access, { folderId: drafts });
          }
        }),
      ),
    timeout * 3,
  );

  it.live(
    "a folder deleted while a doc moves into it keeps the doc",
    () =>
      atLocalDatabase(
        Effect.gen(function* () {
          const space = yield* makeSpace;
          const { team, creator, editor } = space;
          const moving = yield* space.create(creator, "Moving");
          for (let round = 0; round < 8; round += 1) {
            const drafts = (yield* createSpaceFolder(space.access, { name: "Drafts" })).folder.id;
            const access = yield* team.docOf(editor, moving);
            yield* Effect.all(
              [
                moveDocToSpaceFolder(access, { folderId: drafts }).pipe(
                  Effect.catchTag("SpaceFolderNotFound", () => Effect.void),
                ),
                deleteSpaceFolder(space.access, { folderId: drafts }),
              ],
              { concurrency: "unbounded" },
            );
            assert.deepStrictEqual(yield* space.orderFor(creator), [moving]);
          }
        }),
      ),
    timeout * 3,
  );
});

describe("keys that leave no room", () => {
  it.live(
    "are made afresh for the one place, and nothing else moves",
    () =>
      atLocalDatabase(
        Effect.gen(function* () {
          const space = yield* makeSpace;
          const { team, creator } = space;
          const ids = [
            yield* space.create(creator, "A"),
            yield* space.create(creator, "B"),
            yield* space.create(creator, "C"),
          ].toSorted();
          const drafts = (yield* createSpaceFolder(space.access, { name: "Drafts" })).folder.id;
          const inside = yield* space.create(creator, "Inside", drafts);
          const drizzle = drizzleOf(yield* Database);
          // As two Workers of different ages could leave them.
          yield* drizzle
            .execute(
              sql`update ${docs} set position = 'a5' where ${docs.spaceId} = ${space.spaceId}::uuid`,
            )
            .pipe(Effect.mapError(toDatabaseError));
          yield* drizzle
            .execute(sql`update ${spaceFolders} set position = 'a5' where id = ${drafts}::uuid`)
            .pipe(Effect.mapError(toDatabaseError));
          const before = yield* space.orderFor(creator);
          assert.deepStrictEqual(before, [...ids, drafts].toSorted());
          const [first = "", second = "", third = "", fourth = ""] = before;
          const access = yield* space.team.spaceOf(creator, space.spaceId);
          yield* fourth === drafts
            ? arrangeSpaceFolder(access, { folderId: drafts, after: doc(first) })
            : arrangeDoc(yield* team.docOf(creator, fourth), {
                after: first === drafts ? folder(drafts) : doc(first),
              });
          assert.deepStrictEqual(yield* space.orderFor(creator), [first, fourth, second, third]);
          const listed = yield* listSpaceDocs(access);
          assert.strictEqual(listed.find((each) => each.id === inside)?.position, "a5");
          const keys = [
            ...listed.filter((each) => each.id !== inside),
            ...(yield* getSpace(access)).folders,
          ].map((each) => each.position);
          assert.strictEqual(new Set(keys).size, 4);
        }),
      ),
    timeout,
  );
});

describe("the queries that arrange", () => {
  it.live(
    "read one place through an index, and every Space's folders in one query",
    () =>
      atPlanDatabase(
        Effect.gen(function* () {
          const space = yield* makeSpace;
          const { team, creator, editor } = space;
          const member = yield* team.memberOf(creator);
          const drizzle = drizzleOf(yield* Database);
          const drafts = (yield* createSpaceFolder(space.access, { name: "Drafts" })).folder.id;
          const ops = (yield* createDocFolder(member, { name: "Ops" })).id;
          const noise = (yield* createSpace(yield* team.memberOf(editor), { name: "Noise" })).space;
          const insertDocs = (count: number, columns: string, values: ReturnType<typeof sql>) =>
            drizzle.execute(
              sql`insert into docs (workspace_id, title, ${sql.raw(columns)})
                  select ${team.workspaceId}::uuid, 'Doc ' || n, ${values} from generate_series(1, ${count}::int) as n`,
            );
          yield* insertDocs(6000, "owner_id", sql`${editor}`);
          yield* insertDocs(6000, "owner_id, space_id", sql`${editor}, ${noise.id}::uuid`);
          yield* insertDocs(
            10,
            "owner_id, space_id, space_folder_id",
            sql`${editor}, ${space.spaceId}::uuid, ${drafts}::uuid`,
          );
          yield* insertDocs(10, "owner_id, space_id", sql`${editor}, ${space.spaceId}::uuid`);
          yield* insertDocs(10, "owner_id, folder_id", sql`${creator}, ${ops}::uuid`);
          yield* insertDocs(10, "owner_id", sql`${creator}`);
          yield* analyzePlanDatabase;

          const { workspaceId } = team;
          const inSpace = { kind: "space", workspaceId, spaceId: space.spaceId } as const;
          const own = { kind: "own", workspaceId, ownerId: creator } as const;
          const places: ReadonlyArray<DocPlace> = [
            { ...inSpace, folderId: null },
            { ...inSpace, folderId: drafts },
            { ...own, folderId: null },
            { ...own, folderId: ops },
          ];
          for (const place of places) {
            const explained = yield* drizzle
              .execute(
                sql`explain (analyze, format json) ${placeDocsQuery(drizzle, place).getSQL()}`,
              )
              .pipe(
                Effect.mapError(toDatabaseError),
                Effect.map((result) => decodeExplained(result.rows)),
              );
            const scans = planNodes(explained[0]["QUERY PLAN"][0].Plan).filter(
              (node) => node["Relation Name"] === "docs",
            );
            assert.isNotEmpty(scans);
            for (const scan of scans) {
              assert.notStrictEqual(scan["Node Type"], "Seq Scan", JSON.stringify(scan));
              assert.isAtMost(rowsVisited(scan), 25, JSON.stringify(scan));
            }
          }

          // A drop on top of ten docs with no key gives them all one, in two statements at most.
          const [some] = (yield* listSpaceDocs(space.access)).filter(
            (each) => each.spaceFolderId === null,
          );
          yield* arrangeDoc(yield* team.docOf(editor, some?.id ?? ""), { after: folder(drafts) });
          assert.strictEqual((yield* space.orderFor(creator)).length, 11);
        }),
      ),
    planTestTimeout,
  );
});

describe("the columns behind the order", () => {
  it.live(
    "hold keys Postgres compares as the apps do",
    () =>
      atLocalDatabase(
        Effect.gen(function* () {
          const drizzle = drizzleOf(yield* Database);
          for (const column of [
            docs.position,
            docFolders.position,
            spaceFolders.position,
            spaceMembers.position,
          ]) {
            assert.strictEqual(column.getSQLType(), 'text COLLATE "C"');
          }
          const rows = yield* drizzle
            .execute<{ readonly collation: string }>(
              sql`select collation_name as collation from information_schema.columns
                  where column_name = 'position' and collation_name is not null
                    and table_name in ('docs', 'doc_folders', 'space_folders', 'space_members')`,
              "objects",
            )
            .pipe(Effect.mapError(toDatabaseError));
          assert.deepStrictEqual(
            rows.map((row) => row.collation),
            ["C", "C", "C", "C"],
          );
        }),
      ),
    timeout,
  );
});
