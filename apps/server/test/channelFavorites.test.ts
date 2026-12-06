import { assert, describe, it } from "@effect/vitest";
import { endGuestAccessForTests } from "@zeke/db/testing";
import {
  Channel,
  channelFavoritePath,
  ChannelFavoriteSaved,
  ChannelList,
  channelMembersPath,
  ChannelNotFound,
  conversationsPath,
  InvalidWorkspaceRequest,
  OpenedConversation,
  WorkspaceActionNotAllowed,
  workspaceChannelsPath,
  WorkspaceNotFound,
} from "@zeke/shared";
import { Effect } from "effect";
import type { TestSession } from "./testBetterAuth.ts";
import {
  bearer,
  bodyText,
  expectJson,
  jsonRequest,
  onDatabase,
  type Team,
  timeout,
  withTeam,
} from "./testRoutes.ts";

/**
 * Favorites against the real local Postgres with real Better Auth sessions
 * (see `testRoutes.ts`): `PUT …/channels/<channelId>/favorite`, and
 * `isFavorite` in the person's `GET channels`. The team: Ada owns it, Grace
 * is an admin, Linus a member, Mary a guest, and Eve is outside it.
 */

const setFavorite = (team: Team, session: TestSession, channelId: string, body: unknown) =>
  team.fetch(
    channelFavoritePath(team.workspaceId, channelId),
    jsonRequest("PUT", session.token, body),
  );

const listOf = (team: Team, session: TestSession, workspaceId = team.workspaceId) =>
  Effect.flatMap(
    team.fetch(workspaceChannelsPath(workspaceId), { headers: bearer(session.token) }),
    (response) => expectJson(response, 200, ChannelList),
  );

const favoriteIdsOf = (team: Team, session: TestSession) =>
  Effect.map(listOf(team, session), (list) => [
    ...list.channels.filter((channel) => channel.isFavorite === true).map((channel) => channel.id),
    ...list.conversations
      .filter((conversation) => conversation.isFavorite === true)
      .map((conversation) => conversation.id),
  ]);

const generalOf = (team: Team) =>
  Effect.map(listOf(team, team.linus), (list) => list.channels[0]?.id ?? "");

/** What the routes told the rooms since the last call, emptied. */
const takeTold = (team: Team) => team.recordedRooms.told.splice(0);

describe("a channel's favorite", () => {
  it.live(
    "is saved for the person only, listed with the channels, and tells only their own apps",
    () =>
      withTeam((team) =>
        Effect.gen(function* () {
          const generalId = yield* generalOf(team);
          assert.deepStrictEqual(yield* favoriteIdsOf(team, team.linus), []);
          takeTold(team);
          const answer = yield* expectJson(
            yield* setFavorite(team, team.linus, generalId, { favorite: true }),
            200,
            ChannelFavoriteSaved,
          );
          assert.deepStrictEqual(answer, {
            _tag: "ChannelFavoriteSaved",
            channelId: generalId,
            favorite: true,
          });
          assert.deepStrictEqual(
            takeTold(team).map((entry) => entry.command),
            [
              {
                kind: "ChannelsChanged",
                userIds: [team.linus.user.id],
                inChannel: null,
                isPublic: false,
              },
            ],
          );
          // Again: nothing changes.
          yield* expectJson(
            yield* setFavorite(team, team.linus, generalId, { favorite: true }),
            200,
            ChannelFavoriteSaved,
          );
          assert.deepStrictEqual(yield* favoriteIdsOf(team, team.linus), [generalId]);
          assert.deepStrictEqual(yield* favoriteIdsOf(team, team.grace), []);

          // A conversation can be starred too.
          const opened = yield* expectJson(
            yield* team.fetch(
              conversationsPath(team.workspaceId),
              jsonRequest("POST", team.linus.token, { userIds: [team.ada.user.id] }),
            ),
            200,
            OpenedConversation,
          );
          yield* expectJson(
            yield* setFavorite(team, team.linus, opened.conversation.id, { favorite: true }),
            200,
            ChannelFavoriteSaved,
          );
          assert.sameMembers(yield* favoriteIdsOf(team, team.linus), [
            generalId,
            opened.conversation.id,
          ]);
          // Ada is in that conversation, but has not starred it.
          assert.deepStrictEqual(yield* favoriteIdsOf(team, team.ada), []);

          const unstarred = yield* expectJson(
            yield* setFavorite(team, team.linus, generalId, { favorite: false }),
            200,
            ChannelFavoriteSaved,
          );
          assert.isFalse(unstarred.favorite);
          assert.deepStrictEqual(yield* favoriteIdsOf(team, team.linus), [opened.conversation.id]);
        }),
      ),
    timeout,
  );

  it.live(
    "refuses someone who only sees a public channel, a bad body, and a missing content type",
    () =>
      withTeam((team) =>
        Effect.gen(function* () {
          const news = yield* expectJson(
            yield* team.fetch(
              workspaceChannelsPath(team.workspaceId),
              jsonRequest("POST", team.ada.token, { name: "news", visibility: "public" }),
            ),
            200,
            Channel,
          );
          takeTold(team);
          const refused = yield* expectJson(
            yield* setFavorite(team, team.linus, news.id, { favorite: true }),
            403,
            WorkspaceActionNotAllowed,
          );
          assert.strictEqual(
            refused.message,
            "Join this channel before you add it to your favorites.",
          );
          const generalId = yield* generalOf(team);
          for (const body of [{}, { favorite: "yes" }, { favorite: 1 }, null]) {
            yield* expectJson(
              yield* setFavorite(team, team.linus, generalId, body),
              400,
              InvalidWorkspaceRequest,
            );
          }
          yield* expectJson(
            yield* team.fetch(channelFavoritePath(team.workspaceId, generalId), {
              method: "PUT",
              headers: bearer(team.linus.token),
              body: JSON.stringify({ favorite: true }),
            }),
            400,
            InvalidWorkspaceRequest,
          );
          assert.deepStrictEqual(takeTold(team), []);
        }),
      ),
    timeout,
  );

  it.live(
    "answers 404 for someone outside the workspace, a channel they cannot see, another workspace's channel, and a guest whose end date passed",
    () =>
      withTeam((team) =>
        Effect.gen(function* () {
          const generalId = yield* generalOf(team);
          // Outside the workspace: before the body is read.
          yield* expectJson(
            yield* setFavorite(team, team.eve, generalId, { nonsense: true }),
            404,
            WorkspaceNotFound,
          );
          const first = yield* setFavorite(team, team.linus, crypto.randomUUID(), {
            favorite: true,
          });
          const notFoundBody = yield* bodyText(first.clone());
          yield* expectJson(first, 404, ChannelNotFound);
          for (const channelId of [crypto.randomUUID(), "not-a-uuid"]) {
            const response = yield* setFavorite(team, team.linus, channelId, { nonsense: true });
            assert.strictEqual(response.status, 404, channelId);
            assert.strictEqual(yield* bodyText(response), notFoundBody, channelId);
          }
          // A guest is refused a channel she is not in the same way.
          yield* expectJson(
            yield* setFavorite(team, team.mary, generalId, { favorite: true }),
            404,
            ChannelNotFound,
          );

          // Eve's own workspace cannot reach the team's channel either.
          yield* team.fetch(
            "/api/workspaces",
            jsonRequest("POST", team.eve.token, { name: "Elsewhere" }),
          );
          const crossed = yield* team.fetch(
            channelFavoritePath(team.workspaceId, generalId),
            jsonRequest("PUT", team.eve.token, { favorite: true }),
          );
          assert.strictEqual(crossed.status, 404);

          // Mary in a private channel, until her end date passes.
          const secret = yield* expectJson(
            yield* team.fetch(
              workspaceChannelsPath(team.workspaceId),
              jsonRequest("POST", team.ada.token, { name: "secret", visibility: "private" }),
            ),
            200,
            Channel,
          );
          yield* team.fetch(
            channelMembersPath(team.workspaceId, secret.id),
            jsonRequest("POST", team.ada.token, { userId: team.mary.user.id }),
          );
          yield* expectJson(
            yield* setFavorite(team, team.mary, secret.id, { favorite: true }),
            200,
            ChannelFavoriteSaved,
          );
          yield* onDatabase(
            team.database,
            endGuestAccessForTests({ workspaceId: team.workspaceId, userId: team.mary.user.id }),
          );
          yield* expectJson(
            yield* setFavorite(team, team.mary, secret.id, { favorite: false }),
            404,
            WorkspaceNotFound,
          );
          // Another method on the path is no route at all.
          const get = yield* team.fetch(channelFavoritePath(team.workspaceId, generalId), {
            headers: bearer(team.linus.token),
          });
          assert.strictEqual(get.status, 404);
        }),
      ),
    timeout,
  );
});
