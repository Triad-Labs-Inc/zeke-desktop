import { assert, describe, it } from "@effect/vitest";
import { makeSavedRemindersDueForTests } from "@zeke/db/testing";
import {
  Channel,
  channelMemberPath,
  channelMembersPath,
  InvalidWorkspaceRequest,
  MessageNotFound,
  MessagePage,
  messageSavePath,
  messagesByPositionPath,
  SavedItem,
  SavedItemNotFound,
  savedItemPath,
  SavedItemsDueCount,
  savedItemsDueCountPath,
  SavedItemsList,
  workspaceChannelsPath,
  workspaceSavedItemsPath,
} from "@zeke/shared";
import { Effect } from "effect";
import type { RoomCommand } from "../src/live/roomProtocol.ts";
import { Push } from "../src/Push.ts";
import { Rooms } from "../src/Rooms.ts";
import { SavedItems } from "../src/SavedItems.ts";
import { savedReminderSweep } from "../src/savedReminderSweep.ts";
import { generalOf, makeConsumer, registerNew, saveSettings, send } from "./pushTestKit.ts";
import type { TestSession } from "./testBetterAuth.ts";
import {
  bearer,
  expectJson,
  jsonHeaders,
  jsonRequest,
  onDatabase,
  type Team,
  timeout,
  withTeam,
} from "./testRoutes.ts";

/**
 * The "Save for later" routes and the reminder sweep, against the real
 * local Postgres with real sessions (see `testRoutes.ts`): Ada owns the
 * team, Grace is an admin, Linus a member, Mary a guest, Eve outside it.
 */

const save = (
  team: Team,
  session: TestSession,
  channelId: string,
  messageId: string,
  body?: unknown,
) =>
  team.fetch(messageSavePath(team.workspaceId, channelId, messageId), {
    method: "PUT",
    headers: jsonHeaders(session.token),
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });

const saved = (team: Team, session: TestSession, path?: string) =>
  Effect.flatMap(
    team.fetch(path ?? workspaceSavedItemsPath(team.workspaceId), {
      headers: bearer(session.token),
    }),
    (response) => expectJson(response, 200, SavedItemsList),
  );

const dueCount = (team: Team, session: TestSession) =>
  Effect.flatMap(
    team.fetch(savedItemsDueCountPath(team.workspaceId), { headers: bearer(session.token) }),
    (response) => expectJson(response, 200, SavedItemsDueCount),
  );

const takeTold = (team: Team): Array<RoomCommand> =>
  team.recordedRooms.told.splice(0).map((entry) => entry.command);

const inAnHour = () => new Date(Date.now() + 60 * 60 * 1000).toISOString();

/** The reminder sweep over the team's database, scoped to its workspace. */
const sweep = (team: Team) =>
  savedReminderSweep(
    SavedItems.fromDatabase(team.database, { onlyWorkspaceIds: [team.workspaceId] }),
  ).pipe(Effect.provideService(Rooms, team.rooms), Effect.provideService(Push, team.push));

describe("the saved item routes", () => {
  it.live(
    "save, list, change and remove one person's items, telling only their own connections",
    () =>
      withTeam((team) =>
        Effect.gen(function* () {
          const general = yield* generalOf(team);
          const messageId = yield* send(team, team.linus, general, "read this later");
          takeTold(team);

          const item = yield* expectJson(
            yield* save(team, team.ada, general, messageId),
            200,
            SavedItem,
          );
          assert.strictEqual(item.status, "in_progress");
          assert.strictEqual(item.text, "read this later");
          assert.strictEqual(item.channelName, "general");
          assert.strictEqual(item.author?.name, "Linus");
          assert.deepStrictEqual(takeTold(team), [
            {
              kind: "SavedItemsChanged",
              userId: team.ada.user.id,
              dueCount: 0,
              remindedItemId: null,
            },
          ]);

          // The page by position marks it saved for Ada alone.
          const pageOf = (session: TestSession) =>
            Effect.flatMap(
              team.fetch(messagesByPositionPath(team.workspaceId, general), {
                headers: bearer(session.token),
              }),
              (response) => expectJson(response, 200, MessagePage),
            );
          const forAda = yield* pageOf(team.ada);
          assert.isTrue(forAda.messages.find((message) => message.id === messageId)?.isSaved);
          const forLinus = yield* pageOf(team.linus);
          assert.isUndefined(
            forLinus.messages.find((message) => message.id === messageId)?.isSaved,
          );

          let list = yield* saved(team, team.ada);
          assert.deepStrictEqual(
            list.items.map((listed) => listed.id),
            [item.id],
          );
          assert.deepStrictEqual(list.counts, { inProgress: 1, archived: 0, completed: 0, due: 0 });
          assert.lengthOf((yield* saved(team, team.linus)).items, 0);

          // Linus cannot touch Ada's item.
          yield* expectJson(
            yield* team.fetch(
              savedItemPath(team.workspaceId, item.id),
              jsonRequest("PATCH", team.linus.token, { status: "completed" }),
            ),
            404,
            SavedItemNotFound,
          );
          yield* expectJson(
            yield* team.fetch(savedItemPath(team.workspaceId, item.id), {
              method: "DELETE",
              headers: jsonHeaders(team.linus.token),
            }),
            404,
            SavedItemNotFound,
          );

          const remindAt = inAnHour();
          const changed = yield* expectJson(
            yield* team.fetch(
              savedItemPath(team.workspaceId, item.id),
              jsonRequest("PATCH", team.ada.token, { status: "completed", remindAt }),
            ),
            200,
            SavedItem,
          );
          assert.strictEqual(changed.status, "completed");
          assert.isNotNull(changed.remindAt);
          list = yield* saved(
            team,
            team.ada,
            workspaceSavedItemsPath(team.workspaceId, { status: "completed" }),
          );
          assert.lengthOf(list.items, 1);

          // An empty patch, or a reminder long past, is refused.
          yield* expectJson(
            yield* team.fetch(
              savedItemPath(team.workspaceId, item.id),
              jsonRequest("PATCH", team.ada.token, {}),
            ),
            400,
            InvalidWorkspaceRequest,
          );
          yield* expectJson(
            yield* team.fetch(
              savedItemPath(team.workspaceId, item.id),
              jsonRequest("PATCH", team.ada.token, { remindAt: "2020-01-01T00:00:00Z" }),
            ),
            400,
            InvalidWorkspaceRequest,
          );

          takeTold(team);
          const removed = yield* expectJson(
            yield* team.fetch(savedItemPath(team.workspaceId, item.id), {
              method: "DELETE",
              headers: jsonHeaders(team.ada.token),
            }),
            200,
            SavedItemsDueCount,
          );
          assert.deepStrictEqual(removed, {
            _tag: "SavedItemsDueCount",
            dueCount: 0,
            inProgressCount: 0,
          });
          assert.deepStrictEqual(
            takeTold(team).map((command) => command.kind),
            ["SavedItemsChanged"],
          );

          // Saved again, then unsaved through its message.
          yield* expectJson(yield* save(team, team.ada, general, messageId, {}), 200, SavedItem);
          const unsaved = yield* expectJson(
            yield* team.fetch(messageSavePath(team.workspaceId, general, messageId), {
              method: "DELETE",
              headers: jsonHeaders(team.ada.token),
            }),
            200,
            SavedItemsDueCount,
          );
          assert.strictEqual(unsaved.inProgressCount, 0);
        }),
      ),
    timeout,
  );

  it.live(
    "refuse what the person may not read, and malformed requests",
    () =>
      withTeam((team) =>
        Effect.gen(function* () {
          const secret = yield* expectJson(
            yield* team.fetch(
              workspaceChannelsPath(team.workspaceId),
              jsonRequest("POST", team.grace.token, { name: "secret", visibility: "private" }),
            ),
            200,
            Channel,
          );
          const hidden = yield* send(team, team.grace, secret.id, "private");
          // Linus is not in it: the channel is not found for him.
          const outside = yield* save(team, team.linus, secret.id, hidden);
          assert.strictEqual(outside.status, 404);
          // A message of another channel is the one 404.
          const general = yield* generalOf(team);
          yield* expectJson(yield* save(team, team.grace, general, hidden), 404, MessageNotFound);
          yield* expectJson(
            yield* save(team, team.grace, secret.id, hidden, { remindAt: "soon" }),
            400,
            InvalidWorkspaceRequest,
          );
          const noJson = yield* team.fetch(messageSavePath(team.workspaceId, secret.id, hidden), {
            method: "PUT",
            headers: bearer(team.grace.token),
          });
          yield* expectJson(noJson, 400, InvalidWorkspaceRequest);
          const badQuery = yield* team.fetch(
            `${workspaceSavedItemsPath(team.workspaceId)}?status=done`,
            { headers: bearer(team.grace.token) },
          );
          yield* expectJson(badQuery, 400, InvalidWorkspaceRequest);
          const eve = yield* team.fetch(workspaceSavedItemsPath(team.workspaceId), {
            headers: bearer(team.eve.token),
          });
          assert.strictEqual(eve.status, 404);
        }),
      ),
    timeout,
  );
});

describe("the reminder sweep", () => {
  it.live(
    "tells the owner and pushes their phone once per due reminder, skipping one out of reach",
    () =>
      withTeam((team) =>
        Effect.gen(function* () {
          const general = yield* generalOf(team);
          const secret = yield* expectJson(
            yield* team.fetch(
              workspaceChannelsPath(team.workspaceId),
              jsonRequest("POST", team.grace.token, { name: "secret", visibility: "private" }),
            ),
            200,
            Channel,
          );
          const messageId = yield* send(team, team.linus, general, "ship the release");
          const token = yield* registerNew(team, team.ada);
          const item = yield* expectJson(
            yield* save(team, team.ada, general, messageId, { remindAt: inAnHour() }),
            200,
            SavedItem,
          );
          // Linus saves a message of Grace's private channel, then is taken out.
          const addLinus = yield* team.fetch(
            channelMembersPath(team.workspaceId, secret.id),
            jsonRequest("POST", team.grace.token, { userId: team.linus.user.id }),
          );
          assert.strictEqual(addLinus.status, 200);
          const hidden = yield* send(team, team.grace, secret.id, "private plans");
          const linusItem = yield* expectJson(
            yield* save(team, team.linus, secret.id, hidden, { remindAt: inAnHour() }),
            200,
            SavedItem,
          );
          const removeLinus = yield* team.fetch(
            channelMemberPath(team.workspaceId, secret.id, team.linus.user.id),
            { method: "DELETE", headers: jsonHeaders(team.grace.token) },
          );
          assert.strictEqual(removeLinus.status, 200);
          yield* onDatabase(team.database, makeSavedRemindersDueForTests([item.id, linusItem.id]));
          assert.deepStrictEqual(yield* dueCount(team, team.linus), {
            _tag: "SavedItemsDueCount",
            dueCount: 0,
            inProgressCount: 0,
          });
          assert.lengthOf((yield* saved(team, team.linus)).items, 0);
          assert.strictEqual((yield* dueCount(team, team.ada)).dueCount, 1);
          takeTold(team);
          team.pushJobs.splice(0);

          const counts = yield* sweep(team);
          assert.deepStrictEqual(counts, { claimed: 2, delivered: 1, failed: false });
          assert.deepStrictEqual(takeTold(team), [
            {
              kind: "SavedItemsChanged",
              userId: team.ada.user.id,
              dueCount: 1,
              remindedItemId: item.id,
            },
          ]);
          assert.lengthOf(team.pushJobs, 1);
          const firstJob = team.pushJobs[0];
          if (firstJob?.kind !== "saved_reminder") {
            assert.fail("expected a saved_reminder push job");
          }
          assert.strictEqual(firstJob.workspaceId, team.workspaceId);
          assert.strictEqual(firstJob.userId, team.ada.user.id);
          assert.strictEqual(firstJob.savedItemId, item.id);
          assert.strictEqual(firstJob.channelId, general);
          assert.strictEqual(firstJob.messageId, messageId);
          assert.isString(firstJob.remindedAt);
          const consumer = yield* makeConsumer(team);
          yield* consumer.deliverQueued;
          assert.lengthOf(consumer.requests, 1);
          assert.strictEqual(consumer.requests[0]?.token, token);
          assert.deepStrictEqual(consumer.requests[0]?.body.aps.alert, {
            title: "Reminder · # general",
            subtitle: "Team",
            body: "Linus: ship the release",
          });
          assert.strictEqual(consumer.requests[0]?.collapseId, `saved:${item.id}`);

          // Never twice.
          team.pushJobs.splice(0);
          assert.deepStrictEqual(yield* sweep(team), { claimed: 0, delivered: 0, failed: false });
          assert.deepStrictEqual(team.pushJobs, []);
        }),
      ),
    timeout,
  );

  it.live(
    "holds a reminder's push while notifications are paused, or once it is completed",
    () =>
      withTeam((team) =>
        Effect.gen(function* () {
          const general = yield* generalOf(team);
          const messageId = yield* send(team, team.linus, general, "later");
          yield* registerNew(team, team.ada);
          const item = yield* expectJson(
            yield* save(team, team.ada, general, messageId, { remindAt: inAnHour() }),
            200,
            SavedItem,
          );
          yield* saveSettings(team, team.ada, {
            pausedUntil: new Date(Date.now() + 60 * 60 * 1000).toISOString(),
          });
          yield* onDatabase(team.database, makeSavedRemindersDueForTests([item.id]));
          team.pushJobs.splice(0);
          yield* sweep(team);
          assert.lengthOf(team.pushJobs, 1);
          const consumer = yield* makeConsumer(team);
          yield* consumer.deliverQueued;
          assert.deepStrictEqual(consumer.requests, []);

          // Unpaused, a reminder of a completed item still pushes nothing.
          yield* saveSettings(team, team.ada, { pausedUntil: null });
          const job = team.pushJobs[0];
          yield* expectJson(
            yield* team.fetch(
              savedItemPath(team.workspaceId, item.id),
              jsonRequest("PATCH", team.ada.token, { status: "completed" }),
            ),
            200,
            SavedItem,
          );
          team.pushJobs.splice(0);
          if (job !== undefined) {
            team.pushJobs.push(job);
          }
          yield* consumer.deliverQueued;
          assert.deepStrictEqual(consumer.requests, []);

          // Snoozing a claimed reminder and firing a replacement claim leaves an
          // older delayed job unable to deliver a second alert.
          const messageId2 = yield* send(team, team.linus, general, "snooze me");
          const item2 = yield* expectJson(
            yield* save(team, team.ada, general, messageId2, { remindAt: inAnHour() }),
            200,
            SavedItem,
          );
          yield* onDatabase(team.database, makeSavedRemindersDueForTests([item2.id]));
          team.pushJobs.splice(0);
          yield* sweep(team);
          assert.lengthOf(team.pushJobs, 1);
          const staleJob = team.pushJobs[0];
          yield* expectJson(
            yield* team.fetch(
              savedItemPath(team.workspaceId, item2.id),
              jsonRequest("PATCH", team.ada.token, { remindAt: inAnHour() }),
            ),
            200,
            SavedItem,
          );
          yield* consumer.deliverQueued;
          assert.deepStrictEqual(consumer.requests, []);

          // Even after the replacement reminder becomes due and is claimed,
          // the older job's remindedAt no longer matches so it sends nothing.
          yield* onDatabase(team.database, makeSavedRemindersDueForTests([item2.id]));
          team.pushJobs.splice(0);
          yield* sweep(team);
          assert.lengthOf(team.pushJobs, 1);
          team.pushJobs.splice(0);
          if (staleJob !== undefined) {
            team.pushJobs.push(staleJob);
          }
          yield* consumer.deliverQueued;
          assert.deepStrictEqual(consumer.requests, []);

          // Unstorable years on remindAt or cursors answer 400 rather than 503.
          const badYear = yield* save(team, team.ada, general, messageId2, {
            remindAt: "0000-06-01T00:00:00.000Z",
          });
          assert.strictEqual(badYear.status, 400);
          const badCursor = yield* team.fetch(
            `${workspaceSavedItemsPath(team.workspaceId)}?cursor=infinity~0000-01-01T00:00:00Z~${item2.id}`,
            { headers: { authorization: `Bearer ${team.ada.token}` } },
          );
          assert.strictEqual(badCursor.status, 400);

          // A queue send failure releases the claim so the next sweep retries and delivers it.
          const messageId3 = yield* send(team, team.linus, general, "retry queue send");
          const item3 = yield* expectJson(
            yield* save(team, team.ada, general, messageId3, { remindAt: inAnHour() }),
            200,
            SavedItem,
          );
          yield* onDatabase(team.database, makeSavedRemindersDueForTests([item3.id]));
          takeTold(team);
          const failingPush = Push.of({
            ...Push.none,
            savedReminder: () => Effect.succeed(false),
          });
          const failedRun = yield* savedReminderSweep(
            SavedItems.fromDatabase(team.database, { onlyWorkspaceIds: [team.workspaceId] }),
          ).pipe(
            Effect.provideService(Rooms, team.rooms),
            Effect.provideService(Push, failingPush),
          );
          assert.deepStrictEqual(failedRun, { claimed: 1, delivered: 0, failed: true });
          assert.deepStrictEqual(takeTold(team), []);
          team.pushJobs.splice(0);
          const retriedRun = yield* sweep(team);
          assert.deepStrictEqual(retriedRun, { claimed: 1, delivered: 1, failed: false });
          assert.lengthOf(team.pushJobs, 1);
        }),
      ),
    timeout,
  );
});
