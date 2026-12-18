import { assert, describe, it } from "@effect/vitest";
import {
  DocDeleted,
  DocLiveChecked,
  docLiveCheckPath,
  docLiveSocketPath,
  DocNotFound,
  docPath,
  leaveChannelPath,
  leaveWorkspacePath,
  channelMemberPath,
  NotSignedIn,
  workspaceMemberPath,
  workspacePath,
  WorkspaceNotFound,
} from "@zeke/shared";
import { Effect, Option } from "effect";
import { decodeDocConnectRequest, docConnectionHeader } from "../src/docs/docRoomProtocol.ts";
import type { TestSession } from "./testBetterAuth.ts";
import {
  addToChannel,
  channel,
  createChannel,
  createDoc,
  remove,
  shared,
  unshared,
  user,
} from "./testDocRoutes.ts";
import { fakeRoomStatus } from "./testRooms.ts";
import {
  bearer,
  bodyText,
  expectJson,
  jsonHeaders,
  jsonRequest,
  type Team,
  timeout,
  withTeam,
} from "./testRoutes.ts";

/**
 * A doc's live routes and what the routes that change who has a doc tell
 * the docs' rooms, against the real local Postgres with real sessions (see
 * `testRoutes.ts`): Ada owns the team, Grace is an admin, Linus a member,
 * Eve outside it. The rooms are recorded (`testDocRooms.ts`).
 */

const upgradeHeaders = (token: string) => ({ ...bearer(token), upgrade: "websocket" });

const openDocLive = (team: Team, session: TestSession, docId: string) =>
  team.fetch(docLiveSocketPath(team.workspaceId, docId), {
    headers: upgradeHeaders(session.token),
  });

/** Every role change the routes told a doc's room since the last call, emptied. */
const accessToldTo = (team: Team) =>
  team.recordedDocRooms.accessChanges
    .splice(0)
    .flatMap((entry) => entry.changes.roles.map((change) => ({ docId: entry.docId, ...change })));

describe("a doc's live routes", () => {
  it.live(
    "check sign-in by bearer only, membership, the doc, then the upgrade, before anything reaches the room",
    () =>
      withTeam((team) =>
        Effect.gen(function* () {
          const doc = yield* createDoc(team, team.ada, { title: "Private" });
          const path = docLiveSocketPath(team.workspaceId, doc.id);
          yield* expectJson(
            yield* team.fetch(path, { headers: { upgrade: "websocket" } }),
            401,
            NotSignedIn,
          );
          // A browser's cookie does not sign a live route in.
          yield* expectJson(
            yield* team.fetch(path, { headers: { upgrade: "websocket", cookie: team.ada.cookie } }),
            401,
            NotSignedIn,
          );
          yield* expectJson(yield* openDocLive(team, team.eve, doc.id), 404, WorkspaceNotFound);
          // Someone else's Private doc, a missing doc and a non-uuid answer alike.
          const privateAnswer = yield* openDocLive(team, team.linus, doc.id);
          const privateBody = yield* bodyText(privateAnswer.clone());
          yield* expectJson(privateAnswer, 404, DocNotFound);
          for (const response of [
            yield* openDocLive(team, team.linus, crypto.randomUUID()),
            yield* openDocLive(team, team.linus, "not-a-uuid"),
          ]) {
            assert.strictEqual(response.status, 404);
            assert.strictEqual(yield* bodyText(response), privateBody);
          }
          const noUpgrade = yield* team.fetch(path, { headers: bearer(team.ada.token) });
          assert.strictEqual(noUpgrade.status, 426);
          assert.strictEqual(noUpgrade.headers.get("upgrade"), "websocket");
          assert.deepStrictEqual(team.recordedDocRooms.connects, []);
        }),
      ),
    timeout,
  );

  it.live(
    "forward the upgrade with the access read from Postgres, without credentials or a forged access",
    () =>
      withTeam((team) =>
        Effect.gen(function* () {
          const doc = yield* createDoc(team, team.ada, { title: "Shared" });
          yield* shared(team, team.ada, doc.id, user(team.linus), "comment");
          const response = yield* team.fetch(docLiveSocketPath(team.workspaceId, doc.id), {
            headers: {
              ...upgradeHeaders(team.linus.token),
              cookie: team.linus.cookie,
              [docConnectionHeader]: JSON.stringify({ role: "edit" }),
              "x-zeke-anything": "dropped",
            },
          });
          assert.strictEqual(response.status, fakeRoomStatus);
          const [connected] = team.recordedDocRooms.connects;
          assert.isDefined(connected);
          if (connected === undefined) return;
          assert.strictEqual(connected.docId, doc.id);
          const { headers } = connected;
          assert.isUndefined(headers["authorization"]);
          assert.isUndefined(headers["cookie"]);
          assert.isUndefined(headers["x-zeke-anything"]);
          const request = decodeDocConnectRequest(headers[docConnectionHeader] ?? "");
          assert.isTrue(Option.isSome(request));
          if (Option.isSome(request)) {
            assert.deepStrictEqual(
              { ...request.value, sessionExpiresAt: 0, readAtMicros: 0 },
              {
                workspaceId: team.workspaceId,
                docId: doc.id,
                userId: team.linus.user.id,
                // The name the others in the doc see; never the email.
                userName: team.linus.user.name,
                sessionId: team.linus.sessionId,
                sessionExpiresAt: 0,
                role: "comment",
                formatVersion: 1,
                readAtMicros: 0,
                // A doc shared with people, in no Space.
                spaceId: null,
                // Read from Postgres: the room refuses a connect of another kind.
                kind: "doc",
              },
            );
            assert.isAbove(request.value.sessionExpiresAt, Date.now());
            assert.isAbove(request.value.readAtMicros, 0);
          }
        }),
      ),
    timeout,
  );

  it.live(
    "check hands the room the role read again, and answers it",
    () =>
      withTeam((team) =>
        Effect.gen(function* () {
          const doc = yield* createDoc(team, team.ada, { title: "Checked" });
          yield* shared(team, team.ada, doc.id, user(team.linus), "view");
          const path = docLiveCheckPath(team.workspaceId, doc.id);
          yield* expectJson(yield* team.fetch(path, { method: "POST" }), 401, NotSignedIn);
          yield* expectJson(
            yield* team.fetch(path, {
              method: "POST",
              headers: { cookie: team.linus.cookie, "content-type": "application/json" },
            }),
            401,
            NotSignedIn,
          );
          yield* expectJson(
            yield* team.fetch(path, { method: "POST", headers: jsonHeaders(team.grace.token) }),
            404,
            DocNotFound,
          );
          const checked = yield* expectJson(
            yield* team.fetch(path, { method: "POST", headers: jsonHeaders(team.linus.token) }),
            200,
            DocLiveChecked,
          );
          assert.deepStrictEqual(checked, {
            _tag: "DocLiveChecked",
            role: "view",
            formatVersion: 1,
          });
          assert.deepStrictEqual(
            team.recordedDocRooms.checks.map((entry) => ({
              docId: entry.docId,
              userId: entry.input.userId,
              sessionId: entry.input.sessionId,
              role: entry.input.role,
              hasReadTime: entry.input.readAtMicros > 0,
            })),
            [
              {
                docId: doc.id,
                userId: team.linus.user.id,
                sessionId: team.linus.sessionId,
                role: "view",
                hasReadTime: true,
              },
            ],
          );
        }),
      ),
    timeout,
  );

  it.live(
    "share, unshare and delete tell the doc's room at once",
    () =>
      withTeam((team) =>
        Effect.gen(function* () {
          const doc = yield* createDoc(team, team.ada, { title: "Roles" });
          yield* shared(team, team.ada, doc.id, user(team.linus), "edit");
          assert.deepStrictEqual(
            accessToldTo(team).toSorted((a, b) => a.userId.localeCompare(b.userId)),
            [
              { docId: doc.id, userId: team.ada.user.id, role: "edit" as const },
              { docId: doc.id, userId: team.linus.user.id, role: "edit" as const },
            ].toSorted((a, b) => a.userId.localeCompare(b.userId)),
          );
          yield* shared(team, team.ada, doc.id, user(team.linus), "view");
          assert.deepInclude(accessToldTo(team), {
            docId: doc.id,
            userId: team.linus.user.id,
            role: "view",
          });
          yield* unshared(team, team.ada, doc.id, user(team.linus));
          assert.deepInclude(accessToldTo(team), {
            docId: doc.id,
            userId: team.linus.user.id,
            role: null,
          });
          yield* expectJson(
            yield* remove(team, team.ada, docPath(team.workspaceId, doc.id)),
            200,
            DocDeleted,
          );
          assert.deepStrictEqual(team.recordedDocRooms.deleted, [doc.id]);
        }),
      ),
    timeout,
  );

  it.live(
    "leaving or being removed from a channel tells the rooms of the docs shared with it",
    () =>
      withTeam((team) =>
        Effect.gen(function* () {
          const ops = yield* createChannel(team, team.ada, "ops", "private");
          yield* addToChannel(team, team.ada, ops.id, team.linus.user.id);
          yield* addToChannel(team, team.ada, ops.id, team.grace.user.id);
          const doc = yield* createDoc(team, team.ada, { title: "Ops doc" });
          yield* shared(team, team.ada, doc.id, channel(ops.id), "edit");
          accessToldTo(team);

          const left = yield* team.fetch(
            leaveChannelPath(team.workspaceId, ops.id),
            jsonRequest("POST", team.linus.token, {}),
          );
          assert.strictEqual(left.status, 200);
          assert.deepStrictEqual(accessToldTo(team), [
            { docId: doc.id, userId: team.linus.user.id, role: null },
          ]);

          const removed = yield* remove(
            team,
            team.ada,
            channelMemberPath(team.workspaceId, ops.id, team.grace.user.id),
          );
          assert.strictEqual(removed.status, 200);
          assert.deepStrictEqual(accessToldTo(team), [
            { docId: doc.id, userId: team.grace.user.id, role: null },
          ]);
        }),
      ),
    timeout,
  );

  it.live(
    "removing or losing a member tells the rooms of every doc they had, and deleting the workspace deletes them",
    () =>
      withTeam((team) =>
        Effect.gen(function* () {
          const own = yield* createDoc(team, team.linus, { title: "Linus's own" });
          const sharedDoc = yield* createDoc(team, team.ada, { title: "Shared with Linus" });
          yield* shared(team, team.ada, sharedDoc.id, user(team.linus), "comment");
          const graceDoc = yield* createDoc(team, team.ada, { title: "Grace's" });
          yield* shared(team, team.ada, graceDoc.id, user(team.grace), "edit");
          accessToldTo(team);

          const removed = yield* remove(
            team,
            team.ada,
            workspaceMemberPath(team.workspaceId, team.linus.user.id),
          );
          assert.strictEqual(removed.status, 200);
          assert.deepStrictEqual(
            accessToldTo(team).toSorted((a, b) => a.docId.localeCompare(b.docId)),
            [
              { docId: own.id, userId: team.linus.user.id, role: null },
              { docId: sharedDoc.id, userId: team.linus.user.id, role: null },
            ].toSorted((a, b) => a.docId.localeCompare(b.docId)),
          );

          const left = yield* team.fetch(
            leaveWorkspacePath(team.workspaceId),
            jsonRequest("POST", team.grace.token, {}),
          );
          assert.strictEqual(left.status, 200);
          assert.deepStrictEqual(accessToldTo(team), [
            { docId: graceDoc.id, userId: team.grace.user.id, role: null },
          ]);

          const deleted = yield* remove(team, team.ada, workspacePath(team.workspaceId));
          assert.strictEqual(deleted.status, 200);
          assert.deepStrictEqual(
            team.recordedDocRooms.deleted.toSorted(),
            [own.id, sharedDoc.id, graceDoc.id].toSorted(),
          );
        }),
      ),
    timeout,
  );
});
