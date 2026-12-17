import { assert, describe, it } from "@effect/vitest";
import { Effect, Exit } from "effect";
import {
  addChannelMember,
  createChannel,
  createDocInSpace,
  createSpace,
  deleteDoc,
  findChannelAccess,
  findSpaceAccessForUser,
  getDoc,
  getSpace,
  leaveSpace,
  leaveWorkspace,
  NoDocAccess,
  NoSpaceAccess,
  setGuestAccessEnd,
  setSpaceMember,
  sweepSpacesWithoutEditor,
  WorkspaceRoleNotAllowed,
} from "../src/index.ts";
import { addWorkspaceMemberForTests, endGuestAccessForTests } from "../src/testing.ts";
import { makeSpaceTeam } from "./spaceFixtures.ts";
import { atLocalDatabase, timeout } from "./testDatabase.ts";

/**
 * Spaces settling when the people in them change without a Space write: a
 * document's delete fallback once its owner and the Space's creator are
 * gone, a departure from the workspace, and the hourly sweep.
 */

/** Each member's role as Space details list them, by user id. */
const rolesIn = (details: { readonly members: ReadonlyArray<{ userId: string; role: string }> }) =>
  details.members
    .map((member) => ({ userId: member.userId, role: member.role }))
    .toSorted((first, second) => (first.userId < second.userId ? -1 : 1));

/** A Space whose sole editor is `guest` (sharing a channel with `creator`), who then expires. */
const spaceWithGuestEditor = (
  team: Effect.Success<ReturnType<typeof makeSpaceTeam>>,
  others: ReadonlyArray<{ readonly userId: string; readonly role: "view" | "comment" }>,
) =>
  Effect.gen(function* () {
    const creator = yield* team.add("Creator");
    const guest = yield* team.add("Guest", "guest");
    const channel = yield* createChannel(yield* team.memberOf(team.owner), {
      name: `collab-${crypto.randomUUID().slice(0, 8)}`,
      visibility: "private",
    });
    const channelAccess = yield* findChannelAccess(yield* team.memberOf(team.owner), channel.id);
    yield* addChannelMember(channelAccess, creator);
    yield* addChannelMember(channelAccess, guest);
    const { space } = yield* createSpace(yield* team.memberOf(creator), { name: "Guests" });
    const creatorSpace = yield* team.spaceOf(creator, space.id);
    yield* setSpaceMember(creatorSpace, { userId: guest, role: "edit" });
    for (const other of others) {
      yield* setSpaceMember(creatorSpace, other);
    }
    yield* leaveSpace(creatorSpace);
    yield* endGuestAccessForTests({ workspaceId: team.workspaceId, userId: guest });
    return { space, guest };
  });

describe("Space document delete when its owner or the Space's creator is gone", () => {
  it.live(
    "lets owner and creator delete while active members, and any editor once neither is",
    () =>
      atLocalDatabase(
        Effect.gen(function* () {
          const team = yield* makeSpaceTeam("Fernhill");
          const admin = yield* team.add("Admin", "admin");
          const creator = yield* team.add("Creator");
          const docOwner = yield* team.add("DocOwner");
          const editor = yield* team.add("Editor");
          const commenter = yield* team.add("Commenter");
          const viewer = yield* team.add("Viewer");

          /** A Space by `creator` with everyone in it, and two docs of `docOwner`. */
          const scenario = (name: string) =>
            Effect.gen(function* () {
              const { space } = yield* createSpace(yield* team.memberOf(creator), { name });
              const creatorSpace = yield* team.spaceOf(creator, space.id);
              yield* setSpaceMember(creatorSpace, { userId: docOwner, role: "edit" });
              yield* setSpaceMember(creatorSpace, { userId: editor, role: "edit" });
              yield* setSpaceMember(creatorSpace, { userId: commenter, role: "comment" });
              yield* setSpaceMember(creatorSpace, { userId: viewer, role: "view" });
              const ownerSpace = yield* team.spaceOf(docOwner, space.id);
              const first = (yield* createDocInSpace(ownerSpace, { title: "First" })).doc;
              const second = (yield* createDocInSpace(ownerSpace, { title: "Second" })).doc;
              return { space, first, second };
            });
          const deleteAs = (userId: string, docId: string) =>
            Effect.flatMap(team.memberOf(userId), (member) => deleteDoc(member, docId));
          const refusedFor = (userId: string, docId: string) =>
            Effect.flip(deleteAs(userId, docId));

          // 1. Owner and creator both in the Space: each may, another editor may not.
          const both = yield* scenario("Both");
          assert.instanceOf(yield* refusedFor(editor, both.first.id), WorkspaceRoleNotAllowed);
          assert.strictEqual((yield* deleteAs(creator, both.first.id)).id, both.first.id);
          assert.strictEqual((yield* deleteAs(docOwner, both.second.id)).id, both.second.id);

          // 2. Owner gone, creator still in: the creator may, another editor may not.
          const ownerGone = yield* scenario("Owner gone");
          yield* leaveSpace(yield* team.spaceOf(docOwner, ownerGone.space.id));
          assert.instanceOf(yield* refusedFor(editor, ownerGone.first.id), WorkspaceRoleNotAllowed);
          assert.instanceOf(yield* refusedFor(docOwner, ownerGone.first.id), NoDocAccess);
          assert.strictEqual((yield* deleteAs(creator, ownerGone.first.id)).id, ownerGone.first.id);

          // 3. Creator gone, owner still in: the owner may, another editor may not.
          const creatorGone = yield* scenario("Creator gone");
          yield* leaveSpace(yield* team.spaceOf(creator, creatorGone.space.id));
          assert.instanceOf(
            yield* refusedFor(editor, creatorGone.first.id),
            WorkspaceRoleNotAllowed,
          );
          assert.instanceOf(yield* refusedFor(creator, creatorGone.first.id), NoDocAccess);
          assert.strictEqual(
            (yield* deleteAs(docOwner, creatorGone.first.id)).id,
            creatorGone.first.id,
          );

          // 4. Neither in the Space: any editor may; commenters, viewers and
          //    people outside the Space (workspace owner and admin) still may not.
          const neither = yield* scenario("Neither");
          yield* leaveSpace(yield* team.spaceOf(docOwner, neither.space.id));
          yield* leaveSpace(yield* team.spaceOf(creator, neither.space.id));
          assert.instanceOf(
            yield* refusedFor(commenter, neither.first.id),
            WorkspaceRoleNotAllowed,
          );
          assert.instanceOf(yield* refusedFor(viewer, neither.first.id), WorkspaceRoleNotAllowed);
          for (const outsider of [admin, team.owner, docOwner, creator]) {
            assert.instanceOf(yield* refusedFor(outsider, neither.first.id), NoDocAccess);
          }
          assert.strictEqual((yield* deleteAs(editor, neither.first.id)).id, neither.first.id);
          // A viewer made an editor may too.
          yield* setSpaceMember(yield* team.spaceOf(editor, neither.space.id), {
            userId: viewer,
            role: "edit",
          });
          assert.strictEqual((yield* deleteAs(viewer, neither.second.id)).id, neither.second.id);
        }),
      ),
    timeout,
  );
});

const inAWeek = () => new Date(Date.now() + 7 * 24 * 60 * 60_000);

describe("Spaces after a departure from the workspace, and the hourly sweep", () => {
  it.live(
    "gives edit to the longest-standing active member when the last editor leaves",
    () =>
      atLocalDatabase(
        Effect.gen(function* () {
          const team = yield* makeSpaceTeam("Fernhill");
          for (const [earlierRole, laterRole] of [
            ["view", "comment"],
            ["comment", "view"],
          ] as const) {
            const editor = yield* team.add("Editor");
            const earlier = yield* team.add("Earlier");
            const later = yield* team.add("Later");
            const { space } = yield* createSpace(yield* team.memberOf(editor), { name: "Ops" });
            const editorSpace = yield* team.spaceOf(editor, space.id);
            yield* setSpaceMember(editorSpace, { userId: earlier, role: earlierRole });
            yield* setSpaceMember(editorSpace, { userId: later, role: laterRole });

            const left = yield* leaveWorkspace(yield* team.memberOf(editor));
            assert.deepStrictEqual(
              left.spaces.map((settled) => [settled.kind, settled.spaceId, settled.changedUserIds]),
              [["promoted", space.id, [earlier]]],
            );
            const details = yield* getSpace(yield* team.spaceOf(earlier, space.id));
            assert.deepStrictEqual(
              rolesIn(details),
              [
                { userId: earlier, role: "edit" },
                { userId: later, role: laterRole },
              ].toSorted((first, second) => (first.userId < second.userId ? -1 : 1)),
            );
            assert.isTrue(details.canDelete);
          }
        }),
      ),
    timeout,
  );

  it.live(
    "deletes a Space its last member leaves, and its documents become Private to their owners",
    () =>
      atLocalDatabase(
        Effect.gen(function* () {
          const team = yield* makeSpaceTeam("Fernhill");
          const writer = yield* team.add("Writer");
          const leaver = yield* team.add("Leaver");
          const { space } = yield* createSpace(yield* team.memberOf(leaver), { name: "Solo" });
          yield* setSpaceMember(yield* team.spaceOf(leaver, space.id), {
            userId: writer,
            role: "edit",
          });
          const { doc } = yield* createDocInSpace(yield* team.spaceOf(writer, space.id), {
            title: "Notes",
          });
          const { doc: leaversDoc } = yield* createDocInSpace(
            yield* team.spaceOf(leaver, space.id),
            { title: "Leaver's" },
          );
          yield* leaveSpace(yield* team.spaceOf(writer, space.id));

          const left = yield* leaveWorkspace(yield* team.memberOf(leaver));
          assert.deepStrictEqual(
            left.spaces.map((settled) => ({
              kind: settled.kind,
              spaceId: settled.spaceId,
              docIds: settled.docIds,
              affectedUserIds: settled.affectedUserIds,
              changedUserIds: settled.changedUserIds,
            })),
            [
              {
                kind: "deleted",
                spaceId: space.id,
                docIds: [doc.id, leaversDoc.id].toSorted(),
                affectedUserIds: [writer],
                changedUserIds: [writer],
              },
            ],
          );
          assert.instanceOf(yield* team.spaceOf(writer, space.id).pipe(Effect.flip), NoSpaceAccess);
          const detached = yield* getDoc(yield* team.docOf(writer, doc.id));
          assert.isNull(detached.spaceId);
          assert.isFalse(detached.isShared);
          assert.instanceOf(yield* team.docOf(team.owner, doc.id).pipe(Effect.flip), NoDocAccess);
        }),
      ),
    timeout,
  );

  it.live(
    "two editors leaving at the same moment never deadlock",
    () =>
      atLocalDatabase(
        Effect.gen(function* () {
          const team = yield* makeSpaceTeam("Fernhill");
          for (const withViewer of [true, false, true, false]) {
            const first = yield* team.add("First");
            const second = yield* team.add("Second");
            const { space } = yield* createSpace(yield* team.memberOf(first), { name: "Pair" });
            const firstSpace = yield* team.spaceOf(first, space.id);
            yield* setSpaceMember(firstSpace, { userId: second, role: "edit" });
            const viewer = withViewer ? yield* team.add("Viewer") : undefined;
            if (viewer !== undefined) {
              yield* setSpaceMember(firstSpace, { userId: viewer, role: "view" });
            }
            const { doc } = yield* createDocInSpace(firstSpace, { title: "Shared" });

            const [firstLeft, secondLeft] = yield* Effect.all(
              [
                Effect.exit(leaveWorkspace(yield* team.memberOf(first))),
                Effect.exit(leaveWorkspace(yield* team.memberOf(second))),
              ],
              { concurrency: "unbounded" },
            );
            assert.isTrue(Exit.isSuccess(firstLeft), String(firstLeft));
            assert.isTrue(Exit.isSuccess(secondLeft), String(secondLeft));

            if (viewer !== undefined) {
              const details = yield* getSpace(yield* team.spaceOf(viewer, space.id));
              assert.deepStrictEqual(rolesIn(details), [{ userId: viewer, role: "edit" }]);
              assert.strictEqual((yield* team.docOf(viewer, doc.id)).docRole, "edit");
            } else {
              assert.instanceOf(
                yield* findSpaceAccessForUser({
                  workspaceId: team.workspaceId,
                  userId: team.owner,
                  spaceId: space.id,
                }).pipe(Effect.flip),
                NoSpaceAccess,
              );
              // The doc is Private to its departed owner now: nobody else has it.
              assert.instanceOf(
                yield* team.docOf(team.owner, doc.id).pipe(Effect.flip),
                NoDocAccess,
              );
              yield* addWorkspaceMemberForTests({
                workspaceId: team.workspaceId,
                userId: first,
                role: "member",
              });
              const back = yield* getDoc(yield* team.docOf(first, doc.id));
              assert.isNull(back.spaceId);
            }
          }
        }),
      ),
    timeout,
  );

  it.live(
    "the sweep promotes the longest-standing active member once the sole editor's guest access ends, and the guest returns as an editor",
    () =>
      atLocalDatabase(
        Effect.gen(function* () {
          const team = yield* makeSpaceTeam("Fernhill");
          const earlier = yield* team.add("Earlier");
          const later = yield* team.add("Later");
          const { space, guest } = yield* spaceWithGuestEditor(team, [
            { userId: earlier, role: "comment" },
            { userId: later, role: "view" },
          ]);

          const swept = yield* sweepSpacesWithoutEditor({ onlyWorkspaceIds: [team.workspaceId] });
          assert.deepStrictEqual(
            swept.map((promoted) => ({
              workspaceId: promoted.workspaceId,
              spaceId: promoted.spaceId,
              promotedUserId: promoted.promotedUserId,
              affectedUserIds: promoted.affectedUserIds,
            })),
            [
              {
                workspaceId: team.workspaceId,
                spaceId: space.id,
                promotedUserId: earlier,
                affectedUserIds: [earlier, later].toSorted(),
              },
            ],
          );
          // Postgres' clock when the promotion was written, in microseconds.
          assert.closeTo(swept[0]?.readAtMicros ?? 0, Date.now() * 1000, 60_000_000);
          // Nothing left to do on the next run.
          assert.deepStrictEqual(
            yield* sweepSpacesWithoutEditor({ onlyWorkspaceIds: [team.workspaceId] }),
            [],
          );

          yield* setGuestAccessEnd(yield* team.memberOf(team.owner), guest, inAWeek());
          const details = yield* getSpace(yield* team.spaceOf(guest, space.id));
          assert.strictEqual(details.role, "edit");
          assert.deepStrictEqual(
            rolesIn(details),
            [
              { userId: earlier, role: "edit" },
              { userId: later, role: "view" },
              { userId: guest, role: "edit" },
            ].toSorted((first, second) => (first.userId < second.userId ? -1 : 1)),
          );
        }),
      ),
    timeout,
  );

  it.live(
    "the sweep leaves a Space whose only member is an expired guest, who returns as its editor when extended",
    () =>
      atLocalDatabase(
        Effect.gen(function* () {
          const team = yield* makeSpaceTeam("Fernhill");
          const { space, guest } = yield* spaceWithGuestEditor(team, []);

          assert.deepStrictEqual(
            yield* sweepSpacesWithoutEditor({ onlyWorkspaceIds: [team.workspaceId] }),
            [],
          );

          yield* setGuestAccessEnd(yield* team.memberOf(team.owner), guest, inAWeek());
          const details = yield* getSpace(yield* team.spaceOf(guest, space.id));
          assert.strictEqual(details.role, "edit");
          assert.deepStrictEqual(rolesIn(details), [{ userId: guest, role: "edit" }]);
        }),
      ),
    timeout,
  );
});
