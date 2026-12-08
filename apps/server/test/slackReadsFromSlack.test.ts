import { assert, describe, it } from "@effect/vitest";
import {
  type ChannelMessage,
  findChannelAccess,
  findWorkspaceMember,
  listMessagesBefore,
  slackReadMarkWindow,
} from "@zeke/db";
import {
  closeSlackChannelForTests,
  forgetSlackChannelMemberForTests,
  insertSlackMessagesForTests,
  makeSlackEventsDueForTests,
  makeSlackReadMarksDueForTests,
  setSlackPostStateForTests,
  slackJobsForTests,
} from "@zeke/db/testing";
import {
  ChannelList,
  channelMessagesPath,
  channelUnreadPath,
  ChannelUnreadPosition,
  ChannelSequences,
  channelSequencesPath,
  MessageSent,
  SlackChannelLinked,
  SlackChannelsPage,
  SlackConnection,
  slackEventsPath,
  SlackReadsChecked,
  workspaceChannelsPath,
  workspaceMemberPath,
  workspaceSlackAccountReadsPath,
  workspaceSlackChannelsPath,
  workspaceSlackLinksPath,
  workspaceSlackPath,
} from "@zeke/shared";
import { slackReadsPerRun } from "@zeke/shared/slackReadMarks";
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

/** The main-list message at `sequence` as Linus reads it. */
const messageAt = (team: SlackTeam, linked: Linked, sequence: number) =>
  onDatabase(
    team.database,
    Effect.gen(function* () {
      const member = yield* findWorkspaceMember({
        workspaceId: team.workspaceId,
        userId: team.linus.user.id,
      });
      const access = yield* findChannelAccess(member, linked.channelId);
      const [found] = (yield* listMessagesBefore(access, { before: sequence + 1, limit: 1 }))
        .messages;
      assert.strictEqual(found?.sequence, sequence);
      return { id: found?.id ?? "", sequence };
    }),
  );

/** The sequence of the message Dana wrote at `ts`. */
const sequenceOf = (messages: ReadonlyArray<ChannelMessage>, ts: string) => {
  const found = messages.find((entry) => entry.text === `Note ${ts}`);
  assert.isDefined(found);
  return found?.sequence ?? -1;
};

/**
 * Asks for reads from Slack as `session`, through the route. The room
 * takes one ask a minute; unless `sameMinute`, the ask starts a new
 * minute, as an app asking a minute later would.
 */
const readsFromSlack = (
  team: SlackTeam,
  session: TestSession = team.linus,
  sameMinute: boolean = false,
) =>
  Effect.gen(function* () {
    if (!sameMinute) {
      team.recordedRooms.slackReads.clear();
    }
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
    "never undoes a Mark unread in Zeke until the person reads a newer message in Slack",
    () =>
      withSlackTeam((team) =>
        Effect.gen(function* () {
          const linked = yield* linkGeneral(team);
          const linus = team.slack.people.linus.id;
          yield* danaWrites(team, tsA, tsB);
          team.slack.readInSlack(linus, general, tsB);
          yield* readsFromSlack(team);
          const shown = yield* mainList(team, linked);
          assert.strictEqual(
            (yield* readStateOf(team, linked.channelId)).position,
            sequenceOf(shown, tsB),
          );
          // Linus marks A unread in Zeke; Slack's cursor stays at B.
          const fromA = shown.find((entry) => entry.text === `Note ${tsA}`);
          const marked = yield* expectJson(
            yield* team.fetchSlack(
              channelUnreadPath(team.workspaceId, linked.channelId),
              jsonRequest("POST", team.linus.token, {
                messageId: fromA?.id ?? "",
                markId: crypto.randomUUID(),
              }),
            ),
            200,
            ChannelUnreadPosition,
          );
          assert.strictEqual(marked.lastReadSequence, sequenceOf(shown, tsA) - 1);
          // Everything unread is from before the mark: Slack is not even asked.
          const calls = infoCalls(team);
          const skipped = yield* readsFromSlack(team);
          assert.strictEqual(skipped.checked, 0);
          assert.strictEqual(infoCalls(team), calls);
          assert.deepStrictEqual(yield* readStateOf(team, linked.channelId), {
            position: marked.lastReadSequence,
            unread: 2,
          });
          // C arrives: Slack is asked, but its cursor is still at B, from before the mark.
          yield* danaWrites(team, tsC);
          const stale = yield* readsFromSlack(team);
          assert.deepStrictEqual(
            { checked: stale.checked, moved: stale.moved },
            { checked: 1, moved: 0 },
          );
          assert.deepStrictEqual(yield* readStateOf(team, linked.channelId), {
            position: marked.lastReadSequence,
            unread: 3,
          });
          // Linus reads C in Slack: past the mark, so the position follows.
          team.slack.readInSlack(linus, general, tsC);
          const read = yield* readsFromSlack(team);
          assert.deepStrictEqual(
            { checked: read.checked, moved: read.moved },
            { checked: 1, moved: 1 },
          );
          const after = yield* mainList(team, linked);
          assert.deepStrictEqual(yield* readStateOf(team, linked.channelId), {
            position: sequenceOf(after, tsC),
            unread: 0,
          });
        }),
      ),
    timeout,
  );

  it.live(
    "a Mark unread further back than the walk still follows a newer read in Slack",
    () =>
      withSlackTeam((team) =>
        Effect.gen(function* () {
          const linked = yield* linkGeneral(team);
          const linus = team.slack.people.linus.id;
          // More of Ada's messages, all in Slack, than the walk looks at.
          yield* onDatabase(
            team.database,
            insertSlackMessagesForTests({
              workspaceId: team.workspaceId,
              channelId: linked.channelId,
              slackChannelId: general,
              authorUserId: team.ada.user.id,
              tses: Array.from(
                { length: slackReadMarkWindow + 50 },
                (_, index) => `1750000000.${String(index + 1).padStart(6, "0")}`,
              ),
            }),
          );
          yield* danaWrites(team, tsA);
          team.slack.readInSlack(linus, general, tsA);
          const atA = sequenceOf(yield* mainList(team, linked), tsA);
          // Linus marks unread from further back than the walk: his floor is A.
          const far = yield* messageAt(team, linked, atA - slackReadMarkWindow - 10);
          const marked = yield* expectJson(
            yield* team.fetchSlack(
              channelUnreadPath(team.workspaceId, linked.channelId),
              jsonRequest("POST", team.linus.token, {
                messageId: far.id,
                markId: crypto.randomUUID(),
              }),
            ),
            200,
            ChannelUnreadPosition,
          );
          assert.strictEqual(marked.lastReadSequence, far.sequence - 1);
          // B arrives; Slack's cursor is still at A, the floor: nothing moves.
          yield* danaWrites(team, tsB);
          const stale = yield* readsFromSlack(team);
          assert.deepStrictEqual(
            { checked: stale.checked, moved: stale.moved },
            { checked: 1, moved: 0 },
          );
          assert.strictEqual(
            (yield* readStateOf(team, linked.channelId)).position,
            marked.lastReadSequence,
          );
          // Linus reads B in Slack: past the floor, so the position follows.
          team.slack.readInSlack(linus, general, tsB);
          const read = yield* readsFromSlack(team);
          assert.deepStrictEqual(
            { checked: read.checked, moved: read.moved },
            { checked: 1, moved: 1 },
          );
          assert.deepStrictEqual(yield* readStateOf(team, linked.channelId), {
            position: sequenceOf(yield* mainList(team, linked), tsB),
            unread: 0,
          });
        }),
      ),
    timeout,
  );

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
          yield* danaWrites(team, tsA, tsB, tsC);
          const shown = yield* mainList(team, linked);
          // On A exactly: A.
          team.slack.readInSlack(linus, general, tsA);
          yield* readsFromSlack(team);
          assert.strictEqual(
            (yield* readStateOf(team, linked.channelId)).position,
            sequenceOf(shown, tsA),
          );
          // Between B and C (a message Zeke never copied, or none): B.
          team.slack.readInSlack(linus, general, "1800000000.000250");
          yield* readsFromSlack(team);
          const between = yield* readStateOf(team, linked.channelId);
          assert.strictEqual(between.position, sequenceOf(shown, tsB));
          assert.strictEqual(between.unread, 1);
          // Slack's empty cursor (nothing read) moves nothing.
          yield* readsFromSlack(team, team.ada);
          assert.strictEqual((yield* readStateOf(team, linked.channelId, team.ada)).unread, 3);
        }),
      ),
    timeout,
  );

  it.live(
    "a Zeke message on its way to Slack, or that failed to reach it, stops the move; one Slack took with no message does not",
    () =>
      withSlackTeam((team) =>
        Effect.gen(function* () {
          const linked = yield* linkGeneral(team);
          const linus = team.slack.people.linus.id;
          yield* danaWrites(team, tsA);
          // Ada posts from Zeke; its job to Slack is still to do.
          const sent = yield* expectJson(
            yield* team.fetchSlack(
              channelMessagesPath(team.workspaceId, linked.channelId),
              jsonRequest("POST", team.ada.token, {
                clientMessageId: crypto.randomUUID(),
                text: "From Zeke",
              }),
            ),
            200,
            MessageSent,
          );
          const setPost = (state: "queued" | "done" | "skipped" | "failed") =>
            onDatabase(
              team.database,
              setSlackPostStateForTests({
                workspaceId: team.workspaceId,
                messageId: sent.message.id,
                state,
              }),
            );
          yield* setPost("queued");
          yield* danaWrites(team, tsB, tsC);
          const jobs = yield* onDatabase(team.database, slackJobsForTests(team.workspaceId));
          const post = jobs.find((job) => job.messageId === sent.message.id);
          assert.strictEqual(post?.state, "queued");
          const shown = yield* mainList(team, linked);
          team.slack.readInSlack(linus, general, tsB);
          // On its way: Linus cannot have read it in Slack, so only A.
          yield* readsFromSlack(team);
          const waiting = yield* readStateOf(team, linked.channelId);
          assert.strictEqual(waiting.position, sequenceOf(shown, tsA));
          assert.isBelow(waiting.position, sent.message.sequence);
          // Failed to reach Slack: still not read there.
          yield* setPost("failed");
          yield* readsFromSlack(team);
          assert.strictEqual(
            (yield* readStateOf(team, linked.channelId)).position,
            sequenceOf(shown, tsA),
          );
          // Done with no message mapped (a files share Slack answered with none): passed over.
          yield* setPost("done");
          yield* readsFromSlack(team);
          const after = yield* readStateOf(team, linked.channelId);
          assert.strictEqual(after.position, sequenceOf(shown, tsB));
          assert.strictEqual(after.unread, 1);
        }),
      ),
    timeout,
  );

  it.live(
    "someone behind a band of copied history moves past it in one ask",
    () =>
      withSlackTeam((team) =>
        Effect.gen(function* () {
          const linked = yield* linkGeneral(team);
          const linus = team.slack.people.linus.id;
          // More copied rows than the walk looks at, past Linus's position.
          yield* onDatabase(
            team.database,
            insertSlackMessagesForTests({
              workspaceId: team.workspaceId,
              channelId: linked.channelId,
              slackChannelId: general,
              authorUserId: team.ada.user.id,
              tses: Array.from(
                { length: slackReadMarkWindow + 50 },
                (_, index) => `1750000000.${String(index + 1).padStart(6, "0")}`,
              ),
              copiedFromSlack: true,
            }),
          );
          yield* danaWrites(team, tsA, tsB);
          const shown = yield* mainList(team, linked);
          team.slack.readInSlack(linus, general, tsA);
          const answer = yield* readsFromSlack(team);
          assert.strictEqual(answer.moved, 1);
          const after = yield* readStateOf(team, linked.channelId);
          assert.strictEqual(after.position, sequenceOf(shown, tsA));
          assert.strictEqual(after.unread, 1);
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
          // Grace has no Slack account: nothing is asked, nothing checked,
          // and the room is not woken to count it.
          const calls = infoCalls(team);
          const grace = yield* readsFromSlack(team, team.grace);
          assert.strictEqual(grace.checked, 0);
          assert.strictEqual(infoCalls(team), calls);
          assert.isFalse(
            team.recordedRooms.slackReadsAsks.some((ask) => ask.userId === team.grace.user.id),
          );
          // Linus: general is unread, room-1 has nothing unread. Slack
          // says first that he is not in general (no cursor): checked,
          // nothing moves.
          const members = team.slack.membersOf(general);
          team.slack.changeChannel(general, {
            members: members.filter((member) => member !== linus),
          });
          const outOfIt = yield* readsFromSlack(team);
          assert.deepStrictEqual(
            { checked: outOfIt.checked, moved: outOfIt.moved },
            { checked: 1, moved: 0 },
          );
          assert.strictEqual((yield* readStateOf(team, linked.channelId)).unread, 1);
          team.slack.changeChannel(general, { members: [...members] });
          const answer = yield* readsFromSlack(team);
          assert.deepStrictEqual(
            { checked: answer.checked, moved: answer.moved },
            { checked: 1, moved: 1 },
          );
          const calls2 = calls + 2;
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
          assert.strictEqual(infoCalls(team), calls2);
          // Unread in general again. Zeke last read Linus out of the Slack
          // channel: it is not asked about.
          yield* danaWrites(team, tsC);
          yield* onDatabase(
            team.database,
            forgetSlackChannelMemberForTests({
              workspaceId: team.workspaceId,
              slackChannelId: general,
              slackUserId: linus,
            }),
          );
          assert.strictEqual((yield* readsFromSlack(team)).checked, 0);
          assert.strictEqual(infoCalls(team), calls2);
          assert.strictEqual((yield* readStateOf(team, linked.channelId)).unread, 1);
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
          const rooms: Array<string> = [];
          for (const [index, slackId] of slackIds.entries()) {
            const linked = yield* link(team, `room-${index + 1}`, { kind: "new" });
            rooms.push(linked.channelId);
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
          // The newest written first: the five written first are left.
          const unread = yield* Effect.forEach(rooms, (channelId) =>
            Effect.map(readStateOf(team, channelId), (state) => state.unread),
          );
          assert.deepStrictEqual(unread, [
            ...Array.from({ length: 5 }, () => 1),
            ...Array.from({ length: slackReadsPerRun }, () => 0),
          ]);
          // The next ask takes the rest: only those still unread.
          const second = yield* readsFromSlack(team);
          assert.strictEqual(second.checked, 5);
          assert.strictEqual(second.moved, 5);
        }),
      ),
    timeout * 3,
  );

  it.live(
    "Slack out of reach or a 429 ends the ask, a 429 saves the pause, and a pause skips every call",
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
          // Out of reach for the first call: the ask ends there.
          const before = infoCalls(team);
          team.slack.failNext("conversations.info");
          const unreachable = yield* readsFromSlack(team);
          assert.deepStrictEqual(
            { checked: unreachable.checked, moved: unreachable.moved },
            { checked: 1, moved: 0 },
          );
          assert.strictEqual(infoCalls(team), before + 1);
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
    "an ask spends at most its budget calling Slack; the channels left wait for the next",
    () =>
      withSlackTeam(
        (team) =>
          Effect.gen(function* () {
            yield* linkGeneral(team, ["C0000OTH01"]);
            yield* link(team, "room-1", { kind: "new" });
            yield* danaWrites(team, tsA);
            yield* danaWritesIn(team, "C0000OTH01", tsB);
            const linus = team.slack.people.linus.id;
            team.slack.readInSlack(linus, general, tsA);
            team.slack.readInSlack(linus, "C0000OTH01", tsB);
            // The first call takes longer than the whole budget.
            team.slack.afterCall(
              "conversations.info",
              infoCalls(team) + 1,
              () => new Promise((resolve) => setTimeout(resolve, 400)),
            );
            const slow = yield* readsFromSlack(team);
            assert.deepStrictEqual(
              { checked: slow.checked, moved: slow.moved },
              { checked: 1, moved: 1 },
            );
            const next = yield* readsFromSlack(team);
            assert.deepStrictEqual(
              { checked: next.checked, moved: next.moved },
              { checked: 1, moved: 1 },
            );
          }),
        fakeSlackSetUp,
        { readsFromSlackBudgetMillis: 200 },
      ),
    timeout,
  );

  it.live(
    "a channel whose access is gone by the time Slack answers is skipped",
    () =>
      withSlackTeam((team) =>
        Effect.gen(function* () {
          const linked = yield* linkGeneral(team);
          yield* danaWrites(team, tsA);
          team.slack.readInSlack(team.slack.people.linus.id, general, tsA);
          // Ada removes Linus from the workspace while Slack answers.
          team.slack.afterCall("conversations.info", infoCalls(team) + 1, () =>
            Effect.runPromise(
              team.fetchSlack(workspaceMemberPath(team.workspaceId, team.linus.user.id), {
                method: "DELETE",
                headers: jsonHeaders(team.ada.token),
              }),
            ),
          );
          team.recordedRooms.told.splice(0);
          const answer = yield* readsFromSlack(team);
          assert.deepStrictEqual(
            { checked: answer.checked, moved: answer.moved },
            { checked: 1, moved: 0 },
          );
          assert.lengthOf(channelReadsTold(team), 0);
          assert.isDefined(linked);
        }),
      ),
    timeout,
  );

  it.live(
    "the room takes one ask a minute per person: another answers that nothing was checked, with no Slack call",
    () =>
      withSlackTeam((team) =>
        Effect.gen(function* () {
          const linked = yield* linkGeneral(team);
          yield* danaWrites(team, tsA, tsB);
          const linus = team.slack.people.linus.id;
          team.slack.readInSlack(linus, general, tsA);
          const first = yield* readsFromSlack(team);
          assert.strictEqual(first.moved, 1);
          team.slack.readInSlack(linus, general, tsB);
          const calls = infoCalls(team);
          const again = yield* readsFromSlack(team, team.linus, true);
          assert.deepStrictEqual(
            { checked: again.checked, moved: again.moved },
            { checked: 0, moved: 0 },
          );
          assert.strictEqual(infoCalls(team), calls);
          assert.strictEqual((yield* readStateOf(team, linked.channelId)).unread, 1);
          // Someone else's ask is their own.
          yield* readsFromSlack(team, team.ada, true);
          // A minute on, it goes.
          const later = yield* readsFromSlack(team);
          assert.strictEqual(later.moved, 1);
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
    "a room that fails or never answers counts as a refusal: nothing checked, no Slack call",
    () =>
      withSlackTeam((team) =>
        Effect.gen(function* () {
          const linked = yield* linkGeneral(team);
          yield* danaWrites(team, tsA);
          team.slack.readInSlack(team.slack.people.linus.id, general, tsA);
          const calls = infoCalls(team);
          team.recordedRooms.slackReadsAnswer.current = Effect.die(
            new Error(`room ${team.workspaceId} exploded`),
          );
          const died = yield* readsFromSlack(team);
          assert.deepStrictEqual(
            { checked: died.checked, moved: died.moved },
            { checked: 0, moved: 0 },
          );
          team.recordedRooms.slackReadsAnswer.current = Effect.never;
          const started = Date.now();
          const hung = yield* readsFromSlack(team);
          assert.isBelow(Date.now() - started, 2_500);
          assert.deepStrictEqual(
            { checked: hung.checked, moved: hung.moved },
            { checked: 0, moved: 0 },
          );
          assert.strictEqual(infoCalls(team), calls);
          assert.strictEqual((yield* readStateOf(team, linked.channelId)).unread, 1);
          const logs = team.logLines.join("\n");
          assert.include(logs, "Asking a room to count an ask of reads from Slack failed.");
          assert.include(
            logs,
            "Asking a room to count an ask of reads from Slack failed: it timed out.",
          );
          assert.notInclude(logs, "exploded");
        }),
      ),
    timeout,
  );

  it.live(
    "the person's own post that failed to reach Slack does not stop the move",
    () =>
      withSlackTeam((team) =>
        Effect.gen(function* () {
          const linked = yield* linkGeneral(team);
          yield* danaWrites(team, tsA);
          const own = yield* expectJson(
            yield* team.fetchSlack(
              channelMessagesPath(team.workspaceId, linked.channelId),
              jsonRequest("POST", team.linus.token, {
                clientMessageId: crypto.randomUUID(),
                text: "Mine, from Zeke",
              }),
            ),
            200,
            MessageSent,
          );
          yield* onDatabase(
            team.database,
            setSlackPostStateForTests({
              workspaceId: team.workspaceId,
              messageId: own.message.id,
              state: "failed",
            }),
          );
          yield* danaWrites(team, tsB, tsC);
          const shown = yield* mainList(team, linked);
          team.slack.readInSlack(team.slack.people.linus.id, general, tsB);
          yield* readsFromSlack(team);
          const after = yield* readStateOf(team, linked.channelId);
          assert.strictEqual(after.position, sequenceOf(shown, tsB));
          assert.isAbove(after.position, own.message.sequence);
          assert.strictEqual(after.unread, 1);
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
          // With nothing to ask Slack about, the room is never asked to count.
          assert.lengthOf(team.recordedRooms.slackReadsAsks, 0);
        }),
      ),
    timeout,
  );
});
