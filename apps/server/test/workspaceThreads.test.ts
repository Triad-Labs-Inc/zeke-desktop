import { assert, describe, it } from "@effect/vitest";
import {
  Channel,
  ChannelList,
  channelMemberPath,
  channelMembersPath,
  channelMessagesPath,
  ChannelNotFound,
  conversationsPath,
  FollowedThreadList,
  InvalidWorkspaceRequest,
  joinChannelPath,
  MessageNotFound,
  MessagePage,
  messagesBeforePath,
  MessageSent,
  NotSignedIn,
  OpenedConversation,
  SignInUnavailable,
  threadFollowPath,
  ThreadFollowState,
  workspaceChannelsPath,
  WorkspaceNotFound,
  WorkspacesUnavailable,
  workspaceThreadsPath,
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
 * Following a thread, `PUT …/channels/<channelId>/threads/<messageId>/follow`,
 * and the workspace's list of followed threads, `GET …/threads`, against
 * the real local Postgres with real Better Auth sessions (see
 * `testRoutes.ts`). The team: Ada owns it, Grace is an admin, Linus a
 * member, Mary a guest, and Eve is outside it.
 */

const generalOf = (team: Team) =>
  Effect.gen(function* () {
    const response = yield* team.fetch(workspaceChannelsPath(team.workspaceId), {
      headers: bearer(team.linus.token),
    });
    return (yield* expectJson(response, 200, ChannelList)).channels[0]?.id ?? "";
  });

const createChannel = (team: Team, name: string, visibility: "public" | "private") =>
  Effect.flatMap(
    team.fetch(
      workspaceChannelsPath(team.workspaceId),
      jsonRequest("POST", team.ada.token, { name, visibility }),
    ),
    (response) => expectJson(response, 200, Channel),
  );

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

/** A parent by `author` with one reply by `replier`: answers the parent's id. */
const thread = (
  team: Team,
  author: TestSession,
  replier: TestSession,
  channelId: string,
  text = "parent",
) =>
  Effect.gen(function* () {
    const parent = yield* send(team, author, channelId, text);
    yield* send(team, replier, channelId, "reply", parent.message.id);
    return parent.message.id;
  });

const follow = (
  team: Team,
  session: TestSession,
  channelId: string,
  messageId: string,
  body: unknown,
) =>
  team.fetch(
    threadFollowPath(team.workspaceId, channelId, messageId),
    jsonRequest("PUT", session.token, body),
  );

const listThreads = (
  team: Team,
  session: TestSession,
  path = workspaceThreadsPath(team.workspaceId),
) => team.fetch(path, { headers: bearer(session.token) });

const threadIdsFor = (team: Team, session: TestSession, path?: string) =>
  Effect.gen(function* () {
    const page = yield* expectJson(
      yield* listThreads(team, session, path),
      200,
      FollowedThreadList,
    );
    return page.threads.map((followed) => followed.parentMessageId);
  });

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

describe("following a thread", () => {
  it.live(
    "follows and unfollows, answers what is stored, and tells only the person's own apps",
    () =>
      withTeam((team) =>
        Effect.gen(function* () {
          const generalId = yield* generalOf(team);
          const id = yield* thread(team, team.ada, team.grace, generalId);
          assert.isFalse((yield* summaryOf(team, team.linus, generalId, id))?.following);
          takeTold(team);

          const followed = yield* expectJson(
            yield* follow(team, team.linus, generalId, id.toUpperCase(), { following: true }),
            200,
            ThreadFollowState,
          );
          // The id as every read names it, however the path wrote it.
          assert.deepStrictEqual(followed, {
            _tag: "ThreadFollowState",
            channelId: generalId,
            parentMessageId: id,
            following: true,
            lastSeenSequence: 2,
          });
          assert.deepStrictEqual(takeTold(team), [
            {
              kind: "ThreadFollow",
              userId: team.linus.user.id,
              channelId: generalId,
              parentMessageId: id,
              following: true,
              lastSeenSequence: 2,
            },
          ]);
          const linusNow = yield* summaryOf(team, team.linus, generalId, id);
          assert.deepStrictEqual([linusNow?.following, linusNow?.lastSeenSequence], [true, 2]);

          // The parent's author unfollows: other fields are ignored.
          const unfollowed = yield* expectJson(
            yield* follow(team, team.ada, generalId, id, { following: false, extra: 1 }),
            200,
            ThreadFollowState,
          );
          assert.deepStrictEqual([unfollowed.following, unfollowed.lastSeenSequence], [false, 0]);
          assert.deepStrictEqual(takeTold(team), [
            {
              kind: "ThreadFollow",
              userId: team.ada.user.id,
              channelId: generalId,
              parentMessageId: id,
              following: false,
              lastSeenSequence: 0,
            },
          ]);
          const adaNow = yield* summaryOf(team, team.ada, generalId, id);
          assert.deepStrictEqual([adaNow?.following, adaNow?.lastSeenSequence], [false, 0]);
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
          const news = yield* createChannel(team, "news", "public");
          const elsewhere = yield* send(team, team.ada, news.id, "in news");
          const gone = yield* send(team, team.ada, generalId, "gone");
          const deleted = yield* team.fetch(
            `${channelMessagesPath(team.workspaceId, generalId)}/${gone.message.id}`,
            {
              method: "DELETE",
              headers: { ...bearer(team.ada.token), "content-type": "application/json" },
            },
          );
          assert.strictEqual(deleted.status, 200);
          takeTold(team);
          const first = yield* follow(team, team.linus, generalId, reply.message.id, {
            following: true,
          });
          const notFoundBody = yield* bodyText(first.clone());
          yield* expectJson(first, 404, MessageNotFound);
          for (const messageId of [
            elsewhere.message.id,
            gone.message.id,
            crypto.randomUUID(),
            "not-a-uuid",
          ]) {
            const response = yield* follow(team, team.linus, generalId, messageId, {
              following: true,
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
          const id = yield* thread(team, team.ada, team.grace, generalId);
          yield* expectJson(
            yield* follow(team, team.eve, generalId, id, { nonsense: true }),
            404,
            WorkspaceNotFound,
          );
          const secret = yield* createChannel(team, "secret", "private");
          yield* expectJson(
            yield* follow(team, team.linus, secret.id, id, { nonsense: true }),
            404,
            ChannelNotFound,
          );
          // A guest who is not in the channel cannot see it.
          yield* expectJson(
            yield* follow(team, team.mary, generalId, id, { following: true }),
            404,
            ChannelNotFound,
          );
          for (const body of [{}, { following: "yes" }, { following: 1 }, null]) {
            yield* expectJson(
              yield* follow(team, team.linus, generalId, id, body),
              400,
              InvalidWorkspaceRequest,
            );
          }
          // A missing content type.
          yield* expectJson(
            yield* team.fetch(threadFollowPath(team.workspaceId, generalId, id), {
              method: "PUT",
              headers: bearer(team.linus.token),
              body: JSON.stringify({ following: true }),
            }),
            400,
            InvalidWorkspaceRequest,
          );
          // The body is read before the message: a bad body on a missing one is a 400.
          yield* expectJson(
            yield* follow(team, team.linus, generalId, crypto.randomUUID(), {}),
            400,
            InvalidWorkspaceRequest,
          );
        }),
      ),
    timeout,
  );
});

describe("the workspace's followed threads", () => {
  it.live(
    "lists only what each person follows and may read, newest last reply first",
    () =>
      withTeam((team) =>
        Effect.gen(function* () {
          const generalId = yield* generalOf(team);
          const inGeneral = yield* thread(team, team.ada, team.linus, generalId, "general");
          // A private channel with Ada and Mary, the guest.
          const secret = yield* createChannel(team, "secret", "private");
          const added = yield* team.fetch(
            channelMembersPath(team.workspaceId, secret.id),
            jsonRequest("POST", team.ada.token, { userId: team.mary.user.id }),
          );
          assert.strictEqual(added.status, 200);
          const inSecret = yield* thread(team, team.ada, team.mary, secret.id, "secret");
          // A public channel Grace joins to reply in; Linus only views it, and follows.
          const news = yield* createChannel(team, "news", "public");
          const joined = yield* team.fetch(
            joinChannelPath(team.workspaceId, news.id),
            jsonRequest("POST", team.grace.token, {}),
          );
          assert.strictEqual(joined.status, 200);
          const inNews = yield* thread(team, team.ada, team.grace, news.id, "news");
          yield* expectJson(
            yield* follow(team, team.linus, news.id, inNews, { following: true }),
            200,
            ThreadFollowState,
          );
          // A conversation of Ada and Grace.
          const opened = yield* expectJson(
            yield* team.fetch(
              conversationsPath(team.workspaceId),
              jsonRequest("POST", team.ada.token, { userIds: [team.grace.user.id] }),
            ),
            200,
            OpenedConversation,
          );
          const inPair = yield* thread(team, team.grace, team.ada, opened.conversation.id, "dm");

          const adaPage = yield* expectJson(
            yield* listThreads(team, team.ada),
            200,
            FollowedThreadList,
          );
          assert.deepStrictEqual(
            adaPage.threads.map((followed) => followed.parentMessageId),
            [inPair, inNews, inSecret, inGeneral],
          );
          const [dm, newsItem] = adaPage.threads;
          assert.deepStrictEqual(
            [
              dm?.channelKind,
              dm?.channelName,
              dm?.people.map((person) => person.userId).toSorted(),
            ],
            ["conversation", null, [team.ada.user.id, team.grace.user.id].toSorted()],
          );
          assert.deepStrictEqual(
            [newsItem?.channelKind, newsItem?.channelName, newsItem?.channelVisibility],
            ["channel", "news", "public"],
          );
          assert.deepStrictEqual(
            [
              newsItem?.parentAuthor?.userId,
              newsItem?.parentAuthor?.name,
              newsItem?.parentSlackAuthor,
            ],
            [team.ada.user.id, team.ada.user.name, null],
          );
          assert.strictEqual(newsItem?.latestReply?.author?.userId, team.grace.user.id);
          assert.isTrue(newsItem?.hasNew);
          assert.isTrue(adaPage.hasUnread);

          assert.deepStrictEqual(yield* threadIdsFor(team, team.linus), [inNews, inGeneral]);
          assert.deepStrictEqual(yield* threadIdsFor(team, team.grace), [inPair, inNews]);
          assert.deepStrictEqual(yield* threadIdsFor(team, team.mary), [inSecret]);
          yield* expectJson(yield* listThreads(team, team.eve), 404, WorkspaceNotFound);

          // Out of the private channel, the guest sees nothing of it.
          const removed = yield* team.fetch(
            channelMemberPath(team.workspaceId, secret.id, team.mary.user.id),
            {
              method: "DELETE",
              headers: { ...bearer(team.ada.token), "content-type": "application/json" },
            },
          );
          assert.strictEqual(removed.status, 200);
          assert.deepStrictEqual(yield* threadIdsFor(team, team.mary), []);
        }),
      ),
    timeout,
  );

  it.live(
    "filters to unread threads, pages with the cursor it answers, and leaves out deleted parents",
    () =>
      withTeam((team) =>
        Effect.gen(function* () {
          const generalId = yield* generalOf(team);
          const ids: Array<string> = [];
          for (let index = 0; index < 4; index += 1) {
            // Linus follows each by his reply, the newest: nothing new to him.
            ids.push(yield* thread(team, team.ada, team.linus, generalId, `thread ${index}`));
          }
          const doomed = yield* thread(team, team.ada, team.linus, generalId, "doomed");
          const deleted = yield* team.fetch(
            `${channelMessagesPath(team.workspaceId, generalId)}/${doomed}`,
            {
              method: "DELETE",
              headers: { ...bearer(team.ada.token), "content-type": "application/json" },
            },
          );
          assert.strictEqual(deleted.status, 200);
          // Grace replies in the second one: the only thread with news for Linus.
          yield* send(team, team.grace, generalId, "news", ids[1]);

          const newestFirst = [ids[1], ids[3], ids[2], ids[0]];
          assert.deepStrictEqual(yield* threadIdsFor(team, team.linus), newestFirst);
          assert.deepStrictEqual(
            yield* threadIdsFor(
              team,
              team.linus,
              workspaceThreadsPath(team.workspaceId, { unreadsOnly: true }),
            ),
            [ids[1]],
          );

          const walked: Array<string> = [];
          let path = workspaceThreadsPath(team.workspaceId, { limit: 3 });
          for (let round = 0; round < 5; round += 1) {
            const page = yield* expectJson(
              yield* listThreads(team, team.linus, path),
              200,
              FollowedThreadList,
            );
            walked.push(...page.threads.map((followed) => followed.parentMessageId));
            assert.isTrue(page.hasUnread);
            if (page.nextBefore === null) {
              assert.isFalse(page.hasMore);
              break;
            }
            assert.isTrue(page.hasMore);
            path = workspaceThreadsPath(team.workspaceId, { limit: 3, before: page.nextBefore });
          }
          assert.deepStrictEqual(walked, newestFirst);
        }),
      ),
    timeout,
  );

  it.live(
    "refuses any query but its own, before reading anything",
    () =>
      withTeam((team) =>
        Effect.gen(function* () {
          const base = workspaceThreadsPath(team.workspaceId);
          const cursor = `beforeLastReplyAt=2026-01-01T00:00:00.123456Z&beforeParentId=${crypto.randomUUID()}`;
          for (const query of [
            "other=1",
            "unreadsOnly=true",
            "unreadsOnly=0",
            "unreadsOnly=1&unreadsOnly=1",
            "limit=0",
            "limit=101",
            "limit=abc",
            "limit=01",
            "limit=1.5",
            "beforeLastReplyAt=2026-01-01T00:00:00Z",
            `beforeParentId=${crypto.randomUUID()}`,
            `beforeLastReplyAt=yesterday&beforeParentId=${crypto.randomUUID()}`,
            `beforeLastReplyAt=2026-13-40T00:00:00Z&beforeParentId=${crypto.randomUUID()}`,
            `beforeLastReplyAt=2026-02-30T00:00:00Z&beforeParentId=${crypto.randomUUID()}`,
            `beforeLastReplyAt=2026-01-01T24:00:00Z&beforeParentId=${crypto.randomUUID()}`,
            "beforeLastReplyAt=2026-01-01T00:00:00Z&beforeParentId=not-a-uuid",
            `${cursor}&limit=5&extra=1`,
          ]) {
            yield* expectJson(
              yield* listThreads(team, team.linus, `${base}?${query}`),
              400,
              InvalidWorkspaceRequest,
            );
          }
          // Membership is checked before the query.
          yield* expectJson(
            yield* listThreads(team, team.eve, `${base}?other=1`),
            404,
            WorkspaceNotFound,
          );
          // A whole query reads fine.
          const page = yield* expectJson(
            yield* listThreads(team, team.linus, `${base}?unreadsOnly=1&limit=100&${cursor}`),
            200,
            FollowedThreadList,
          );
          assert.deepStrictEqual([page.threads, page.hasMore, page.nextBefore], [[], false, null]);
        }),
      ),
    timeout,
  );
});

describe("the thread routes without a database or credentials", () => {
  it.effect("answer 503: SignInUnavailable first, then WorkspacesUnavailable", () =>
    Effect.gen(function* () {
      const followPath = threadFollowPath(
        crypto.randomUUID(),
        crypto.randomUUID(),
        crypto.randomUUID(),
      );
      const followInit = {
        method: "PUT",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ following: true }),
      };
      const listPath = workspaceThreadsPath(crypto.randomUUID());
      for (const [path, init] of [
        [followPath, followInit],
        [listPath, {}],
      ] as const) {
        yield* expectJson(
          yield* makeTestFetch(Auth.unavailable)(path, init),
          503,
          SignInUnavailable,
        );
        yield* expectJson(
          yield* makeTestFetch(fakeSignedInAuth)(path, init),
          503,
          WorkspacesUnavailable,
        );
      }
    }),
  );

  it.effect(
    "answer 401 without credentials, and 404 for another method",
    () =>
      Effect.gen(function* () {
        const fetch = makeTestFetch(fakeNotSignedInAuth);
        const followPath = threadFollowPath(
          crypto.randomUUID(),
          crypto.randomUUID(),
          crypto.randomUUID(),
        );
        yield* expectJson(
          yield* fetch(followPath, {
            method: "PUT",
            headers: { "content-type": "application/json" },
            body: "{}",
          }),
          401,
          NotSignedIn,
        );
        const listPath = workspaceThreadsPath(crypto.randomUUID());
        yield* expectJson(yield* fetch(listPath), 401, NotSignedIn);
        for (const [path, method] of [
          [followPath, "GET"],
          [followPath, "POST"],
          [followPath, "DELETE"],
          [listPath, "POST"],
          [listPath, "PUT"],
        ] as const) {
          const response = yield* makeTestFetch(fakeSignedInAuth)(path, {
            method,
            headers: { "content-type": "application/json" },
            ...(method === "GET" ? {} : { body: "{}" }),
          });
          assert.strictEqual(response.status, 404, `${method} ${path}`);
        }
      }),
    timeout,
  );
});
