import { assert, describe, it } from "@effect/vitest";
import {
  type ChannelMessage,
  findChannelAccess,
  findWorkspaceMember,
  listMessagesBefore,
  pauseSlackMethod,
  slackReadMarkWindow,
} from "@zeke/db";
import {
  closeSlackChannelForTests,
  insertSlackMessagesForTests,
  loseSlackReadMarksForTests,
  makeSlackReadMarksDueForTests,
  markSlackChannelPrivateForTests,
  slackReadMarksForTests,
} from "@zeke/db/testing";
import {
  ChannelList,
  channelMessagesPath,
  channelReadPath,
  ChannelReadPosition,
  MessageSent,
  SlackChannelLinked,
  SlackChannelsPage,
  SlackConnection,
  slackEventsPath,
  workspaceChannelsPath,
  workspaceSlackChannelsPath,
  workspaceSlackLinkPath,
  workspaceSlackLinksPath,
  workspaceSlackPath,
} from "@zeke/shared";
import { Effect } from "effect";
import { fakeSlackSetUp, signedEventRequest, slackEvents } from "./fakeSlack.ts";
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
 * The Slack bridge's read marks against the local Postgres and the local
 * stand-in for Slack: reading a linked channel in Zeke marks it read in
 * Slack as the reader (`conversations.mark`), at most once a minute per
 * person and channel, only up to messages that are in Slack and that the
 * reader read, never moving Slack's cursor back, and only with the
 * reader's own account that granted the scopes. The tests hand the queued
 * marks to the live queue's consumer themselves, and move time on with
 * `makeSlackReadMarksDueForTests`. People and texts are invented.
 */

const general = "C0000GEN01";
const boundary = "1700000000.000100";
const dana = "U0000DAN01";

/** Slack `ts`es after the boundary, in order. */
const tsA = "1800000000.000100";
const tsB = "1800000000.000200";
const tsC = "1800000000.000300";
const tsD = "1800000000.000400";

interface Linked {
  readonly channelId: string;
  readonly linkId: string;
}

/**
 * Ada (owner) connects the workspace and, unless `linusScopes` says
 * otherwise, Linus (member) his own Slack with every scope; Dana is only in
 * Slack. The Slack channel general is linked to Zeke's general.
 */
const linkGeneral = (team: SlackTeam, options: { readonly linusScopes?: string } = {}) =>
  Effect.gen(function* () {
    const teamId = team.slack.teams.test.id;
    const { ada, linus } = team.slack.people;
    team.slack.addUser({ id: ada.id, teamId, realName: "Ada Lovelace" });
    team.slack.addUser({ id: linus.id, teamId, realName: "Linus Example" });
    team.slack.addUser({ id: dana, teamId, realName: "Dana Okafor" });
    team.slack.addChannel({
      id: general,
      teamId,
      name: "general",
      members: [ada.id, linus.id, dana],
      messages: [boundary],
    });
    yield* connectWorkspace(team, team.ada);
    const own = yield* connectUntilCode(team, team.linus, linus, undefined, {
      purpose: "own",
      ...(options.linusScopes === undefined ? {} : { scopes: options.linusScopes }),
    });
    yield* finish(team, team.linus, own.finishCode);
    const page = yield* expectJson(
      yield* team.fetchSlack(workspaceSlackChannelsPath(team.workspaceId), {
        headers: bearer(team.ada.token),
      }),
      200,
      SlackChannelsPage,
    );
    const row = page.channels.find((channel) => channel.name === "general");
    const zeke = yield* expectJson(
      yield* team.fetchSlack(workspaceChannelsPath(team.workspaceId), {
        headers: bearer(team.ada.token),
      }),
      200,
      ChannelList,
    );
    const zekeGeneral = zeke.channels.find((channel) => channel.isGeneral);
    const linked = yield* expectJson(
      yield* team.fetchSlack(
        workspaceSlackLinksPath(team.workspaceId),
        jsonRequest("POST", team.ada.token, {
          slackChannelId: row?.id ?? "",
          target: { kind: "existing", channelId: zekeGeneral?.id ?? "" },
        }),
      ),
      200,
      SlackChannelLinked,
    );
    team.recordedRooms.told.splice(0);
    return { channelId: linked.channelId, linkId: linked.linkId } satisfies Linked;
  });

/** Dana writes in Slack at each `ts`, in the order given; the consumer takes each event. */
const danaWrites = (team: SlackTeam, ...tses: ReadonlyArray<string>) =>
  Effect.gen(function* () {
    for (const ts of tses) {
      const body = slackEvents.message(team.slack.teams.test.id, general, {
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

/** Marks the channel read through the route as `session`, up to `sequence`. */
const read = (team: SlackTeam, linked: Linked, session: TestSession, sequence: number) =>
  Effect.gen(function* () {
    return yield* expectJson(
      yield* team.fetchSlack(
        channelReadPath(team.workspaceId, linked.channelId),
        jsonRequest("POST", session.token, { sequence }),
      ),
      200,
      ChannelReadPosition,
    );
  });

/** Lets every promised mark come due, then hands the queued marks to the consumer. */
const runDue = (team: SlackTeam) =>
  Effect.gen(function* () {
    yield* onDatabase(team.database, makeSlackReadMarksDueForTests(team.workspaceId));
    return yield* team.takeReadMarks();
  });

const marksOf = (team: SlackTeam) =>
  team.slack.written.filter((entry) => entry.method === "conversations.mark");

const connectionOf = (team: SlackTeam, session: TestSession) =>
  Effect.gen(function* () {
    return yield* expectJson(
      yield* team.fetchSlack(workspaceSlackPath(team.workspaceId), {
        headers: bearer(session.token),
      }),
      200,
      SlackConnection,
    );
  });

describe("read marks, Zeke to Slack", () => {
  it.live(
    "a read in Zeke marks Slack read as the reader, up to the newest Slack message read, after a short wait",
    () =>
      withSlackTeam((team) =>
        Effect.gen(function* () {
          const linked = yield* linkGeneral(team);
          yield* danaWrites(team, tsA, tsB);
          const shown = yield* mainList(team, linked);
          yield* read(team, linked, team.linus, sequenceOf(shown, tsA));
          // One queue message of ids, and nothing called on the read path.
          assert.deepStrictEqual(team.readMarks, [
            {
              workspaceId: team.workspaceId,
              channelId: linked.channelId,
              userId: team.linus.user.id,
            },
          ]);
          assert.lengthOf(marksOf(team), 0);
          // The first take promises the mark a few seconds on.
          const [first] = yield* team.takeReadMarks();
          assert.isAtLeast(first?.retryInSeconds ?? 0, 1);
          assert.lengthOf(marksOf(team), 0);
          yield* runDue(team);
          const [mark] = marksOf(team);
          assert.strictEqual(mark?.userId, team.slack.people.linus.id);
          assert.strictEqual(mark?.form["channel"], general);
          assert.strictEqual(mark?.form["ts"], tsA);
          assert.strictEqual(team.slack.readMarkOf(team.slack.people.linus.id, general), tsA);
          assert.lengthOf(team.readMarks, 0);
          // Reading on moves it on, as the same person, never for anyone else.
          yield* read(team, linked, team.linus, sequenceOf(shown, tsB));
          yield* team.takeReadMarks();
          yield* runDue(team);
          assert.strictEqual(team.slack.readMarkOf(team.slack.people.linus.id, general), tsB);
          assert.isUndefined(team.slack.readMarkOf(team.slack.people.ada.id, general));
          assert.isTrue(
            marksOf(team).every((entry) => entry.userId === team.slack.people.linus.id),
          );
          // The logs are fixed sentences: no id or ts.
          const logs = team.logLines.join("\n");
          for (const secret of [team.linus.user.id, linked.channelId, general, tsA, tsB]) {
            assert.notInclude(logs, secret);
          }
        }),
      ),
    timeout,
  );

  it.live(
    "reads close together make one call: the queue's other messages are dropped",
    () =>
      withSlackTeam((team) =>
        Effect.gen(function* () {
          const linked = yield* linkGeneral(team);
          yield* danaWrites(team, tsA, tsB, tsC);
          const shown = yield* mainList(team, linked);
          yield* read(team, linked, team.linus, sequenceOf(shown, tsA));
          yield* read(team, linked, team.linus, sequenceOf(shown, tsB));
          // One batch with both: one key, promised once.
          const batch = yield* team.takeReadMarks();
          assert.lengthOf(batch, 1);
          assert.lengthOf(team.readMarks, 1);
          // A read arriving while the mark is promised adds nothing.
          yield* read(team, linked, team.linus, sequenceOf(shown, tsC));
          const late = team.readMarks.splice(-1);
          const coalesced = yield* team.slackService.takeReadMarks(late);
          assert.lengthOf(coalesced, 1);
          assert.isNull(coalesced[0]?.retryInSeconds);
          // The promised one reads the newest position when it runs.
          yield* runDue(team);
          assert.lengthOf(marksOf(team), 1);
          assert.strictEqual(marksOf(team)[0]?.form["ts"], tsC);
          // A read that does not move the position queues nothing.
          yield* read(team, linked, team.linus, sequenceOf(shown, tsC));
          assert.lengthOf(team.readMarks, 0);
          // A read that moves it right after a call waits out the spacing.
          yield* danaWrites(team, tsD);
          const newer = yield* mainList(team, linked);
          yield* read(team, linked, team.linus, sequenceOf(newer, tsD));
          const [waiting] = yield* team.takeReadMarks();
          assert.isAtLeast(waiting?.retryInSeconds ?? 0, 30);
          assert.lengthOf(marksOf(team), 1);
          yield* runDue(team);
          assert.lengthOf(marksOf(team), 2);
          assert.strictEqual(marksOf(team)[1]?.form["ts"], tsD);
        }),
      ),
    timeout,
  );

  it.live(
    "never moves Slack's cursor back, and never marks a message Zeke numbered after one unread",
    () =>
      withSlackTeam((team) =>
        Effect.gen(function* () {
          const linked = yield* linkGeneral(team);
          const linus = team.slack.people.linus.id;
          // C arrives before B: Zeke numbers B after C.
          yield* danaWrites(team, tsA, tsC, tsB);
          const shown = yield* mainList(team, linked);
          assert.isAbove(sequenceOf(shown, tsB), sequenceOf(shown, tsC));
          // Read up to C in Zeke: B (earlier in Slack) is unread, so only A is marked.
          yield* read(team, linked, team.linus, sequenceOf(shown, tsC));
          yield* team.takeReadMarks();
          yield* runDue(team);
          assert.strictEqual(team.slack.readMarkOf(linus, general), tsA);
          // Linus reads everything in Slack itself; a later read in Zeke keeps it.
          team.slack.readInSlack(linus, general, "1900000000.000100");
          yield* read(team, linked, team.linus, sequenceOf(shown, tsB));
          yield* team.takeReadMarks();
          yield* runDue(team);
          assert.strictEqual(team.slack.readMarkOf(linus, general), "1900000000.000100");
          assert.lengthOf(marksOf(team), 1);
          const [row] = yield* onDatabase(team.database, slackReadMarksForTests(team.workspaceId));
          assert.strictEqual(row?.markedTs, "1900000000.000100");
          assert.strictEqual(row?.slackUserId, linus);
        }),
      ),
    timeout,
  );

  it.live(
    "nothing is marked without the scopes, with read marks off, or after Slack refused one; Settings says why",
    () =>
      withSlackTeam((team) =>
        Effect.gen(function* () {
          const withoutWrite =
            "channels:read,groups:read,channels:history,groups:history,chat:write,reactions:read,reactions:write,files:read,files:write,users:read,users:read.email,team:read";
          const linked = yield* linkGeneral(team, { linusScopes: withoutWrite });
          yield* danaWrites(team, tsA, tsB);
          const shown = yield* mainList(team, linked);
          // Linus declined the scopes: the read queues nothing.
          assert.strictEqual(
            (yield* connectionOf(team, team.linus)).account?.readMarks,
            "not-granted",
          );
          yield* read(team, linked, team.linus, sequenceOf(shown, tsA));
          assert.lengthOf(team.readMarks, 0);
          // Ada granted them: on, until Slack answers missing_scope.
          assert.strictEqual((yield* connectionOf(team, team.ada)).account?.readMarks, "on");
          team.slack.refuseCalls("conversations.mark", "missing_scope");
          yield* read(team, linked, team.ada, sequenceOf(shown, tsA));
          yield* team.takeReadMarks();
          yield* runDue(team);
          assert.strictEqual((yield* connectionOf(team, team.ada)).account?.readMarks, "refused");
          assert.isTrue(
            team.recordedRooms.told.some((entry) => entry.command.kind === "SlackChanged"),
          );
          // Off for that account: the next read queues nothing.
          team.slack.refuseCalls("conversations.mark", null);
          yield* read(team, linked, team.ada, sequenceOf(shown, tsB));
          assert.lengthOf(team.readMarks, 0);
          // A server with SLACK_READ_MARKS=off sends nothing and says so.
          const off = team.withSetUp({ ...fakeSlackSetUp, askReadMarks: false });
          const offView = yield* expectJson(
            yield* off.fetchSlack(workspaceSlackPath(team.workspaceId), {
              headers: bearer(team.linus.token),
            }),
            200,
            SlackConnection,
          );
          assert.strictEqual(offView.account?.readMarks, "server-off");
          yield* off.service.markReadInSlack({
            workspaceId: team.workspaceId,
            channelId: linked.channelId,
            userId: team.ada.user.id,
          });
          assert.lengthOf(team.readMarks, 0);
        }),
      ),
    timeout,
  );

  it.live(
    "a rate limit pauses marks for everyone, and a lost promise is sent again by the sweep",
    () =>
      withSlackTeam((team) =>
        Effect.gen(function* () {
          const linked = yield* linkGeneral(team);
          yield* danaWrites(team, tsA);
          const shown = yield* mainList(team, linked);
          yield* read(team, linked, team.linus, sequenceOf(shown, tsA));
          yield* team.takeReadMarks();
          team.slack.rateLimitNext("conversations.mark", 30);
          const [limited] = yield* runDue(team);
          assert.isAtLeast(limited?.retryInSeconds ?? 0, 30);
          assert.isUndefined(team.slack.readMarkOf(team.slack.people.linus.id, general));
          // The queue message is lost: the hourly sweep sends it again.
          team.readMarks.splice(0);
          yield* onDatabase(team.database, loseSlackReadMarksForTests(team.workspaceId));
          yield* team.slackService.sweepInbox;
          assert.lengthOf(team.readMarks, 1);
          yield* runDue(team);
          assert.strictEqual(team.slack.readMarkOf(team.slack.people.linus.id, general), tsA);
        }),
      ),
    timeout,
  );

  it.live(
    "a 429 or a pause on conversations.info skips the mark: it never marks blind, and waits",
    () =>
      withSlackTeam((team) =>
        Effect.gen(function* () {
          const linked = yield* linkGeneral(team);
          yield* danaWrites(team, tsA);
          const shown = yield* mainList(team, linked);
          yield* read(team, linked, team.linus, sequenceOf(shown, tsA));
          yield* team.takeReadMarks();
          team.slack.rateLimitNext("conversations.info", 30);
          const [limited] = yield* runDue(team);
          assert.isAtLeast(limited?.retryInSeconds ?? 0, 30);
          assert.lengthOf(marksOf(team), 0);
          // Due again while conversations.info is still paused: it waits without calling Slack.
          yield* onDatabase(team.database, makeSlackReadMarksDueForTests(team.workspaceId));
          yield* onDatabase(
            team.database,
            pauseSlackMethod(team.workspaceId, "conversations.info", 30),
          );
          const calls = team.slack.calls.length;
          const [paused] = yield* team.takeReadMarks();
          assert.isAtLeast(paused?.retryInSeconds ?? 0, 1);
          assert.strictEqual(team.slack.calls.length, calls);
          assert.lengthOf(marksOf(team), 0);
          // Once the pause is over, it reads Slack's cursor, then marks.
          yield* runDue(team);
          assert.strictEqual(team.slack.readMarkOf(team.slack.people.linus.id, general), tsA);
        }),
      ),
    timeout,
  );

  it.live(
    "a Slack message Zeke has not stored yet holds the mark back, even under a newer Zeke post",
    () =>
      withSlackTeam((team) =>
        Effect.gen(function* () {
          const linked = yield* linkGeneral(team);
          // Dana's message waits in the inbox (held, or not taken yet).
          const held = "1700000001.000100";
          const body = slackEvents.message(team.slack.teams.test.id, general, {
            type: "message",
            user: dana,
            text: `Note ${held}`,
            ts: held,
          });
          const delivered = yield* team.fetchSlack(
            slackEventsPath,
            yield* signedEventRequest(body),
          );
          assert.strictEqual(delivered.status, 200);
          const waiting = team.queued.splice(0);
          // Linus posts from Zeke: mapped at a newer Slack ts than Dana's.
          const posted = yield* team.fetchSlack(
            channelMessagesPath(team.workspaceId, linked.channelId),
            jsonRequest("POST", team.linus.token, {
              clientMessageId: crypto.randomUUID(),
              text: "From Zeke",
            }),
          );
          const sent = yield* expectJson(posted, 200, MessageSent);
          yield* team.takeOutbound();
          // Ada reads it: Dana's message is not in Zeke, so nothing is marked.
          yield* read(team, linked, team.ada, sent.message.sequence);
          yield* team.takeReadMarks();
          yield* runDue(team);
          assert.lengthOf(marksOf(team), 0);
          // Once it lands and Ada reads it, the mark goes.
          team.queued.push(...waiting);
          yield* team.takeQueued();
          const shown = yield* mainList(team, linked, team.ada);
          yield* read(team, linked, team.ada, sequenceOf(shown, held));
          yield* team.takeReadMarks();
          yield* runDue(team);
          const [mark] = marksOf(team);
          assert.strictEqual(mark?.userId, team.slack.people.ada.id);
          assert.isTrue(Number(mark?.form["ts"]) > Number(held));
        }),
      ),
    timeout,
  );

  it.live(
    "a window past the position full of messages marks nothing, since an earlier one may lie beyond it",
    () =>
      withSlackTeam((team) =>
        Effect.gen(function* () {
          const linked = yield* linkGeneral(team);
          const tses = Array.from(
            { length: slackReadMarkWindow + 2 },
            (_, index) => `1800000${String(index).padStart(3, "0")}.000100`,
          );
          // Written at once, as live sync would have, so the test stays fast.
          yield* onDatabase(
            team.database,
            insertSlackMessagesForTests({
              workspaceId: team.workspaceId,
              channelId: linked.channelId,
              slackChannelId: general,
              authorUserId: team.ada.user.id,
              tses,
            }),
          );
          // The newest page holds the last ones; live messages take sequences one by one.
          const shown = yield* mainList(team, linked);
          const last = sequenceOf(shown, tses.at(-1) ?? "");
          const sequenceAt = (index: number) => last - (tses.length - 1 - index);
          assert.strictEqual(sequenceOf(shown, tses.at(-5) ?? ""), sequenceAt(tses.length - 5));
          // Read only the first: more than the window lies past it.
          yield* read(team, linked, team.linus, sequenceAt(0));
          yield* team.takeReadMarks();
          yield* runDue(team);
          assert.lengthOf(marksOf(team), 0);
          // Read up to one within a window of the end: the mark goes.
          yield* read(team, linked, team.linus, sequenceAt(5));
          yield* team.takeReadMarks();
          yield* runDue(team);
          assert.strictEqual(marksOf(team)[0]?.form["ts"], tses[5]);
        }),
      ),
    timeout,
  );

  it.live(
    "once a member's answer lacks Slack's cursor, marks go by what Zeke set, stop asking, and never mark blind",
    () =>
      withSlackTeam((team) =>
        Effect.gen(function* () {
          const linked = yield* linkGeneral(team);
          const linus = team.slack.people.linus.id;
          yield* danaWrites(team, tsA, tsB, tsC);
          const shown = yield* mainList(team, linked);
          const infoCalls = () =>
            team.slack.calls.filter((method) => method === "conversations.info").length;
          // While Slack answers its cursor, Linus's first mark goes.
          yield* read(team, linked, team.linus, sequenceOf(shown, tsA));
          yield* team.takeReadMarks();
          yield* runDue(team);
          assert.strictEqual(team.slack.readMarkOf(linus, general), tsA);
          // Then it stops answering it: Linus goes by what Zeke set.
          team.slack.omitLastRead();
          const before = infoCalls();
          yield* read(team, linked, team.linus, sequenceOf(shown, tsB));
          yield* team.takeReadMarks();
          yield* runDue(team);
          assert.strictEqual(team.slack.readMarkOf(linus, general), tsB);
          assert.strictEqual(infoCalls(), before + 1);
          yield* read(team, linked, team.linus, sequenceOf(shown, tsC));
          yield* team.takeReadMarks();
          yield* runDue(team);
          assert.strictEqual(team.slack.readMarkOf(linus, general), tsC);
          // No second read of the cursor for the workspace.
          assert.strictEqual(infoCalls(), before + 1);
          // Ada, never marked: nothing says where her cursor is, so nothing goes.
          yield* read(team, linked, team.ada, sequenceOf(shown, tsC));
          yield* team.takeReadMarks();
          yield* runDue(team);
          assert.isUndefined(team.slack.readMarkOf(team.slack.people.ada.id, general));
          assert.lengthOf(marksOf(team), 3);
        }),
      ),
    timeout,
  );

  it.live(
    "a non-member's answer without Slack's cursor never stops a member's marks from reading it",
    () =>
      withSlackTeam((team) =>
        Effect.gen(function* () {
          const linked = yield* linkGeneral(team);
          const { ada, linus } = team.slack.people;
          yield* danaWrites(team, tsA, tsB);
          const shown = yield* mainList(team, linked);
          // Ada leaves the Slack channel: Slack answers her without last_read.
          team.slack.changeChannel(general, { members: [linus.id, dana] });
          const infoCalls = () =>
            team.slack.calls.filter((method) => method === "conversations.info").length;
          const before = infoCalls();
          yield* read(team, linked, team.ada, sequenceOf(shown, tsA));
          yield* team.takeReadMarks();
          yield* runDue(team);
          assert.strictEqual(infoCalls(), before + 1);
          assert.isUndefined(team.slack.readMarkOf(ada.id, general));
          // Linus read further in Slack; his mark still reads his cursor and keeps it.
          team.slack.readInSlack(linus.id, general, "1900000000.000100");
          yield* read(team, linked, team.linus, sequenceOf(shown, tsB));
          yield* team.takeReadMarks();
          yield* runDue(team);
          assert.strictEqual(infoCalls(), before + 2);
          assert.strictEqual(team.slack.readMarkOf(linus.id, general), "1900000000.000100");
          assert.lengthOf(marksOf(team), 0);
        }),
      ),
    timeout,
  );

  it.live(
    "a dead token marks nothing, and its account shows as disconnected by Slack",
    () =>
      withSlackTeam((team) =>
        Effect.gen(function* () {
          const linked = yield* linkGeneral(team);
          yield* danaWrites(team, tsA);
          const shown = yield* mainList(team, linked);
          yield* read(team, linked, team.linus, sequenceOf(shown, tsA));
          yield* team.takeReadMarks();
          team.slack.revokePerson(team.slack.people.linus.id);
          const [result] = yield* runDue(team);
          assert.isNull(result?.retryInSeconds);
          assert.lengthOf(marksOf(team), 0);
          assert.strictEqual((yield* connectionOf(team, team.linus)).account?.status, "revoked");
        }),
      ),
    timeout,
  );

  it.live(
    "Slack out of reach waits a minute, then the mark goes",
    () =>
      withSlackTeam((team) =>
        Effect.gen(function* () {
          const linked = yield* linkGeneral(team);
          yield* danaWrites(team, tsA);
          const shown = yield* mainList(team, linked);
          yield* read(team, linked, team.linus, sequenceOf(shown, tsA));
          yield* team.takeReadMarks();
          team.slack.failNext("conversations.mark");
          const [waiting] = yield* runDue(team);
          assert.isAtLeast(waiting?.retryInSeconds ?? 0, 60);
          assert.isUndefined(team.slack.readMarkOf(team.slack.people.linus.id, general));
          yield* runDue(team);
          assert.strictEqual(team.slack.readMarkOf(team.slack.people.linus.id, general), tsA);
        }),
      ),
    timeout,
  );

  it.live(
    "a channel that is not synced marks nothing: private on a public link, archived, gone, unlinked",
    () =>
      withSlackTeam((team) =>
        Effect.gen(function* () {
          const linked = yield* linkGeneral(team);
          yield* danaWrites(team, tsA, tsB, tsC, tsD);
          const shown = yield* mainList(team, linked);
          const infoCalls = () =>
            team.slack.calls.filter((method) => method === "conversations.info").length;
          const tryAt = (ts: string) =>
            Effect.gen(function* () {
              const before = infoCalls();
              yield* read(team, linked, team.linus, sequenceOf(shown, ts));
              yield* team.takeReadMarks();
              const results = yield* runDue(team);
              assert.isTrue(results.every((result) => result.retryInSeconds === null));
              // Nothing is asked of Slack for a channel that is not synced.
              assert.strictEqual(infoCalls(), before);
              assert.lengthOf(marksOf(team), 0);
            });
          yield* onDatabase(
            team.database,
            markSlackChannelPrivateForTests({
              workspaceId: team.workspaceId,
              slackChannelId: general,
            }),
          );
          yield* tryAt(tsA);
          yield* onDatabase(
            team.database,
            closeSlackChannelForTests({
              workspaceId: team.workspaceId,
              slackChannelId: general,
              how: "archived",
            }),
          );
          yield* tryAt(tsB);
          yield* onDatabase(
            team.database,
            closeSlackChannelForTests({
              workspaceId: team.workspaceId,
              slackChannelId: general,
              how: "gone",
            }),
          );
          yield* tryAt(tsC);
          const unlinked = yield* team.fetchSlack(
            workspaceSlackLinkPath(team.workspaceId, linked.linkId),
            { method: "DELETE", headers: jsonHeaders(team.ada.token) },
          );
          assert.strictEqual(unlinked.status, 200);
          // Unlinked, the read route itself queues nothing.
          yield* read(team, linked, team.linus, sequenceOf(shown, tsD));
          assert.lengthOf(team.readMarks, 0);
        }),
      ),
    timeout,
  );

  it.live(
    "a reply also sent to the channel is read, but the mark names the top-level message",
    () =>
      withSlackTeam((team) =>
        Effect.gen(function* () {
          const linked = yield* linkGeneral(team);
          yield* danaWrites(team, tsA);
          const body = slackEvents.message(team.slack.teams.test.id, general, {
            type: "message",
            subtype: "thread_broadcast",
            user: dana,
            text: `Note ${tsB}`,
            ts: tsB,
            thread_ts: tsA,
          });
          const response = yield* team.fetchSlack(slackEventsPath, yield* signedEventRequest(body));
          assert.strictEqual(response.status, 200);
          yield* team.takeQueued();
          const shown = yield* mainList(team, linked);
          yield* read(team, linked, team.linus, sequenceOf(shown, tsB));
          yield* team.takeReadMarks();
          yield* runDue(team);
          assert.strictEqual(team.slack.readMarkOf(team.slack.people.linus.id, general), tsA);
        }),
      ),
    timeout,
  );

  it.live(
    "connecting again clears Slack's refusal, and read marks are on again",
    () =>
      withSlackTeam((team) =>
        Effect.gen(function* () {
          const linked = yield* linkGeneral(team);
          yield* danaWrites(team, tsA);
          const shown = yield* mainList(team, linked);
          team.slack.refuseCalls("conversations.mark", "missing_scope");
          yield* read(team, linked, team.linus, sequenceOf(shown, tsA));
          yield* team.takeReadMarks();
          yield* runDue(team);
          assert.strictEqual((yield* connectionOf(team, team.linus)).account?.readMarks, "refused");
          team.slack.refuseCalls("conversations.mark", null);
          const again = yield* connectUntilCode(
            team,
            team.linus,
            team.slack.people.linus,
            undefined,
            {
              purpose: "own",
            },
          );
          yield* finish(team, team.linus, again.finishCode);
          assert.strictEqual((yield* connectionOf(team, team.linus)).account?.readMarks, "on");
        }),
      ),
    timeout,
  );

  it.live(
    "someone not in the Slack channel spends no mark, and only their next read tries again, an hour on",
    () =>
      withSlackTeam((team) =>
        Effect.gen(function* () {
          const linked = yield* linkGeneral(team);
          const { linus } = team.slack.people;
          yield* danaWrites(team, tsA, tsB);
          const shown = yield* mainList(team, linked);
          team.slack.changeChannel(general, { members: [linus.id, dana] });
          yield* read(team, linked, team.ada, sequenceOf(shown, tsA));
          yield* team.takeReadMarks();
          // The mark ends: no conversations.mark, and nothing comes back by itself.
          const [ended] = yield* runDue(team);
          assert.isNull(ended?.retryInSeconds);
          assert.lengthOf(team.readMarks, 0);
          assert.notInclude(team.slack.calls, "conversations.mark");
          const [row] = yield* onDatabase(team.database, slackReadMarksForTests(team.workspaceId));
          assert.isFalse(row?.promised ?? true);
          // Her next read waits out the hour, calling nothing meanwhile.
          const calls = team.slack.calls.length;
          yield* read(team, linked, team.ada, sequenceOf(shown, tsB));
          const [waiting] = yield* team.takeReadMarks();
          assert.isAtLeast(waiting?.retryInSeconds ?? 0, 3_000);
          assert.strictEqual(team.slack.calls.length, calls);
          assert.lengthOf(marksOf(team), 0);
        }),
      ),
    timeout,
  );

  it.live(
    "a cursor Slack answers that does not read skips the mark, never marking blind",
    () =>
      withSlackTeam((team) =>
        Effect.gen(function* () {
          const linked = yield* linkGeneral(team);
          yield* danaWrites(team, tsA);
          const shown = yield* mainList(team, linked);
          team.slack.answerLastReadAs("yesterday");
          yield* read(team, linked, team.linus, sequenceOf(shown, tsA));
          yield* team.takeReadMarks();
          const [result] = yield* runDue(team);
          assert.isNull(result?.retryInSeconds);
          assert.lengthOf(marksOf(team), 0);
        }),
      ),
    timeout,
  );

  it.live(
    "a mark the queue gave up on after its retries is sent again by the sweep",
    () =>
      withSlackTeam((team) =>
        Effect.gen(function* () {
          const linked = yield* linkGeneral(team);
          yield* danaWrites(team, tsA);
          const shown = yield* mainList(team, linked);
          yield* read(team, linked, team.linus, sequenceOf(shown, tsA));
          yield* team.takeReadMarks();
          // Rate limited time after time, each retry spends one of the queue's.
          for (let retry = 0; retry < 3; retry += 1) {
            team.slack.rateLimitNext("conversations.mark", 30);
            const [limited] = yield* runDue(team);
            assert.isAtLeast(limited?.retryInSeconds ?? 0, 30);
          }
          // The queue gives the message up (past its 20 retries): it is gone.
          team.readMarks.splice(0);
          yield* onDatabase(team.database, loseSlackReadMarksForTests(team.workspaceId));
          yield* team.slackService.sweepInbox;
          assert.lengthOf(team.readMarks, 1);
          yield* runDue(team);
          assert.strictEqual(team.slack.readMarkOf(team.slack.people.linus.id, general), tsA);
        }),
      ),
    timeout,
  );

  it.live(
    "someone who left the channel is never marked; their row goes with them",
    () =>
      withSlackTeam((team) =>
        Effect.gen(function* () {
          const linked = yield* linkGeneral(team);
          yield* danaWrites(team, tsA);
          const shown = yield* mainList(team, linked);
          yield* read(team, linked, team.linus, sequenceOf(shown, tsA));
          yield* team.takeReadMarks();
          assert.lengthOf(
            yield* onDatabase(team.database, slackReadMarksForTests(team.workspaceId)),
            1,
          );
          // Linus leaves the workspace before the mark is due.
          const left = yield* team.fetchSlack(
            `/api/workspaces/${team.workspaceId}/leave`,
            jsonRequest("POST", team.linus.token, {}),
          );
          assert.strictEqual(left.status, 200);
          assert.lengthOf(
            yield* onDatabase(team.database, slackReadMarksForTests(team.workspaceId)),
            0,
          );
          const results = yield* runDue(team);
          assert.lengthOf(results, 1);
          assert.isNull(results[0]?.retryInSeconds);
          assert.lengthOf(marksOf(team), 0);
        }),
      ),
    timeout,
  );
});
