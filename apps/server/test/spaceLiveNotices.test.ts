import { assert, describe, it } from "@effect/vitest";
import {
  DocDeleted,
  DocDetails,
  docMakePrivatePath,
  docPath,
  leaveWorkspacePath,
  MemberList,
  SpaceDeleted,
  SpaceDetails,
  spaceLeavePath,
  SpaceLeft,
  spacePath,
  workspaceMemberPath,
  WorkspaceList,
  workspaceSpacesPath,
} from "@zeke/shared";
import { Effect } from "effect";
import { createDoc, remove, send, shared } from "./testDocRoutes.ts";
import { expectJson, jsonHeaders, type Team, timeout } from "./testRoutes.ts";
import {
  createSpace,
  createSpaceDoc,
  memberSet,
  movedToSpace,
  removeMember,
  withSpace,
} from "./testSpaceRoutes.ts";

/**
 * Who hears `SpacesChanged` (`tellSpacesChanged`): only the people in the
 * Space, never the workspace's owner Ada or its admin Grace unless they
 * are in it; a change of a Space's documents is `DocsChanged` alone.
 * Against the real local Postgres with recorded rooms (`testRoutes.ts`).
 */

/** Everyone each `SpacesChanged` told since the last call named, as one sorted list, emptied. */
const spacesChangedTo = (team: Team) =>
  [
    ...new Set(
      team.recordedRooms.told
        .splice(0)
        .flatMap((entry) =>
          entry.workspaceId === team.workspaceId && entry.command.kind === "SpacesChanged"
            ? entry.command.userIds
            : [],
        ),
    ),
  ].toSorted();

const sorted = (ids: ReadonlyArray<string>) => [...ids].toSorted();

/** Ada (owner) and Grace (admin) are in no Space here: they must never hear of one. */
const assertNoAdmins = (team: Team, told: ReadonlyArray<string>) => {
  assert.notInclude(told, team.ada.user.id);
  assert.notInclude(told, team.grace.user.id);
};

describe("SpacesChanged", () => {
  it.live(
    "creating a Space tells the people in it; renaming or describing it tells its members",
    () =>
      withSpace((team, people, spaceId) =>
        Effect.gen(function* () {
          team.recordedRooms.told.splice(0);
          yield* createSpace(team, people.editor, "Design");
          assert.deepStrictEqual(spacesChangedTo(team), [people.editor.user.id]);

          // Created with first members: one notice reaches them all.
          yield* expectJson(
            yield* send(team, people.editor, "POST", workspaceSpacesPath(team.workspaceId), {
              name: "Launch",
              members: { userIds: [people.viewer.user.id, people.outsider.user.id], role: "view" },
            }),
            200,
            SpaceDetails,
          );
          const withFirst = team.recordedRooms.told.filter(
            (entry) => entry.command.kind === "SpacesChanged",
          );
          assert.strictEqual(withFirst.length, 1);
          assert.deepStrictEqual(
            spacesChangedTo(team),
            sorted([people.editor.user.id, people.viewer.user.id, people.outsider.user.id]),
          );

          const members = sorted([
            people.creator.user.id,
            people.editor.user.id,
            people.commenter.user.id,
            people.viewer.user.id,
          ]);
          yield* expectJson(
            yield* send(team, people.editor, "PATCH", spacePath(team.workspaceId, spaceId), {
              name: "Platform",
            }),
            200,
            SpaceDetails,
          );
          const renamed = spacesChangedTo(team);
          assert.deepStrictEqual(renamed, members);
          assertNoAdmins(team, renamed);
          assert.notInclude(renamed, people.outsider.user.id);

          yield* expectJson(
            yield* send(team, people.editor, "PATCH", spacePath(team.workspaceId, spaceId), {
              description: "Everything about the platform",
            }),
            200,
            SpaceDetails,
          );
          assert.deepStrictEqual(spacesChangedTo(team), members);
        }),
      ),
    timeout,
  );

  it.live(
    "member changes tell the members, the person added or removed included",
    () =>
      withSpace((team, people, spaceId) =>
        Effect.gen(function* () {
          team.recordedRooms.told.splice(0);
          yield* memberSet(team, people.creator, spaceId, people.outsider.user.id, "view");
          const added = spacesChangedTo(team);
          assert.include(added, people.outsider.user.id);
          assert.include(added, people.creator.user.id);
          assertNoAdmins(team, added);

          yield* memberSet(team, people.creator, spaceId, people.outsider.user.id, "comment");
          assertNoAdmins(team, spacesChangedTo(team));

          yield* expectJson(
            yield* removeMember(team, people.creator, spaceId, people.outsider.user.id),
            200,
            SpaceDetails,
          );
          const removed = spacesChangedTo(team);
          assert.include(removed, people.outsider.user.id);
          assertNoAdmins(team, removed);

          yield* expectJson(
            yield* send(team, people.viewer, "POST", spaceLeavePath(team.workspaceId, spaceId), {}),
            200,
            SpaceLeft,
          );
          const left = spacesChangedTo(team);
          assert.include(left, people.viewer.user.id);
          assert.include(left, people.creator.user.id);
          assertNoAdmins(team, left);
        }),
      ),
    timeout,
  );

  it.live(
    "deleting a Space tells its members, never the workspace's admins",
    () =>
      withSpace((team, people, spaceId) =>
        Effect.gen(function* () {
          team.recordedRooms.told.splice(0);
          yield* expectJson(
            yield* remove(team, people.creator, spacePath(team.workspaceId, spaceId)),
            200,
            SpaceDeleted,
          );
          const told = spacesChangedTo(team);
          assert.deepStrictEqual(
            told,
            sorted([
              people.creator.user.id,
              people.editor.user.id,
              people.commenter.user.id,
              people.viewer.user.id,
            ]),
          );
          assertNoAdmins(team, told);
        }),
      ),
    timeout,
  );

  it.live(
    "a document created, renamed, made private, deleted or moved in a Space tells nobody of Spaces",
    () =>
      withSpace((team, people, spaceId) =>
        Effect.gen(function* () {
          // Its members' docs lists change (`DocsChanged`); their Space lists do not.
          team.recordedRooms.told.splice(0);
          const doc = yield* createSpaceDoc(team, people.editor, spaceId, { title: "Plan" });
          yield* send(team, people.editor, "PATCH", docPath(team.workspaceId, doc.id), {
            title: "Plan B",
          });
          const second = yield* createSpaceDoc(team, people.editor, spaceId, { title: "Notes" });
          yield* expectJson(
            yield* send(
              team,
              people.editor,
              "POST",
              docMakePrivatePath(team.workspaceId, second.id),
              {},
            ),
            200,
            DocDetails,
          );
          yield* expectJson(
            yield* remove(team, people.editor, docPath(team.workspaceId, doc.id)),
            200,
            DocDeleted,
          );
          const draft = yield* createDoc(team, people.editor, { title: "Draft" });
          yield* shared(
            team,
            people.editor,
            draft.id,
            { kind: "user", userId: people.outsider.user.id },
            "view",
          );
          yield* movedToSpace(team, people.editor, draft.id, spaceId);
          const docsChanged = team.recordedRooms.told.filter(
            (entry) => entry.command.kind === "DocsChanged",
          );
          assert.isAbove(docsChanged.length, 0);
          assert.deepStrictEqual(spacesChangedTo(team), []);
        }),
      ),
    timeout,
  );

  it.live(
    "a doc outside any Space tells nobody of Spaces",
    () =>
      withSpace((team, people) =>
        Effect.gen(function* () {
          team.recordedRooms.told.splice(0);
          const doc = yield* createDoc(team, people.editor, { title: "Mine" });
          yield* send(team, people.editor, "PATCH", docPath(team.workspaceId, doc.id), {
            title: "Still mine",
          });
          yield* remove(team, people.editor, docPath(team.workspaceId, doc.id));
          assert.deepStrictEqual(spacesChangedTo(team), []);
        }),
      ),
    timeout,
  );

  it.live(
    "leaving or being removed from the workspace tells the Spaces' remaining members",
    () =>
      withSpace((team, people) =>
        Effect.gen(function* () {
          team.recordedRooms.told.splice(0);
          yield* expectJson(
            yield* team.fetch(leaveWorkspacePath(team.workspaceId), {
              method: "POST",
              headers: jsonHeaders(people.viewer.token),
            }),
            200,
            WorkspaceList,
          );
          const left = spacesChangedTo(team);
          assert.include(left, people.creator.user.id);
          assertNoAdmins(team, left);
          assert.notInclude(left, people.outsider.user.id);

          yield* expectJson(
            yield* team.fetch(workspaceMemberPath(team.workspaceId, people.commenter.user.id), {
              method: "DELETE",
              headers: jsonHeaders(team.ada.token),
            }),
            200,
            MemberList,
          );
          const removed = spacesChangedTo(team);
          assert.include(removed, people.creator.user.id);
          // Ada removed Cora, but Ada is not in the Space.
          assertNoAdmins(team, removed);
        }),
      ),
    timeout,
  );
});
