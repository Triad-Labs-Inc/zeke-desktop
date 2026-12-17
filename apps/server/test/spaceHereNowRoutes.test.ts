import { assert, describe, it } from "@effect/vitest";
import {
  docLiveSocketPath,
  docMakePrivatePath,
  DocDetails,
  SpaceDeleted,
  spacePath,
} from "@zeke/shared";
import { Effect, Option } from "effect";
import { decodeDocConnectRequest, docConnectionHeader } from "../src/docs/docRoomProtocol.ts";
import type { RoomCommand } from "../src/live/roomProtocol.ts";
import type { TestSession } from "./testBetterAuth.ts";
import { createDoc, remove, send } from "./testDocRoutes.ts";
import { fakeRoomStatus } from "./testRooms.ts";
import { bearer, expectJson, type Team, timeout } from "./testRoutes.ts";
import {
  createSpace,
  createSpaceDoc,
  memberSet,
  movedToSpace,
  removeMember,
  withSpace,
} from "./testSpaceRoutes.ts";

/**
 * What the Worker hands the rooms for "here now", against the real local
 * Postgres with recorded rooms (`testRoutes.ts`): the doc's Space on every
 * connect and on every write that moves it, and the notes of the people
 * whose Spaces changed, so the workspace's room routes counts by who is in
 * the Space now. The rooms' own rules are in `spaceHereNow.test.ts`.
 */

/** The Space the Worker forwarded with an upgrade of `docId`'s live route as `session`. */
const connectSpaceOf = (team: Team, session: TestSession, docId: string) =>
  Effect.gen(function* () {
    const answer = yield* team.fetch(docLiveSocketPath(team.workspaceId, docId), {
      headers: { ...bearer(session.token), upgrade: "websocket" },
    });
    assert.strictEqual(answer.status, fakeRoomStatus);
    const forwarded = team.recordedDocRooms.connects.splice(0).at(-1);
    const request = decodeDocConnectRequest(forwarded?.headers[docConnectionHeader] ?? "");
    return Option.isSome(request) ? request.value.spaceId : assert.fail("Nothing forwarded.");
  });

/** The Spaces each told doc room heard the doc is in now, emptied. */
const spacesTold = (team: Team) =>
  team.recordedDocRooms.accessChanges.splice(0).map((entry) => entry.changes.spaceId);

/** The last `SpacesChanged` the workspace's room was told. */
const lastSpacesChanged = (team: Team) =>
  team.recordedRooms.told
    .splice(0)
    .map((entry) => entry.command)
    .filter(
      (command): command is Extract<RoomCommand, { kind: "SpacesChanged" }> =>
        command.kind === "SpacesChanged",
    )
    .at(-1);

describe("here now, from the Worker", () => {
  it.live(
    "forwards a Space doc's Space with the connection, and none for a private doc",
    () =>
      withSpace((team, people, spaceId) =>
        Effect.gen(function* () {
          const inSpace = yield* createSpaceDoc(team, people.editor, spaceId);
          assert.strictEqual(yield* connectSpaceOf(team, people.viewer, inSpace.id), spaceId);
          const mine = yield* createDoc(team, people.editor, { title: "Mine" });
          assert.isNull(yield* connectSpaceOf(team, people.editor, mine.id));
        }),
      ),
    timeout,
  );

  it.live(
    "tells the doc's room its new Space on a move, and none once made private or the Space is deleted",
    () =>
      withSpace((team, people, spaceId) =>
        Effect.gen(function* () {
          const other = yield* createSpace(team, people.editor, "Other");
          const doc = yield* createSpaceDoc(team, people.editor, spaceId);
          team.recordedDocRooms.accessChanges.splice(0);
          yield* movedToSpace(team, people.editor, doc.id, other.id);
          assert.deepStrictEqual(spacesTold(team), [other.id]);
          yield* expectJson(
            yield* send(
              team,
              people.editor,
              "POST",
              docMakePrivatePath(team.workspaceId, doc.id),
              {},
            ),
            200,
            DocDetails,
          );
          assert.deepStrictEqual(spacesTold(team), [null]);

          const kept = yield* createSpaceDoc(team, people.editor, spaceId);
          team.recordedDocRooms.accessChanges.splice(0);
          yield* expectJson(
            yield* remove(team, team.linus, spacePath(team.workspaceId, spaceId)),
            200,
            SpaceDeleted,
          );
          const told = team.recordedDocRooms.accessChanges
            .splice(0)
            .filter((entry) => entry.docId === kept.id)
            .map((entry) => entry.changes.spaceId);
          assert.deepStrictEqual([...new Set(told)], [null]);
        }),
      ),
    timeout,
  );

  it.live(
    "hands the room the notes read after a member is removed, without the Space",
    () =>
      withSpace((team, people, spaceId) =>
        Effect.gen(function* () {
          team.recordedRooms.told.splice(0);
          yield* removeMember(team, team.linus, spaceId, people.viewer.user.id);
          const told = lastSpacesChanged(team);
          const viewerNote = told?.read?.notes.find(
            (note) => note.userId === people.viewer.user.id,
          );
          assert.isDefined(viewerNote);
          assert.notInclude(viewerNote?.spaceIds ?? [spaceId], spaceId);

          // Added again: the note read after the write has the Space.
          yield* memberSet(team, team.linus, spaceId, people.viewer.user.id, "view");
          const notes = lastSpacesChanged(team)?.read?.notes ?? [];
          const added = notes.find((note) => note.userId === people.viewer.user.id);
          assert.include(added?.spaceIds ?? [], spaceId);
          // The workspace owner is in no Space: no note of theirs is read for it.
          assert.isUndefined(notes.find((note) => note.userId === team.ada.user.id));
        }),
      ),
    timeout,
  );
});
