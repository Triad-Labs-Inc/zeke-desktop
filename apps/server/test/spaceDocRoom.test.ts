import { assert, describe, it } from "@effect/vitest";
import { changeMemberRole, findWorkspaceMember } from "@zeke/db";
import { endGuestAccessForTests } from "@zeke/db/testing";
import {
  DocLiveChecked,
  docLiveCheckPath,
  docLiveSocketPath,
  DocNotFound,
  leaveWorkspacePath,
  MemberList,
  SpaceDetails,
  workspaceMemberPath,
  WorkspaceList,
} from "@zeke/shared";
import { docCheckDeadlineSeconds, docSyncCloseCodes } from "@zeke/shared/docSyncProtocol";
import { Effect, Option } from "effect";
import { makeDocRoomCore } from "../src/docs/docRoomCore.ts";
import {
  decodeDocConnectRequest,
  docConnectionHeader,
  type DocRoomConnectRequest,
} from "../src/docs/docRoomProtocol.ts";
import { makeDocRoomStorage } from "../src/docs/docRoomStorage.ts";
import { DocRooms } from "../src/DocRooms.ts";
import { Rooms } from "../src/Rooms.ts";
import { Spaces } from "../src/Spaces.ts";
import { makeSweepBudget } from "../src/sweepBudget.ts";
import { tellSweepSpacesPromoted } from "../src/spacesSweep.ts";
import type { TestSession } from "./testBetterAuth.ts";
import { type FakeSocket, makeSocket } from "./testDocRoom.ts";
import { makeSql } from "./testDocRoomSql.ts";
import { fakeRoomStatus } from "./testRooms.ts";
import {
  bearer,
  expectJson,
  jsonHeaders,
  onDatabase,
  type Team,
  timeout,
  withTeam,
} from "./testRoutes.ts";
import {
  createSpace,
  createSpaceDoc,
  memberSet,
  movedToSpace,
  removeMember,
} from "./testSpaceRoutes.ts";

/**
 * What an open Space doc does when its Space's membership changes: the
 * routes against the real local Postgres (`testRoutes.ts`), and the doc's
 * room on the real `DocRoomCore` over `node:sqlite` (`testDocRoom.ts`).
 * Each connection is the one the Worker forwarded to the room, and each
 * notice is the one the routes told it (`testDocRooms.ts`), so nothing here
 * is made up between the two.
 */

const deadlineMs = docCheckDeadlineSeconds * 1000;

/** A doc's room on the real core, fed by what the routes tell `team.recordedDocRooms`. */
const makeSpaceDocRoom = (team: Team) => {
  const storage = makeDocRoomStorage(makeSql().sql);
  const sockets: Array<FakeSocket> = [];
  const core = makeDocRoomCore({
    storage,
    sockets: () => sockets.filter((socket) => socket.closedWith === undefined),
  });

  /** Tells the head count that is due, as `DocRoom.ts` does after every event. */
  const tellCount = (now: number) => {
    const due = core.takeSpaceCount(now);
    if (due !== null) {
      core.spaceCountDone(due, true, now);
    }
  };

  /**
   * Opens the doc's live route as `session`, as the apps do (bearer token,
   * upgrade, no kinds for a prose doc), and opens what the Worker forwarded
   * on the room at `now`. `undefined` when the route refused.
   */
  const connect = (session: TestSession, docId: string, now: number) =>
    Effect.gen(function* () {
      const answer = yield* team.fetch(docLiveSocketPath(team.workspaceId, docId), {
        headers: { ...bearer(session.token), upgrade: "websocket" },
      });
      if (answer.status !== fakeRoomStatus) {
        return { status: answer.status, socket: undefined, connectRequest: undefined };
      }
      const forwarded = team.recordedDocRooms.connects.splice(0).at(-1);
      const request = decodeDocConnectRequest(forwarded?.headers[docConnectionHeader] ?? "");
      if (Option.isNone(request)) {
        return assert.fail("The Worker forwarded no connection.");
      }
      const connectRequest: DocRoomConnectRequest = request.value;
      assert.deepStrictEqual(core.admit(connectRequest, now), { kind: "admitted" });
      const socket = makeSocket();
      sockets.push(socket);
      core.open(socket, connectRequest, now);
      tellCount(now);
      return { status: answer.status, socket, connectRequest };
    });

  /** Hands the room every role change the routes told it, at `now`. */
  const deliverPushes = (now: number) => {
    for (const entry of team.recordedDocRooms.accessChanges.splice(0)) {
      core.accessChanged(entry.changes, now);
    }
  };

  /** Hands the room every check the check route made, at `now`. */
  const deliverChecks = (now: number) => {
    for (const entry of team.recordedDocRooms.checks.splice(0)) {
      core.check(entry.input, now);
    }
  };

  return { core, connect, deliverPushes, deliverChecks, tellCount };
};

/** The role a socket holds now, and the role of the last `Hello` the room sent it. */
const roleOf = (socket: FakeSocket | undefined) => {
  const hellos = (socket?.frames ?? []).flatMap((frame) =>
    frame.kind === "Hello" ? [frame.role] : [],
  );
  return { attached: socket?.current()?.role, told: hellos.at(-1) };
};

/** A team with a Space Linus created, Edda as a second editor, and a prose doc in it. */
const withSpaceDoc = <A, E>(
  use: (team: Team, editor: TestSession, spaceId: string, docId: string) => Effect.Effect<A, E>,
) =>
  withTeam((team) =>
    Effect.gen(function* () {
      const editor = yield* team.signIn("Edda");
      yield* team.add(editor, "member");
      const space = yield* createSpace(team, team.linus, "Engineering");
      yield* memberSet(team, team.linus, space.id, editor.user.id, "edit");
      const doc = yield* createSpaceDoc(team, team.linus, space.id, { title: "Plan" });
      team.recordedDocRooms.accessChanges.splice(0);
      return yield* use(team, editor, space.id, doc.id);
    }),
  );

describe("an open Space doc when its Space's membership changes", () => {
  it.live(
    "downgrades an open editor to view, then closes them, as soon as the routes tell the room",
    () =>
      withSpaceDoc((team, editor, spaceId, docId) =>
        Effect.gen(function* () {
          const room = makeSpaceDocRoom(team);
          const now = Date.now();
          const { socket } = yield* room.connect(editor, docId, now);
          assert.deepStrictEqual(roleOf(socket), { attached: "edit", told: "edit" });

          yield* memberSet(team, team.linus, spaceId, editor.user.id, "view");
          room.deliverPushes(now + 1);
          assert.deepStrictEqual(roleOf(socket), { attached: "view", told: "view" });
          assert.isUndefined(socket?.closedWith);

          yield* expectJson(
            yield* removeMember(team, team.linus, spaceId, editor.user.id),
            200,
            SpaceDetails,
          );
          room.deliverPushes(now + 2);
          assert.deepStrictEqual(socket?.closedWith, {
            code: docSyncCloseCodes.accessEnded,
            reason: "access ended",
          });
        }),
      ),
    timeout,
  );

  it.live(
    "downgrades and then closes an open editor with no push at all, by the check deadline alone",
    () =>
      withSpaceDoc((team, editor, spaceId, docId) =>
        Effect.gen(function* () {
          const room = makeSpaceDocRoom(team);
          const start = Date.now();
          const first = (yield* room.connect(editor, docId, start)).socket;
          assert.deepStrictEqual(roleOf(first), { attached: "edit", told: "edit" });

          // The push is lost: nothing reaches the room. The app's heartbeat
          // keeps going, so only the check deadline is due.
          yield* memberSet(team, team.linus, spaceId, editor.user.id, "view");
          team.recordedDocRooms.accessChanges.splice(0);
          if (first !== undefined) first.pingedAt = start + deadlineMs - 1;
          room.core.alarm(start + deadlineMs - 1);
          room.tellCount(start + deadlineMs - 1);
          assert.deepStrictEqual(roleOf(first), { attached: "edit", told: "edit" });
          // At its check deadline the room closes it, to check again.
          assert.strictEqual(room.core.nextAlarmAt(), start + deadlineMs);
          room.core.alarm(start + deadlineMs);
          assert.deepStrictEqual(first?.closedWith, {
            code: docSyncCloseCodes.checkAgain,
            reason: "check again",
          });
          // The app connects again and the Worker reads its role afresh.
          const reconnectAt = start + deadlineMs + 1;
          const second = (yield* room.connect(editor, docId, reconnectAt)).socket;
          assert.deepStrictEqual(roleOf(second), { attached: "view", told: "view" });
          // Its regular check reads the same role and hands it to the room.
          yield* expectJson(
            yield* team.fetch(docLiveCheckPath(team.workspaceId, docId), {
              method: "POST",
              headers: jsonHeaders(editor.token),
            }),
            200,
            DocLiveChecked,
          );
          room.deliverChecks(reconnectAt + 1);
          assert.deepStrictEqual(roleOf(second), { attached: "view", told: "view" });

          // Removed, and again the push is lost.
          yield* removeMember(team, team.linus, spaceId, editor.user.id);
          team.recordedDocRooms.accessChanges.splice(0);
          // Its check now answers not found and hands the room nothing.
          yield* expectJson(
            yield* team.fetch(docLiveCheckPath(team.workspaceId, docId), {
              method: "POST",
              headers: jsonHeaders(editor.token),
            }),
            404,
            DocNotFound,
          );
          assert.deepStrictEqual(team.recordedDocRooms.checks, []);
          const checkedAt = reconnectAt + 1;
          if (second !== undefined) second.pingedAt = checkedAt + deadlineMs - 1;
          room.core.alarm(checkedAt + deadlineMs - 1);
          assert.isUndefined(second?.closedWith);
          room.core.alarm(checkedAt + deadlineMs);
          assert.deepStrictEqual(second?.closedWith, {
            code: docSyncCloseCodes.checkAgain,
            reason: "check again",
          });
          // And it cannot connect again.
          const refused = yield* room.connect(editor, docId, checkedAt + deadlineMs + 1);
          assert.strictEqual(refused.status, 404);
          assert.isUndefined(refused.socket);
        }),
      ),
    timeout,
  );

  it.live(
    "moving a doc from Space A to Space B closes A's members who are not in B and gives the others B's role",
    () =>
      withSpaceDoc((team, editor, spaceId, docId) =>
        Effect.gen(function* () {
          // Space B, made by Linus: Grace edits there; Edda only views.
          const spaceB = yield* createSpace(team, team.linus, "Design");
          yield* memberSet(team, team.linus, spaceB.id, editor.user.id, "view");
          yield* memberSet(team, team.linus, spaceId, team.grace.user.id, "comment");
          yield* memberSet(team, team.linus, spaceB.id, team.grace.user.id, "edit");
          // Ada is in Space A only.
          yield* memberSet(team, team.linus, spaceId, team.ada.user.id, "edit");
          team.recordedDocRooms.accessChanges.splice(0);

          const room = makeSpaceDocRoom(team);
          const now = Date.now();
          const ada = (yield* room.connect(team.ada, docId, now)).socket;
          const edda = (yield* room.connect(editor, docId, now)).socket;
          const grace = (yield* room.connect(team.grace, docId, now)).socket;
          const linus = (yield* room.connect(team.linus, docId, now)).socket;
          assert.deepStrictEqual(
            [ada, edda, grace, linus].map((socket) => roleOf(socket).attached),
            ["edit", "edit", "comment", "edit"],
          );

          yield* movedToSpace(team, team.linus, docId, spaceB.id);
          room.deliverPushes(now + 1);
          assert.deepStrictEqual(ada?.closedWith, {
            code: docSyncCloseCodes.accessEnded,
            reason: "access ended",
          });
          assert.deepStrictEqual(roleOf(edda), { attached: "view", told: "view" });
          assert.deepStrictEqual(roleOf(grace), { attached: "edit", told: "edit" });
          assert.deepStrictEqual(roleOf(linus), { attached: "edit", told: "edit" });
          assert.isUndefined(edda?.closedWith);
          assert.isUndefined(grace?.closedWith);
          // Ada cannot open it again.
          assert.strictEqual((yield* room.connect(team.ada, docId, now + 2)).status, 404);
        }),
      ),
    timeout,
  );
});

/** The people each `DocsChanged` the routes told the workspace's room named, emptied. */
const docsChangedFor = (team: Team) =>
  team.recordedRooms.told
    .splice(0)
    .flatMap((entry) =>
      entry.workspaceId === team.workspaceId && entry.command.kind === "DocsChanged"
        ? [entry.command.userIds]
        : [],
    );

/** The people each `SpacesChanged` told the workspace's room named, without emptying. */
const spacesChangedFor = (team: Team) =>
  team.recordedRooms.told.flatMap((entry) =>
    entry.workspaceId === team.workspaceId && entry.command.kind === "SpacesChanged"
      ? [entry.command.userIds]
      : [],
  );

describe("an open Space doc when its last editor leaves the workspace or expires", () => {
  it.live(
    "a viewer left alone when the last editor leaves becomes the editor of the open doc",
    () =>
      withSpaceDoc((team, editor, spaceId, docId) =>
        Effect.gen(function* () {
          // Edda views; Linus is the one editor, and leaves.
          yield* memberSet(team, team.linus, spaceId, editor.user.id, "view");
          team.recordedDocRooms.accessChanges.splice(0);
          const room = makeSpaceDocRoom(team);
          const now = Date.now();
          const { socket } = yield* room.connect(editor, docId, now);
          assert.deepStrictEqual(roleOf(socket), { attached: "view", told: "view" });
          team.recordedRooms.told.splice(0);

          yield* expectJson(
            yield* team.fetch(leaveWorkspacePath(team.workspaceId), {
              method: "POST",
              headers: jsonHeaders(team.linus.token),
            }),
            200,
            WorkspaceList,
          );
          assert.deepInclude(docsChangedFor(team), [editor.user.id]);
          room.deliverPushes(now + 1);
          assert.deepStrictEqual(roleOf(socket), { attached: "edit", told: "edit" });
        }),
      ),
    timeout,
  );

  it.live(
    "removing a Space's last member deletes it, and its documents' rooms hear their owners' role",
    () =>
      withSpaceDoc((team, editor, spaceId, docId) =>
        Effect.gen(function* () {
          // Edda's own doc in the Space; then Edda leaves the Space, so Linus is its one member.
          const own = yield* createSpaceDoc(team, editor, spaceId, { title: "Edda's" });
          yield* expectJson(
            yield* removeMember(team, team.linus, spaceId, editor.user.id),
            200,
            SpaceDetails,
          );
          team.recordedDocRooms.accessChanges.splice(0);
          team.recordedRooms.told.splice(0);

          yield* expectJson(
            yield* team.fetch(workspaceMemberPath(team.workspaceId, team.linus.user.id), {
              method: "DELETE",
              headers: jsonHeaders(team.ada.token),
            }),
            200,
            MemberList,
          );
          // Edda owns a detached doc again: her lists change, and its room hears she edits it.
          assert.deepInclude(docsChangedFor(team), [editor.user.id]);
          const told = team.recordedDocRooms.accessChanges
            .splice(0)
            .flatMap((entry) =>
              entry.changes.roles.map((change) => ({ docId: entry.docId, ...change })),
            );
          assert.deepInclude(told, { docId: own.id, userId: editor.user.id, role: "edit" });
          assert.deepInclude(told, { docId, userId: editor.user.id, role: null });
          // The Space is gone.
          const gone = yield* team.fetch(`/api/workspaces/${team.workspaceId}/spaces/${spaceId}`, {
            headers: bearer(editor.token),
          });
          assert.strictEqual(gone.status, 404);
        }),
      ),
    timeout,
  );

  it.live(
    "the hourly sweep makes the longest-standing viewer the editor of an open doc once the sole editor's guest access ends",
    () =>
      withSpaceDoc((team, editor, spaceId, docId) =>
        Effect.gen(function* () {
          yield* memberSet(team, team.linus, spaceId, editor.user.id, "view");
          // Linus, the one editor, becomes a guest whose access then ends.
          yield* onDatabase(
            team.database,
            Effect.gen(function* () {
              const owner = yield* findWorkspaceMember({
                workspaceId: team.workspaceId,
                userId: team.ada.user.id,
              });
              yield* changeMemberRole(owner, team.linus.user.id, "guest");
              yield* endGuestAccessForTests({
                workspaceId: team.workspaceId,
                userId: team.linus.user.id,
              });
            }),
          );
          team.recordedDocRooms.accessChanges.splice(0);
          const room = makeSpaceDocRoom(team);
          const now = Date.now();
          const { socket } = yield* room.connect(editor, docId, now);
          assert.deepStrictEqual(roleOf(socket), { attached: "view", told: "view" });
          team.recordedRooms.told.splice(0);

          const promoted = yield* Spaces.fromDatabase(team.database, {
            sweepOnly: [team.workspaceId],
          }).sweep;
          assert.deepStrictEqual(
            promoted.map((space) => [space.spaceId, space.promotedUserId]),
            [[spaceId, editor.user.id]],
          );
          // As `Server.ts` wires it: one call each for `DocsChanged` and
          // `SpacesChanged`, one per room.
          const budget = makeSweepBudget(10);
          yield* tellSweepSpacesPromoted(promoted, budget).pipe(
            Effect.provideService(Rooms, team.recordedRooms.rooms),
            Effect.provideService(DocRooms, team.recordedDocRooms.docRooms),
          );
          assert.strictEqual(budget.left(), 7);
          // Only the Space's active members hear it: Ada, the workspace's
          // owner, is not in the Space.
          assert.deepStrictEqual(spacesChangedFor(team), [[editor.user.id]]);
          assert.deepStrictEqual(docsChangedFor(team), [[editor.user.id]]);
          room.deliverPushes(now + 1);
          assert.deepStrictEqual(roleOf(socket), { attached: "edit", told: "edit" });
          // A run with no budget left tells nobody; the check deadline catches up.
          team.recordedDocRooms.accessChanges.splice(0);
          yield* tellSweepSpacesPromoted(promoted, makeSweepBudget(0)).pipe(
            Effect.provideService(Rooms, team.recordedRooms.rooms),
            Effect.provideService(DocRooms, team.recordedDocRooms.docRooms),
          );
          assert.deepStrictEqual(spacesChangedFor(team), []);
          assert.deepStrictEqual(docsChangedFor(team), []);
          assert.deepStrictEqual(team.recordedDocRooms.accessChanges, []);
        }),
      ),
    timeout,
  );
});
