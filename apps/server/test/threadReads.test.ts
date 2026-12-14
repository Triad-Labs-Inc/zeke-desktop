import { assert, describe, it } from "@effect/vitest";
import {
  Channel,
  ChannelList,
  channelMessagesPath,
  ChannelNotFound,
  InvalidWorkspaceRequest,
  MessageNotFound,
  MessagePage,
  messagesBeforePath,
  MessageSent,
  NotSignedIn,
  SignInUnavailable,
  threadReadPath,
  ThreadReadPosition,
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
 * Marking a thread seen, `POST …/messages/<messageId>/thread-read`, and the
 * seen state every read carries, against the real local Postgres with real
 * Better Auth sessions (see `testRoutes.ts`). The team: Ada owns it, Grace
 * is an admin, Linus a member, Mary a guest, and Eve is outside it.
 */

const generalOf = (team: Team) =>
  Effect.gen(function* () {
    const response = yield* team.fetch(workspaceChannelsPath(team.workspaceId), {
      headers: bearer(team.linus.token),
    });
    return (yield* expectJson(response, 200, ChannelList)).channels[0]?.id ?? "";
  });

const send = (
  team: Team,
  session: TestSession,
  channelId: string,
  text: string,
  parentMessageId?: string,
) =>
  Effect.flatMap(
    team.fetch(
      channelMessagesPath(team.workspaceId, channelId),
      jsonRequest("POST", session.token, {
        clientMessageId: crypto.randomUUID(),
        text,
        ...(parentMessageId === undefined ? {} : { parentMessageId }),
      }),
    ),
    (response) => expectJson(response, 200, MessageSent),
  );

const markSeen = (
  team: Team,
  session: TestSession,
  channelId: string,
  messageId: string,
  body: unknown,
) =>
  team.fetch(
    threadReadPath(team.workspaceId, channelId, messageId),
    jsonRequest("POST", session.token, body),
  );

/** The parent's summary as `session` reads it on the newest page. */
const summaryOf = (team: Team, session: TestSession, channelId: string, parentId: string) =>
  Effect.gen(function* () {
    const response = yield* team.fetch(messagesBeforePath(team.workspaceId, channelId), {
      headers: bearer(session.token),
    });
    const page = yield* expectJson(response, 200, MessagePage);
    return page.messages.find((message) => message.id === parentId)?.thread ?? null;
  });

/** What the routes told the rooms since the last call, emptied. */
const takeTold = (team: Team): Array<RoomCommand> =>
  team.recordedRooms.told.splice(0).map((entry) => entry.command);

describe("marking a thread seen", () => {
  it.live(
    "moves the person's position forward, never past the last reply, and tells only their own apps",
    () =>
      withTeam((team) =>
        Effect.gen(function* () {
          const generalId = yield* generalOf(team);
          const parent = yield* send(team, team.ada, generalId, "parent");
          const id = parent.message.id;
          yield* send(team, team.linus, generalId, "one", id);
          yield* send(team, team.linus, generalId, "two", id);
          const before = yield* summaryOf(team, team.ada, generalId, id);
          assert.deepStrictEqual(
            [before?.following, before?.lastSeenSequence, before?.lastReplySequence],
            [true, 0, 3],
          );
          assert.deepStrictEqual(before?.recentRepliers, [
            { userId: team.linus.user.id, name: team.linus.user.name },
          ]);
          takeTold(team);

          const answer = yield* expectJson(
            yield* markSeen(team, team.ada, generalId, id.toUpperCase(), { sequence: 2 }),
            200,
            ThreadReadPosition,
          );
          // The id as every read names it, however the path wrote it.
          assert.deepStrictEqual(answer, {
            _tag: "ThreadReadPosition",
            channelId: generalId,
            parentMessageId: id,
            lastSeenSequence: 2,
          });
          assert.deepStrictEqual(takeTold(team), [
            {
              kind: "ThreadRead",
              userId: team.ada.user.id,
              channelId: generalId,
              parentMessageId: id,
              lastSeenSequence: 2,
            },
          ]);
          const older = yield* expectJson(
            yield* markSeen(team, team.ada, generalId, id, { sequence: 1 }),
            200,
            ThreadReadPosition,
          );
          assert.strictEqual(older.lastSeenSequence, 2);
          const ahead = yield* expectJson(
            yield* markSeen(team, team.ada, generalId, id, { sequence: 99, extra: "ignored" }),
            200,
            ThreadReadPosition,
          );
          assert.strictEqual(ahead.lastSeenSequence, 3);
          // Each reader reads their own state.
          const adaNow = yield* summaryOf(team, team.ada, generalId, id);
          assert.deepStrictEqual([adaNow?.following, adaNow?.lastSeenSequence], [true, 3]);
          const graceNow = yield* summaryOf(team, team.grace, generalId, id);
          assert.deepStrictEqual([graceNow?.following, graceNow?.lastSeenSequence], [false, 0]);
        }),
      ),
    timeout,
  );

  it.live(
    "writes and tells nothing for someone who does not follow the thread, a viewer of a public channel too",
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
          const parent = yield* send(team, team.ada, news.id, "parent");
          yield* send(team, team.ada, news.id, "reply", parent.message.id);
          takeTold(team);
          const answer = yield* expectJson(
            yield* markSeen(team, team.linus, news.id, parent.message.id, { sequence: 2 }),
            200,
            ThreadReadPosition,
          );
          assert.strictEqual(answer.lastSeenSequence, 0);
          assert.deepStrictEqual(takeTold(team), []);
          const linusNow = yield* summaryOf(team, team.linus, news.id, parent.message.id);
          assert.deepStrictEqual([linusNow?.following, linusNow?.lastSeenSequence], [false, 0]);
        }),
      ),
    timeout,
  );

  it.live(
    "answers the one MessageNotFound for anything but a thread parent of this channel",
    () =>
      withTeam((team) =>
        Effect.gen(function* () {
          const generalId = yield* generalOf(team);
          const parent = yield* send(team, team.ada, generalId, "parent");
          const reply = yield* send(team, team.ada, generalId, "reply", parent.message.id);
          const news = yield* expectJson(
            yield* team.fetch(
              workspaceChannelsPath(team.workspaceId),
              jsonRequest("POST", team.ada.token, { name: "news", visibility: "public" }),
            ),
            200,
            Channel,
          );
          const elsewhere = yield* send(team, team.ada, news.id, "in news");
          takeTold(team);
          const first = yield* markSeen(team, team.linus, generalId, reply.message.id, {
            sequence: 1,
          });
          const notFoundBody = yield* bodyText(first.clone());
          yield* expectJson(first, 404, MessageNotFound);
          for (const messageId of [elsewhere.message.id, crypto.randomUUID(), "not-a-uuid"]) {
            const response = yield* markSeen(team, team.linus, generalId, messageId, {
              sequence: 1,
            });
            assert.strictEqual(response.status, 404, messageId);
            assert.strictEqual(yield* bodyText(response), notFoundBody, messageId);
          }
          assert.deepStrictEqual(takeTold(team), []);
        }),
      ),
    timeout,
  );

  it.live(
    "checks in the channel routes' order: membership and the channel before the body",
    () =>
      withTeam((team) =>
        Effect.gen(function* () {
          const generalId = yield* generalOf(team);
          const parent = yield* send(team, team.ada, generalId, "parent");
          const id = parent.message.id;
          yield* expectJson(
            yield* markSeen(team, team.eve, generalId, id, { nonsense: true }),
            404,
            WorkspaceNotFound,
          );
          const secret = yield* expectJson(
            yield* team.fetch(
              workspaceChannelsPath(team.workspaceId),
              jsonRequest("POST", team.ada.token, { name: "secret", visibility: "private" }),
            ),
            200,
            Channel,
          );
          yield* expectJson(
            yield* markSeen(team, team.linus, secret.id, id, { nonsense: true }),
            404,
            ChannelNotFound,
          );
          yield* expectJson(
            yield* markSeen(team, team.mary, generalId, id, { sequence: 0 }),
            404,
            ChannelNotFound,
          );
          for (const body of [{}, { sequence: -1 }, { sequence: 1.5 }, { sequence: "1" }, null]) {
            yield* expectJson(
              yield* markSeen(team, team.linus, generalId, id, body),
              400,
              InvalidWorkspaceRequest,
            );
          }
          // A missing content type.
          yield* expectJson(
            yield* team.fetch(threadReadPath(team.workspaceId, generalId, id), {
              method: "POST",
              headers: bearer(team.linus.token),
              body: JSON.stringify({ sequence: 0 }),
            }),
            400,
            InvalidWorkspaceRequest,
          );
        }),
      ),
    timeout,
  );
});

describe("the thread-read route without a database or credentials", () => {
  it.effect("answers 503: SignInUnavailable first, then WorkspacesUnavailable", () =>
    Effect.gen(function* () {
      const path = threadReadPath(crypto.randomUUID(), crypto.randomUUID(), crypto.randomUUID());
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
        const path = threadReadPath(crypto.randomUUID(), crypto.randomUUID(), crypto.randomUUID());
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
