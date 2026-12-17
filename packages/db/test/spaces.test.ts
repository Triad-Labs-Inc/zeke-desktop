import { assert, describe, it } from "@effect/vitest";
import { Effect, Exit } from "effect";
import {
  addChannelMember,
  createChannel,
  createDoc,
  createDocInSpace,
  createSpace,
  deleteSpace,
  findChannelAccess,
  findSpaceAccess,
  findSpaceAccessForUser,
  getDoc,
  getSpace,
  leaveSpace,
  leaveWorkspace,
  listDocAudienceUserIds,
  listDocIdsForWorkspaceMember,
  listSpaces,
  moveDocToSpace,
  NoDocAccess,
  NoSpaceAccess,
  NotAWorkspaceMember,
  readDocRolesForUsers,
  readDocRolesOfUser,
  removeSpaceMember,
  removeWorkspaceMember,
  setSpaceMember,
  SpaceDescriptionNotValid,
  SpaceLastEditor,
  SpaceMemberTargetInvalid,
  SpaceNameNotValid,
  SpaceRoleNotAllowed,
  updateSpace,
} from "../src/index.ts";
import { wouldLeaveNoEditor } from "../src/spaceMembers.ts";
import { addWorkspaceMemberForTests, endGuestAccessForTests } from "../src/testing.ts";
import { makeSpaceTeam } from "./spaceFixtures.ts";
import { atLocalDatabase, insertUser, timeout } from "./testDatabase.ts";

describe("wouldLeaveNoEditor", () => {
  it("detects when removing or downgrading a member would leave zero editors", () => {
    assert.isFalse(wouldLeaveNoEditor([], "u1"));
    assert.isFalse(wouldLeaveNoEditor([{ userId: "u1", role: "edit" }], "u2"));
    assert.isFalse(
      wouldLeaveNoEditor(
        [
          { userId: "u1", role: "edit" },
          { userId: "u2", role: "comment" },
          { userId: "u3", role: "view" },
        ],
        "u2",
      ),
    );
    assert.isTrue(
      wouldLeaveNoEditor(
        [
          { userId: "u1", role: "edit" },
          { userId: "u2", role: "comment" },
        ],
        "u1",
      ),
    );
    assert.isFalse(
      wouldLeaveNoEditor(
        [
          { userId: "u1", role: "edit" },
          { userId: "u2", role: "edit" },
        ],
        "u1",
      ),
    );
  });
});

describe("Spaces lifecycle, editors, and creator delete rule", () => {
  it.live(
    "has no owner role: any editor renames and manages members, and creator-only delete falls back to any editor once creator leaves",
    () =>
      atLocalDatabase(
        Effect.gen(function* () {
          const team = yield* makeSpaceTeam("Fernhill");
          const admin = yield* team.add("Admin", "admin");
          const creator = yield* team.add("Ada");
          const editor = yield* team.add("Bram");
          const commenter = yield* team.add("Cleo");
          const viewer = yield* team.add("Dina");
          const outsider = yield* team.add("Eli");

          const { space: created } = yield* createSpace(yield* team.memberOf(creator), {
            name: "  Product Specs  ",
          });
          assert.strictEqual(created.name, "Product Specs");
          assert.strictEqual(created.createdBy, creator);
          assert.strictEqual(created.role, "edit");
          assert.isTrue(created.canDelete);
          assert.strictEqual(created.memberCount, 1);
          assert.deepStrictEqual(
            created.members.map((m) => ({ userId: m.userId, role: m.role })),
            [{ userId: creator, role: "edit" }],
          );

          for (const badName of ["", "   ", "a".repeat(101), "bad\u0000name"]) {
            assert.instanceOf(
              yield* createSpace(yield* team.memberOf(creator), { name: badName }).pipe(
                Effect.flip,
              ),
              SpaceNameNotValid,
            );
          }

          const creatorSpace = yield* team.spaceOf(creator, created.id);
          const addedEditor = yield* setSpaceMember(creatorSpace, { userId: editor, role: "edit" });
          assert.isTrue(addedEditor.added);
          assert.strictEqual(addedEditor.space.memberCount, 2);

          // An ordinary editor renames and manages members, but cannot delete while creator is a member.
          const editorSpace = yield* team.spaceOf(editor, created.id);
          assert.isFalse((yield* getSpace(editorSpace)).canDelete);
          const renamedByEditor = yield* updateSpace(editorSpace, { name: "Launch Specs" });
          assert.strictEqual(renamedByEditor.space.name, "Launch Specs");

          assert.isTrue(
            (yield* setSpaceMember(editorSpace, { userId: commenter, role: "comment" })).added,
          );
          assert.isTrue(
            (yield* setSpaceMember(editorSpace, { userId: viewer, role: "view" })).added,
          );
          assert.isFalse(
            (yield* setSpaceMember(editorSpace, { userId: viewer, role: "comment" })).added,
          );
          yield* setSpaceMember(editorSpace, { userId: viewer, role: "view" });
          assert.instanceOf(yield* deleteSpace(editorSpace).pipe(Effect.flip), SpaceRoleNotAllowed);

          // Commenter and viewer cannot rename, manage members, or delete.
          for (const nonEditorId of [commenter, viewer]) {
            const access = yield* team.spaceOf(nonEditorId, created.id);
            assert.instanceOf(
              yield* updateSpace(access, { name: "Blocked" }).pipe(Effect.flip),
              SpaceRoleNotAllowed,
            );
            assert.instanceOf(
              yield* setSpaceMember(access, { userId: outsider, role: "view" }).pipe(Effect.flip),
              SpaceRoleNotAllowed,
            );
            assert.instanceOf(
              yield* removeSpaceMember(access, { userId: viewer }).pipe(Effect.flip),
              SpaceRoleNotAllowed,
            );
            assert.instanceOf(yield* deleteSpace(access).pipe(Effect.flip), SpaceRoleNotAllowed);
          }

          // Workspace owner, admin, and member non-members cannot see or open the Space.
          for (const nonMember of [team.owner, admin, outsider]) {
            const member = yield* team.memberOf(nonMember);
            assert.deepStrictEqual(yield* listSpaces(member), []);
            assert.instanceOf(
              yield* findSpaceAccess(member, created.id).pipe(Effect.flip),
              NoSpaceAccess,
            );
          }

          // Viewer leaves the Space and loses access immediately.
          const left = yield* leaveSpace(yield* team.spaceOf(viewer, created.id));
          assert.strictEqual(left.spaceId, created.id);
          assert.instanceOf(
            yield* team.spaceOf(viewer, created.id).pipe(Effect.flip),
            NoSpaceAccess,
          );

          // Creator leaves while another editor remains: now `editor` can delete the Space,
          // and `deleteSpace` notifies both remaining members and the detached doc's active owner.
          const docByCreator = yield* createDocInSpace(creatorSpace, { title: "Creator Spec" });
          yield* leaveSpace(creatorSpace);
          assert.instanceOf(
            yield* team.spaceOf(creator, created.id).pipe(Effect.flip),
            NoSpaceAccess,
          );
          assert.isTrue((yield* getSpace(editorSpace)).canDelete);
          assert.isTrue((yield* listSpaces(yield* team.memberOf(editor)))[0]?.canDelete);
          assert.instanceOf(
            yield* deleteSpace(yield* team.spaceOf(commenter, created.id)).pipe(Effect.flip),
            SpaceRoleNotAllowed,
          );

          const deleted = yield* deleteSpace(editorSpace);
          assert.strictEqual(deleted.id, created.id);
          assert.deepStrictEqual(deleted.docIds, [docByCreator.doc.id]);
          assert.deepStrictEqual(deleted.affectedUserIds, [creator, editor, commenter].toSorted());

          // Creator's detached doc is Private to creator; editor and commenter lose access.
          const detachedDoc = yield* getDoc(yield* team.docOf(creator, docByCreator.doc.id));
          assert.isNull(detachedDoc.spaceId);
          assert.isFalse(detachedDoc.isShared);
          assert.strictEqual(detachedDoc.role, "edit");
          assert.instanceOf(
            yield* team.docOf(editor, docByCreator.doc.id).pipe(Effect.flip),
            NoDocAccess,
          );
          assert.instanceOf(
            yield* team.docOf(commenter, docByCreator.doc.id).pipe(Effect.flip),
            NoDocAccess,
          );
        }),
      ),
    timeout,
  );

  it.live(
    "keeps an optional description that any editor sets, changes and clears",
    () =>
      atLocalDatabase(
        Effect.gen(function* () {
          const team = yield* makeSpaceTeam("Fernhill");
          const ada = yield* team.add("Ada");
          const bram = yield* team.add("Bram");
          const cleo = yield* team.add("Cleo");
          const dina = yield* team.add("Dina");
          const adaMember = yield* team.memberOf(ada);

          const { space: plain } = yield* createSpace(adaMember, { name: "Plain" });
          assert.isNull(plain.description);
          assert.isNull(
            (yield* createSpace(adaMember, { name: "Blank", description: "   " })).space
              .description,
          );
          assert.isNull(
            (yield* createSpace(adaMember, { name: "Nulled", description: null })).space
              .description,
          );

          const { space } = yield* createSpace(adaMember, {
            name: "Specs",
            description: "  Launch specs and plans  ",
          });
          assert.strictEqual(space.description, "Launch specs and plans");
          assert.strictEqual(
            (yield* listSpaces(adaMember)).find((listed) => listed.id === space.id)?.description,
            "Launch specs and plans",
          );

          for (const badDescription of ["a".repeat(501), "bad\u0000text"]) {
            assert.instanceOf(
              yield* createSpace(adaMember, { name: "Bad", description: badDescription }).pipe(
                Effect.flip,
              ),
              SpaceDescriptionNotValid,
            );
          }
          assert.strictEqual(
            (yield* createSpace(adaMember, { name: "Longest", description: "a".repeat(500) })).space
              .description,
            "a".repeat(500),
          );

          const adaSpace = yield* team.spaceOf(ada, space.id);
          yield* setSpaceMember(adaSpace, { userId: bram, role: "edit" });
          yield* setSpaceMember(adaSpace, { userId: cleo, role: "comment" });
          yield* setSpaceMember(adaSpace, { userId: dina, role: "view" });

          // Any editor, not only the creator, changes it; a name-only update keeps it.
          const bramSpace = yield* team.spaceOf(bram, space.id);
          const described = yield* updateSpace(bramSpace, { description: " Roadmap " });
          assert.strictEqual(described.space.description, "Roadmap");
          assert.strictEqual(described.space.name, "Specs");
          assert.deepStrictEqual(described.affectedUserIds, [ada, bram, cleo, dina].toSorted());
          const renamed = yield* updateSpace(bramSpace, { name: "Specs v2" });
          assert.strictEqual(renamed.space.name, "Specs v2");
          assert.strictEqual(renamed.space.description, "Roadmap");
          const both = yield* updateSpace(adaSpace, { name: "Specs v3", description: "Both" });
          assert.strictEqual(both.space.name, "Specs v3");
          assert.strictEqual(both.space.description, "Both");
          assert.strictEqual(
            (yield* getSpace(yield* team.spaceOf(dina, space.id))).description,
            "Both",
          );

          assert.isNull((yield* updateSpace(bramSpace, { description: "" })).space.description);
          yield* updateSpace(bramSpace, { description: "Again" });
          assert.isNull((yield* updateSpace(bramSpace, { description: null })).space.description);

          for (const badDescription of ["a".repeat(501), "bad\u0000text"]) {
            assert.instanceOf(
              yield* updateSpace(bramSpace, { description: badDescription }).pipe(Effect.flip),
              SpaceDescriptionNotValid,
            );
          }
          assert.instanceOf(
            yield* updateSpace(bramSpace, { name: "   " }).pipe(Effect.flip),
            SpaceNameNotValid,
          );

          for (const readOnly of [cleo, dina]) {
            assert.instanceOf(
              yield* updateSpace(yield* team.spaceOf(readOnly, space.id), {
                description: "Blocked",
              }).pipe(Effect.flip),
              SpaceRoleNotAllowed,
            );
          }
          assert.isNull((yield* getSpace(adaSpace)).description);
        }),
      ),
    timeout,
  );

  it.live(
    "refuses removing a member id that cannot name a row",
    () =>
      atLocalDatabase(
        Effect.gen(function* () {
          const team = yield* makeSpaceTeam("Fernhill");
          const ada = yield* team.add("Ada");
          const { space } = yield* createSpace(yield* team.memberOf(ada), { name: "Specs" });
          assert.instanceOf(
            yield* removeSpaceMember(yield* team.spaceOf(ada, space.id), {
              userId: "bad\u0000id",
            }).pipe(Effect.flip),
            SpaceMemberTargetInvalid,
          );
          assert.strictEqual((yield* getSpace(yield* team.spaceOf(ada, space.id))).memberCount, 1);
        }),
      ),
    timeout,
  );

  it.live(
    "keeps Space delete power on the creator while they remain a member, even if downgraded to view",
    () =>
      atLocalDatabase(
        Effect.gen(function* () {
          const team = yield* makeSpaceTeam("Fernhill");
          const creator = yield* team.add("Ada");
          const editor = yield* team.add("Bram");

          const { space } = yield* createSpace(yield* team.memberOf(creator), { name: "Archive" });
          yield* setSpaceMember(yield* team.spaceOf(creator, space.id), {
            userId: editor,
            role: "edit",
          });
          // Editor downgrades creator to view: creator remains a member, so creator still holds delete.
          yield* setSpaceMember(yield* team.spaceOf(editor, space.id), {
            userId: creator,
            role: "view",
          });
          const downgradedCreator = yield* team.spaceOf(creator, space.id);
          assert.strictEqual(downgradedCreator.spaceRole, "view");
          assert.isTrue((yield* getSpace(downgradedCreator)).canDelete);
          assert.isFalse((yield* getSpace(yield* team.spaceOf(editor, space.id))).canDelete);
          assert.instanceOf(
            yield* deleteSpace(yield* team.spaceOf(editor, space.id)).pipe(Effect.flip),
            SpaceRoleNotAllowed,
          );

          const deleted = yield* deleteSpace(downgradedCreator);
          assert.strictEqual(deleted.id, space.id);
          assert.instanceOf(yield* team.spaceOf(editor, space.id).pipe(Effect.flip), NoSpaceAccess);
        }),
      ),
    timeout,
  );

  it.live(
    "enforces the last-editor invariant on leave, remove, downgrade, and concurrent races",
    () =>
      atLocalDatabase(
        Effect.gen(function* () {
          const team = yield* makeSpaceTeam("Fernhill");
          const ada = yield* team.add("Ada");
          const bram = yield* team.add("Bram");
          const cleo = yield* team.add("Cleo");
          const guestEditor = yield* team.add("GuestEd", "guest");

          const channel = yield* createChannel(yield* team.memberOf(team.owner), {
            name: "collab",
            visibility: "private",
          });
          const channelAccess = yield* findChannelAccess(
            yield* team.memberOf(team.owner),
            channel.id,
          );
          yield* addChannelMember(channelAccess, ada);
          yield* addChannelMember(channelAccess, guestEditor);

          const { space } = yield* createSpace(yield* team.memberOf(ada), { name: "Core" });
          const adaSpace = yield* team.spaceOf(ada, space.id);
          yield* setSpaceMember(adaSpace, { userId: cleo, role: "comment" });

          // Sole editor cannot leave or be downgraded; removing oneself always returns SpaceRoleNotAllowed.
          assert.instanceOf(yield* leaveSpace(adaSpace).pipe(Effect.flip), SpaceLastEditor);
          assert.instanceOf(
            yield* removeSpaceMember(adaSpace, { userId: ada }).pipe(Effect.flip),
            SpaceRoleNotAllowed,
          );
          assert.instanceOf(
            yield* setSpaceMember(adaSpace, { userId: ada, role: "comment" }).pipe(Effect.flip),
            SpaceLastEditor,
          );
          assert.instanceOf(
            yield* setSpaceMember(adaSpace, { userId: ada, role: "view" }).pipe(Effect.flip),
            SpaceLastEditor,
          );

          // An expired guest editor does not count as an active editor.
          yield* setSpaceMember(adaSpace, { userId: guestEditor, role: "edit" });
          yield* endGuestAccessForTests({ workspaceId: team.workspaceId, userId: guestEditor });
          assert.instanceOf(yield* leaveSpace(adaSpace).pipe(Effect.flip), SpaceLastEditor);

          // Add Bram as a second active editor.
          yield* setSpaceMember(adaSpace, { userId: bram, role: "edit" });
          const bramSpace = yield* team.spaceOf(bram, space.id);

          // Race 1: simultaneous mutual downgrades leave exactly one editor.
          const downgradeRace = yield* Effect.all(
            [
              Effect.exit(setSpaceMember(adaSpace, { userId: bram, role: "view" })),
              Effect.exit(setSpaceMember(bramSpace, { userId: ada, role: "view" })),
            ],
            { concurrency: "unbounded" },
          );
          assert.strictEqual(downgradeRace.filter(Exit.isSuccess).length, 1);
          assert.strictEqual(downgradeRace.filter(Exit.isFailure).length, 1);
          const remainingAfterDowngrade = (yield* getSpace(
            yield* team.spaceOf(Exit.isSuccess(downgradeRace[0]) ? ada : bram, space.id),
          )).members.filter((m) => m.role === "edit");
          assert.strictEqual(remainingAfterDowngrade.length, 1);

          // Restore both as editors.
          const winnerId = remainingAfterDowngrade[0]!.userId;
          const otherId = winnerId === ada ? bram : ada;
          yield* setSpaceMember(yield* team.spaceOf(winnerId, space.id), {
            userId: otherId,
            role: "edit",
          });

          // Race 2: simultaneous mutual removals leave exactly one editor.
          const removeRace = yield* Effect.all(
            [
              Effect.exit(removeSpaceMember(yield* team.spaceOf(ada, space.id), { userId: bram })),
              Effect.exit(removeSpaceMember(yield* team.spaceOf(bram, space.id), { userId: ada })),
            ],
            { concurrency: "unbounded" },
          );
          assert.strictEqual(removeRace.filter(Exit.isSuccess).length, 1);
          assert.strictEqual(removeRace.filter(Exit.isFailure).length, 1);
          const survivorId = Exit.isSuccess(removeRace[0]) ? ada : bram;
          const removedId = survivorId === ada ? bram : ada;
          assert.deepStrictEqual(
            (yield* getSpace(yield* team.spaceOf(survivorId, space.id))).members
              .filter((m) => m.role === "edit")
              .map((m) => m.userId),
            [survivorId],
          );

          // Race 3: simultaneous leaves leave exactly one editor.
          yield* setSpaceMember(yield* team.spaceOf(survivorId, space.id), {
            userId: removedId,
            role: "edit",
          });
          const leaveRace = yield* Effect.all(
            [
              Effect.exit(leaveSpace(yield* team.spaceOf(ada, space.id))),
              Effect.exit(leaveSpace(yield* team.spaceOf(bram, space.id))),
            ],
            { concurrency: "unbounded" },
          );
          assert.strictEqual(leaveRace.filter(Exit.isSuccess).length, 1);
          assert.strictEqual(leaveRace.filter(Exit.isFailure).length, 1);
          const lastStanding = Exit.isSuccess(leaveRace[0]) ? bram : ada;
          assert.deepStrictEqual(
            (yield* getSpace(yield* team.spaceOf(lastStanding, space.id))).members
              .filter((m) => m.role === "edit")
              .map((m) => m.userId),
            [lastStanding],
          );
        }),
      ),
    timeout * 2,
  );

  it.live(
    "creates a Space with its first members in one write, and makes nothing when one may not be added",
    () =>
      atLocalDatabase(
        Effect.gen(function* () {
          const team = yield* makeSpaceTeam("Fernhill");
          const creator = yield* team.add("Ada");
          const bram = yield* team.add("Bram");
          const cleo = yield* team.add("Cleo");
          const guestShared = yield* team.add("GuestShared", "guest");
          const guestIsolated = yield* team.add("GuestIsolated", "guest");
          const stranger = yield* insertUser("Stranger");
          const privateChannel = yield* createChannel(yield* team.memberOf(team.owner), {
            name: "launch",
            visibility: "private",
          });
          const channelAccess = yield* findChannelAccess(
            yield* team.memberOf(team.owner),
            privateChannel.id,
          );
          yield* addChannelMember(channelAccess, creator);
          yield* addChannelMember(channelAccess, guestShared);
          const creatorMember = yield* team.memberOf(creator);

          // The creator named among the first members and a repeated id count once.
          const created = yield* createSpace(creatorMember, {
            name: "Launch",
            members: { userIds: [bram, creator, cleo, bram, guestShared], role: "comment" },
          });
          assert.deepStrictEqual(
            created.space.members
              .map((member) => ({ userId: member.userId, role: member.role }))
              .toSorted((a, b) => a.userId.localeCompare(b.userId)),
            [
              { userId: creator, role: "edit" as const },
              { userId: bram, role: "comment" as const },
              { userId: cleo, role: "comment" as const },
              { userId: guestShared, role: "comment" as const },
            ].toSorted((a, b) => a.userId.localeCompare(b.userId)),
          );
          assert.strictEqual(created.space.role, "edit");
          assert.strictEqual(created.space.memberCount, 4);
          assert.deepStrictEqual(
            created.affectedUserIds,
            [creator, bram, cleo, guestShared].toSorted(),
          );
          assert.strictEqual(
            (yield* getSpace(yield* team.spaceOf(cleo, created.space.id))).role,
            "comment",
          );

          // A guest the creator shares no channel with, or someone outside the
          // workspace, fails the whole write: no Space is made.
          for (const refused of [guestIsolated, stranger, "bad\u0000id"]) {
            assert.instanceOf(
              yield* createSpace(creatorMember, {
                name: "Refused",
                members: { userIds: [bram, refused], role: "view" },
              }).pipe(Effect.flip),
              SpaceMemberTargetInvalid,
            );
          }
          assert.deepStrictEqual(
            (yield* listSpaces(creatorMember)).map((space) => space.name),
            ["Launch"],
          );
          assert.deepStrictEqual(
            (yield* listSpaces(yield* team.memberOf(bram))).map((space) => space.name),
            ["Launch"],
          );
        }),
      ),
    timeout,
  );

  it.live(
    "enforces findSpaceAccessForUser error precedence, guest sharing rules, and cross-workspace isolation",
    () =>
      atLocalDatabase(
        Effect.gen(function* () {
          const team = yield* makeSpaceTeam("Fernhill");
          const otherTeam = yield* makeSpaceTeam("Kestrel");
          const member = yield* team.add("Ada");
          yield* addWorkspaceMemberForTests({
            workspaceId: otherTeam.workspaceId,
            userId: member,
            role: "admin",
          });
          const guestShared = yield* team.add("GuestShared", "guest");
          const guestIsolated = yield* team.add("GuestIsolated", "guest");
          const stranger = yield* insertUser("Stranger");

          const privateChannel = yield* createChannel(yield* team.memberOf(team.owner), {
            name: "secret-team",
            visibility: "private",
          });
          const channelAccess = yield* findChannelAccess(
            yield* team.memberOf(team.owner),
            privateChannel.id,
          );
          yield* addChannelMember(channelAccess, member);
          yield* addChannelMember(channelAccess, guestShared);

          const { space } = yield* createSpace(yield* team.memberOf(member), { name: "Shared" });
          const { space: otherSpace } = yield* createSpace(yield* otherTeam.memberOf(member), {
            name: "Other",
          });
          const spaceAccess = yield* team.spaceOf(member, space.id);

          yield* setSpaceMember(spaceAccess, { userId: guestShared, role: "view" });
          assert.instanceOf(
            yield* setSpaceMember(spaceAccess, { userId: guestIsolated, role: "view" }).pipe(
              Effect.flip,
            ),
            SpaceMemberTargetInvalid,
          );

          // Expired guest loses Space access immediately.
          yield* endGuestAccessForTests({ workspaceId: team.workspaceId, userId: guestShared });
          assert.instanceOf(
            yield* findSpaceAccessForUser({
              workspaceId: team.workspaceId,
              userId: guestShared,
              spaceId: space.id,
            }).pipe(Effect.flip),
            NotAWorkspaceMember,
          );

          // Non-member fails with NotAWorkspaceMember even when spaceId is not a uuid.
          assert.instanceOf(
            yield* findSpaceAccessForUser({
              workspaceId: team.workspaceId,
              userId: stranger,
              spaceId: "not-a-uuid",
            }).pipe(Effect.flip),
            NotAWorkspaceMember,
          );
          assert.instanceOf(
            yield* findSpaceAccessForUser({
              workspaceId: team.workspaceId,
              userId: member,
              spaceId: "not-a-uuid",
            }).pipe(Effect.flip),
            NoSpaceAccess,
          );

          // Cross-workspace isolation.
          assert.instanceOf(
            yield* findSpaceAccess(yield* otherTeam.memberOf(member), space.id).pipe(Effect.flip),
            NoSpaceAccess,
          );
          const docA = yield* createDoc(yield* team.memberOf(member), { title: "Doc A" });
          assert.instanceOf(
            yield* moveDocToSpace(
              yield* team.docOf(member, docA.id),
              yield* otherTeam.spaceOf(member, otherSpace.id),
            ).pipe(Effect.flip),
            NoSpaceAccess,
          );
        }),
      ),
    timeout,
  );

  it.live(
    "handles a Space doc owner leaving the workspace and the last editor leaving the workspace",
    () =>
      atLocalDatabase(
        Effect.gen(function* () {
          const team = yield* makeSpaceTeam("Fernhill");
          const creator = yield* team.add("Creator");
          const docOwner = yield* team.add("DocOwner");
          const viewer = yield* team.add("Viewer");

          const { space } = yield* createSpace(yield* team.memberOf(creator), { name: "Ops" });
          const creatorSpace = yield* team.spaceOf(creator, space.id);
          yield* setSpaceMember(creatorSpace, { userId: docOwner, role: "edit" });
          yield* setSpaceMember(creatorSpace, { userId: viewer, role: "view" });
          const { doc } = yield* createDocInSpace(yield* team.spaceOf(docOwner, space.id), {
            title: "Runbook",
          });

          assert.include(
            yield* listDocIdsForWorkspaceMember(yield* team.memberOf(team.owner), docOwner, 20),
            doc.id,
          );

          // 1. Space doc owner leaves workspace: space_members row cascades away, doc stays in
          //    Space with ownerId intact, remaining members keep access, rejoining does not restore.
          yield* leaveWorkspace(yield* team.memberOf(docOwner));
          assert.deepStrictEqual(
            (yield* readDocRolesOfUser(yield* team.memberOf(team.owner), docOwner, [doc.id])).roles,
            [{ docId: doc.id, role: null }],
          );
          assert.strictEqual((yield* team.docOf(creator, doc.id)).docRole, "edit");
          assert.strictEqual((yield* team.docOf(viewer, doc.id)).docRole, "view");
          assert.strictEqual((yield* getDoc(yield* team.docOf(creator, doc.id))).ownerId, docOwner);
          assert.deepStrictEqual(
            yield* listDocAudienceUserIds(yield* team.docOf(creator, doc.id)),
            [creator, viewer].toSorted(),
          );
          yield* addWorkspaceMemberForTests({
            workspaceId: team.workspaceId,
            userId: docOwner,
            role: "member",
          });
          assert.instanceOf(
            yield* team.spaceOf(docOwner, space.id).pipe(Effect.flip),
            NoSpaceAccess,
          );
          assert.instanceOf(yield* team.docOf(docOwner, doc.id).pipe(Effect.flip), NoDocAccess);

          // 2. Last editor leaves workspace: removal is not blocked, space_members row cascades
          //    away, the remaining viewer becomes its editor, non-member workspace owner still
          //    gets NoSpaceAccess.
          const removed = yield* removeWorkspaceMember(yield* team.memberOf(team.owner), creator);
          assert.deepStrictEqual(
            removed.spaces.map((settled) => ({
              kind: settled.kind,
              spaceId: settled.spaceId,
              docIds: settled.docIds,
              affectedUserIds: settled.affectedUserIds,
            })),
            [{ kind: "promoted", spaceId: space.id, docIds: [doc.id], affectedUserIds: [viewer] }],
          );
          assert.instanceOf(
            yield* findSpaceAccessForUser({
              workspaceId: team.workspaceId,
              userId: creator,
              spaceId: space.id,
            }).pipe(Effect.flip),
            NotAWorkspaceMember,
          );
          const viewerDetails = yield* getSpace(yield* team.spaceOf(viewer, space.id));
          assert.deepStrictEqual(
            viewerDetails.members.map((m) => ({ userId: m.userId, role: m.role })),
            [{ userId: viewer, role: "edit" }],
          );
          assert.isTrue(viewerDetails.canDelete);
          assert.strictEqual((yield* team.docOf(viewer, doc.id)).docRole, "edit");
          assert.deepStrictEqual(
            (yield* readDocRolesForUsers(yield* team.docOf(viewer, doc.id), [creator, viewer]))
              .roles,
            [
              { userId: creator, role: null },
              { userId: viewer, role: "edit" },
            ],
          );
          assert.instanceOf(
            yield* team.spaceOf(team.owner, space.id).pipe(Effect.flip),
            NoSpaceAccess,
          );
          assert.instanceOf(yield* team.docOf(team.owner, doc.id).pipe(Effect.flip), NoDocAccess);
        }),
      ),
    timeout,
  );
});
