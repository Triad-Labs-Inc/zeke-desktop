import { assert, describe, it } from "@effect/vitest";
import {
  Channel,
  ChannelList,
  channelMessagesPath,
  ChannelNotFound,
  channelNotifyPath,
  channelReadPath,
  InboxItemRead,
  InboxMarkedAllRead,
  InboxPage,
  InvalidWorkspaceRequest,
  MessageNotFound,
  MessageSent,
  messageReactionPath,
  NotSignedIn,
  SignInUnavailable,
  workspaceChannelsPath,
  workspaceInboxMarkAllReadPath,
  workspaceInboxPath,
  workspaceInboxReadPath,
  WorkspaceNotFound,
  WorkspacesUnavailable,
} from "@zeke/shared";
import { personToken } from "@zeke/shared/mentionTokens";
import { Effect, Predicate } from "effect";
import { Auth } from "../src/Auth.ts";
import type { RoomCommand } from "../src/live/roomProtocol.ts";
import { fakeNotSignedInAuth, fakeSignedInAuth, makeTestFetch } from "./testBetterAuth.ts";
import type { TestSession } from "./testBetterAuth.ts";
import { bearer, expectJson, jsonRequest, type Team, timeout, withTeam } from "./testRoutes.ts";

/**
 * The Inbox routes, `GET …/inbox`, `POST …/inbox/read` and
 * `POST …/inbox/mark-all-read`, against the real local Postgres with real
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
  Effect.map(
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
    ),
    (sent) => sent.message,
  );

const react = (
  team: Team,
  session: TestSession,
  channelId: string,
  messageId: string,
  emoji: string,
) =>
  Effect.flatMap(
    team.fetch(messageReactionPath(team.workspaceId, channelId, messageId, emoji), {
      method: "PUT",
      headers: { ...bearer(session.token), "content-type": "application/json" },
    }),
    (response) =>
      response.status === 200
        ? Effect.void
        : Effect.die(new Error(`A reaction answered ${response.status}.`)),
  );

const inbox = (team: Team, session: TestSession, path = workspaceInboxPath(team.workspaceId)) =>
  Effect.flatMap(team.fetch(path, { headers: bearer(session.token) }), (response) =>
    expectJson(response, 200, InboxPage),
  );

const keysOf = (team: Team, session: TestSession, path?: string) =>
  Effect.map(inbox(team, session, path), (page) => page.items.map((item) => item.itemKey));

const markRead = (team: Team, session: TestSession, body: unknown) =>
  team.fetch(workspaceInboxReadPath(team.workspaceId), jsonRequest("POST", session.token, body));

const markAllRead = (team: Team, session: TestSession) =>
  team.fetch(
    workspaceInboxMarkAllReadPath(team.workspaceId),
    jsonRequest("POST", session.token, undefined),
  );

/** What the routes told the rooms since the last call, emptied. */
const takeTold = (team: Team): Array<RoomCommand> =>
  team.recordedRooms.told.splice(0).map((entry) => entry.command);

describe("the Inbox", () => {
  it.live(
    "lists mentions, followed threads and reactions to the person's own messages, by filter",
    () =>
      withTeam((team) =>
        Effect.gen(function* () {
          const generalId = yield* generalOf(team);
          const mention = yield* send(
            team,
            team.grace,
            generalId,
            `${personToken(team.linus.user.id)} hi`,
          );
          const own = yield* send(team, team.linus, generalId, "my parent");
          yield* send(team, team.grace, generalId, "a reply", own.id);
          yield* react(team, team.ada, generalId, own.id, "👍");
          yield* react(team, team.linus, generalId, own.id, "🎉");

          const page = yield* inbox(team, team.linus);
          assert.deepStrictEqual(
            page.items.map((item) => item.itemKey),
            [`reaction:${own.id}`, `thread:${own.id}`, `mention:${mention.id}`],
          );
          assert.strictEqual(page.unreadCount, 3);
          assert.isFalse(page.hasMore);
          const [reaction, thread, named] = page.items;
          assert.isTrue(Predicate.isTagged(reaction, "InboxReaction"));
          if (Predicate.isTagged(reaction, "InboxReaction")) {
            // Linus's own 🎉 is not his Inbox's.
            assert.deepStrictEqual(reaction.emojis, [{ emoji: "👍", count: 1 }]);
            assert.deepStrictEqual(reaction.reactors, [{ userId: team.ada.user.id, name: "Ada" }]);
          }
          assert.isTrue(Predicate.isTagged(thread, "InboxThread"));
          if (Predicate.isTagged(thread, "InboxThread")) {
            assert.strictEqual(thread.latestReply?.author?.userId, team.grace.user.id);
          }
          assert.isTrue(Predicate.isTagged(named, "InboxMention"));
          if (Predicate.isTagged(named, "InboxMention")) {
            assert.strictEqual(named.mentionKind, "direct");
            assert.isTrue(Predicate.isTagged(named.author, "Person"));
            assert.strictEqual(named.channelName, "general");
          }

          for (const [filter, expected] of [
            ["mentions", [`mention:${mention.id}`]],
            ["threads", [`thread:${own.id}`]],
            ["reactions", [`reaction:${own.id}`]],
          ] as const) {
            assert.deepStrictEqual(
              yield* keysOf(team, team.linus, workspaceInboxPath(team.workspaceId, { filter })),
              [...expected],
            );
          }

          // Reading the channel reads the mention, never the reaction.
          yield* team.fetch(
            channelReadPath(team.workspaceId, generalId),
            jsonRequest("POST", team.linus.token, { sequence: mention.sequence }),
          );
          assert.deepStrictEqual(
            yield* keysOf(
              team,
              team.linus,
              workspaceInboxPath(team.workspaceId, { unreadsOnly: true }),
            ),
            [`reaction:${own.id}`, `thread:${own.id}`],
          );
        }),
      ),
    timeout,
  );

  it.live(
    "pages by its cursor, and refuses a query that is not one",
    () =>
      withTeam((team) =>
        Effect.gen(function* () {
          const generalId = yield* generalOf(team);
          const expected: Array<string> = [];
          for (let index = 0; index < 5; index += 1) {
            const sent = yield* send(
              team,
              team.grace,
              generalId,
              `${personToken(team.linus.user.id)} ${index}`,
            );
            expected.unshift(`mention:${sent.id}`);
          }
          const first = yield* inbox(
            team,
            team.linus,
            workspaceInboxPath(team.workspaceId, { limit: 2 }),
          );
          assert.isTrue(first.hasMore);
          const seen = first.items.map((item) => item.itemKey);
          let before = first.nextBefore;
          while (before !== null) {
            const next = yield* inbox(
              team,
              team.linus,
              workspaceInboxPath(team.workspaceId, { limit: 2, before }),
            );
            seen.push(...next.items.map((item) => item.itemKey));
            before = next.nextBefore;
          }
          assert.deepStrictEqual(seen, expected);

          const base = `/api/workspaces/${team.workspaceId}/inbox`;
          for (const query of [
            "?filter=everything",
            "?unreadsOnly=true",
            "?limit=0",
            "?limit=101",
            "?limit=1&limit=2",
            "?beforeActivityAt=2026-01-01T00:00:00Z",
            `?beforeActivityAt=2026-01-01T00:00:00Z&beforeItemKey=note:${crypto.randomUUID()}`,
            `?beforeActivityAt=yesterday&beforeItemKey=mention:${crypto.randomUUID()}`,
            "?other=1",
          ]) {
            yield* expectJson(
              yield* team.fetch(`${base}${query}`, { headers: bearer(team.linus.token) }),
              400,
              InvalidWorkspaceRequest,
            );
          }
        }),
      ),
    timeout,
  );

  it.live(
    "shows nobody what they may not read, and leaves out muted channels",
    () =>
      withTeam((team) =>
        Effect.gen(function* () {
          const generalId = yield* generalOf(team);
          // A private channel of Ada's, without Linus: a mention of him there is not his.
          const secret = yield* createChannel(team, "secret", "private");
          yield* send(team, team.ada, secret.id, `${personToken(team.linus.user.id)} psst`);
          assert.deepStrictEqual(yield* keysOf(team, team.linus), []);
          // Muted general: nothing from it.
          const named = yield* send(
            team,
            team.grace,
            generalId,
            `${personToken(team.linus.user.id)} hi`,
          );
          assert.deepStrictEqual(yield* keysOf(team, team.linus), [`mention:${named.id}`]);
          yield* team.fetch(
            channelNotifyPath(team.workspaceId, generalId),
            jsonRequest("PUT", team.linus.token, { setting: "nothing" }),
          );
          const muted = yield* inbox(team, team.linus);
          assert.deepStrictEqual(muted.items, []);
          assert.strictEqual(muted.unreadCount, 0);
          // Mary, a guest, is not in general: nothing of it reaches her.
          yield* send(team, team.grace, generalId, `${personToken(team.mary.user.id)} hi`);
          assert.deepStrictEqual(yield* keysOf(team, team.mary), []);
          // Eve is outside the workspace.
          yield* expectJson(
            yield* team.fetch(workspaceInboxPath(team.workspaceId), {
              headers: bearer(team.eve.token),
            }),
            404,
            WorkspaceNotFound,
          );
        }),
      ),
    timeout,
  );
});

describe("marking the Inbox read", () => {
  it.live(
    "marks one item read, answers the unread count, and tells only the person's own apps",
    () =>
      withTeam((team) =>
        Effect.gen(function* () {
          const generalId = yield* generalOf(team);
          const mention = yield* send(
            team,
            team.grace,
            generalId,
            `${personToken(team.linus.user.id)} hi`,
          );
          const own = yield* send(team, team.linus, generalId, "parent");
          const reply = yield* send(team, team.grace, generalId, "reply", own.id);
          yield* react(team, team.ada, generalId, own.id, "👍");
          takeTold(team);

          const read = yield* expectJson(
            yield* markRead(team, team.linus, {
              kind: "mention",
              channelId: generalId,
              messageId: mention.id.toUpperCase(),
            }),
            200,
            InboxItemRead,
          );
          assert.deepStrictEqual(read, {
            _tag: "InboxItemRead",
            kind: "mention",
            channelId: generalId,
            messageId: mention.id,
            unreadCount: 2,
          });
          assert.deepStrictEqual(takeTold(team), [
            { kind: "InboxChanged", userId: team.linus.user.id },
          ]);

          // A thread: its seen position moves, and his other apps hear both.
          yield* expectJson(
            yield* markRead(team, team.linus, {
              kind: "thread",
              channelId: generalId,
              messageId: own.id,
              lastReplySequence: reply.sequence,
            }),
            200,
            InboxItemRead,
          );
          assert.deepStrictEqual(takeTold(team), [
            {
              kind: "ThreadRead",
              userId: team.linus.user.id,
              channelId: generalId,
              parentMessageId: own.id,
              lastSeenSequence: reply.sequence,
            },
            { kind: "InboxChanged", userId: team.linus.user.id },
          ]);
          const last = yield* expectJson(
            yield* markRead(team, team.linus, {
              kind: "reaction",
              channelId: generalId,
              messageId: own.id,
            }),
            200,
            InboxItemRead,
          );
          assert.strictEqual(last.unreadCount, 0);
          const page = yield* inbox(team, team.linus);
          assert.isTrue(page.items.every((item) => !item.isUnread));
        }),
      ),
    timeout,
  );

  it.live(
    "refuses an item not the person's, a channel they may not see, and a bad body",
    () =>
      withTeam((team) =>
        Effect.gen(function* () {
          const generalId = yield* generalOf(team);
          const plain = yield* send(team, team.grace, generalId, "no mention");
          const secret = yield* createChannel(team, "secret", "private");
          const hidden = yield* send(
            team,
            team.ada,
            secret.id,
            `${personToken(team.linus.user.id)} x`,
          );
          takeTold(team);
          yield* expectJson(
            yield* markRead(team, team.linus, {
              kind: "mention",
              channelId: generalId,
              messageId: plain.id,
            }),
            404,
            MessageNotFound,
          );
          yield* expectJson(
            yield* markRead(team, team.linus, {
              kind: "reaction",
              channelId: generalId,
              messageId: plain.id,
            }),
            404,
            MessageNotFound,
          );
          yield* expectJson(
            yield* markRead(team, team.linus, {
              kind: "mention",
              channelId: secret.id,
              messageId: hidden.id,
            }),
            404,
            ChannelNotFound,
          );
          for (const body of [
            {},
            { kind: "note", channelId: generalId, messageId: plain.id },
            { kind: "mention", channelId: "general", messageId: plain.id },
            { kind: "thread", channelId: generalId, messageId: plain.id, lastReplySequence: -1 },
          ]) {
            yield* expectJson(
              yield* markRead(team, team.linus, body),
              400,
              InvalidWorkspaceRequest,
            );
          }
          assert.deepStrictEqual(takeTold(team), []);
        }),
      ),
    timeout,
  );

  it.live(
    "marks everything read at once, until newer activity",
    () =>
      withTeam((team) =>
        Effect.gen(function* () {
          const generalId = yield* generalOf(team);
          yield* send(team, team.grace, generalId, `${personToken(team.linus.user.id)} one`);
          const own = yield* send(team, team.linus, generalId, "parent");
          yield* react(team, team.ada, generalId, own.id, "👍");
          takeTold(team);
          // Without the JSON content type: refused, as any bodiless write.
          yield* expectJson(
            yield* team.fetch(workspaceInboxMarkAllReadPath(team.workspaceId), {
              method: "POST",
              headers: bearer(team.linus.token),
            }),
            400,
            InvalidWorkspaceRequest,
          );
          const marked = yield* expectJson(
            yield* markAllRead(team, team.linus),
            200,
            InboxMarkedAllRead,
          );
          assert.strictEqual(marked.unreadCount, 0);
          assert.deepStrictEqual(takeTold(team), [
            { kind: "InboxChanged", userId: team.linus.user.id },
          ]);
          assert.strictEqual((yield* inbox(team, team.linus)).unreadCount, 0);
          // Grace's Inbox is untouched by his.
          yield* send(team, team.linus, generalId, `${personToken(team.grace.user.id)} back`);
          assert.strictEqual((yield* inbox(team, team.grace)).unreadCount, 1);
          // A newer reaction is unread again.
          yield* react(team, team.grace, generalId, own.id, "🎉");
          assert.deepStrictEqual(
            yield* keysOf(
              team,
              team.linus,
              workspaceInboxPath(team.workspaceId, { unreadsOnly: true }),
            ),
            [`reaction:${own.id}`],
          );
        }),
      ),
    timeout,
  );
});

describe("the Inbox routes without a database or credentials", () => {
  it.effect("answer 503: SignInUnavailable first, then WorkspacesUnavailable", () =>
    Effect.gen(function* () {
      const workspaceId = crypto.randomUUID();
      const post = {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          kind: "mention",
          channelId: crypto.randomUUID(),
          messageId: crypto.randomUUID(),
        }),
      };
      for (const [path, init] of [
        [workspaceInboxPath(workspaceId), {}],
        [workspaceInboxReadPath(workspaceId), post],
        [workspaceInboxMarkAllReadPath(workspaceId), post],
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
        const workspaceId = crypto.randomUUID();
        yield* expectJson(yield* fetch(workspaceInboxPath(workspaceId)), 401, NotSignedIn);
        for (const [method, path] of [
          ["POST", workspaceInboxPath(workspaceId)],
          ["GET", workspaceInboxReadPath(workspaceId)],
          ["GET", workspaceInboxMarkAllReadPath(workspaceId)],
          ["GET", `${workspaceInboxPath(workspaceId)}/other`],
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
