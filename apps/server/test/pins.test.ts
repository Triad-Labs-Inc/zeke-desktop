import { assert, describe, it } from "@effect/vitest";
import {
  Channel,
  ChannelArchived,
  ChannelList,
  channelPinsPath,
  InvalidWorkspaceRequest,
  MessageChanges,
  MessageNotFound,
  MessagePage,
  messagePinPath,
  messagesByPositionPath,
  messagesChangedAfterPath,
  PinLimitReached,
  PinMessageResult,
  PinnedMessagesList,
  SearchResults,
  workspaceChannelsPath,
  WorkspaceActionNotAllowed,
  workspaceSearchPath,
} from "@zeke/shared";
import { maxPinnedMessagesPerChannel } from "@zeke/shared/pinRules";
import { insertMessagesForTests, setChannelArchivedForTests } from "@zeke/db/testing";
import { Effect, Predicate } from "effect";
import type { RoomCommand } from "../src/live/roomProtocol.ts";
import { generalOf, send } from "./pushTestKit.ts";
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
 * The pin routes, against the real local Postgres with real sessions (see
 * `testRoutes.ts`): Ada owns the team, Grace is an admin, Linus a member,
 * Mary a guest, Eve outside it.
 */

const pinPath = (team: Team, channelId: string, messageId: string) =>
  messagePinPath(team.workspaceId, channelId, messageId);

const setPin = (
  team: Team,
  session: TestSession,
  channelId: string,
  messageId: string,
  on = true,
) =>
  team.fetch(pinPath(team, channelId, messageId), {
    method: on ? "PUT" : "DELETE",
    headers: jsonHeaders(session.token),
  });

const pins = (team: Team, session: TestSession, channelId: string, path?: string) =>
  Effect.flatMap(
    team.fetch(path ?? channelPinsPath(team.workspaceId, channelId), {
      headers: bearer(session.token),
    }),
    (response) => expectJson(response, 200, PinnedMessagesList),
  );

const createChannel = (team: Team, session: TestSession, name: string, visibility: string) =>
  Effect.flatMap(
    team.fetch(
      workspaceChannelsPath(team.workspaceId),
      jsonRequest("POST", session.token, { name, visibility }),
    ),
    (response) => expectJson(response, 200, Channel),
  );

const idsOf = (results: SearchResults) =>
  results.hits.map((hit) => (Predicate.isTagged(hit, "SearchMessageHit") ? hit.messageId : ""));

const takeTold = (team: Team): Array<RoomCommand> =>
  team.recordedRooms.told.splice(0).map((entry) => entry.command);

describe("the pin routes", () => {
  it.live(
    "pin and unpin a message, list the pins, mark the message and tell the channel",
    () =>
      withTeam((team) =>
        Effect.gen(function* () {
          const general = yield* generalOf(team);
          const messageId = yield* send(team, team.linus, general, "ship it");
          takeTold(team);

          const pinned = yield* expectJson(
            yield* setPin(team, team.linus, general, messageId),
            200,
            PinMessageResult,
          );
          assert.isTrue(pinned.pinned);
          assert.strictEqual(pinned.pinnedCount, 1);
          assert.strictEqual(pinned.pin?.pinnedByName, "Linus");
          const told = takeTold(team);
          assert.deepStrictEqual(
            told.map((command) => command.kind),
            ["MessagesChanged", "PinsChanged"],
          );
          assert.deepStrictEqual(told[1], {
            kind: "PinsChanged",
            channelId: general,
            isPublic: true,
            pinnedCount: 1,
          });

          // Pinning again changes nothing and tells nobody.
          yield* expectJson(
            yield* setPin(team, team.ada, general, messageId),
            200,
            PinMessageResult,
          );
          assert.deepStrictEqual(takeTold(team), []);

          const listed = yield* pins(team, team.ada, general);
          assert.strictEqual(listed.totalCount, 1);
          assert.strictEqual(listed.items[0]?.id, messageId);
          assert.strictEqual(listed.items[0]?.text, "ship it");
          assert.strictEqual(listed.items[0]?.author?.name, "Linus");
          assert.strictEqual(listed.items[0]?.pinnedByName, "Linus");
          assert.isNull(listed.nextCursor);

          // The page by position carries the pin; the page by sequence does not.
          const byPosition = yield* expectJson(
            yield* team.fetch(messagesByPositionPath(team.workspaceId, general), {
              headers: bearer(team.ada.token),
            }),
            200,
            MessagePage,
          );
          const row = byPosition.messages.find((message) => message.id === messageId);
          assert.strictEqual(row?.pinned?.pinnedByName, "Linus");
          // The change catch-up brings the message with its pin.
          const changes = yield* expectJson(
            yield* team.fetch(
              messagesChangedAfterPath(team.workspaceId, general, {
                changedAfter: 0,
                positions: true,
              }),
              { headers: bearer(team.ada.token) },
            ),
            200,
            MessageChanges,
          );
          assert.isNotNull(
            changes.messages.find((message) => message.id === messageId)?.pinned ?? null,
          );
          // The channel list counts it.
          const list = yield* expectJson(
            yield* team.fetch(workspaceChannelsPath(team.workspaceId), {
              headers: bearer(team.ada.token),
            }),
            200,
            ChannelList,
          );
          assert.strictEqual(
            list.channels.find((channel) => channel.id === general)?.pinnedCount,
            1,
          );

          const unpinned = yield* expectJson(
            yield* setPin(team, team.ada, general, messageId, false),
            200,
            PinMessageResult,
          );
          assert.isFalse(unpinned.pinned);
          assert.isNull(unpinned.pin);
          assert.strictEqual(unpinned.pinnedCount, 0);
          assert.deepStrictEqual(
            takeTold(team).map((command) => command.kind),
            ["MessagesChanged", "PinsChanged"],
          );
        }),
      ),
    timeout,
  );

  it.live(
    "let a viewer read the pins but not pin, refuse an archived channel, and refuse outsiders",
    () =>
      withTeam((team) =>
        Effect.gen(function* () {
          const eng = yield* createChannel(team, team.grace, "eng", "public");
          const messageId = yield* send(team, team.grace, eng.id, "plan");
          yield* expectJson(
            yield* setPin(team, team.grace, eng.id, messageId),
            200,
            PinMessageResult,
          );

          // Linus only views it: he reads the pins, but must join to pin.
          assert.strictEqual((yield* pins(team, team.linus, eng.id)).totalCount, 1);
          const refused = yield* expectJson(
            yield* setPin(team, team.linus, eng.id, messageId, false),
            403,
            WorkspaceActionNotAllowed,
          );
          assert.include(refused.message, "Join");

          // Without the JSON content type, nothing happens.
          const noJson = yield* team.fetch(pinPath(team, eng.id, messageId), {
            method: "PUT",
            headers: bearer(team.grace.token),
          });
          yield* expectJson(noJson, 400, InvalidWorkspaceRequest);

          // A message of another channel, or none, is the one 404.
          const general = yield* generalOf(team);
          yield* expectJson(
            yield* setPin(team, team.grace, general, messageId),
            404,
            MessageNotFound,
          );
          yield* expectJson(
            yield* setPin(team, team.grace, eng.id, crypto.randomUUID()),
            404,
            MessageNotFound,
          );
          // Eve is outside the workspace; Mary the guest cannot see the channel.
          const eve = yield* team.fetch(channelPinsPath(team.workspaceId, eng.id), {
            headers: bearer(team.eve.token),
          });
          assert.strictEqual(eve.status, 404);
          const mary = yield* team.fetch(channelPinsPath(team.workspaceId, eng.id), {
            headers: bearer(team.mary.token),
          });
          assert.strictEqual(mary.status, 404);

          // A bad query is a 400.
          const badQuery = yield* team.fetch(`${channelPinsPath(team.workspaceId, eng.id)}?x=1`, {
            headers: bearer(team.grace.token),
          });
          yield* expectJson(badQuery, 400, InvalidWorkspaceRequest);
          const badCursor = yield* team.fetch(
            channelPinsPath(team.workspaceId, eng.id, { cursor: "nope" }),
            { headers: bearer(team.grace.token) },
          );
          yield* expectJson(badCursor, 400, InvalidWorkspaceRequest);

          // Archived: still readable, never pinned or unpinned.
          yield* onDatabase(
            team.database,
            setChannelArchivedForTests({
              workspaceId: team.workspaceId,
              channelId: eng.id,
              archivedAt: new Date(),
            }),
          );
          yield* expectJson(
            yield* setPin(team, team.grace, eng.id, messageId, false),
            403,
            ChannelArchived,
          );
          assert.strictEqual((yield* pins(team, team.linus, eng.id)).totalCount, 1);
        }),
      ),
    timeout,
  );

  it.live(
    "stop at the channel's limit",
    () =>
      withTeam((team) =>
        Effect.gen(function* () {
          const eng = yield* createChannel(team, team.ada, "eng", "public");
          yield* onDatabase(
            team.database,
            insertMessagesForTests({
              workspaceId: team.workspaceId,
              channelId: eng.id,
              authorUserId: team.ada.user.id,
              count: maxPinnedMessagesPerChannel + 1,
            }),
          );
          const first100 = yield* expectJson(
            yield* team.fetch(
              messagesByPositionPath(team.workspaceId, eng.id, { afterPosition: 0, limit: 100 }),
              { headers: bearer(team.ada.token) },
            ),
            200,
            MessagePage,
          );
          const rest = yield* expectJson(
            yield* team.fetch(
              messagesByPositionPath(team.workspaceId, eng.id, {
                afterPosition: first100.messages.at(-1)?.position ?? 0,
                limit: 100,
              }),
              { headers: bearer(team.ada.token) },
            ),
            200,
            MessagePage,
          );
          const ids = [...first100.messages, ...rest.messages].map((message) => message.id);
          assert.lengthOf(ids, maxPinnedMessagesPerChannel + 1);
          for (const id of ids.slice(0, maxPinnedMessagesPerChannel)) {
            yield* expectJson(yield* setPin(team, team.ada, eng.id, id), 200, PinMessageResult);
          }
          yield* expectJson(
            yield* setPin(team, team.ada, eng.id, ids.at(-1) ?? ""),
            409,
            PinLimitReached,
          );
          const first = yield* pins(team, team.linus, eng.id);
          assert.strictEqual(first.totalCount, maxPinnedMessagesPerChannel);
          assert.lengthOf(first.items, 50);
          const second = yield* pins(
            team,
            team.linus,
            eng.id,
            channelPinsPath(team.workspaceId, eng.id, { cursor: first.nextCursor ?? "" }),
          );
          assert.lengthOf(second.items, 50);
          assert.isNull(second.nextCursor);
        }),
      ),
    timeout * 3,
  );
});

describe("search is:pinned", () => {
  it.live(
    "answers pinned=1 with or without words, in a channel too, and says whether each hit is pinned",
    () =>
      withTeam((team) =>
        Effect.gen(function* () {
          const general = yield* generalOf(team);
          const pinnedId = yield* send(team, team.linus, general, "release notes");
          yield* send(team, team.linus, general, "release party");
          yield* expectJson(
            yield* setPin(team, team.linus, general, pinnedId),
            200,
            PinMessageResult,
          );
          const search = (options: Parameters<typeof workspaceSearchPath>[1]) =>
            Effect.flatMap(
              team.fetch(workspaceSearchPath(team.workspaceId, options), {
                headers: bearer(team.ada.token),
              }),
              (response) => expectJson(response, 200, SearchResults),
            );
          assert.deepStrictEqual(idsOf(yield* search({ pinned: true })), [pinnedId]);
          assert.deepStrictEqual(idsOf(yield* search({ pinned: true, channelId: general })), [
            pinnedId,
          ]);
          assert.deepStrictEqual(idsOf(yield* search({ q: "release", pinned: true })), [pinnedId]);
          const all = yield* search({ q: "release" });
          assert.deepStrictEqual(
            all.hits.map((hit) =>
              Predicate.isTagged(hit, "SearchMessageHit") ? hit.isPinned : undefined,
            ),
            [false, true],
          );
          const bad = yield* team.fetch(`${workspaceSearchPath(team.workspaceId)}?pinned=yes`, {
            headers: bearer(team.ada.token),
          });
          yield* expectJson(bad, 400, InvalidWorkspaceRequest);
        }),
      ),
    timeout,
  );
});
