import { assert, describe, it } from "@effect/vitest";
import { makeSavedRemindersDueForTests } from "@zeke/db/testing";
import {
  InboxItemRead,
  InboxMarkedAllRead,
  InboxPage,
  InvalidWorkspaceRequest,
  MessageNotFound,
  messageSavePath,
  SavedItem,
  savedItemPath,
  workspaceInboxMarkAllReadPath,
  workspaceInboxPath,
  workspaceInboxReadPath,
} from "@zeke/shared";
import { personToken } from "@zeke/shared/mentionTokens";
import { DateTime, Effect } from "effect";
import type { RoomCommand } from "../src/live/roomProtocol.ts";
import { Push } from "../src/Push.ts";
import { Rooms } from "../src/Rooms.ts";
import { SavedItems } from "../src/SavedItems.ts";
import { savedReminderSweep } from "../src/savedReminderSweep.ts";
import { generalOf, send } from "./pushTestKit.ts";
import type { TestSession } from "./testBetterAuth.ts";
import {
  bearer,
  expectJson,
  jsonRequest,
  onDatabase,
  type Team,
  timeout,
  withTeam,
} from "./testRoutes.ts";

/**
 * Saved reminders over the Inbox routes, against the real local Postgres:
 * the sweep brings one in and tells its owner alone, a build that does not
 * ask gets the answers it always got, and reading, completing and snoozing.
 */

const withReminders = { includeSavedReminders: true } as const;

/** The Inbox's answer as the text on the wire. */
const inboxText = (
  team: Team,
  session: TestSession,
  options: Parameters<typeof workspaceInboxPath>[1] = {},
) =>
  Effect.gen(function* () {
    const response = yield* team.fetch(workspaceInboxPath(team.workspaceId, options), {
      headers: bearer(session.token),
    });
    assert.strictEqual(response.status, 200);
    return yield* Effect.promise(() => response.text());
  });

const inbox = (team: Team, session: TestSession) =>
  Effect.flatMap(
    team.fetch(workspaceInboxPath(team.workspaceId, withReminders), {
      headers: bearer(session.token),
    }),
    (response) => expectJson(response, 200, InboxPage),
  );

const markRead = (team: Team, session: TestSession, body: unknown) =>
  team.fetch(workspaceInboxReadPath(team.workspaceId), jsonRequest("POST", session.token, body));

const markAllRead = (
  team: Team,
  session: TestSession,
  options: Parameters<typeof workspaceInboxMarkAllReadPath>[1] = {},
) =>
  Effect.flatMap(
    team.fetch(
      workspaceInboxMarkAllReadPath(team.workspaceId, options),
      jsonRequest("POST", session.token, undefined),
    ),
    (response) => expectJson(response, 200, InboxMarkedAllRead),
  );

const patch = (team: Team, session: TestSession, savedItemId: string, body: unknown) =>
  Effect.flatMap(
    team.fetch(
      savedItemPath(team.workspaceId, savedItemId),
      jsonRequest("PATCH", session.token, body),
    ),
    (response) => expectJson(response, 200, SavedItem),
  );

const inAnHour = () => new Date(Date.now() + 60 * 60 * 1000).toISOString();

/** The reminder of `savedItemId` comes due, and the sweep runs. */
const fire = (team: Team, savedItemId: string) =>
  Effect.gen(function* () {
    yield* onDatabase(team.database, makeSavedRemindersDueForTests([savedItemId]));
    yield* savedReminderSweep(
      SavedItems.fromDatabase(team.database, { onlyWorkspaceIds: [team.workspaceId] }),
    ).pipe(Effect.provideService(Rooms, team.rooms), Effect.provideService(Push, team.push));
  });

const takeTold = (team: Team): Array<RoomCommand> =>
  team.recordedRooms.told.splice(0).map((entry) => entry.command);

describe("saved reminders over the Inbox routes", () => {
  it.live(
    "come in when the sweep fires them, and change nothing for a build that does not ask",
    () =>
      withTeam((team) =>
        Effect.gen(function* () {
          const channelId = yield* generalOf(team);
          const messageId = yield* send(team, team.linus, channelId, "ship the release");
          yield* send(team, team.linus, channelId, `${personToken(team.ada.user.id)} hello`);
          const item = yield* expectJson(
            yield* team.fetch(
              messageSavePath(team.workspaceId, channelId, messageId),
              jsonRequest("PUT", team.ada.token, { remindAt: inAnHour() }),
            ),
            200,
            SavedItem,
          );
          const asks = [
            {},
            { unreadsOnly: true },
            { filter: "mentions" },
            { includeDocs: true, includePublicDocLinks: true },
          ] as const;
          const before = yield* Effect.forEach(asks, (ask) => inboxText(team, team.ada, ask));
          takeTold(team);

          yield* fire(team, item.id);
          // The owner's own connections hear it, which is what reads the Inbox again.
          assert.deepStrictEqual(takeTold(team), [
            {
              kind: "SavedItemsChanged",
              userId: team.ada.user.id,
              dueCount: 1,
              remindedItemId: item.id,
            },
          ]);
          assert.deepStrictEqual(
            yield* Effect.forEach(asks, (ask) => inboxText(team, team.ada, ask)),
            before,
          );

          const page = yield* inbox(team, team.ada);
          assert.strictEqual(page.unreadCount, 2);
          const [first] = page.items;
          if (first?.["_tag"] !== "InboxSavedReminder") {
            assert.fail("expected the saved reminder first");
          }
          assert.deepInclude(first, {
            itemKey: `saved_reminder:${messageId}`,
            isUnread: true,
            savedItemId: item.id,
            channelId,
            messageId,
            excerpt: "ship the release",
            docShared: null,
          });
          assert.deepStrictEqual((yield* inbox(team, team.linus)).items, []);

          // The counts after a mark follow the same rule.
          const mention = page.items[1];
          assert.strictEqual(mention?.["_tag"], "InboxMention");
          if (mention?.["_tag"] === "InboxMention") {
            const body = { kind: "mention", channelId, messageId: mention.messageId };
            for (const [asked, unreadCount] of [
              [{}, 0],
              [withReminders, 1],
            ] as const) {
              assert.deepStrictEqual(
                yield* expectJson(
                  yield* markRead(team, team.ada, { ...body, ...asked }),
                  200,
                  InboxItemRead,
                ),
                {
                  _tag: "InboxItemRead",
                  kind: "mention",
                  channelId: mention.channelId,
                  messageId: mention.messageId,
                  unreadCount,
                },
              );
            }
          }
          assert.strictEqual((yield* markAllRead(team, team.ada)).unreadCount, 0);
          assert.strictEqual((yield* inbox(team, team.ada)).unreadCount, 0);
        }),
      ),
    timeout,
  );

  it.live(
    "are read one by one or all at once, unread when they fire again, and gone once completed",
    () =>
      withTeam((team) =>
        Effect.gen(function* () {
          const channelId = yield* generalOf(team);
          const messageId = yield* send(team, team.linus, channelId, "remember");
          const item = yield* expectJson(
            yield* team.fetch(
              messageSavePath(team.workspaceId, channelId, messageId),
              jsonRequest("PUT", team.ada.token, { remindAt: inAnHour() }),
            ),
            200,
            SavedItem,
          );
          const body = { kind: "saved_reminder", channelId, messageId };
          // Not fired yet, and never someone else's.
          yield* expectJson(yield* markRead(team, team.ada, body), 404, MessageNotFound);
          yield* fire(team, item.id);
          yield* expectJson(yield* markRead(team, team.linus, body), 404, MessageNotFound);
          takeTold(team);
          const marked = yield* expectJson(
            yield* markRead(team, team.ada, body),
            200,
            InboxItemRead,
          );
          assert.deepInclude(marked, { kind: "saved_reminder", messageId, unreadCount: 0 });
          assert.deepStrictEqual(takeTold(team), [
            { kind: "InboxChanged", userId: team.ada.user.id },
          ]);
          assert.isFalse((yield* inbox(team, team.ada)).items[0]?.isUnread);

          yield* patch(team, team.ada, item.id, { remindAt: inAnHour() });
          assert.deepStrictEqual((yield* inbox(team, team.ada)).items, []);
          yield* fire(team, item.id);
          const again = yield* inbox(team, team.ada);
          assert.strictEqual(again.unreadCount, 1);
          const firedAt = again.items[0]?.activityAt ?? DateTime.makeUnsafe(0);
          // A screen that still shows an earlier one marks that one alone.
          const late = yield* expectJson(
            yield* markRead(team, team.ada, {
              ...body,
              remindedAt: DateTime.formatIso(DateTime.subtract(firedAt, { minutes: 1 })),
            }),
            200,
            InboxItemRead,
          );
          assert.strictEqual(late.unreadCount, 1);
          yield* expectJson(
            yield* markRead(team, team.ada, { ...body, remindedAt: "soon" }),
            400,
            InvalidWorkspaceRequest,
          );
          assert.strictEqual((yield* markAllRead(team, team.ada, withReminders)).unreadCount, 0);
          assert.isFalse((yield* inbox(team, team.ada)).items[0]?.isUnread);

          yield* patch(team, team.ada, item.id, { status: "completed" });
          assert.deepStrictEqual((yield* inbox(team, team.ada)).items, []);
        }),
      ),
    timeout,
  );

  it.live(
    "are asked for with a 1 alone",
    () =>
      withTeam((team) =>
        Effect.gen(function* () {
          const list = workspaceInboxPath(team.workspaceId);
          const markAll = workspaceInboxMarkAllReadPath(team.workspaceId);
          for (const query of [
            "includeSavedReminders=true",
            "includeSavedReminders=0",
            "includeSavedReminders=",
            "includeSavedReminders=1&includeSavedReminders=1",
          ]) {
            yield* expectJson(
              yield* team.fetch(`${list}?${query}`, { headers: bearer(team.ada.token) }),
              400,
              InvalidWorkspaceRequest,
            );
            yield* expectJson(
              yield* team.fetch(
                `${markAll}?${query}`,
                jsonRequest("POST", team.ada.token, undefined),
              ),
              400,
              InvalidWorkspaceRequest,
            );
          }
        }),
      ),
    timeout,
  );
});
