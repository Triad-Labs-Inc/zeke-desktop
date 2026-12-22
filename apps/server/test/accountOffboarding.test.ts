import { assert, describe, it } from "@effect/vitest";
import {
  AccountDeleted,
  AccountOwnsSharedWorkspace,
  deleteAccountPath,
  InvalidWorkspaceRequest,
  NotSignedIn,
  transferOwnershipPath,
  WorkspaceNotFound,
} from "@zeke/shared";
import { DateTime, Effect } from "effect";
import { Auth } from "../src/Auth.ts";
import { FileStore } from "../src/FileStore.ts";
import { Rooms } from "../src/Rooms.ts";
import { Slack } from "../src/Slack.ts";
import { Workspaces } from "../src/Workspaces.ts";
import { makeTestHandler } from "./testBetterAuth.ts";
import { expectJson, jsonHeaders, jsonRequest } from "./testRoutes.ts";

const signedInUser = {
  id: "user_owner",
  name: "Owner User",
  email: "owner@example.test",
};

const fakeAuth = Auth.of({
  ...Auth.unavailable,
  currentUser: Effect.succeed(signedInUser),
});

const immediateRooms = Rooms.of({
  ...Rooms.unavailable,
  tell: () => Effect.void,
  inBackground: (work) => work,
});

describe("account deletion and workspace ownership transfer routes", () => {
  it.effect("refuses DELETE /api/me/account without session or JSON content-type", () =>
    Effect.gen(function* () {
      const unauthHandler = makeTestHandler(
        Auth.of({
          ...Auth.unavailable,
          currentUser: Effect.fail(new NotSignedIn({ message: "Sign in first." })),
        }),
      );
      const unauthRes = yield* Effect.promise(() =>
        unauthHandler(deleteAccountPath, { method: "DELETE" }),
      );
      yield* expectJson(unauthRes, 401, NotSignedIn);

      const authHandler = makeTestHandler(fakeAuth, { rooms: immediateRooms });
      const missingCtRes = yield* Effect.promise(() =>
        authHandler(deleteAccountPath, { method: "DELETE" }),
      );
      yield* expectJson(missingCtRes, 400, InvalidWorkspaceRequest);
    }),
  );

  it.effect("blocks DELETE /api/me/account with 409 when user owns a shared workspace", () =>
    Effect.gen(function* () {
      const handler = makeTestHandler(fakeAuth, {
        rooms: immediateRooms,
        account: {
          deleteAccount: () =>
            Effect.fail(
              new AccountOwnsSharedWorkspace({
                message: "Transfer ownership first.",
                workspaceIds: ["ws_shared_1"],
              }),
            ),
        },
      });

      const response = yield* Effect.promise(() =>
        handler(deleteAccountPath, {
          method: "DELETE",
          headers: jsonHeaders("tok_test"),
        }),
      );
      const body = yield* expectJson(response, 409, AccountOwnsSharedWorkspace);
      assert.deepStrictEqual(body.workspaceIds, ["ws_shared_1"]);
    }),
  );

  it.effect("deletes account, queues Slack revocation, and schedules icon cleanup", () =>
    Effect.gen(function* () {
      const revokedSlackIds: Array<string> = [];
      const removedStoreKeys: Array<string> = [];
      const roomEvents: Array<string> = [];
      const deletedAt = new Date("2026-06-01T12:00:00.000Z");

      const handler = makeTestHandler(fakeAuth, {
        rooms: Rooms.of({
          ...immediateRooms,
          tell: (workspaceId, command) =>
            Effect.sync(() => {
              roomEvents.push(`${workspaceId}:${command.kind}`);
            }),
        }),
        slack: Slack.of({
          ...Slack.unavailable,
          revokeQueuedSoon: (ids) =>
            Effect.sync(() => {
              revokedSlackIds.push(...ids);
            }),
        }),
        fileStore: FileStore.of({
          ...FileStore.unavailable,
          remove: (keys) =>
            Effect.sync(() => {
              removedStoreKeys.push(...keys);
            }),
        }),
        account: {
          deleteAccount: (userId) => {
            assert.strictEqual(userId, signedInUser.id);
            return Effect.succeed({
              deletedAt,
              slackTokens: ["slack_tok_row_1", "slack_tok_row_2"],
              deletedWorkspaceIds: ["ws_solo"],
              departedWorkspaces: [
                {
                  workspaceId: "ws_team",
                  departure: {
                    slackTokens: ["slack_tok_row_2"],
                    spaces: [],
                    spaceMemberUserIds: [],
                    droppedPublishDocIds: [],
                  },
                },
              ],
              deletedIconKeys: ["workspaces/ws_solo/icon/abc.png"],
              deletedDocIds: [],
            });
          },
        },
      });

      const response = yield* Effect.promise(() =>
        handler(deleteAccountPath, {
          method: "DELETE",
          headers: jsonHeaders("tok_test"),
        }),
      );
      const body = yield* expectJson(response, 200, AccountDeleted);
      assert.strictEqual(DateTime.toDateUtc(body.deletedAt).toISOString(), deletedAt.toISOString());
      assert.deepStrictEqual(revokedSlackIds, ["slack_tok_row_1", "slack_tok_row_2"]);
      assert.deepStrictEqual(removedStoreKeys, ["workspaces/ws_solo/icon/abc.png"]);
      assert.deepStrictEqual(roomEvents, ["ws_solo:AccessEnded", "ws_team:AccessEnded"]);
    }),
  );

  it.effect(
    "routes POST /api/workspaces/<id>/transfer-ownership through workspace membership check",
    () =>
      Effect.gen(function* () {
        const handler = makeTestHandler(fakeAuth, {
          rooms: immediateRooms,
          workspaces: Workspaces.of({
            ...Workspaces.unavailable,
            memberOf: () => Effect.fail(new WorkspaceNotFound({ message: "Not found." })),
          }),
        });

        const refusedRes = yield* Effect.promise(() =>
          handler(
            transferOwnershipPath("ws_1"),
            jsonRequest("POST", "tok_test", { userId: "user_target" }),
          ),
        );
        yield* expectJson(refusedRes, 404, WorkspaceNotFound);
      }),
  );
});
