import { assert, describe, it } from "@effect/vitest";
import {
  Channel,
  ChannelList,
  ChannelNotFound,
  channelNotifyPath,
  ChannelNotifySaved,
  ChannelSequences,
  channelSequencesPath,
  conversationsPath,
  InvalidWorkspaceRequest,
  NotificationSettings,
  notificationSettingsPath,
  NotSignedIn,
  OpenedConversation,
  SignInUnavailable,
  Workspace,
  WorkspaceActionNotAllowed,
  workspaceChannelsPath,
  WorkspaceNotFound,
  workspacesPath,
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
 * Notification settings against the real local Postgres with real Better
 * Auth sessions (see `testRoutes.ts`): the account's
 * (`/api/me/notification-settings`) and a channel's own
 * (`…/channels/<channelId>/notification-setting`). The team: Ada owns it,
 * Grace is an admin, Linus a member, Mary a guest, and Eve is outside it.
 */

const defaults = {
  _tag: "NotificationSettings",
  notifyAbout: "direct-and-mentions",
  showMessage: true,
  playSound: true,
  notifyReactions: true,
  pausedUntil: null,
} as const;

const getSettings = (team: Team, session: TestSession) =>
  Effect.flatMap(
    team.fetch(notificationSettingsPath, { headers: bearer(session.token) }),
    (response) => expectJson(response, 200, NotificationSettings),
  );

const putSettings = (team: Team, session: TestSession, body: unknown) =>
  team.fetch(notificationSettingsPath, jsonRequest("PUT", session.token, body));

const setNotify = (team: Team, session: TestSession, channelId: string, body: unknown) =>
  team.fetch(
    channelNotifyPath(team.workspaceId, channelId),
    jsonRequest("PUT", session.token, body),
  );

const generalOf = (team: Team) =>
  Effect.gen(function* () {
    const response = yield* team.fetch(workspaceChannelsPath(team.workspaceId), {
      headers: bearer(team.linus.token),
    });
    const list = yield* expectJson(response, 200, ChannelList);
    return list.channels[0]?.id ?? "";
  });

/** `session`'s own setting of `channelId`, from the channel sequences route. */
const settingIn = (team: Team, session: TestSession, channelId: string) =>
  Effect.gen(function* () {
    const response = yield* team.fetch(channelSequencesPath(team.workspaceId), {
      headers: bearer(session.token),
    });
    const answer = yield* expectJson(response, 200, ChannelSequences);
    return answer.channels.find((channel) => channel.channelId === channelId)?.notifySetting;
  });

/** What the routes told the rooms since the last call, emptied. */
const takeTold = (team: Team) => team.recordedRooms.told.splice(0);

describe("the account's notification settings", () => {
  it.live(
    "answer the defaults, save whole, touch nobody else's, and tell the person's rooms",
    () =>
      withTeam((team) =>
        Effect.gen(function* () {
          assert.deepStrictEqual(yield* getSettings(team, team.linus), defaults);
          // A second workspace of Linus's, so his rooms are two.
          const other = yield* expectJson(
            yield* team.fetch(
              workspacesPath,
              jsonRequest("POST", team.linus.token, { name: "Other" }),
            ),
            200,
            Workspace,
          );
          takeTold(team);

          const saved = {
            notifyAbout: "all",
            showMessage: false,
            playSound: false,
            notifyReactions: false,
            pausedUntil: "2026-12-08T09:00:00.000Z",
          } as const;
          const answer = yield* expectJson(
            yield* putSettings(team, team.linus, { ...saved, extra: "ignored" }),
            200,
            NotificationSettings,
          );
          assert.deepStrictEqual(answer, { _tag: "NotificationSettings", ...saved });
          assert.deepStrictEqual(yield* getSettings(team, team.linus), answer);
          const told = takeTold(team);
          const expected: RoomCommand = {
            kind: "NotificationSettingsChanged",
            userId: team.linus.user.id,
          };
          assert.deepStrictEqual(
            told.map((entry) => entry.workspaceId).toSorted(),
            [team.workspaceId, other.id].toSorted(),
          );
          for (const entry of told) {
            assert.deepStrictEqual(entry.command, expected);
          }

          // Grace's are still the defaults.
          assert.deepStrictEqual(yield* getSettings(team, team.grace), defaults);
        }),
      ),
    timeout,
  );

  it.live(
    "keep reactions to my messages as stored when an older app saves without them",
    () =>
      withTeam((team) =>
        Effect.gen(function* () {
          const older = { notifyAbout: "all", showMessage: false, playSound: true } as const;
          // Never saved: the default, on.
          const first = yield* expectJson(
            yield* putSettings(team, team.linus, older),
            200,
            NotificationSettings,
          );
          assert.deepStrictEqual(first, {
            _tag: "NotificationSettings",
            ...older,
            notifyReactions: true,
            pausedUntil: null,
          });
          yield* expectJson(
            yield* putSettings(team, team.linus, { ...older, notifyReactions: false }),
            200,
            NotificationSettings,
          );
          // An older app's save leaves it off.
          const later = yield* expectJson(
            yield* putSettings(team, team.linus, { ...older, notifyAbout: "nothing" }),
            200,
            NotificationSettings,
          );
          assert.deepStrictEqual(later, {
            _tag: "NotificationSettings",
            ...older,
            notifyAbout: "nothing",
            notifyReactions: false,
            pausedUntil: null,
          });
          assert.deepStrictEqual(yield* getSettings(team, team.linus), later);
          // Not a boolean: refused.
          const refused = yield* putSettings(team, team.linus, { ...older, notifyReactions: "no" });
          assert.strictEqual(refused.status, 400);
        }),
      ),
    timeout,
  );

  it.live(
    "keep a pause through an older app's save, end it with null, and refuse a time that is not one",
    () =>
      withTeam((team) =>
        Effect.gen(function* () {
          const base = {
            notifyAbout: "all",
            showMessage: true,
            playSound: true,
            notifyReactions: true,
          } as const;
          takeTold(team);
          const paused = yield* expectJson(
            yield* putSettings(team, team.linus, { ...base, pausedUntil: "2026-12-08T09:00:00Z" }),
            200,
            NotificationSettings,
          );
          assert.strictEqual(paused.pausedUntil, "2026-12-08T09:00:00.000Z");
          // Every computer of his hears it, through his workspace's room.
          assert.deepStrictEqual(
            takeTold(team).map((entry) => entry.command),
            [{ kind: "NotificationSettingsChanged", userId: team.linus.user.id }],
          );
          // An older app saves without the field: the pause stays.
          const { notifyReactions: _left, ...older } = base;
          const kept = yield* expectJson(
            yield* putSettings(team, team.linus, { ...older, playSound: false }),
            200,
            NotificationSettings,
          );
          assert.strictEqual(kept.pausedUntil, "2026-12-08T09:00:00.000Z");
          // Not a time, or not in UTC: refused, and nothing changes.
          for (const pausedUntil of [
            "tomorrow",
            "2026-12-08T09:00:00+01:00",
            "2026-02-30T09:00:00Z",
            5,
          ]) {
            yield* expectJson(
              yield* putSettings(team, team.linus, { ...base, pausedUntil }),
              400,
              InvalidWorkspaceRequest,
            );
          }
          assert.strictEqual(
            (yield* getSettings(team, team.linus)).pausedUntil,
            "2026-12-08T09:00:00.000Z",
          );
          // An explicit null ends it.
          const ended = yield* expectJson(
            yield* putSettings(team, team.linus, { ...base, pausedUntil: null }),
            200,
            NotificationSettings,
          );
          assert.isNull(ended.pausedUntil);
          // Grace's are her own.
          assert.isNull((yield* getSettings(team, team.grace)).pausedUntil);
        }),
      ),
    timeout,
  );

  it.live(
    "refuse a bad body and a missing content type, and tell nobody",
    () =>
      withTeam((team) =>
        Effect.gen(function* () {
          takeTold(team);
          for (const body of [
            {},
            { notifyAbout: "everything", showMessage: true, playSound: true },
            { notifyAbout: "all", showMessage: "yes", playSound: true },
            { notifyAbout: "all", showMessage: true },
            null,
          ]) {
            yield* expectJson(
              yield* putSettings(team, team.linus, body),
              400,
              InvalidWorkspaceRequest,
            );
          }
          yield* expectJson(
            yield* team.fetch(notificationSettingsPath, {
              method: "PUT",
              headers: bearer(team.linus.token),
              body: JSON.stringify({ notifyAbout: "all", showMessage: true, playSound: true }),
            }),
            400,
            InvalidWorkspaceRequest,
          );
          assert.deepStrictEqual(yield* getSettings(team, team.linus), defaults);
          assert.deepStrictEqual(takeTold(team), []);
        }),
      ),
    timeout,
  );
});

describe("the account routes without a database or credentials", () => {
  it.effect("answer 503: SignInUnavailable first, then WorkspacesUnavailable", () =>
    Effect.gen(function* () {
      for (const init of [
        {},
        {
          method: "PUT",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ notifyAbout: "all", showMessage: true, playSound: true }),
        },
      ]) {
        yield* expectJson(
          yield* makeTestFetch(Auth.unavailable)(notificationSettingsPath, init),
          503,
          SignInUnavailable,
        );
        yield* expectJson(
          yield* makeTestFetch(fakeSignedInAuth)(notificationSettingsPath, init),
          503,
          WorkspacesUnavailable,
        );
      }
    }),
  );

  it.effect(
    "answer 401 without credentials, and 404 for another method or path",
    () =>
      Effect.gen(function* () {
        const fetch = makeTestFetch(fakeNotSignedInAuth);
        yield* expectJson(yield* fetch(notificationSettingsPath), 401, NotSignedIn);
        yield* expectJson(
          yield* fetch(notificationSettingsPath, {
            method: "PUT",
            headers: { "content-type": "application/json" },
            body: "{}",
          }),
          401,
          NotSignedIn,
        );
        for (const method of ["POST", "PATCH", "DELETE"]) {
          const response = yield* makeTestFetch(fakeSignedInAuth)(notificationSettingsPath, {
            method,
            headers: { "content-type": "application/json" },
            body: "{}",
          });
          assert.strictEqual(response.status, 404, method);
        }
        const trailing = yield* makeTestFetch(fakeSignedInAuth)(`${notificationSettingsPath}/`);
        assert.strictEqual(trailing.status, 404);
      }),
    timeout,
  );
});

describe("a channel's own notification setting", () => {
  it.live(
    "is saved for the person only, comes with the sequences, and tells only their own apps",
    () =>
      withTeam((team) =>
        Effect.gen(function* () {
          const generalId = yield* generalOf(team);
          assert.strictEqual(yield* settingIn(team, team.linus, generalId), "usual");
          takeTold(team);
          const answer = yield* expectJson(
            yield* setNotify(team, team.linus, generalId, { setting: "nothing" }),
            200,
            ChannelNotifySaved,
          );
          assert.deepStrictEqual(answer, {
            _tag: "ChannelNotifySaved",
            channelId: generalId,
            setting: "nothing",
          });
          assert.deepStrictEqual(
            takeTold(team).map((entry) => entry.command),
            [
              {
                kind: "ChannelNotifyChanged",
                userId: team.linus.user.id,
                channelId: generalId,
                setting: "nothing",
              },
            ],
          );
          assert.strictEqual(yield* settingIn(team, team.linus, generalId), "nothing");
          assert.strictEqual(yield* settingIn(team, team.grace, generalId), "usual");

          // A conversation has one too.
          const opened = yield* expectJson(
            yield* team.fetch(
              conversationsPath(team.workspaceId),
              jsonRequest("POST", team.linus.token, { userIds: [team.ada.user.id] }),
            ),
            200,
            OpenedConversation,
          );
          const conversationId = opened.conversation.id;
          yield* expectJson(
            yield* setNotify(team, team.linus, conversationId, { setting: "all" }),
            200,
            ChannelNotifySaved,
          );
          assert.strictEqual(yield* settingIn(team, team.linus, conversationId), "all");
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
            yield* setNotify(team, team.linus, news.id, { setting: "all" }),
            403,
            WorkspaceActionNotAllowed,
          );
          assert.strictEqual(
            refused.message,
            "Join this channel before you change its notifications.",
          );
          const generalId = yield* generalOf(team);
          for (const body of [{}, { setting: "loud" }, { setting: 1 }, null]) {
            yield* expectJson(
              yield* setNotify(team, team.linus, generalId, body),
              400,
              InvalidWorkspaceRequest,
            );
          }
          yield* expectJson(
            yield* team.fetch(channelNotifyPath(team.workspaceId, generalId), {
              method: "PUT",
              headers: bearer(team.linus.token),
              body: JSON.stringify({ setting: "all" }),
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
    "answers 404 in the channel routes' order, before the body",
    () =>
      withTeam((team) =>
        Effect.gen(function* () {
          const generalId = yield* generalOf(team);
          yield* expectJson(
            yield* setNotify(team, team.eve, generalId, { nonsense: true }),
            404,
            WorkspaceNotFound,
          );
          const first = yield* setNotify(team, team.linus, crypto.randomUUID(), {
            setting: "all",
          });
          const notFoundBody = yield* bodyText(first.clone());
          yield* expectJson(first, 404, ChannelNotFound);
          for (const channelId of [crypto.randomUUID(), "not-a-uuid"]) {
            const response = yield* setNotify(team, team.linus, channelId, { nonsense: true });
            assert.strictEqual(response.status, 404, channelId);
            assert.strictEqual(yield* bodyText(response), notFoundBody, channelId);
          }
          // A guest is refused a channel she is not in the same way.
          yield* expectJson(
            yield* setNotify(team, team.mary, generalId, { setting: "all" }),
            404,
            ChannelNotFound,
          );
          // And another method on the path is no route at all.
          const get = yield* team.fetch(channelNotifyPath(team.workspaceId, generalId), {
            headers: bearer(team.linus.token),
          });
          assert.strictEqual(get.status, 404);
        }),
      ),
    timeout,
  );
});
