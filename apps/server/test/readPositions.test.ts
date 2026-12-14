import { assert, describe, it } from "@effect/vitest";
import {
  Channel,
  ChannelList,
  channelMessagesPath,
  ChannelNotFound,
  channelReadPath,
  ChannelReadPosition,
  ChannelSequences,
  channelSequencesPath,
  channelUnreadPath,
  ChannelUnreadPosition,
  InvalidWorkspaceRequest,
  MessageNotFound,
  MessageSent,
  NotSignedIn,
  SignInUnavailable,
  WorkspaceActionNotAllowed,
  workspaceChannelsPath,
  WorkspaceNotFound,
  WorkspacesUnavailable,
} from "@zeke/shared";
import { Effect } from "effect";
import { Auth } from "../src/Auth.ts";
import type { RoomCommand } from "../src/live/roomProtocol.ts";
import { fakeNotSignedInAuth, fakeSignedInAuth, makeTestFetch } from "./testBetterAuth.ts";
import type { TestSession } from "./testBetterAuth.ts";
import {
  bearer,
  bodyText,
  expectJson,
  jsonRequest,
  type Team,
  timeout,
  withTeam,
} from "./testRoutes.ts";

/**
 * Marking a channel read, `POST …/channels/<channelId>/read`, against the
 * real local Postgres with real Better Auth sessions (see `testRoutes.ts`).
 * The team: Ada owns it, Grace is an admin, Linus a member, Mary a guest,
 * and Eve is outside it.
 */

const generalOf = (team: Team) =>
  Effect.gen(function* () {
    const response = yield* team.fetch(workspaceChannelsPath(team.workspaceId), {
      headers: bearer(team.linus.token),
    });
    const list = yield* expectJson(response, 200, ChannelList);
    return list.channels[0]?.id ?? "";
  });

const send = (team: Team, session: TestSession, channelId: string, text: string) =>
  Effect.flatMap(
    team.fetch(
      channelMessagesPath(team.workspaceId, channelId),
      jsonRequest("POST", session.token, { clientMessageId: crypto.randomUUID(), text }),
    ),
    (response) => expectJson(response, 200, MessageSent),
  );

const markRead = (team: Team, session: TestSession, channelId: string, body: unknown) =>
  team.fetch(
    channelReadPath(team.workspaceId, channelId),
    jsonRequest("POST", session.token, body),
  );

/** `session`'s read state of `channelId`, from the channel sequences route. */
const readStateOf = (team: Team, session: TestSession, channelId: string) =>
  Effect.gen(function* () {
    const response = yield* team.fetch(channelSequencesPath(team.workspaceId), {
      headers: bearer(session.token),
    });
    const answer = yield* expectJson(response, 200, ChannelSequences);
    const entry = answer.channels.find((channel) => channel.channelId === channelId);
    return entry === undefined
      ? undefined
      : { lastReadSequence: entry.lastReadSequence, unreadCount: entry.unreadCount };
  });

/** What the routes told the rooms since the last call, emptied. */
const takeTold = (team: Team): Array<RoomCommand> =>
  team.recordedRooms.told.splice(0).map((entry) => entry.command);

describe("marking a channel read", () => {
  it.live(
    "moves the person's position forward, never past the end, and tells only their own apps",
    () =>
      withTeam((team) =>
        Effect.gen(function* () {
          const generalId = yield* generalOf(team);
          for (const text of ["one", "two", "three"]) {
            yield* send(team, team.ada, generalId, text);
          }
          assert.deepStrictEqual(yield* readStateOf(team, team.linus, generalId), {
            lastReadSequence: 0,
            unreadCount: 3,
          });
          takeTold(team);

          const answer = yield* expectJson(
            yield* markRead(team, team.linus, generalId, { sequence: 2 }),
            200,
            ChannelReadPosition,
          );
          assert.deepStrictEqual(answer, {
            _tag: "ChannelReadPosition",
            channelId: generalId,
            lastReadSequence: 2,
          });
          assert.deepStrictEqual(takeTold(team), [
            {
              kind: "ChannelRead",
              userId: team.linus.user.id,
              channelId: generalId,
              lastReadSequence: 2,
            },
          ]);
          assert.deepStrictEqual(yield* readStateOf(team, team.linus, generalId), {
            lastReadSequence: 2,
            unreadCount: 1,
          });
          // Backwards changes nothing, and past the end stops at the end.
          const older = yield* expectJson(
            yield* markRead(team, team.linus, generalId, { sequence: 1 }),
            200,
            ChannelReadPosition,
          );
          assert.strictEqual(older.lastReadSequence, 2);
          const ahead = yield* expectJson(
            yield* markRead(team, team.linus, generalId, { sequence: 99, extra: "ignored" }),
            200,
            ChannelReadPosition,
          );
          assert.strictEqual(ahead.lastReadSequence, 3);
          // Nobody else's position moved.
          assert.deepStrictEqual(yield* readStateOf(team, team.grace, generalId), {
            lastReadSequence: 0,
            unreadCount: 3,
          });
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
          yield* send(team, team.ada, news.id, "news");
          takeTold(team);
          const refused = yield* expectJson(
            yield* markRead(team, team.linus, news.id, { sequence: 1 }),
            403,
            WorkspaceActionNotAllowed,
          );
          assert.strictEqual(refused.message, "Join this channel before you mark it read.");

          const generalId = yield* generalOf(team);
          for (const body of [{}, { sequence: -1 }, { sequence: 1.5 }, { sequence: "1" }, null]) {
            yield* expectJson(
              yield* markRead(team, team.linus, generalId, body),
              400,
              InvalidWorkspaceRequest,
            );
          }
          yield* expectJson(
            yield* team.fetch(channelReadPath(team.workspaceId, generalId), {
              method: "POST",
              headers: bearer(team.linus.token),
              body: JSON.stringify({ sequence: 0 }),
            }),
            400,
            InvalidWorkspaceRequest,
          );
          // None of these told any room anything.
          assert.deepStrictEqual(takeTold(team), []);
        }),
      ),
    timeout,
  );

  it.live(
    "answers 404 in the channel routes' order, before the body",
    () =>
      withTeam((team) =>
        Effect.gen(function* () {
          const generalId = yield* generalOf(team);
          const outsider = yield* markRead(team, team.eve, generalId, { nonsense: true });
          yield* expectJson(outsider, 404, WorkspaceNotFound);
          const secret = yield* expectJson(
            yield* team.fetch(
              workspaceChannelsPath(team.workspaceId),
              jsonRequest("POST", team.ada.token, { name: "secret", visibility: "private" }),
            ),
            200,
            Channel,
          );
          const first = yield* markRead(team, team.linus, secret.id, { sequence: 0 });
          const notFoundBody = yield* bodyText(first.clone());
          yield* expectJson(first, 404, ChannelNotFound);
          for (const channelId of [secret.id, crypto.randomUUID(), "not-a-uuid"]) {
            const response = yield* markRead(team, team.linus, channelId, { nonsense: true });
            assert.strictEqual(response.status, 404, channelId);
            assert.strictEqual(yield* bodyText(response), notFoundBody, channelId);
          }
          // A guest is refused a channel she is not in the same way.
          yield* expectJson(
            yield* markRead(team, team.mary, generalId, { sequence: 0 }),
            404,
            ChannelNotFound,
          );
        }),
      ),
    timeout,
  );
});

const markUnread = (team: Team, session: TestSession, channelId: string, body: unknown) =>
  team.fetch(
    channelUnreadPath(team.workspaceId, channelId),
    jsonRequest("POST", session.token, body),
  );

describe("marking a channel unread", () => {
  it.live(
    "moves the person's position back to just before the message, answers the counts, and tells only their own apps",
    () =>
      withTeam((team) =>
        Effect.gen(function* () {
          const generalId = yield* generalOf(team);
          const sent = [];
          for (const text of ["one", "two", "three"]) {
            sent.push(yield* send(team, team.ada, generalId, text));
          }
          yield* markRead(team, team.linus, generalId, { sequence: 3 });
          takeTold(team);

          const markId = crypto.randomUUID();
          const answer = yield* expectJson(
            yield* markUnread(team, team.linus, generalId, {
              messageId: sent[1]?.message.id,
              markId,
              extra: "ignored",
            }),
            200,
            ChannelUnreadPosition,
          );
          assert.deepStrictEqual(answer, {
            _tag: "ChannelUnreadPosition",
            channelId: generalId,
            markId,
            lastReadSequence: 1,
            latestSequence: 3,
            unreadCount: 2,
            mentionCount: 0,
          });
          assert.deepStrictEqual(takeTold(team), [
            {
              kind: "ChannelUnread",
              userId: team.linus.user.id,
              channelId: generalId,
              markId,
              lastReadSequence: 1,
              latestSequence: 3,
              unreadCount: 2,
              mentionCount: 0,
            },
          ]);
          assert.deepStrictEqual(yield* readStateOf(team, team.linus, generalId), {
            lastReadSequence: 1,
            unreadCount: 2,
          });
          // Nobody else's position moved.
          assert.deepStrictEqual(yield* readStateOf(team, team.grace, generalId), {
            lastReadSequence: 0,
            unreadCount: 3,
          });
          // Marking read afterwards moves it forward again.
          const read = yield* expectJson(
            yield* markRead(team, team.linus, generalId, { sequence: 3 }),
            200,
            ChannelReadPosition,
          );
          assert.strictEqual(read.lastReadSequence, 3);
        }),
      ),
    timeout,
  );

  it.live(
    "refuses a message of another channel or none, someone not in the channel, and a bad body",
    () =>
      withTeam((team) =>
        Effect.gen(function* () {
          const generalId = yield* generalOf(team);
          const inGeneral = yield* send(team, team.ada, generalId, "general");
          const news = yield* expectJson(
            yield* team.fetch(
              workspaceChannelsPath(team.workspaceId),
              jsonRequest("POST", team.ada.token, { name: "news", visibility: "public" }),
            ),
            200,
            Channel,
          );
          const inNews = yield* send(team, team.ada, news.id, "news");
          takeTold(team);
          const markId = crypto.randomUUID();

          // Another channel's message, or one that does not exist: the one 404.
          for (const messageId of [inNews.message.id, crypto.randomUUID()]) {
            yield* expectJson(
              yield* markUnread(team, team.linus, generalId, { messageId, markId }),
              404,
              MessageNotFound,
            );
          }
          // Someone who only sees a public channel has no position.
          const refused = yield* expectJson(
            yield* markUnread(team, team.linus, news.id, { messageId: inNews.message.id, markId }),
            403,
            WorkspaceActionNotAllowed,
          );
          assert.strictEqual(refused.message, "Join this channel before you mark it unread.");
          for (const body of [
            {},
            { messageId: "not-a-uuid", markId },
            { messageId: inGeneral.message.id },
            { messageId: inGeneral.message.id, markId: "not-a-uuid" },
            { sequence: 1 },
            null,
          ]) {
            yield* expectJson(
              yield* markUnread(team, team.linus, generalId, body),
              400,
              InvalidWorkspaceRequest,
            );
          }
          // A channel the person may not see, and someone outside the workspace.
          yield* expectJson(
            yield* markUnread(team, team.mary, generalId, {
              messageId: inGeneral.message.id,
              markId,
            }),
            404,
            ChannelNotFound,
          );
          yield* expectJson(
            yield* markUnread(team, team.eve, generalId, {
              messageId: inGeneral.message.id,
              markId,
            }),
            404,
            WorkspaceNotFound,
          );
          // None of these told any room anything.
          assert.deepStrictEqual(takeTold(team), []);
        }),
      ),
    timeout,
  );
});

describe("the read route without a database or credentials", () => {
  it.effect("answers 503: SignInUnavailable first, then WorkspacesUnavailable", () =>
    Effect.gen(function* () {
      const path = channelReadPath(crypto.randomUUID(), crypto.randomUUID());
      const init = {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ sequence: 1 }),
      };
      yield* expectJson(yield* makeTestFetch(Auth.unavailable)(path, init), 503, SignInUnavailable);
      yield* expectJson(
        yield* makeTestFetch(fakeSignedInAuth)(path, init),
        503,
        WorkspacesUnavailable,
      );
    }),
  );

  it.effect(
    "answers 401 without credentials, and 404 for another method",
    () =>
      Effect.gen(function* () {
        const fetch = makeTestFetch(fakeNotSignedInAuth);
        const path = channelReadPath(crypto.randomUUID(), crypto.randomUUID());
        yield* expectJson(
          yield* fetch(path, {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: "{}",
          }),
          401,
          NotSignedIn,
        );
        for (const method of ["GET", "PUT", "DELETE"]) {
          const response = yield* makeTestFetch(fakeSignedInAuth)(path, {
            method,
            headers: { "content-type": "application/json" },
            ...(method === "GET" ? {} : { body: "{}" }),
          });
          assert.strictEqual(response.status, 404, method);
        }
      }),
    timeout,
  );
});
