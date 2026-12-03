import { assert, describe, it } from "@effect/vitest";
import {
  type ChannelMessage,
  findChannelAccess,
  findWorkspaceMember,
  listMessagesBefore,
} from "@zeke/db";
import {
  closeSlackChannelForTests,
  insertSlackMessagesForTests,
  makeSlackEventsDueForTests,
  makeSlackReadMarksDueForTests,
} from "@zeke/db/testing";
import {
  ChannelList,
  channelMessagesPath,
  ChannelSequences,
  channelSequencesPath,
  MessageSent,
  SlackChannelLinked,
  SlackChannelsPage,
  SlackConnection,
  slackEventsPath,
  SlackReadsChecked,
  workspaceChannelsPath,
  workspaceSlackAccountReadsPath,
  workspaceSlackChannelsPath,
  workspaceSlackLinksPath,
  workspaceSlackPath,
} from "@zeke/shared";
import { slackReadsPerRun } from "@zeke/shared/slackReadMarks";
import { Effect } from "effect";
import { signedEventRequest, slackEvents } from "./fakeSlack.ts";
import {
  connectUntilCode,
  connectWorkspace,
  finish,
  type SlackTeam,
  withSlackTeam,
} from "./slackTestTeam.ts";
import type { TestSession } from "./testBetterAuth.ts";
import { bearer, expectJson, jsonHeaders, jsonRequest, onDatabase, timeout } from "./testRoutes.ts";

/**
 * Reads from Slack, Slack to Zeke, against the local Postgres and the
 * local stand-in for Slack: the desktop app asks
 * (`POST …/slack/account/reads`), and the server reads the person's own
 * cursor in each linked channel that shows unread for them
 * (`conversations.info`'s `last_read`, with their own token) and moves
 * their Zeke read position forward to the newest message Slack says they
 * read, never back, and never past a message Slack has earlier that Zeke
 * numbered later. People and texts are invented.
 */

const general = "C0000GEN01";
const boundary = "1700000000.000100";
const dana = "U0000DAN01";

/** Slack `ts`es after the boundary, in order. */
const tsA = "1800000000.000100";
const tsB = "1800000000.000200";
const tsC = "1800000000.000300";

interface Linked {
  readonly channelId: string;
  readonly linkId: string;
}

/**
 * Ada (owner) connects the workspace and Linus (member) his own Slack;
 * Dana is only in Slack; Grace (admin) has no Slack account. The Slack
 * channels `others` (ids) are added beside general, all with the three of
 * them in, and general is linked to Zeke's general.
 */
const linkGeneral = (team: SlackTeam, others: ReadonlyArray<string> = []) =>
  Effect.gen(function* () {
    const teamId = team.slack.teams.test.id;
    const { ada, linus } = team.slack.people;
    team.slack.addUser({ id: ada.id, teamId, realName: "Ada Lovelace" });
    team.slack.addUser({ id: linus.id, teamId, realName: "Linus Example" });
    team.slack.addUser({ id: dana, teamId, realName: "Dana Okafor" });
    for (const [index, id] of [general, ...others].entries()) {
      team.slack.addChannel({
        id,
        teamId,
        name: index === 0 ? "general" : `room-${index}`,
        members: [ada.id, linus.id, dana],
        messages: [boundary],
      });
    }
    yield* connectWorkspace(team, team.ada);
    const own = yield* connectUntilCode(team, team.linus, linus, undefined, { purpose: "own" });
    yield* finish(team, team.linus, own.finishCode);
    const zeke = yield* expectJson(
      yield* team.fetchSlack(workspaceChannelsPath(team.workspaceId), {
        headers: bearer(team.ada.token),
      }),
      200,
      ChannelList,
    );
    const zekeGeneral = zeke.channels.find((channel) => channel.isGeneral);
    const linked = yield* link(team, "general", {
      kind: "existing",
      channelId: zekeGeneral?.id ?? "",
    });
    return linked;
  });

/** Links the Slack channel named `name` (the Channels tab's row) as Ada. */
const link = (
  team: SlackTeam,
  name: string,
  target: { readonly kind: "new" } | { readonly kind: "existing"; readonly channelId: string },
) =>
  Effect.gen(function* () {
    const page = yield* expectJson(
      yield* team.fetchSlack(
        `${workspaceSlackChannelsPath(team.workspaceId)}?${new URLSearchParams({ query: name, limit: "50" }).toString()}`,
        { headers: bearer(team.ada.token) },
      ),
      200,
      SlackChannelsPage,
    );
    const row = page.channels.find((channel) => channel.name === name);
    const linked = yield* expectJson(
      yield* team.fetchSlack(
        workspaceSlackLinksPath(team.workspaceId),
        jsonRequest("POST", team.ada.token, { slackChannelId: row?.id ?? "", target }),
      ),
      200,
      SlackChannelLinked,
    );
    return { channelId: linked.channelId, linkId: linked.linkId } satisfies Linked;
  });

/** Dana writes in Slack channel `channel` at each `ts`, in order; the consumer takes each event. */
const danaWrites = (team: SlackTeam, ...tses: ReadonlyArray<string>) =>
  danaWritesIn(team, general, ...tses);

const danaWritesIn = (team: SlackTeam, channel: string, ...tses: ReadonlyArray<string>) =>
  Effect.gen(function* () {
    for (const ts of tses) {
      const body = slackEvents.message(team.slack.teams.test.id, channel, {
        type: "message",
        user: dana,
        text: `Note ${ts}`,
        ts,
      });
      const response = yield* team.fetchSlack(slackEventsPath, yield* signedEventRequest(body));
      assert.strictEqual(response.status, 200);
      yield* team.takeQueued();
    }
  });

/** The channel's main-list messages as `session` reads them, oldest first. */
const mainList = (team: SlackTeam, linked: Linked, session: TestSession = team.linus) =>
  onDatabase(
    team.database,
    Effect.gen(function* () {
      const member = yield* findWorkspaceMember({
        workspaceId: team.workspaceId,
        userId: session.user.id,
      });
      const access = yield* findChannelAccess(member, linked.channelId);
      return (yield* listMessagesBefore(access, { before: undefined, limit: 50 })).messages;
    }),
  );

/** The sequence of the message Dana wrote at `ts`. */
const sequenceOf = (messages: ReadonlyArray<ChannelMessage>, ts: string) => {
  const found = messages.find((entry) => entry.text === `Note ${ts}`);
  assert.isDefined(found);
  return found?.sequence ?? -1;
};

/** Asks for reads from Slack as `session`, through the route. */
const readsFromSlack = (team: SlackTeam, session: TestSession = team.linus) =>
  Effect.gen(function* () {
    return yield* expectJson(
      yield* team.fetchSlack(workspaceSlackAccountReadsPath(team.workspaceId), {
        method: "POST",
        headers: jsonHeaders(session.token),
      }),
      200,
      SlackReadsChecked,
    );
  });

/** `session`'s read position and unread count in `channelId`. */
const readStateOf = (team: SlackTeam, channelId: string, session: TestSession = team.linus) =>
  Effect.gen(function* () {
    const answer = yield* expectJson(
      yield* team.fetchSlack(channelSequencesPath(team.workspaceId), {
        headers: bearer(session.token),
      }),
      200,
      ChannelSequences,
    );
    const channel = answer.channels.find((entry) => entry.channelId === channelId);
    assert.isDefined(channel);
    return { position: channel?.lastReadSequence ?? -1, unread: channel?.unreadCount ?? -1 };
  });

const infoCalls = (team: SlackTeam) =>
  team.slack.calls.filter((method) => method === "conversations.info").length;

const marksOf = (team: SlackTeam) =>
  team.slack.written.filter((entry) => entry.method === "conversations.mark");

const channelReadsTold = (team: SlackTeam) =>
  team.recordedRooms.told.filter((entry) => entry.command.kind === "ChannelRead");

describe("reads from Slack, Slack to Zeke", () => {
  it.live(
    "a read in Slack moves the Zeke read position forward, tells the person's apps, and queues no mark",
    () =>
      withSlackTeam((team) =>
        Effect.gen(function* () {
          const linked = yield* linkGeneral(team);
          yield* danaWrites(team, tsA, tsB, tsC);
          const shown = yield* mainList(team, linked);
          const linus = team.slack.people.linus.id;
          const start = yield* readStateOf(team, linked.channelId);
          assert.strictEqual(start.unread, 3);
          team.recordedRooms.told.splice(0);
          // Linus reads up to B in Slack itself.
          team.slack.readInSlack(linus, general, tsB);
          const answer = yield* readsFromSlack(team);
          assert.deepStrictEqual(
            { checked: answer.checked, moved: answer.moved },
            { checked: 1, moved: 1 },
          );
          const after = yield* readStateOf(team, linked.channelId);
          assert.strictEqual(after.position, sequenceOf(shown, tsB));
          assert.strictEqual(after.unread, 1);
          // The person's apps hear it, as a read in Zeke.
          const [told] = channelReadsTold(team);
          assert.deepStrictEqual(told?.command, {
            kind: "ChannelRead",
            userId: team.linus.user.id,
            channelId: linked.channelId,
            lastReadSequence: sequenceOf(shown, tsB),
          });
          // Nothing goes back to Slack: no mark queued, none made.
          assert.lengthOf(team.readMarks, 0);
          assert.lengthOf(marksOf(team), 0);
          // Asked again with the same cursor: checked (C is unread), nothing moves.
          team.recordedRooms.told.splice(0);
          const again = yield* readsFromSlack(team);
          assert.deepStrictEqual(
            { checked: again.checked, moved: again.moved },
            {
              checked: 1,
              moved: 0,
            },
          );
          assert.lengthOf(channelReadsTold(team), 0);
          // A cursor further back never moves it back.
          team.slack.readInSlack(linus, general, tsA);
          yield* readsFromSlack(team);
          assert.strictEqual(
            (yield* readStateOf(team, linked.channelId)).position,
            sequenceOf(shown, tsB),
          );
          // A read mark of that position afterwards never calls Slack backwards.
          team.slack.readInSlack(linus, general, tsB);
          yield* team.slackService.markReadInSlack({
            workspaceId: team.workspaceId,
            channelId: linked.channelId,
            userId: team.linus.user.id,
          });
          yield* team.takeReadMarks();
          yield* onDatabase(team.database, makeSlackReadMarksDueForTests(team.workspaceId));
          yield* team.takeReadMarks();
          assert.lengthOf(marksOf(team), 0);
          assert.strictEqual(team.slack.readMarkOf(linus, general), tsB);
          // Linus reads everything in Slack: nothing is left unread, so nothing is asked.
          team.slack.readInSlack(linus, general, "1900000000.000100");
          yield* readsFromSlack(team);
          const done = yield* readStateOf(team, linked.channelId);
          assert.strictEqual(done.position, sequenceOf(shown, tsC));
          assert.strictEqual(done.unread, 0);
          const calls = infoCalls(team);
          const none = yield* readsFromSlack(team);
          assert.strictEqual(none.checked, 0);
          assert.strictEqual(infoCalls(team), calls);
          // The logs are fixed sentences: no id or ts.
          const logs = team.logLines.join("\n");
          for (const secret of [team.linus.user.id, linked.channelId, general, linus, tsA, tsB]) {
            assert.notInclude(logs, secret);
          }
        }),
      ),
    timeout,
  );

  it.live(
    "a message Slack has earlier that Zeke numbered later stays unread, with everything after it",
    () =>
      withSlackTeam((team) =>
        Effect.gen(function* () {
          const linked = yield* linkGeneral(team);
          const linus = team.slack.people.linus.id;
          // C arrives before B: Zeke numbers B after C.
          yield* danaWrites(team, tsA, tsC, tsB);
          const shown = yield* mainList(team, linked);
          assert.isAbove(sequenceOf(shown, tsB), sequenceOf(shown, tsC));
          // Read up to B in Slack: C (Zeke's earlier, Slack's later) is unread, so only A.
          team.slack.readInSlack(linus, general, tsB);
          yield* readsFromSlack(team);
          const partly = yield* readStateOf(team, linked.channelId);
          assert.strictEqual(partly.position, sequenceOf(shown, tsA));
          assert.strictEqual(partly.unread, 2);
          // Read up to C: all three.
          team.slack.readInSlack(linus, general, tsC);
          yield* readsFromSlack(team);
          const all = yield* readStateOf(team, linked.channelId);
          assert.strictEqual(all.position, sequenceOf(shown, tsB));
          assert.strictEqual(all.unread, 0);
        }),
      ),
    timeout,
  );

  it.live(
    "a cursor between messages, on one, or on one Zeke never copied stops at the newest mapped one at or before it",
    () =>
      withSlackTeam((team) =>
        Effect.gen(function* () {
          const linked = yield* linkGeneral(team);
          const linus = team.slack.people.linus.id;
          yield* danaWrites(team, tsA);
          // Ada posts from Zeke; it has not reached Slack yet, so it has no Slack copy.
          const posted = yield* team.fetchSlack(
            channelMessagesPath(team.workspaceId, linked.channelId),
            jsonRequest("POST", team.ada.token, {
              clientMessageId: crypto.randomUUID(),
              text: "From Zeke",
            }),
          );
          const sent = yield* expectJson(posted, 200, MessageSent);
          yield* danaWrites(team, tsB, tsC);
          const shown = yield* mainList(team, linked);
          // On A exactly: A.
          team.slack.readInSlack(linus, general, tsA);
          yield* readsFromSlack(team);
          assert.strictEqual(
            (yield* readStateOf(team, linked.channelId)).position,
            sequenceOf(shown, tsA),
          );
          // Between B and C (a message Zeke never copied, or none): B, past Ada's post.
          team.slack.readInSlack(linus, general, "1800000000.000250");
          yield* readsFromSlack(team);
          const between = yield* readStateOf(team, linked.channelId);
          assert.strictEqual(between.position, sequenceOf(shown, tsB));
          assert.isAbove(between.position, sent.message.sequence);
          assert.strictEqual(between.unread, 1);
          // Slack's empty cursor (nothing read) moves nothing.
          yield* readsFromSlack(team, team.ada);
          assert.strictEqual((yield* readStateOf(team, linked.channelId, team.ada)).unread, 3);
        }),
      ),
    timeout,
  );

  it.live(
    "only the person's synced, unread channels with their own account are asked about",
    () =>
      withSlackTeam((team) =>
        Effect.gen(function* () {
          const linked = yield* linkGeneral(team, ["C0000OTH01"]);
          const other = yield* link(team, "room-1", { kind: "new" });
          yield* danaWrites(team, tsA);
          const linus = team.slack.people.linus.id;
          team.slack.readInSlack(linus, general, tsA);
          // Grace has no Slack account: nothing is asked, nothing checked.
          const calls = infoCalls(team);
          const grace = yield* readsFromSlack(team, team.grace);
          assert.strictEqual(grace.checked, 0);
          assert.strictEqual(infoCalls(team), calls);
          // Linus: general is unread, room-1 has nothing unread.
          const answer = yield* readsFromSlack(team);
          assert.strictEqual(answer.checked, 1);
          assert.strictEqual(infoCalls(team), calls + 1);
          // A Slack channel no longer synced (archived) is not asked about.
          yield* danaWritesIn(team, "C0000OTH01", tsB);
          assert.strictEqual((yield* readStateOf(team, other.channelId)).unread, 1);
          yield* onDatabase(
            team.database,
            closeSlackChannelForTests({
              workspaceId: team.workspaceId,
              slackChannelId: "C0000OTH01",
              how: "archived",
            }),
          );
          // general is read now, room-1 is not synced: nothing to ask.
          const none = yield* readsFromSlack(team);
          assert.strictEqual(none.checked, 0);
          assert.strictEqual(infoCalls(team), calls + 1);
          assert.isDefined(linked);
        }),
      ),
    timeout,
  );

  it.live(
    `at most ${slackReadsPerRun} channels a run, the newest unread first`,
    () =>
      withSlackTeam((team) =>
        Effect.gen(function* () {
          const slackIds = Array.from(
            { length: slackReadsPerRun + 5 },
            (_, index) => `C0000R${String(index).padStart(4, "0")}`,
          );
          yield* linkGeneral(team, slackIds);
          const linus = team.slack.people.linus.id;
          for (const [index, slackId] of slackIds.entries()) {
            const linked = yield* link(team, `room-${index + 1}`, { kind: "new" });
            // Unread for Linus: written by Ada, at once.
            yield* onDatabase(
              team.database,
              insertSlackMessagesForTests({
                workspaceId: team.workspaceId,
                channelId: linked.channelId,
                slackChannelId: slackId,
                authorUserId: team.ada.user.id,
                tses: [tsA],
              }),
            );
            team.slack.readInSlack(linus, slackId, tsA);
          }
          const calls = infoCalls(team);
          const first = yield* readsFromSlack(team);
          assert.strictEqual(first.checked, slackReadsPerRun);
          assert.strictEqual(first.moved, slackReadsPerRun);
          assert.strictEqual(infoCalls(team), calls + slackReadsPerRun);
          // The next ask takes the rest: only those still unread.
          const second = yield* readsFromSlack(team);
          assert.strictEqual(second.checked, 5);
          assert.strictEqual(second.moved, 5);
        }),
      ),
    timeout * 3,
  );

  it.live(
    "a 429 saves the pause and ends the ask, a pause skips every call, and Slack out of reach skips one channel",
    () =>
      withSlackTeam((team) =>
        Effect.gen(function* () {
          const linked = yield* linkGeneral(team, ["C0000OTH01"]);
          const other = yield* link(team, "room-1", { kind: "new" });
          yield* danaWrites(team, tsA);
          yield* danaWritesIn(team, "C0000OTH01", tsB);
          const linus = team.slack.people.linus.id;
          team.slack.readInSlack(linus, general, tsA);
          team.slack.readInSlack(linus, "C0000OTH01", tsB);
          // Out of reach for the first call: that channel is skipped, the other moves.
          team.slack.failNext("conversations.info");
          const skipped = yield* readsFromSlack(team);
          assert.strictEqual(skipped.checked, 2);
          assert.strictEqual(skipped.moved, 1);
          // Make both unread again.
          yield* danaWrites(team, tsC);
          yield* danaWritesIn(team, "C0000OTH01", tsC);
          team.slack.readInSlack(linus, general, tsC);
          team.slack.readInSlack(linus, "C0000OTH01", tsC);
          // A 429 on the first call ends the ask.
          const calls = infoCalls(team);
          team.slack.rateLimitNext("conversations.info", 30);
          const limited = yield* readsFromSlack(team);
          assert.strictEqual(limited.checked, 1);
          assert.strictEqual(limited.moved, 0);
          assert.strictEqual(infoCalls(team), calls + 1);
          // The pause is saved: the next ask calls nothing.
          const paused = yield* readsFromSlack(team);
          assert.strictEqual(paused.checked, 0);
          assert.strictEqual(infoCalls(team), calls + 1);
          // Once over, both move.
          yield* onDatabase(team.database, makeSlackEventsDueForTests(team.workspaceId));
          const resumed = yield* readsFromSlack(team);
          assert.strictEqual(resumed.moved, 2);
          assert.strictEqual((yield* readStateOf(team, linked.channelId)).unread, 0);
          assert.strictEqual((yield* readStateOf(team, other.channelId)).unread, 0);
          assert.notInclude(team.logLines.join("\n"), linus);
        }),
      ),
    timeout,
  );

  it.live(
    "a dead token moves nothing, and its account shows as disconnected by Slack",
    () =>
      withSlackTeam((team) =>
        Effect.gen(function* () {
          const linked = yield* linkGeneral(team);
          yield* danaWrites(team, tsA);
          team.slack.readInSlack(team.slack.people.linus.id, general, tsA);
          team.slack.revokePerson(team.slack.people.linus.id);
          const answer = yield* readsFromSlack(team);
          assert.strictEqual(answer.moved, 0);
          assert.strictEqual((yield* readStateOf(team, linked.channelId)).unread, 1);
          const connection = yield* expectJson(
            yield* team.fetchSlack(workspaceSlackPath(team.workspaceId), {
              headers: bearer(team.linus.token),
            }),
            200,
            SlackConnection,
          );
          assert.strictEqual(connection.account?.status, "revoked");
          // With no connected account now, nothing is asked.
          assert.strictEqual((yield* readsFromSlack(team)).checked, 0);
        }),
      ),
    timeout,
  );

  it.live(
    "the route takes sign-in, then membership, and the JSON content type",
    () =>
      withSlackTeam((team) =>
        Effect.gen(function* () {
          const anonymous = yield* team.fetchSlack(
            workspaceSlackAccountReadsPath(team.workspaceId),
            { method: "POST", headers: { "content-type": "application/json" } },
          );
          assert.strictEqual(anonymous.status, 401);
          const outsider = yield* team.fetchSlack(
            workspaceSlackAccountReadsPath(team.workspaceId),
            { method: "POST", headers: jsonHeaders(team.eve.token) },
          );
          assert.strictEqual(outsider.status, 404);
          const notJson = yield* team.fetchSlack(workspaceSlackAccountReadsPath(team.workspaceId), {
            method: "POST",
            headers: bearer(team.linus.token),
          });
          assert.notStrictEqual(notJson.status, 200);
          // A guest may ask; with no account, nothing is checked.
          const guest = yield* readsFromSlack(team, team.mary);
          assert.strictEqual(guest.checked, 0);
          // Before Slack is connected at all, nothing is checked either.
          const linus = yield* readsFromSlack(team);
          assert.strictEqual(linus.checked, 0);
        }),
      ),
    timeout,
  );
});
