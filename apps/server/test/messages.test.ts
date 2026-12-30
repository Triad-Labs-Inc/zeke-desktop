import { assert, describe, it } from "@effect/vitest";
import { testDatabase, testDatabaseUrl } from "@zeke/db/testing";
import {
  Channel,
  ChannelList,
  channelMessagesPath,
  ChannelNotFound,
  ChannelSequences,
  channelMembersPath,
  channelSequencesPath,
  InvalidWorkspaceRequest,
  joinChannelPath,
  MessageDeleted,
  MessageEdited,
  MessageReactionChanged,
  messageReactionPath,
  MessageNotFound,
  MessagePage,
  messagesAfterPath,
  messagesBeforePath,
  messagesChangedAfterPath,
  messagePath,
  MessageSent,
  NotSignedIn,
  ReplyNotAllowed,
  SentMessageFound,
  sentMessagePath,
  SignInUnavailable,
  threadRepliesPath,
  Workspace,
  WorkspaceActionNotAllowed,
  workspaceChannelsPath,
  WorkspaceNotFound,
  workspacesPath,
  WorkspacesUnavailable,
} from "@zeke/shared";
import { Context, Effect, Logger, Schema } from "effect";
import * as HttpEffect from "effect/http/HttpEffect";
import { afterEach, vi } from "vitest";
import { AndroidAssetLinks } from "../src/androidAssetLinks.ts";
import { AppleAppSiteAssociation } from "../src/appleAppSiteAssociation.ts";
import { Auth } from "../src/Auth.ts";
import { Channels } from "../src/Channels.ts";
import { Conversations } from "../src/Conversations.ts";
import { DatabaseHealth } from "../src/DatabaseHealth.ts";
import { DocRooms } from "../src/DocRooms.ts";
import { DocMedia } from "../src/DocMedia.ts";
import { Docs } from "../src/Docs.ts";
import { Spaces } from "../src/Spaces.ts";
import { Downloads } from "../src/Downloads.ts";
import { handleRequest } from "../src/handleRequest.ts";
import { Invites } from "../src/Invites.ts";
import { Members } from "../src/Members.ts";
import { CustomEmoji } from "../src/CustomEmoji.ts";
import { FileStore } from "../src/FileStore.ts";
import { MessageFiles } from "../src/MessageFiles.ts";
import { Messages } from "../src/Messages.ts";
import { Inbox } from "../src/Inbox.ts";
import { Search } from "../src/Search.ts";
import { NotificationSettings } from "../src/NotificationSettings.ts";
import { Push } from "../src/Push.ts";
import { Pins } from "../src/Pins.ts";
import { MessageDrafts } from "../src/MessageDrafts.ts";
import { SavedItems } from "../src/SavedItems.ts";
import { PushDevices } from "../src/PushDevices.ts";
import { Rooms } from "../src/Rooms.ts";
import { RoutingNotes } from "../src/RoutingNotes.ts";
import { Slack } from "../src/Slack.ts";
import { LinkPreviews } from "../src/LinkPreviews.ts";
import { Workspaces } from "../src/Workspaces.ts";
import {
  fakeNotSignedInAuth,
  fakeSignedInAuth,
  makeTestDatabase,
  makeTestFetch,
  type TestSession,
} from "./testBetterAuth.ts";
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
import { makeRecordingRooms } from "./testRooms.ts";

/**
 * The message routes against the real local Postgres, with real Better
 * Auth sessions (see `testRoutes.ts`). The team: Ada owns it, Grace is an
 * admin, Linus a member, Mary a guest, and Eve is outside it.
 */

afterEach(() => {
  vi.restoreAllMocks();
});

/** The id of the team's "general" channel, which Linus is in. */
const generalOf = (team: Team) =>
  Effect.gen(function* () {
    const response = yield* team.fetch(workspaceChannelsPath(team.workspaceId), {
      headers: bearer(team.linus.token),
    });
    const list = yield* expectJson(response, 200, ChannelList);
    return list.channels[0]?.id ?? "";
  });

/** `POST /api/workspaces/<team>/channels` as `session`, answering the new channel. */
const createChannel = (
  team: Team,
  session: TestSession,
  name: string,
  visibility: "public" | "private",
) =>
  Effect.gen(function* () {
    const response = yield* team.fetch(
      workspaceChannelsPath(team.workspaceId),
      jsonRequest("POST", session.token, { name, visibility }),
    );
    return yield* expectJson(response, 200, Channel);
  });

/** Sends `text` as `session`, with a new client id unless one is given. */
const send = (
  team: Team,
  session: TestSession,
  channelId: string,
  text: string,
  clientMessageId: string = crypto.randomUUID(),
) =>
  team.fetch(
    channelMessagesPath(team.workspaceId, channelId),
    jsonRequest("POST", session.token, { clientMessageId, text }),
  );

/** A `GET` of `path` as `session`. */
const read = (team: Team, session: TestSession, path: string) =>
  team.fetch(path, { headers: bearer(session.token) });

const sequencesOf = (page: MessagePage) => page.messages.map((message) => message.sequence);

/** A send body written by hand, to control exactly how it is encoded. */
const rawSendBody = (textJson: string, padding = "") =>
  `{"clientMessageId":"${crypto.randomUUID()}","text":"${textJson}"}${padding}`;

describe("the message routes", () => {
  it.live(
    "send, answer a retry with the same message, and read the newest page",
    () =>
      withTeam((team) =>
        Effect.gen(function* () {
          const generalId = yield* generalOf(team);
          const clientMessageId = crypto.randomUUID();
          const text = "  **Hello**, team 👋\n";
          const first = yield* expectJson(
            yield* send(team, team.linus, generalId, text, clientMessageId),
            200,
            MessageSent,
          );
          assert.strictEqual(first.latestSequence, 1);
          assert.deepStrictEqual(
            { ...first.message, id: "", createdAt: null },
            {
              _tag: "Message",
              id: "",
              channelId: generalId,
              sequence: 1,
              clientMessageId,
              author: { _tag: "Person", userId: team.linus.user.id, name: "Linus", image: null },
              text,
              createdAt: null,
              event: null,
              thread: null,
              reply: null,
              mentions: null,
              mentionsReader: false,
              mentionChange: null,
              editedAt: null,
              change: null,
              deletedAt: null,
              reactions: [],
              files: [],
            },
          );

          yield* expectJson(yield* send(team, team.ada, generalId, "Welcome"), 200, MessageSent);
          const retry = yield* expectJson(
            yield* send(team, team.linus, generalId, "a different text", clientMessageId),
            200,
            MessageSent,
          );
          assert.deepStrictEqual(retry.message, first.message);
          assert.strictEqual(retry.latestSequence, 2);

          const page = yield* expectJson(
            yield* read(team, team.grace, messagesBeforePath(team.workspaceId, generalId)),
            200,
            MessagePage,
          );
          assert.deepStrictEqual(
            page.messages.map((message) => [message.sequence, message.author?.name, message.text]),
            [
              [1, "Linus", text],
              [2, "Ada", "Welcome"],
            ],
          );
          assert.strictEqual(page.latestSequence, 2);
          assert.isFalse(page.hasMore);
        }),
      ),
    timeout,
  );

  it.live(
    "page back with before and catch up with after until hasMore is false",
    () =>
      withTeam((team) =>
        Effect.gen(function* () {
          const generalId = yield* generalOf(team);
          for (let index = 1; index <= 7; index += 1) {
            yield* expectJson(
              yield* send(team, team.linus, generalId, `message ${index}`),
              200,
              MessageSent,
            );
          }

          const caughtUp: Array<number> = [];
          let after = 0;
          let hasMore = true;
          let requests = 0;
          while (hasMore) {
            const page = yield* expectJson(
              yield* read(
                team,
                team.linus,
                messagesAfterPath(team.workspaceId, generalId, { after, limit: 3 }),
              ),
              200,
              MessagePage,
            );
            caughtUp.push(...sequencesOf(page));
            assert.strictEqual(page.latestSequence, 7);
            after = page.messages.at(-1)?.sequence ?? after;
            hasMore = page.hasMore;
            requests += 1;
          }
          assert.deepStrictEqual(caughtUp, [1, 2, 3, 4, 5, 6, 7]);
          assert.strictEqual(requests, 3);

          const newest = yield* expectJson(
            yield* read(
              team,
              team.linus,
              messagesBeforePath(team.workspaceId, generalId, { limit: 3 }),
            ),
            200,
            MessagePage,
          );
          assert.deepStrictEqual(sequencesOf(newest), [5, 6, 7]);
          assert.isTrue(newest.hasMore);
          const older = yield* expectJson(
            yield* read(
              team,
              team.linus,
              messagesBeforePath(team.workspaceId, generalId, { before: 5, limit: 4 }),
            ),
            200,
            MessagePage,
          );
          assert.deepStrictEqual(sequencesOf(older), [1, 2, 3, 4]);
          assert.isFalse(older.hasMore);
        }),
      ),
    timeout,
  );

  it.live(
    "let a member who only sees a public channel read it, and answer 403 to their post until they join",
    () =>
      withTeam((team) =>
        Effect.gen(function* () {
          const news = yield* createChannel(team, team.linus, "news", "public");
          yield* expectJson(yield* send(team, team.linus, news.id, "news"), 200, MessageSent);

          const page = yield* expectJson(
            yield* read(team, team.grace, messagesBeforePath(team.workspaceId, news.id)),
            200,
            MessagePage,
          );
          assert.deepStrictEqual(sequencesOf(page), [1]);
          const refused = yield* expectJson(
            yield* send(team, team.grace, news.id, "hi"),
            403,
            WorkspaceActionNotAllowed,
          );
          assert.strictEqual(refused.message, "Join this channel before you post in it.");

          yield* team.fetch(joinChannelPath(team.workspaceId, news.id), {
            method: "POST",
            headers: jsonHeaders(team.grace.token),
          });
          const sent = yield* expectJson(
            yield* send(team, team.grace, news.id, "joined"),
            200,
            MessageSent,
          );
          assert.strictEqual(sent.message.sequence, 2);
        }),
      ),
    timeout,
  );
});

describe("a message an agent sends as a person", () => {
  it.live(
    "is the person's, with the agent named beside them; the channel list says that this server keeps it",
    () =>
      withTeam((team) =>
        Effect.gen(function* () {
          const list = yield* expectJson(
            yield* read(team, team.linus, workspaceChannelsPath(team.workspaceId)),
            200,
            ChannelList,
          );
          assert.isTrue(list.agentSendSupported);
          const generalId = yield* generalOf(team);
          const post = (sentByAgent: unknown) =>
            team.fetch(
              channelMessagesPath(team.workspaceId, generalId),
              jsonRequest("POST", team.linus.token, {
                clientMessageId: crypto.randomUUID(),
                text: "The plan is ready",
                sentByAgent,
              }),
            );
          const sent = yield* expectJson(yield* post("Claude Code"), 200, MessageSent);
          assert.strictEqual(sent.message.sentByAgent, "Claude Code");
          assert.deepInclude(sent.message.author, {
            _tag: "Person",
            userId: team.linus.user.id,
          });
          assert.strictEqual((yield* post("Claude\nCode")).status, 400);
          const page = yield* expectJson(
            yield* read(team, team.grace, messagesBeforePath(team.workspaceId, generalId)),
            200,
            MessagePage,
          );
          assert.deepStrictEqual(
            page.messages.map((message) => message.sentByAgent),
            ["Claude Code"],
          );
        }),
      ),
    timeout,
  );
});

describe("finding what a send saved", () => {
  it.live(
    "answers the person's own message, null for none, and the one 404 to whoever can't see the channel",
    () =>
      withTeam((team) =>
        Effect.gen(function* () {
          const generalId = yield* generalOf(team);
          const clientMessageId = crypto.randomUUID();
          const find = (session: TestSession, id: string = clientMessageId) =>
            read(team, session, sentMessagePath(team.workspaceId, generalId, id));
          const found = (session: TestSession) =>
            find(session).pipe(
              Effect.flatMap((response) => expectJson(response, 200, SentMessageFound)),
            );
          assert.isNull((yield* found(team.linus)).message);
          const sent = yield* expectJson(
            yield* team.fetch(
              channelMessagesPath(team.workspaceId, generalId),
              jsonRequest("POST", team.linus.token, { clientMessageId, text: "The plan is ready" }),
            ),
            200,
            MessageSent,
          );
          assert.strictEqual((yield* found(team.linus)).message?.id, sent.message.id);
          assert.isNull((yield* found(team.grace)).message);
          yield* expectJson(yield* find(team.linus, "nope"), 400, InvalidWorkspaceRequest);
          yield* expectJson(yield* find(team.eve), 404, WorkspaceNotFound);
          yield* expectJson(
            yield* read(
              team,
              team.linus,
              sentMessagePath(team.workspaceId, crypto.randomUUID(), clientMessageId),
            ),
            404,
            ChannelNotFound,
          );
        }),
      ),
    timeout,
  );
});

describe("the order of the checks", () => {
  it.live(
    "answers a non-member 404 WorkspaceNotFound, whatever the body or query",
    () =>
      withTeam((team) =>
        Effect.gen(function* () {
          const generalId = yield* generalOf(team);
          const first = yield* read(
            team,
            team.eve,
            messagesBeforePath(team.workspaceId, generalId),
          );
          const notFoundBody = yield* bodyText(first.clone());
          yield* expectJson(first, 404, WorkspaceNotFound);
          const path = channelMessagesPath(team.workspaceId, generalId);
          const requests: ReadonlyArray<readonly [string, RequestInit]> = [
            [
              path,
              jsonRequest("POST", team.eve.token, {
                clientMessageId: crypto.randomUUID(),
                text: "hi",
              }),
            ],
            [path, jsonRequest("POST", team.eve.token, { text: "" })],
            [path, { method: "POST", headers: bearer(team.eve.token), body: "not json" }],
            [`${path}?limit=0`, { headers: bearer(team.eve.token) }],
            [`${path}?before=1&after=1`, { headers: bearer(team.eve.token) }],
          ];
          for (const [requestPath, init] of requests) {
            const response = yield* team.fetch(requestPath, init);
            assert.strictEqual(response.status, 404, requestPath);
            assert.strictEqual(yield* bodyText(response), notFoundBody, requestPath);
          }
        }),
      ),
    timeout,
  );

  it.live(
    "answers a channel the person cannot see with one 404, before the body or query",
    () =>
      withTeam((team) =>
        Effect.gen(function* () {
          const secret = yield* createChannel(team, team.linus, "secret", "private");
          const news = yield* createChannel(team, team.linus, "news", "public");
          const evesWorkspace = yield* expectJson(
            yield* team.fetch(
              workspacesPath,
              jsonRequest("POST", team.eve.token, { name: "Eve's" }),
            ),
            200,
            Workspace,
          );
          const evesChannel = yield* expectJson(
            yield* team.fetch(
              workspaceChannelsPath(evesWorkspace.id),
              jsonRequest("POST", team.eve.token, { name: "eves", visibility: "public" }),
            ),
            200,
            Channel,
          );

          const first = yield* read(
            team,
            team.ada,
            messagesBeforePath(team.workspaceId, secret.id),
          );
          const notFoundBody = yield* bodyText(first.clone());
          yield* expectJson(first, 404, ChannelNotFound);

          const invisible: ReadonlyArray<readonly [TestSession, string]> = [
            [team.ada, secret.id],
            [team.grace, secret.id],
            [team.mary, secret.id],
            [team.mary, news.id],
            [team.ada, crypto.randomUUID()],
            [team.ada, "not-a-uuid"],
            [team.ada, evesChannel.id],
          ];
          for (const [session, channelId] of invisible) {
            const path = channelMessagesPath(team.workspaceId, channelId);
            const requests: ReadonlyArray<readonly [string, RequestInit]> = [
              [path, { headers: bearer(session.token) }],
              [`${path}?after=0`, { headers: bearer(session.token) }],
              [`${path}?limit=1000`, { headers: bearer(session.token) }],
              [
                path,
                jsonRequest("POST", session.token, {
                  clientMessageId: crypto.randomUUID(),
                  text: "hi",
                }),
              ],
              [path, jsonRequest("POST", session.token, { nonsense: true })],
              [path, { method: "POST", headers: bearer(session.token), body: "text=hi" }],
            ];
            for (const [requestPath, init] of requests) {
              const response = yield* team.fetch(requestPath, init);
              assert.strictEqual(response.status, 404, `${init.method ?? "GET"} ${requestPath}`);
              assert.strictEqual(yield* bodyText(response), notFoundBody, requestPath);
            }
          }
        }),
      ),
    timeout,
  );
});

describe("sending a message", () => {
  it.live(
    "refuses an invalid body with 400 and one message stating the rule, and saves nothing",
    () =>
      withTeam((team) =>
        Effect.gen(function* () {
          const generalId = yield* generalOf(team);
          const path = channelMessagesPath(team.workspaceId, generalId);
          const clientMessageId = crypto.randomUUID();
          const invalidBodies: ReadonlyArray<unknown> = [
            { clientMessageId, text: "x".repeat(10_001) },
            { clientMessageId, text: "😀".repeat(5_000) + "x" },
            { clientMessageId, text: "" },
            { clientMessageId, text: " \n\t " },
            { clientMessageId, text: "a\u0000b" },
            // JSON.stringify writes a lone surrogate as the escape \ud800.
            { clientMessageId, text: "a\ud800b" },
            { clientMessageId: "not-a-uuid", text: "hi" },
            { clientMessageId: 42, text: "hi" },
            { text: "hi" },
            { clientMessageId },
            "hi",
            null,
          ];
          for (const body of invalidBodies) {
            const refused = yield* expectJson(
              yield* team.fetch(path, jsonRequest("POST", team.linus.token, body)),
              400,
              InvalidWorkspaceRequest,
            );
            assert.include(refused.message, "1 to 10,000 characters");
          }
          const notJson = yield* team.fetch(path, {
            method: "POST",
            headers: jsonHeaders(team.linus.token),
            body: "{not json",
          });
          yield* expectJson(notJson, 400, InvalidWorkspaceRequest);

          const page = yield* expectJson(
            yield* read(team, team.linus, messagesBeforePath(team.workspaceId, generalId)),
            200,
            MessagePage,
          );
          assert.deepStrictEqual(page, {
            _tag: "MessagePage",
            messages: [],
            latestSequence: 0,
            latestChange: 0,
            hasMore: false,
          });
        }),
      ),
    timeout,
  );

  it.live(
    "takes the longest message however it is encoded, and refuses a larger body before parsing it",
    () =>
      withTeam((team) =>
        Effect.gen(function* () {
          const generalId = yield* generalOf(team);
          const path = channelMessagesPath(team.workspaceId, generalId);
          const post = (body: string) =>
            team.fetch(path, { method: "POST", headers: jsonHeaders(team.linus.token), body });

          // 5,000 emoji: 10,000 code units, 20,000 bytes of UTF-8.
          const emoji = yield* expectJson(
            yield* post(rawSendBody("😀".repeat(5_000))),
            200,
            MessageSent,
          );
          assert.strictEqual(emoji.message.text, "😀".repeat(5_000));
          // 10,000 characters each written as a six-byte escape: over 60,000 bytes.
          const escapedBody = rawSendBody("\\u00e9".repeat(10_000));
          assert.isAbove(new TextEncoder().encode(escapedBody).length, 60_000);
          const escaped = yield* expectJson(yield* post(escapedBody), 200, MessageSent);
          assert.strictEqual(escaped.message.text, "é".repeat(10_000));

          // A valid message padded with JSON whitespace past 64 KiB: refused
          // for its size alone, since the same padding under it is fine.
          const underLimit = rawSendBody("hi", " ".repeat(60 * 1024));
          yield* expectJson(yield* post(underLimit), 200, MessageSent);
          const padded = rawSendBody("hi", " ".repeat(64 * 1024));
          yield* expectJson(yield* post(padded), 400, InvalidWorkspaceRequest);
          // Every other route keeps the 4 KiB limit.
          const bigChannelBody = `{"name":"big","visibility":"public"}${" ".repeat(4 * 1024)}`;
          yield* expectJson(
            yield* team.fetch(workspaceChannelsPath(team.workspaceId), {
              method: "POST",
              headers: jsonHeaders(team.linus.token),
              body: bigChannelBody,
            }),
            400,
            InvalidWorkspaceRequest,
          );

          const page = yield* expectJson(
            yield* read(team, team.linus, messagesBeforePath(team.workspaceId, generalId)),
            200,
            MessagePage,
          );
          assert.deepStrictEqual(sequencesOf(page), [1, 2, 3]);
        }),
      ),
    timeout,
  );

  it.live(
    "needs the JSON content type, with a bearer token or a cookie",
    () =>
      withTeam((team) =>
        Effect.gen(function* () {
          const generalId = yield* generalOf(team);
          const path = channelMessagesPath(team.workspaceId, generalId);
          const body = JSON.stringify({ clientMessageId: crypto.randomUUID(), text: "hi" });
          for (const headers of [bearer(team.linus.token), { cookie: team.linus.cookie }]) {
            for (const contentType of [
              undefined,
              "text/plain",
              "application/x-www-form-urlencoded",
            ]) {
              const response = yield* team.fetch(path, {
                method: "POST",
                headers:
                  contentType === undefined ? headers : { ...headers, "content-type": contentType },
                body,
              });
              yield* expectJson(response, 400, InvalidWorkspaceRequest);
            }
          }
          const page = yield* expectJson(
            yield* read(team, team.linus, messagesBeforePath(team.workspaceId, generalId)),
            200,
            MessagePage,
          );
          assert.deepStrictEqual(page.messages, []);
        }),
      ),
    timeout,
  );
});

describe("reading messages", () => {
  it.live(
    "refuses a query outside the rules with 400, and holds the limit at 1 to 100",
    () =>
      withTeam((team) =>
        Effect.gen(function* () {
          const generalId = yield* generalOf(team);
          yield* expectJson(yield* send(team, team.linus, generalId, "one"), 200, MessageSent);
          const path = channelMessagesPath(team.workspaceId, generalId);
          const invalidQueries = [
            "limit=0",
            "limit=101",
            "limit=-1",
            "limit=1.5",
            "limit=abc",
            "limit=",
            "limit=01",
            "limit=1e2",
            "limit=%2B5",
            "before=0",
            "before=-1",
            "before=abc",
            "before=",
            "after=-1",
            "after=1.0",
            "after=9007199254740993",
            "before=2&after=1",
            "limit=5&limit=5",
            "after=1&after=2",
            "cursor=1",
            "before=2&sort=asc",
          ];
          const first = yield* read(team, team.linus, `${path}?${invalidQueries[0]}`);
          const invalidBody = yield* bodyText(first.clone());
          const refused = yield* expectJson(first, 400, InvalidWorkspaceRequest);
          assert.include(refused.message, "limit=<1 to 100>");
          for (const query of invalidQueries) {
            const response = yield* read(team, team.linus, `${path}?${query}`);
            assert.strictEqual(response.status, 400, query);
            assert.strictEqual(yield* bodyText(response), invalidBody, query);
          }

          for (const query of [
            "limit=1",
            "limit=100",
            "after=0",
            "before=1",
            "before=9007199254740991",
            "after=5&limit=100",
          ]) {
            yield* expectJson(yield* read(team, team.linus, `${path}?${query}`), 200, MessagePage);
          }
          // The default page holds up to 50.
          for (let index = 2; index <= 51; index += 1) {
            yield* expectJson(
              yield* send(team, team.linus, generalId, `${index}`),
              200,
              MessageSent,
            );
          }
          const newest = yield* expectJson(yield* read(team, team.linus, path), 200, MessagePage);
          assert.strictEqual(newest.messages.length, 50);
          assert.strictEqual(newest.messages[0]?.sequence, 2);
          assert.isTrue(newest.hasMore);
        }),
      ),
    timeout,
  );
});

/** A request to every message route, with valid bodies. */
const everyRoute = (workspaceId: string, channelId: string, headers: Record<string, string>) => {
  const path = channelMessagesPath(workspaceId, channelId);
  return [
    [path, { headers }],
    [channelSequencesPath(workspaceId), { headers }],
    [messagesAfterPath(workspaceId, channelId, { after: 0 }), { headers }],
    [threadRepliesPath(workspaceId, channelId, crypto.randomUUID()), { headers }],
    [messagesChangedAfterPath(workspaceId, channelId, { changedAfter: 0 }), { headers }],
    [
      messagePath(workspaceId, channelId, crypto.randomUUID()),
      {
        method: "PATCH",
        headers: { ...headers, "content-type": "application/json" },
        body: JSON.stringify({ text: "hi" }),
      },
    ],
    [
      path,
      {
        method: "POST",
        headers: { ...headers, "content-type": "application/json" },
        body: JSON.stringify({ clientMessageId: crypto.randomUUID(), text: "hi" }),
      },
    ],
  ] as const;
};

/** Sorted by channel id, as the channel sequences route orders them. */
const sortedById = <A extends { readonly channelId: string }>(channels: ReadonlyArray<A>) =>
  channels.toSorted((left, right) => (left.channelId < right.channelId ? -1 : 1));

describe("the channel sequences route", () => {
  it.live(
    "answers the latest sequence of each channel the person is in, and 404 to anyone else",
    () =>
      withTeam((team) =>
        Effect.gen(function* () {
          const generalId = yield* generalOf(team);
          const secret = yield* createChannel(team, team.linus, "secret", "private");
          const news = yield* createChannel(team, team.ada, "news", "public");
          for (const text of ["one", "two"]) {
            yield* expectJson(yield* send(team, team.linus, generalId, text), 200, MessageSent);
          }
          yield* expectJson(yield* send(team, team.ada, news.id, "news"), 200, MessageSent);
          const path = channelSequencesPath(team.workspaceId);
          const latestOf = (session: TestSession) =>
            Effect.flatMap(read(team, session, path), (response) =>
              expectJson(response, 200, ChannelSequences),
            );
          // Everyone's notes are in their list, so they are here too.
          const notesOf = (session: TestSession) =>
            Effect.gen(function* () {
              const response = yield* read(team, session, workspaceChannelsPath(team.workspaceId));
              const list = yield* expectJson(response, 200, ChannelList);
              return {
                channelId: list.conversations[0]?.id ?? "",
                latestSequence: 0,
                lastReadSequence: 0,
                unreadCount: 0,
                mentionCount: 0,
                notifySetting: "usual" as const,
                latestChange: 0,
              };
            });

          // Linus is in general and his private channel, not in Ada's public one.
          assert.deepStrictEqual(
            (yield* latestOf(team.linus)).channels,
            sortedById([
              // His own messages are never unread for him.
              {
                channelId: generalId,
                latestSequence: 2,
                lastReadSequence: 0,
                unreadCount: 0,
                mentionCount: 0,
                notifySetting: "usual" as const,
                latestChange: 0,
              },
              {
                channelId: secret.id,
                latestSequence: 0,
                lastReadSequence: 0,
                unreadCount: 0,
                mentionCount: 0,
                notifySetting: "usual" as const,
                latestChange: 0,
              },
              yield* notesOf(team.linus),
            ]),
          );
          assert.deepStrictEqual(
            (yield* latestOf(team.ada)).channels,
            sortedById([
              // Linus's two are unread for Ada.
              {
                channelId: generalId,
                latestSequence: 2,
                lastReadSequence: 0,
                unreadCount: 2,
                mentionCount: 0,
                notifySetting: "usual" as const,
                latestChange: 0,
              },
              {
                channelId: news.id,
                latestSequence: 1,
                lastReadSequence: 0,
                unreadCount: 0,
                mentionCount: 0,
                notifySetting: "usual" as const,
                latestChange: 0,
              },
              yield* notesOf(team.ada),
            ]),
          );
          // Mary, a guest, is in no channel until an owner or admin adds her.
          const marysNotes = yield* notesOf(team.mary);
          assert.deepStrictEqual((yield* latestOf(team.mary)).channels, [marysNotes]);
          yield* expectJson(
            yield* team.fetch(
              channelMembersPath(team.workspaceId, news.id),
              jsonRequest("POST", team.ada.token, { userId: team.mary.user.id }),
            ),
            200,
            Schema.Unknown,
          );
          assert.deepStrictEqual(
            (yield* latestOf(team.mary)).channels,
            // Added after "news": what came before is not new to her.
            sortedById([
              {
                channelId: news.id,
                latestSequence: 1,
                lastReadSequence: 1,
                unreadCount: 0,
                mentionCount: 0,
                notifySetting: "usual" as const,
                latestChange: 0,
              },
              marysNotes,
            ]),
          );

          // Eve, outside the team, and a guest whose access ended get the
          // workspaces' one 404, as does a workspace that does not exist.
          const expired = yield* team.signIn("Expired");
          yield* team.add(expired, "guest", new Date(Date.now() - 60_000));
          const first = yield* read(team, team.eve, path);
          const notFoundBody = yield* bodyText(first.clone());
          yield* expectJson(first, 404, WorkspaceNotFound);
          for (const [session, otherPath] of [
            [expired, path],
            [team.eve, `${path}?after=1`],
            [team.linus, channelSequencesPath(crypto.randomUUID())],
            [team.linus, channelSequencesPath("not-a-uuid")],
          ] as const) {
            const response = yield* read(team, session, otherPath);
            assert.strictEqual(response.status, 404, otherPath);
            assert.strictEqual(yield* bodyText(response), notFoundBody, otherPath);
          }
          // A member who adds a query is refused.
          yield* expectJson(
            yield* read(team, team.linus, `${path}?after=1`),
            400,
            InvalidWorkspaceRequest,
          );
          // Without a session.
          yield* expectJson(yield* team.fetch(path, {}), 401, NotSignedIn);
          // Only GET, and nothing below it.
          for (const [method, otherPath] of [
            ["POST", path],
            ["DELETE", path],
            ["GET", `${path}/${generalId}`],
          ] as const) {
            const response = yield* team.fetch(otherPath, {
              method,
              headers: jsonHeaders(team.linus.token),
              ...(method === "GET" ? {} : { body: "{}" }),
            });
            assert.strictEqual(response.status, 404, `${method} ${otherPath}`);
          }
        }),
      ),
    timeout,
  );
});

describe("the message routes on a server without a database", () => {
  it.effect("answer 503: SignInUnavailable first, then WorkspacesUnavailable", () =>
    Effect.gen(function* () {
      for (const [path, init] of everyRoute(crypto.randomUUID(), crypto.randomUUID(), {})) {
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

  it.effect("answer 401 without credentials", () =>
    Effect.gen(function* () {
      const fetch = makeTestFetch(fakeNotSignedInAuth);
      for (const [path, init] of everyRoute(crypto.randomUUID(), crypto.randomUUID(), {})) {
        yield* expectJson(yield* fetch(path, init), 401, NotSignedIn);
      }
    }),
  );
});

describe("paths and methods the message routes do not serve", () => {
  it.effect("answer 404, signed in or not", () =>
    Effect.gen(function* () {
      const path = channelMessagesPath(crypto.randomUUID(), crypto.randomUUID());
      const unserved: ReadonlyArray<readonly [string, string]> = [
        ["PATCH", path],
        ["DELETE", path],
        ["PUT", path],
        ["GET", `${path}/1`],
        ["POST", `${path}/extra`],
        ["GET", `${path}/`],
      ];
      for (const auth of [fakeSignedInAuth, Auth.unavailable]) {
        const fetch = makeTestFetch(auth);
        for (const [method, unservedPath] of unserved) {
          const response = yield* fetch(unservedPath, {
            method,
            headers: { "content-type": "application/json" },
            ...(method === "GET" ? {} : { body: "{}" }),
          });
          assert.strictEqual(response.status, 404, `${method} ${unservedPath}`);
        }
      }
    }),
  );
});

/** A `DELETE` as the person whose token this is, with the JSON content type. */
const deleteRequest = (token: string, method = "DELETE") => ({
  method,
  headers: jsonHeaders(token),
});

/** A valid send body with `text`. */
const body = (text: string) => ({ clientMessageId: crypto.randomUUID(), text });

describe("the text of a message", () => {
  it.live(
    "is never logged, when a send, a reply or an edit succeeds, is refused or fails, or a thread is read",
    () =>
      withTeam((team) =>
        Effect.gen(function* () {
          const secretText = "zq-distinctive-message-text-7f3a";
          const consoleLines: Array<string> = [];
          for (const method of ["error", "warn", "info", "log", "debug"] as const) {
            vi.spyOn(console, method).mockImplementation((...args: Array<unknown>) => {
              consoleLines.push(args.map((arg) => String(arg)).join(" "));
            });
          }
          const logLines: Array<string> = [];
          const collectLogs = Logger.make((options) => {
            logLines.push(JSON.stringify(Logger.formatStructured.log(options)));
          });

          // Port 1 on this machine refuses connections.
          const closedPortUrl = testDatabaseUrl.replace(`:${testDatabase.port}/`, ":1/");
          const failingMessages = Messages.fromDatabase(yield* makeTestDatabase(closedPortUrl));
          // Rooms that record what they are told, and fail after recording
          // it, so the room's failure path is logged too.
          const recorded = makeRecordingRooms();
          const rooms = makeRecordingRooms({
            tell: (workspaceId, command) =>
              recorded.rooms
                .tell(workspaceId, command)
                .pipe(Effect.andThen(Effect.die(new Error(JSON.stringify(command))))),
          }).rooms;
          /** The whole Worker handler, every log it writes collected. */
          const fetchWith = (messages: Messages["Service"]) => {
            const handler = HttpEffect.toWebHandler(
              handleRequest
                .pipe(
                  Effect.provideService(Docs, Docs.unavailable),
                  Effect.provideService(Spaces, Spaces.unavailable),
                  Effect.provideService(DocMedia, DocMedia.unavailable),
                  Effect.provideService(DocRooms, DocRooms.none),
                )
                .pipe(
                  Effect.provideService(AppleAppSiteAssociation, AppleAppSiteAssociation.none),
                  Effect.provideService(AndroidAssetLinks, AndroidAssetLinks.none),
                )
                .pipe(
                  Effect.provideService(DatabaseHealth, DatabaseHealth.none),
                  Effect.provideService(Auth, team.auth),
                  Effect.provideService(Workspaces, team.workspaces),
                  Effect.provideService(Members, Members.unavailable),
                  Effect.provideService(Invites, Invites.unavailable),
                  Effect.provideService(Channels, team.channels),
                  Effect.provideService(Conversations, team.conversations),
                  Effect.provideService(Messages, messages),
                  Effect.provideService(MessageFiles, MessageFiles.unavailable),
                  Effect.provideService(FileStore, FileStore.unavailable),
                  Effect.provideService(CustomEmoji, CustomEmoji.unavailable),
                  // One provide for the account's services: a pipe takes at most 20 steps.
                  Effect.provide(
                    Context.make(NotificationSettings, NotificationSettings.unavailable).pipe(
                      Context.add(PushDevices, PushDevices.unavailable),
                      Context.add(Push, Push.none),
                      Context.add(Pins, Pins.unavailable),
                      Context.add(SavedItems, SavedItems.unavailable),
                      Context.add(MessageDrafts, MessageDrafts.unavailable),
                    ),
                  ),
                  Effect.provideService(Inbox, Inbox.unavailable),
                  Effect.provideService(Search, Search.unavailable),
                  Effect.provideService(RoutingNotes, RoutingNotes.fromDatabase(team.database)),
                  Effect.provideService(Rooms, rooms),
                  Effect.provideService(Downloads, Downloads.none),
                  Effect.provideService(Slack, Slack.unavailable),
                  Effect.provideService(LinkPreviews, LinkPreviews.none),
                  Effect.provide(Logger.layer([collectLogs])),
                ),
            );
            return (path: string, init: RequestInit) =>
              Effect.promise(() =>
                handler(new Request(new URL(path, "http://localhost:1337"), init)),
              );
          };
          const working = fetchWith(team.messages);
          const failing = fetchWith(failingMessages);

          const generalId = yield* generalOf(team);
          const path = channelMessagesPath(team.workspaceId, generalId);

          yield* expectJson(
            yield* working(path, jsonRequest("POST", team.linus.token, body(secretText))),
            200,
            MessageSent,
          );
          const page = yield* working(path, { headers: bearer(team.linus.token) });
          assert.include(yield* bodyText(page.clone()), secretText);
          // A reply, a refused reply and a thread read carry the text in
          // their answers only.
          const parentId = (yield* expectJson(page, 200, MessagePage)).messages[0]?.id ?? "";
          const reply = (parentMessageId: string) =>
            jsonRequest("POST", team.linus.token, { ...body(secretText), parentMessageId });
          const sentReply = yield* expectJson(
            yield* working(path, reply(parentId)),
            200,
            MessageSent,
          );
          yield* expectJson(
            yield* working(path, reply(sentReply.message.id)),
            403,
            ReplyNotAllowed,
          );
          yield* expectJson(yield* working(path, reply(crypto.randomUUID())), 404, MessageNotFound);
          const thread = yield* working(threadRepliesPath(team.workspaceId, generalId, parentId), {
            headers: bearer(team.linus.token),
          });
          assert.include(yield* bodyText(thread), secretText);
          for (const refusedText of [`${secretText}\u0000`, secretText.repeat(1_000)]) {
            yield* expectJson(
              yield* working(path, jsonRequest("POST", team.linus.token, body(refusedText))),
              400,
              InvalidWorkspaceRequest,
            );
          }
          yield* expectJson(
            yield* working(path, {
              method: "POST",
              headers: jsonHeaders(team.linus.token),
              body: rawSendBody(secretText, " ".repeat(64 * 1024)),
            }),
            400,
            InvalidWorkspaceRequest,
          );
          // Mary, a guest, is not in general.
          yield* expectJson(
            yield* working(path, jsonRequest("POST", team.mary.token, body(secretText))),
            404,
            ChannelNotFound,
          );
          yield* expectJson(
            yield* failing(path, jsonRequest("POST", team.linus.token, body(secretText))),
            503,
            WorkspacesUnavailable,
          );

          // An edit, a refused one, an invalid one and a failed one.
          const editPath = messagePath(team.workspaceId, generalId, parentId);
          // An edit request's id is never logged either.
          const editId = crypto.randomUUID();
          const editBody = { text: `${secretText} edited`, editId };
          yield* expectJson(
            yield* working(editPath, jsonRequest("PATCH", team.linus.token, editBody)),
            200,
            MessageEdited,
          );
          yield* expectJson(
            yield* working(
              editPath,
              jsonRequest("PATCH", team.grace.token, { text: `${secretText} edited` }),
            ),
            403,
            WorkspaceActionNotAllowed,
          );
          yield* expectJson(
            yield* working(
              editPath,
              jsonRequest("PATCH", team.linus.token, { text: secretText.repeat(1_000) }),
            ),
            400,
            InvalidWorkspaceRequest,
          );
          yield* expectJson(
            yield* failing(editPath, jsonRequest("PATCH", team.linus.token, editBody)),
            503,
            WorkspacesUnavailable,
          );

          // A delete (an admin's, of the reply), one again (gone), and a failed one.
          const deletePath = messagePath(team.workspaceId, generalId, sentReply.message.id);
          yield* expectJson(
            yield* working(deletePath, deleteRequest(team.grace.token)),
            200,
            MessageDeleted,
          );
          yield* expectJson(
            yield* working(deletePath, deleteRequest(team.grace.token)),
            404,
            MessageNotFound,
          );
          yield* expectJson(
            yield* failing(deletePath, deleteRequest(team.linus.token)),
            503,
            WorkspacesUnavailable,
          );

          // A reaction, a refused one (a deleted message) and a failed one:
          // neither the emoji nor an id is logged.
          const reactionPath = messageReactionPath(team.workspaceId, generalId, parentId, "🦩");
          yield* expectJson(
            yield* working(reactionPath, deleteRequest(team.linus.token, "PUT")),
            200,
            MessageReactionChanged,
          );
          yield* expectJson(
            yield* working(
              messageReactionPath(team.workspaceId, generalId, sentReply.message.id, "🦩"),
              deleteRequest(team.linus.token, "PUT"),
            ),
            404,
            MessageNotFound,
          );
          yield* expectJson(
            yield* failing(reactionPath, deleteRequest(team.linus.token)),
            503,
            WorkspacesUnavailable,
          );

          const everything = [...logLines, ...consoleLines].join("\n");
          assert.include(everything, "A workspace query failed: connection failed");
          // The room was told of the saved message, the reply, the edit, the
          // delete and the reaction, and its failure logged, without the
          // text on either path.
          assert.strictEqual(recorded.told.length, 5);
          assert.notInclude(everything, "🦩");
          assert.notInclude(everything, encodeURIComponent("🦩"));
          assert.notInclude(JSON.stringify(recorded.told), "🦩");
          assert.notInclude(everything, sentReply.message.id);
          assert.notInclude(everything, parentId);
          assert.include(everything, "Telling a room about a change failed.");
          assert.notInclude(JSON.stringify(recorded.told), secretText);
          assert.notInclude(everything, secretText);
          assert.notInclude(everything, "zq-distinctive");
          assert.notInclude(everything, editId);
          assert.notInclude(JSON.stringify(recorded.told), editId);
        }),
      ),
    timeout,
  );
});
