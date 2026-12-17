import { assert, describe, it } from "@effect/vitest";
import {
  DocActionNotAllowed,
  DocDeleted,
  DocDetails,
  docMakePrivatePath,
  docPath,
  DocNotFound,
  docSharePath,
  InvalidWorkspaceRequest,
  SpaceActionNotAllowed,
  SpaceDeleted,
  SpaceDetails,
  SpaceDocList,
  spaceDocsPath,
  SpaceLastEditor,
  SpaceMemberNotAddable,
  spaceLeavePath,
  SpaceLeft,
  SpaceList,
  SpaceNotFound,
  spacePath,
  Workspace,
  WorkspaceActionNotAllowed,
  WorkspaceNotFound,
  workspaceSpacesPath,
  workspacesPath,
} from "@zeke/shared";
import { Effect } from "effect";
import type { TestSession } from "./testBetterAuth.ts";
import { createDoc, get, remove, send, shared, user } from "./testDocRoutes.ts";
import {
  bodyText,
  expectJson,
  jsonHeaders,
  jsonRequest,
  type Team,
  timeout,
} from "./testRoutes.ts";
import {
  accessToldTo,
  byUserId,
  createSpace,
  createSpaceDoc,
  memberSet,
  movedToSpace,
  moveToSpace,
  removeMember,
  setMember,
  withAllKinds,
  withSpace,
} from "./testSpaceRoutes.ts";

/**
 * The Space routes (`spaceRoutes.ts`; a client that names no doc kinds is
 * `spaceRoutesOlderClient.test.ts`), against the real local Postgres with real
 * sessions (see `testRoutes.ts`): Ada owns the team, Grace is an admin,
 * Linus creates the Space, and the people added here hold each Space role.
 * The doc rooms are recorded (`testDocRooms.ts`).
 */

const spaceNotFoundBody = (team: Team, session: TestSession) =>
  Effect.flatMap(get(team, session, spacePath(team.workspaceId, crypto.randomUUID())), bodyText);

/** What the doc rooms heard about `userId` alone, of everything they heard since. */
const toldAbout = (team: Team, userId: string) =>
  accessToldTo(team).filter((change) => change.userId === userId);

describe("the Space routes", () => {
  it.live(
    "create a Space with its creator as editor, list it only to its members, and read it",
    () =>
      withSpace((team, people, spaceId) =>
        Effect.gen(function* () {
          const created = yield* expectJson(
            yield* send(team, people.editor, "POST", workspaceSpacesPath(team.workspaceId), {
              name: "  Design ",
              description: "Pictures",
            }),
            200,
            SpaceDetails,
          );
          assert.strictEqual(created.name, "Design");
          assert.strictEqual(created.description, "Pictures");
          assert.strictEqual(created.role, "edit");
          assert.isTrue(created.canDelete);
          assert.deepStrictEqual(
            created.members.map((member) => [member.userId, member.role]),
            [[people.editor.user.id, "edit"]],
          );
          for (const body of [{ name: " " }, { name: "x".repeat(101) }, { description: "x" }]) {
            yield* expectJson(
              yield* send(team, people.editor, "POST", workspaceSpacesPath(team.workspaceId), body),
              400,
              InvalidWorkspaceRequest,
            );
          }

          const listed = (session: TestSession) =>
            Effect.flatMap(get(team, session, workspaceSpacesPath(team.workspaceId)), (answer) =>
              expectJson(answer, 200, SpaceList),
            );
          assert.deepStrictEqual(
            (yield* listed(people.editor)).spaces.map((space) => space.name),
            ["Design", "Engineering"],
          );
          assert.deepStrictEqual(
            (yield* listed(people.viewer)).spaces.map((space) => [space.name, space.role]),
            [["Engineering", "view"]],
          );
          // Owners and admins of the workspace see only the Spaces they are in.
          assert.deepStrictEqual((yield* listed(team.ada)).spaces, []);
          assert.deepStrictEqual((yield* listed(team.grace)).spaces, []);
          yield* expectJson(
            yield* get(team, team.eve, workspaceSpacesPath(team.workspaceId)),
            404,
            WorkspaceNotFound,
          );

          for (const session of [people.creator, people.editor, people.commenter, people.viewer]) {
            const read = yield* expectJson(
              yield* get(team, session, spacePath(team.workspaceId, spaceId)),
              200,
              SpaceDetails,
            );
            assert.strictEqual(read.memberCount, 4);
            assert.strictEqual(read.canDelete, session === people.creator);
          }
          // Not in it: the same answer as a Space that does not exist, byte for byte.
          const missing = yield* spaceNotFoundBody(team, people.outsider);
          for (const session of [people.outsider, team.ada, team.grace]) {
            const answer = yield* get(team, session, spacePath(team.workspaceId, spaceId));
            assert.strictEqual(answer.status, 404);
            assert.strictEqual(yield* bodyText(answer), missing);
          }
          const notUuid = yield* get(team, people.outsider, spacePath(team.workspaceId, "nope"));
          assert.strictEqual(notUuid.status, 404);
          assert.strictEqual(yield* bodyText(notUuid), missing);
          yield* expectJson(
            yield* get(team, team.eve, spacePath(team.workspaceId, spaceId)),
            404,
            WorkspaceNotFound,
          );
        }),
      ),
    timeout,
  );

  it.live(
    "create a Space with its first members in one request, or refuse it all for one who may not be added",
    () =>
      withSpace((team, people) =>
        Effect.gen(function* () {
          const created = yield* expectJson(
            yield* send(team, people.editor, "POST", workspaceSpacesPath(team.workspaceId), {
              name: "Launch",
              members: {
                userIds: [people.viewer.user.id, people.editor.user.id, people.outsider.user.id],
                role: "comment",
              },
            }),
            200,
            SpaceDetails,
          );
          assert.deepStrictEqual(
            created.members.map((member) => [member.userId, member.role]).toSorted(byUserId),
            [
              [people.editor.user.id, "edit"],
              [people.viewer.user.id, "comment"],
              [people.outsider.user.id, "comment"],
            ].toSorted(byUserId),
          );
          const listed = (session: TestSession) =>
            Effect.flatMap(get(team, session, workspaceSpacesPath(team.workspaceId)), (answer) =>
              expectJson(answer, 200, SpaceList),
            );
          assert.deepStrictEqual(
            (yield* listed(people.outsider)).spaces.map((space) => [space.name, space.role]),
            [["Launch", "comment"]],
          );

          // Mary is a guest who shares no channel with Edda; Eve is not in the team.
          for (const refused of [team.mary.user.id, team.eve.user.id]) {
            yield* expectJson(
              yield* send(team, people.editor, "POST", workspaceSpacesPath(team.workspaceId), {
                name: "Refused",
                members: { userIds: [people.commenter.user.id, refused], role: "view" },
              }),
              400,
              SpaceMemberNotAddable,
            );
          }
          // Nothing was made, for Edda or for the members named beside the refused one.
          assert.deepStrictEqual(
            (yield* listed(people.editor)).spaces.map((space) => space.name),
            ["Engineering", "Launch"],
          );
          assert.deepStrictEqual(
            (yield* listed(people.commenter)).spaces.map((space) => space.name),
            ["Engineering"],
          );
        }),
      ),
    timeout,
  );

  it.live(
    "rename and describe for editors only",
    () =>
      withSpace((team, people, spaceId) =>
        Effect.gen(function* () {
          const path = spacePath(team.workspaceId, spaceId);
          const renamed = yield* expectJson(
            yield* send(team, people.editor, "PATCH", path, {
              name: "Platform",
              description: "Servers and apps",
            }),
            200,
            SpaceDetails,
          );
          assert.strictEqual(renamed.name, "Platform");
          assert.strictEqual(renamed.description, "Servers and apps");
          const cleared = yield* expectJson(
            yield* send(team, people.creator, "PATCH", path, { description: null }),
            200,
            SpaceDetails,
          );
          assert.strictEqual(cleared.name, "Platform");
          assert.isNull(cleared.description);
          for (const session of [people.commenter, people.viewer]) {
            yield* expectJson(
              yield* send(team, session, "PATCH", path, { name: "Mine" }),
              403,
              SpaceActionNotAllowed,
            );
          }
          for (const session of [people.outsider, team.ada, team.grace]) {
            yield* expectJson(
              yield* send(team, session, "PATCH", path, { name: "Mine" }),
              404,
              SpaceNotFound,
            );
          }
          yield* expectJson(
            yield* send(team, people.editor, "PATCH", path, { name: "" }),
            400,
            InvalidWorkspaceRequest,
          );
        }),
      ),
    timeout,
  );

  it.live(
    "add, change and remove members for editors only, keeping one editor",
    () =>
      withSpace((team, people, spaceId) =>
        Effect.gen(function* () {
          const doc = yield* createSpaceDoc(team, people.editor, spaceId, { title: "Plan" });
          const added = yield* memberSet(
            team,
            people.editor,
            spaceId,
            people.outsider.user.id,
            "comment",
          );
          assert.include(
            added.members.map((member) => member.userId),
            people.outsider.user.id,
          );
          // Every member hears the Space changed; the doc's room hears each
          // one's role now, the new member's included.
          assert.deepInclude(accessToldTo(team), {
            docId: doc.id,
            userId: people.outsider.user.id,
            role: "comment",
          });
          // The viewer goes up to edit, then down to view again.
          yield* memberSet(team, people.creator, spaceId, people.viewer.user.id, "edit");
          yield* memberSet(team, people.creator, spaceId, people.viewer.user.id, "view");
          assert.deepStrictEqual(toldAbout(team, people.viewer.user.id), [
            { docId: doc.id, userId: people.viewer.user.id, role: "edit" },
            { docId: doc.id, userId: people.viewer.user.id, role: "view" },
          ]);

          for (const session of [people.commenter, people.viewer]) {
            yield* expectJson(
              yield* setMember(team, session, spaceId, team.mary.user.id, "view"),
              403,
              SpaceActionNotAllowed,
            );
            yield* expectJson(
              yield* removeMember(team, session, spaceId, people.outsider.user.id),
              403,
              SpaceActionNotAllowed,
            );
          }
          for (const session of [team.ada, team.grace]) {
            yield* expectJson(
              yield* setMember(team, session, spaceId, session.user.id, "edit"),
              404,
              SpaceNotFound,
            );
          }
          // Someone outside the workspace cannot be added.
          yield* expectJson(
            yield* setMember(team, people.editor, spaceId, team.eve.user.id, "view"),
            400,
            SpaceMemberNotAddable,
          );
          // Removing oneself is leaving.
          yield* expectJson(
            yield* removeMember(team, people.editor, spaceId, people.editor.user.id),
            403,
            SpaceActionNotAllowed,
          );

          // The editor removes the new member: they lose the Space's doc at once.
          const removed = yield* expectJson(
            yield* removeMember(team, people.editor, spaceId, people.outsider.user.id),
            200,
            SpaceDetails,
          );
          assert.notInclude(
            removed.members.map((member) => member.userId),
            people.outsider.user.id,
          );
          assert.deepStrictEqual(toldAbout(team, people.outsider.user.id), [
            { docId: doc.id, userId: people.outsider.user.id, role: null },
          ]);
          // A removed member is a stranger to the Space and its doc.
          yield* expectJson(
            yield* get(team, people.outsider, spacePath(team.workspaceId, spaceId)),
            404,
            SpaceNotFound,
          );
          yield* expectJson(
            yield* get(team, people.outsider, docPath(team.workspaceId, doc.id)),
            404,
            DocNotFound,
          );
          yield* expectJson(
            yield* get(team, people.outsider, spaceDocsPath(team.workspaceId, spaceId)),
            404,
            SpaceNotFound,
          );

          // Down to one editor: lowering or removing them is refused.
          yield* memberSet(team, people.creator, spaceId, people.editor.user.id, "view");
          yield* expectJson(
            yield* setMember(team, people.creator, spaceId, people.creator.user.id, "view"),
            409,
            SpaceLastEditor,
          );
          yield* expectJson(
            yield* send(
              team,
              people.creator,
              "POST",
              spaceLeavePath(team.workspaceId, spaceId),
              {},
            ),
            409,
            SpaceLastEditor,
          );
        }),
      ),
    timeout,
  );

  it.live(
    "leave for any member but the last editor",
    () =>
      withSpace((team, people, spaceId) =>
        Effect.gen(function* () {
          const doc = yield* createSpaceDoc(team, people.creator, spaceId, { title: "Notes" });
          team.recordedDocRooms.accessChanges.splice(0);
          const leave = (session: TestSession) =>
            send(team, session, "POST", spaceLeavePath(team.workspaceId, spaceId), {});
          const left = yield* expectJson(yield* leave(people.viewer), 200, SpaceLeft);
          assert.deepStrictEqual(left, { _tag: "SpaceLeft", id: spaceId });
          assert.deepStrictEqual(toldAbout(team, people.viewer.user.id), [
            { docId: doc.id, userId: people.viewer.user.id, role: null },
          ]);
          yield* expectJson(yield* leave(people.viewer), 404, SpaceNotFound);
          yield* expectJson(yield* leave(team.ada), 404, SpaceNotFound);
          // The creator leaves; the editor is the last one and stays.
          yield* expectJson(yield* leave(people.creator), 200, SpaceLeft);
          yield* expectJson(yield* leave(people.editor), 409, SpaceLastEditor);
        }),
      ),
    timeout,
  );

  it.live(
    "delete for its creator while a member, else any editor; its docs go Private to their owners",
    () =>
      withSpace((team, people, spaceId) =>
        Effect.gen(function* () {
          const doc = yield* createSpaceDoc(team, people.editor, spaceId, { title: "Roadmap" });
          team.recordedDocRooms.accessChanges.splice(0);
          const path = spacePath(team.workspaceId, spaceId);
          for (const session of [people.editor, people.commenter, people.viewer]) {
            yield* expectJson(yield* remove(team, session, path), 403, SpaceActionNotAllowed);
          }
          for (const session of [people.outsider, team.ada, team.grace]) {
            yield* expectJson(yield* remove(team, session, path), 404, SpaceNotFound);
          }
          // Once the creator left, any editor may delete it.
          yield* expectJson(
            yield* send(
              team,
              people.creator,
              "POST",
              spaceLeavePath(team.workspaceId, spaceId),
              {},
            ),
            200,
            SpaceLeft,
          );
          yield* expectJson(
            yield* remove(team, people.commenter, path),
            403,
            SpaceActionNotAllowed,
          );
          team.recordedDocRooms.accessChanges.splice(0);
          const deleted = yield* expectJson(
            yield* remove(team, people.editor, path),
            200,
            SpaceDeleted,
          );
          assert.deepStrictEqual(deleted, { _tag: "SpaceDeleted", id: spaceId });
          const told = accessToldTo(team);
          assert.deepStrictEqual(
            told.map((entry) => [entry.userId, entry.role]).toSorted(byUserId),
            [
              [people.commenter.user.id, null],
              [people.editor.user.id, "edit"],
              [people.viewer.user.id, null],
            ].toSorted(byUserId),
          );
          assert.isTrue(told.every((entry) => entry.docId === doc.id));
          const details = yield* expectJson(
            yield* get(team, people.editor, docPath(team.workspaceId, doc.id)),
            200,
            DocDetails,
          );
          assert.isNull(details.spaceId);
          assert.isFalse(details.isShared);
          yield* expectJson(
            yield* get(team, people.viewer, docPath(team.workspaceId, doc.id)),
            404,
            DocNotFound,
          );
          yield* expectJson(yield* get(team, people.editor, path), 404, SpaceNotFound);
        }),
      ),
    timeout,
  );

  it.live(
    "list a Space's docs to its members and create them for editors only",
    () =>
      withSpace((team, people, spaceId) =>
        Effect.gen(function* () {
          const path = spaceDocsPath(team.workspaceId, spaceId);
          const created = yield* createSpaceDoc(team, people.editor, spaceId, { title: "Spec" });
          assert.strictEqual(created.kind, "doc");
          assert.strictEqual(created.spaceId, spaceId);
          assert.isTrue(created.isShared);
          for (const session of [people.commenter, people.viewer]) {
            yield* expectJson(
              yield* send(team, session, "POST", path, { title: "No" }),
              403,
              SpaceActionNotAllowed,
            );
          }
          for (const session of [people.outsider, team.ada, team.grace]) {
            yield* expectJson(yield* send(team, session, "POST", path, {}), 404, SpaceNotFound);
            yield* expectJson(yield* get(team, session, path), 404, SpaceNotFound);
          }
          for (const [session, role] of [
            [people.creator, "edit"],
            [people.editor, "edit"],
            [people.commenter, "comment"],
            [people.viewer, "view"],
          ] as const) {
            const listed = yield* expectJson(yield* get(team, session, path), 200, SpaceDocList);
            assert.deepStrictEqual(
              listed.docs.map((doc) => [doc.id, doc.role]),
              [[created.id, role]],
            );
          }
        }),
      ),
    timeout,
  );

  it.live(
    "move a doc into a Space and between Spaces: its owner, into a Space they edit",
    () =>
      withSpace((team, people, spaceId) =>
        Effect.gen(function* () {
          // A shared prose doc of the editor's own, moved in: its list goes, the Space has it.
          const doc = yield* createDoc(team, people.editor, { title: "Launch" });
          yield* shared(team, people.editor, doc.id, user(team.ada), "edit");
          team.recordedDocRooms.accessChanges.splice(0);
          const moved = yield* movedToSpace(team, people.editor, doc.id, spaceId);
          assert.strictEqual(moved.spaceId, spaceId);
          assert.deepStrictEqual(moved.entries, []);
          assert.isTrue(moved.isShared);
          const told = accessToldTo(team);
          assert.deepStrictEqual(
            told.map((entry) => [entry.userId, entry.role]).toSorted(byUserId),
            [
              [people.commenter.user.id, "comment"],
              [people.creator.user.id, "edit"],
              [people.editor.user.id, "edit"],
              [people.viewer.user.id, "view"],
              [team.ada.user.id, null],
            ].toSorted(byUserId),
          );
          yield* expectJson(
            yield* get(team, team.ada, docPath(team.workspaceId, doc.id)),
            404,
            DocNotFound,
          );

          // A second Space where the commenter edits and the viewer is not.
          const second = yield* createSpace(team, people.editor, "Second");
          yield* memberSet(team, people.editor, second.id, people.commenter.user.id, "view");
          team.recordedDocRooms.accessChanges.splice(0);
          yield* movedToSpace(team, people.editor, doc.id, second.id);
          // In the old Space only: no role; in both: the new Space's role.
          assert.deepStrictEqual(
            accessToldTo(team)
              .map((entry) => [entry.userId, entry.role])
              .toSorted(byUserId),
            [
              [people.commenter.user.id, "view"],
              [people.creator.user.id, null],
              [people.editor.user.id, "edit"],
              [people.viewer.user.id, null],
            ].toSorted(byUserId),
          );

          // Not its owner: refused, even into a Space they edit.
          const commenters = yield* createSpace(team, people.commenter, "Cora's");
          yield* expectJson(
            yield* moveToSpace(team, people.commenter, doc.id, commenters.id),
            403,
            DocActionNotAllowed,
          );
          // Its owner, into a Space where they only view.
          const own = yield* createDoc(team, people.viewer, { title: "Mine" });
          yield* expectJson(
            yield* moveToSpace(team, people.viewer, own.id, spaceId),
            403,
            SpaceActionNotAllowed,
          );
          // Into a Space they are not in, or one that does not exist: not found.
          for (const target of [second.id, crypto.randomUUID(), "not-a-uuid"]) {
            yield* expectJson(
              yield* moveToSpace(team, people.viewer, own.id, target),
              404,
              SpaceNotFound,
            );
          }
          // A doc they cannot see: not found before the body is read.
          yield* expectJson(
            yield* moveToSpace(team, people.outsider, own.id, spaceId),
            404,
            DocNotFound,
          );
        }),
      ),
    timeout,
  );

  it.live(
    "keep each workspace's Spaces to itself",
    () =>
      withSpace((team, people, spaceId) =>
        Effect.gen(function* () {
          const other = yield* expectJson(
            yield* team.fetch(
              workspacesPath,
              jsonRequest("POST", team.eve.token, { name: "Other" }),
            ),
            200,
            Workspace,
          );
          const theirs = yield* expectJson(
            yield* send(team, team.eve, "POST", workspaceSpacesPath(other.id), { name: "Theirs" }),
            200,
            SpaceDetails,
          );
          // Another workspace's Space, named in this workspace's path, is not found.
          yield* expectJson(
            yield* get(team, team.eve, spacePath(team.workspaceId, theirs.id)),
            404,
            WorkspaceNotFound,
          );
          yield* expectJson(
            yield* get(team, people.editor, spacePath(team.workspaceId, theirs.id)),
            404,
            SpaceNotFound,
          );
          yield* expectJson(
            yield* get(team, people.editor, spacePath(other.id, spaceId)),
            404,
            WorkspaceNotFound,
          );
          // Nor can a doc move into it.
          const doc = yield* createDoc(team, people.editor, { title: "Here" });
          yield* expectJson(
            yield* moveToSpace(team, people.editor, doc.id, theirs.id),
            404,
            SpaceNotFound,
          );
        }),
      ),
    timeout,
  );

  it.live(
    "keep decks, workbooks and Space docs off any access list, and make a Space doc private",
    () =>
      withSpace((team, people, spaceId) =>
        Effect.gen(function* () {
          const deck = yield* createSpaceDoc(team, people.editor, spaceId, {
            title: "Deck",
            kind: "slides",
          });
          const book = yield* createDoc(team, people.editor, { title: "Book", kind: "sheets" });
          const prose = yield* createSpaceDoc(team, people.editor, spaceId, { title: "Prose" });
          for (const docId of [deck.id, book.id, prose.id]) {
            yield* expectJson(
              yield* send(
                team,
                people.editor,
                "POST",
                withAllKinds(docSharePath(team.workspaceId, docId)),
                {
                  target: { kind: "user", userId: team.mary.user.id },
                  role: "view",
                },
              ),
              403,
              DocActionNotAllowed,
            );
          }
          // Only its owner makes a Space doc private.
          yield* expectJson(
            yield* team.fetch(docMakePrivatePath(team.workspaceId, prose.id), {
              method: "POST",
              headers: jsonHeaders(people.creator.token),
            }),
            403,
            DocActionNotAllowed,
          );
        }),
      ),
    timeout,
  );
});

describe("deleting a document in a Space", () => {
  it.live(
    "its owner or the Space's creator while in the Space, and any editor once neither is",
    () =>
      withSpace((team, people, spaceId) =>
        Effect.gen(function* () {
          const owner = yield* team.signIn("Otto");
          yield* team.add(owner, "member");
          yield* memberSet(team, people.creator, spaceId, owner.user.id, "edit");
          const docOf = (title: string) =>
            Effect.map(createSpaceDoc(team, owner, spaceId, { title }), (doc) => doc.id);
          const deleted = (session: TestSession, docId: string) =>
            Effect.flatMap(remove(team, session, docPath(team.workspaceId, docId)), (answer) =>
              expectJson(answer, 200, DocDeleted),
            );
          const refused = (session: TestSession, docId: string) =>
            Effect.flatMap(remove(team, session, docPath(team.workspaceId, docId)), (answer) =>
              expectJson(answer, 403, WorkspaceActionNotAllowed),
            );
          const notFound = (session: TestSession, docId: string) =>
            Effect.flatMap(remove(team, session, docPath(team.workspaceId, docId)), (answer) =>
              expectJson(answer, 404, DocNotFound),
            );
          const leave = (session: TestSession) =>
            Effect.flatMap(
              send(team, session, "POST", spaceLeavePath(team.workspaceId, spaceId), {}),
              (answer) => expectJson(answer, 200, SpaceLeft),
            );

          // 1. Owner and creator both in the Space.
          const first = yield* docOf("First");
          const second = yield* docOf("Second");
          yield* refused(people.editor, first);
          yield* deleted(people.creator, first);
          yield* deleted(owner, second);

          // 2. Owner gone, creator still in.
          const ownerGone = yield* docOf("Owner gone");
          const creatorGone = yield* docOf("Creator gone");
          const neither = yield* docOf("Neither");
          yield* leave(owner);
          yield* refused(people.editor, ownerGone);
          yield* deleted(people.creator, ownerGone);

          // 3. Creator gone, owner still in: back in as an editor, Otto deletes.
          yield* memberSet(team, people.editor, spaceId, owner.user.id, "edit");
          yield* leave(people.creator);
          yield* refused(people.editor, creatorGone);
          yield* deleted(owner, creatorGone);

          // 4. Neither in the Space: any editor may; commenters, viewers and
          //    workspace owners and admins outside it may not.
          yield* leave(owner);
          yield* refused(people.commenter, neither);
          yield* refused(people.viewer, neither);
          for (const session of [team.ada, team.grace, people.outsider, owner]) {
            yield* notFound(session, neither);
          }
          yield* deleted(people.editor, neither);
        }),
      ),
    timeout,
  );
});
