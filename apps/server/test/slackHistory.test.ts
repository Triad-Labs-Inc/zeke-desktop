import { assert, describe, it } from "@effect/vitest";
import {
  findChannelAccess,
  findSlackAuthors,
  findSlackHistoryCopy,
  findWorkspaceMember,
  listChannelSequences,
  listMessagesBefore,
  markChannelRead,
  giveUpSlackHistoryCopy,
  saveSlackHistoryStep,
  sendMessage,
  setWorkspaceMessageRetention,
  startSlackHistoryCopy,
} from "@zeke/db";
import {
  ageSlackHistoryCopiesForTests,
  channelRowsForTests,
  sequencesByPositionForTests,
  slackJobsForTests,
  slackTsMicrosForTests,
  fillSlackHistoryHoldsForTests,
  holdSlackLockForTests,
  insertSlackPeopleForTests,
  constraintFailureForTests,
  makeSlackEventsDueForTests,
  markSlackChannelPrivateForTests,
  setSlackLinkBoundaryForTests,
  skippedSlackMessagesForTests,
  slackMessageMapForTests,
  slackHistoryCopiesForTests,
  slackHistoryHoldsForTests,
  slackInboxRowsForTests,
} from "@zeke/db/testing";
import {
  ChannelList,
  ChannelSequences,
  channelSequencesPath,
  conversationsPath,
  MessageChanges,
  MessagePage,
  messagesAfterPath,
  messagesBeforePath,
  messagesByPositionPath,
  messagesChangedAfterPath,
  OpenedConversation,
  SlackChannelLinked,
  ThreadPage,
  threadRepliesPath,
  SlackChannelsPage,
  slackEventsPath,
  workspaceChannelsPath,
  workspaceSlackChannelsPath,
  workspaceSlackDisconnectPath,
  workspaceSlackLinkPath,
  workspaceSlackLinksPath,
} from "@zeke/shared";
import { Deferred, Effect, Fiber, Predicate } from "effect";
import { makeRetentionSweep } from "../src/messageRetentionSweep.ts";
import { Rooms } from "../src/Rooms.ts";
import { CopyBroken, copyQueryFailure, type HistorySettings } from "../src/slack/slackHistory.ts";
import { type FakeSlackMessage, signedEventRequest, slackEvents } from "./fakeSlack.ts";
import {
  connectUntilCode,
  connectWorkspace,
  finish,
  type SlackTeam,
  withSlackTeam,
} from "./slackTestTeam.ts";
import type { TestSession } from "./testBetterAuth.ts";
import {
  assertNothingByPosition,
  bearer,
  expectJson,
  jsonHeaders,
  jsonRequest,
  onDatabase,
  timeout,
} from "./testRoutes.ts";

/**
 * The Slack bridge's fifth layer against the local Postgres and the local
 * stand-in for Slack: copying a linked channel's history, a step at a
 * time (the tests hand the history queue's steps to its consumer
 * themselves), and the awkward orders a copy can meet. People, channels
 * and texts are invented.
 */

const general = "C0000GEN01";
const dana = "U0000DAN01";

/** Thirty days ago, in whole seconds: every message's time counts from it. */
const base = Math.floor(Date.now() / 1000) - 30 * 86_400;

/** A Slack `ts` `n` seconds after {@link base}. */
const at = (n: number) => `${base + n}.000100`;

/** Small steps, so a few messages take several. */
const smallSteps: HistorySettings = {
  pageSize: 2,
  repliesPageSize: 1,
  repliesCallsPerStep: 2,
  permalinksPerStep: 10,
  reactorsReadPerStep: 20,
  authorsReadPerStep: 50,
  publicCheckSeconds: 0,
  boundaryWaitSeconds: 15 * 60,
  pickupPerRun: 20,
};

const text = (n: number, words: string, fields: Partial<FakeSlackMessage> = {}) => ({
  type: "message",
  user: dana,
  text: words,
  ts: at(n),
  ...fields,
});

interface Linked {
  readonly channelId: string;
  readonly linkId: string;
}

const accessOf = (team: SlackTeam, channelId: string, session: TestSession) =>
  Effect.gen(function* () {
    const member = yield* findWorkspaceMember({
      workspaceId: team.workspaceId,
      userId: session.user.id,
    });
    return yield* findChannelAccess(member, channelId);
  });

/** Ada and Linus connect their own Slack; Dana is only in Slack; the people and channel exist. */
const setUp = (
  team: SlackTeam,
  messages: ReadonlyArray<FakeSlackMessage>,
  channel: {
    readonly id: string;
    readonly isPrivate?: boolean;
    readonly members?: ReadonlyArray<string>;
  } = {
    id: general,
  },
) =>
  Effect.gen(function* () {
    const teamId = team.slack.teams.test.id;
    const { ada, linus } = team.slack.people;
    team.slack.addUser({ id: ada.id, teamId, realName: "Ada Lovelace" });
    team.slack.addUser({ id: linus.id, teamId, realName: "Linus Example" });
    team.slack.addUser({ id: dana, teamId, realName: "Dana Okafor" });
    team.slack.addChannel({
      id: channel.id,
      teamId,
      name: channel.id === general ? "general" : "history",
      isPrivate: channel.isPrivate ?? false,
      members: channel.members ?? [ada.id, linus.id, dana],
    });
    for (const message of messages) {
      team.slack.addMessage(channel.id, message);
    }
    yield* connectWorkspace(team, team.ada);
    const own = yield* connectUntilCode(team, team.linus, linus, undefined, { purpose: "own" });
    yield* finish(team, team.linus, own.finishCode);
  });

/** Links the Slack channel `slackChannelId` to Zeke's general (or a new channel). */
const link = (
  team: SlackTeam,
  slackChannelId: string = general,
  target: "general" | "new" = "general",
) =>
  Effect.gen(function* () {
    const page = yield* expectJson(
      yield* team.fetchSlack(workspaceSlackChannelsPath(team.workspaceId), {
        headers: bearer(team.ada.token),
      }),
      200,
      SlackChannelsPage,
    );
    const name = slackChannelId === general ? "general" : "history";
    const row = page.channels.find((channel) => channel.name === name);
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
          target:
            target === "new"
              ? { kind: "new" }
              : { kind: "existing", channelId: zekeGeneral?.id ?? "" },
        }),
      ),
      200,
      SlackChannelLinked,
    );
    return { channelId: linked.channelId, linkId: linked.linkId } satisfies Linked;
  });

const deliver = (team: SlackTeam, body: unknown) =>
  Effect.gen(function* () {
    const request = yield* signedEventRequest(body);
    const response = yield* team.fetchSlack(slackEventsPath, request);
    assert.strictEqual(response.status, 200);
  });

const event = (team: SlackTeam, fields: FakeSlackMessage) =>
  slackEvents.message(team.slack.teams.test.id, general, { type: "message", ...fields });

const rowsOf = (team: SlackTeam, linked: Linked) =>
  onDatabase(team.database, channelRowsForTests(linked.channelId));

const copiesOf = (team: SlackTeam, linked: Linked) =>
  onDatabase(team.database, slackHistoryCopiesForTests(linked.channelId));

const holdsOf = (team: SlackTeam) =>
  onDatabase(team.database, slackHistoryHoldsForTests(team.workspaceId));

/** The messages of the linked channel as Linus reads them. */
const pageOf = (team: SlackTeam, linked: Linked) =>
  onDatabase(
    team.database,
    Effect.gen(function* () {
      const access = yield* accessOf(team, linked.channelId, team.linus);
      return (yield* listMessagesBefore(access, { before: undefined, limit: 50 })).messages;
    }),
  );

/** The rows shown, by text, in sequence order: the hidden band row left out. */
const shownTexts = (
  rows: ReadonlyArray<{ readonly text: string; readonly deletedAt: Date | null }>,
) => rows.filter((row) => row.deletedAt === null).map((row) => row.text);

/** A message an app posted, at `at(n)`. */
const botMessage = (n: number, botId: string, words: string) => ({
  type: "message",
  subtype: "bot_message",
  bot_id: botId,
  text: words,
  ts: at(n),
});

describe("copying a linked Slack channel's history", () => {
  it.live(
    "copies in Slack's order below everything live, with threads and reactions, counting and notifying for nobody, and a live reply waits for its thread",
    () =>
      withSlackTeam(
        (team) =>
          Effect.gen(function* () {
            const { linus } = team.slack.people;
            yield* setUp(team, [
              text(1, "first"),
              text(2, "has a thread", {
                user: team.slack.people.ada.id,
                thread_ts: at(2),
                reply_count: 3,
                reactions: [{ name: "thumbsup", users: [dana, linus.id], count: 2 }],
              }),
              text(3, "reply one", { thread_ts: at(2) }),
              text(4, `asks <@${linus.id}> and <@${dana}>`),
              text(5, "reply two", { user: linus.id, thread_ts: at(2) }),
              text(6, "broadcast", { subtype: "thread_broadcast", thread_ts: at(2) }),
              text(7, "newest"),
            ]);
            // Zeke's general has a message before the link; Ada has read it, Linus not.
            const generalId = (yield* expectJson(
              yield* team.fetchSlack(workspaceChannelsPath(team.workspaceId), {
                headers: bearer(team.ada.token),
              }),
              200,
              ChannelList,
            )).channels.find((channel) => channel.isGeneral)?.id;
            yield* onDatabase(
              team.database,
              Effect.gen(function* () {
                const access = yield* accessOf(team, generalId ?? "", team.ada);
                const sent = yield* sendMessage(access, {
                  clientMessageId: "0b9f3f4c-61f6-4c3c-9b3a-5f2cbbd2f0a1",
                  text: "before the link",
                  reply: null,
                });
                yield* markChannelRead(access, sent.latestSequence);
              }),
            );
            const linked = yield* link(team);
            assert.strictEqual(team.historyQueued.length, 1);

            // Live messages arrive before the copy: one, and a reply to history's thread.
            yield* deliver(team, event(team, text(10, "live one")));
            yield* deliver(team, event(team, text(11, "live reply", { thread_ts: at(2) })));
            const waiting = yield* team.takeQueued();
            // The reply waits for the copy, which sends it again: no retry of its own.
            assert.isTrue(waiting.every((result) => result.retryInSeconds === null));
            assert.deepStrictEqual(
              (yield* holdsOf(team)).map((wait) => wait.heldTs),
              [at(2)],
            );
            team.recordedRooms.told.splice(0);
            // The live one left its mobile push job; the waiting reply has none yet.
            assert.strictEqual(team.pushJobs.splice(0).length, 1);

            const steps = yield* team.takeHistory();
            assert.isAbove(steps.length, 2);
            assert.deepStrictEqual(steps.at(-1), { kind: "ended" });
            // The reply that waited was sent to the live queue again by the step that wrote its parent.
            assert.isAbove(team.queued.length, 0);
            yield* team.takeQueued();

            const rows = yield* rowsOf(team, linked);
            const mainList = rows.filter(
              (row) =>
                row.deletedAt === null && (row.parentMessageId === null || row.alsoInChannel),
            );
            assert.deepStrictEqual(
              // Dana, only in Slack, is named by her Slack person's id.
              mainList.map((row) => row.text.replace(/<@[0-9a-f-]{36}>/, "<@dana>")),
              [
                "before the link",
                "first",
                "has a thread",
                `asks <@${team.linus.user.id}> and <@dana>`,
                "broadcast",
                "newest",
                "live one",
              ],
            );
            const parent = rows.find((row) => row.text === "has a thread");
            const thread = rows.filter((row) => row.parentMessageId === parent?.id);
            assert.deepStrictEqual(
              thread.map((row) => row.text),
              ["reply one", "reply two", "broadcast", "live reply"],
            );
            assert.strictEqual(parent?.replyCount, 4);
            const copied = rows.filter((row) => row.slackHistory);
            assert.strictEqual(copied.length, 7);
            assert.isTrue(copied.every((row) => row.mentionRows === 0 && row.change !== null));
            assert.strictEqual(
              copied.find((row) => row.text === "first")?.createdAt.getTime(),
              (base + 1) * 1000,
            );
            // The band: Zeke's earlier message below every copied one, live ones above.
            const sequence = (words: string) =>
              rows.find((row) => row.text === words)?.sequence ?? 0;
            assert.isBelow(sequence("before the link"), sequence("first"));
            assert.isBelow(sequence("newest"), sequence("live one"));
            assert.isBelow(sequence("newest"), sequence("live reply"));
            assert.isBelow(sequence("first"), sequence("reply one"));

            // Reactions: Dana's as someone only in Slack, Linus's as himself.
            const page = yield* onDatabase(
              team.database,
              Effect.gen(function* () {
                const access = yield* accessOf(team, linked.channelId, team.linus);
                return yield* listMessagesBefore(access, { before: undefined, limit: 50 });
              }),
            );
            const read = page.messages.find((message) => message.text === "has a thread");
            assert.strictEqual(read?.reactions[0]?.count, 2);
            // Every Slack reaction is a row keyed by its Slack person, as live writes it.
            const parentRow = rows.find((row) => row.text === "has a thread");
            assert.deepStrictEqual([parentRow?.memberReactions, parentRow?.slackReactions], [0, 2]);
            assert.isTrue(read?.slackHistory);
            const asks = page.messages.find((message) => message.text.startsWith("asks"));
            assert.deepStrictEqual(
              asks?.mentions?.people.map((person) => [person.userId, person.name, person.slack]),
              [
                [team.linus.user.id, team.linus.user.name, undefined],
                [asks?.mentions?.people[1]?.userId, "Dana Okafor", true],
              ],
            );
            assert.strictEqual(
              asks?.text,
              `asks <@${team.linus.user.id}> and <@${asks?.mentions?.people[1]?.userId}>`,
            );
            assert.isFalse(asks?.mentionsReader);

            // No notice of a new message for the copied ones; a copied change told.
            const told = team.recordedRooms.told.map((entry) => entry.command);
            assert.deepStrictEqual(
              told.filter((command) => command.kind === "ChannelMessage").length,
              1,
            );
            const changed = told.filter(
              (command) => command.kind === "MessagesChanged" && command.copied === true,
            );
            assert.isAbove(changed.length, 0);
            assert.isTrue(
              changed.every(
                (command) => command.kind === "MessagesChanged" && command.mentioned === null,
              ),
            );
            assert.isTrue(told.some((command) => command.kind === "SlackChanged"));
            // Mobile pushes likewise: the live reply's alone, never a copied message's.
            assert.deepStrictEqual(
              team.pushJobs.flatMap((job) =>
                job.kind === "message" || job.kind === "reaction" ? [job.messageId] : [],
              ),
              rows.filter((row) => row.text === "live reply").map((row) => row.id),
            );

            // Read positions: Ada was at the latest, so copied history is not unread for her.
            const sequences = (session: TestSession) =>
              onDatabase(
                team.database,
                Effect.gen(function* () {
                  const member = yield* findWorkspaceMember({
                    workspaceId: team.workspaceId,
                    userId: session.user.id,
                  });
                  return (yield* listChannelSequences(member)).find(
                    (entry) => entry.channelId === linked.channelId,
                  );
                }),
              );
            assert.strictEqual((yield* sequences(team.ada))?.unreadCount, 1);
            assert.strictEqual((yield* sequences(team.linus))?.mentionCount, 0);
            // History is never unread: Linus, behind the band, has only the
            // message from before the link and the live one.
            assert.strictEqual((yield* sequences(team.linus))?.unreadCount, 2);
            const [copy] = yield* copiesOf(team, linked);
            assert.strictEqual(copy?.state, "done");
            assert.strictEqual(copy?.copiedCount, 7);

            // The channel list shows the copy done; logs never carry text, names or ids.
            const list = yield* expectJson(
              yield* team.fetchSlack(workspaceChannelsPath(team.workspaceId), {
                headers: bearer(team.ada.token),
              }),
              200,
              ChannelList,
            );
            assert.deepStrictEqual(
              list.channels.find((channel) => channel.id === linked.channelId)?.slack?.history,
              { state: "done", percent: 100, since: new Date((base + 1) * 1000).toISOString() },
            );
            const logs = team.logLines.join("\n");
            for (const secret of [
              "has a thread",
              "Dana",
              dana,
              general,
              linked.channelId,
              linus.id,
            ]) {
              assert.notInclude(logs, secret);
            }
          }),
        undefined,
        { history: smallSteps },
      ),
    timeout,
  );

  it.live(
    "on Slack's slow tier, takes the 15 messages a call answers and still copies every message and reply once",
    () =>
      withSlackTeam(
        (team) =>
          Effect.gen(function* () {
            team.slack.capMessagesPerCall(15);
            const replies = Array.from({ length: 20 }, (_, index) =>
              text(41 + index, `reply ${index}`, { thread_ts: at(1) }),
            );
            const top = Array.from({ length: 40 }, (_, index) =>
              index === 0
                ? text(1, "message 0", { thread_ts: at(1), reply_count: 20 })
                : text(1 + index, `message ${index}`),
            );
            // The thread's replies are newer than every top-level message
            // but the boundary is the newest top-level one: the copy reads
            // them to the thread's newest all the same.
            yield* setUp(team, [...top, ...replies]);
            const linked = yield* link(team);
            const steps = yield* team.takeHistory();
            assert.deepStrictEqual(steps.at(-1), { kind: "ended" });

            const rows = yield* rowsOf(team, linked);
            const texts = rows.filter((row) => row.deletedAt === null).map((row) => row.text);
            assert.strictEqual(texts.length, 60);
            assert.strictEqual(new Set(texts).size, 60);
            const [copy] = yield* copiesOf(team, linked);
            assert.strictEqual(copy?.state, "done");
            // 200 asked a page, 15 answered: the walk went on from what came.
            assert.isAtLeast(
              team.slack.calls.filter((method) => method === "conversations.history").length,
              3,
            );
          }),
        undefined,
        { history: { ...smallSteps, pageSize: 200, repliesPageSize: 200 } },
      ),
    timeout,
  );

  it.live(
    "goes on where it stopped after a lost message, saves a step once when two run at once, and writes nothing twice",
    () =>
      withSlackTeam(
        (team) =>
          Effect.gen(function* () {
            yield* setUp(
              team,
              [1, 2, 3, 4, 5].map((n) => text(n, `message ${n}`)),
            );
            const linked = yield* link(team);
            const [copyId = ""] = team.historyQueued;
            yield* team.takeHistory(1);
            // The next step's message is lost (a deploy): the hourly sweep sends it again.
            team.historyQueued.splice(0);
            yield* onDatabase(
              team.database,
              ageSlackHistoryCopiesForTests({
                workspaceId: team.workspaceId,
                channelId: linked.channelId,
              }),
            );
            yield* team.slackService.sweepHistory;
            assert.deepStrictEqual(team.historyQueued, [copyId]);
            team.historyQueued.splice(0);
            // The same step delivered twice at once: one saves, the other finds it saved.
            const [first, second] = yield* Effect.all(
              [
                team.slackService.takeHistoryStep(copyId),
                team.slackService.takeHistoryStep(copyId),
              ],
              { concurrency: 2 },
            );
            assert.sameMembers([first?.kind, second?.kind], ["next", "ended"]);
            team.historyQueued.push(copyId);
            yield* team.takeHistory();
            const rows = yield* rowsOf(team, linked);
            assert.deepStrictEqual(
              shownTexts(rows).filter((words) => words.startsWith("message")),
              ["message 1", "message 2", "message 3", "message 4", "message 5"],
            );
            const [copy] = yield* copiesOf(team, linked);
            assert.strictEqual(copy?.state, "done");
            assert.strictEqual(copy?.copiedCount, 5);
          }),
        undefined,
        { history: smallSteps },
      ),
    timeout,
  );

  it.live(
    "a live event for history's ts writes nothing; a delete before the copy keeps it out",
    () =>
      withSlackTeam(
        (team) =>
          Effect.gen(function* () {
            yield* setUp(team, [text(1, "kept"), text(2, "deleted in Slack"), text(3, "newest")]);
            const linked = yield* link(team);
            yield* deliver(team, event(team, text(1, "kept")));
            yield* deliver(
              team,
              slackEvents.messageDeleted(team.slack.teams.test.id, general, at(2), at(20)),
            );
            yield* team.takeQueued();
            yield* team.takeHistory();
            const rows = yield* rowsOf(team, linked);
            assert.deepStrictEqual(
              shownTexts(rows).filter((words) => words !== "before the link"),
              ["kept", "newest"],
            );
          }),
        undefined,
        { history: smallSteps },
      ),
    timeout,
  );

  it.live(
    "a reader disconnected by Slack mid-copy: the next one goes on",
    () =>
      withSlackTeam(
        (team) =>
          Effect.gen(function* () {
            yield* setUp(
              team,
              [1, 2, 3, 4].map((n) => text(n, `message ${n}`)),
            );
            const linked = yield* link(team);
            yield* team.takeHistory(1);
            team.slack.revokePerson(team.slack.people.ada.id);
            yield* team.takeHistory();
            const [copy] = yield* copiesOf(team, linked);
            assert.strictEqual(copy?.state, "done");
            assert.strictEqual(copy?.copiedCount, 4);
          }),
        undefined,
        { history: smallSteps },
      ),
    timeout,
  );

  it.live(
    "the only reader leaves the private Slack channel mid-copy: the copy waits, and goes on once they are back",
    () =>
      withSlackTeam(
        (team) =>
          Effect.gen(function* () {
            const channel = {
              id: "G0000HIS01",
              isPrivate: true,
              members: [team.slack.people.ada.id, dana],
            };
            yield* setUp(
              team,
              [1, 2, 3, 4].map((n) => text(n, `message ${n}`)),
              channel,
            );
            const linked = yield* link(team, channel.id, "new");
            yield* team.takeHistory(1);
            team.slack.changeChannel(channel.id, { members: [dana] });
            assert.deepStrictEqual(yield* team.takeHistory(), [{ kind: "ended" }]);
            const [waiting] = yield* copiesOf(team, linked);
            assert.strictEqual(waiting?.state, "copying");
            assert.notInclude(team.logLines.join("\n"), channel.id);

            team.slack.changeChannel(channel.id, { members: channel.members });
            yield* onDatabase(
              team.database,
              ageSlackHistoryCopiesForTests({
                workspaceId: team.workspaceId,
                channelId: linked.channelId,
              }),
            );
            yield* team.slackService.sweepHistory;
            yield* team.takeHistory();
            const [copy] = yield* copiesOf(team, linked);
            assert.strictEqual(copy?.state, "done");
            assert.strictEqual(copy?.copiedCount, 4);
          }),
        undefined,
        { history: smallSteps },
      ),
    timeout,
  );

  it.live(
    "rate limited: the step comes back after Slack's Retry-After",
    () =>
      withSlackTeam(
        (team) =>
          Effect.gen(function* () {
            yield* setUp(
              team,
              [1, 2, 3].map((n) => text(n, `message ${n}`)),
            );
            const linked = yield* link(team);
            const [copyId = ""] = team.historyQueued.splice(0);
            team.slack.rateLimitNext("conversations.history", 1);
            const limited = yield* team.slackService.takeHistoryStep(copyId);
            assert.strictEqual(limited.kind, "retry");
            assert.isAtLeast(limited.kind === "retry" ? limited.seconds : 0, 1);
            // Asked again at once, it still waits for the pause.
            assert.strictEqual((yield* team.slackService.takeHistoryStep(copyId)).kind, "retry");
            yield* Effect.sleep("1200 millis");
            team.historyQueued.push(copyId);
            yield* team.takeHistory();
            const [copy] = yield* copiesOf(team, linked);
            assert.strictEqual(copy?.state, "done");
          }),
        undefined,
        { history: smallSteps },
      ),
    timeout,
  );

  it.live(
    "linked again, it copies only what was missed, in a band of its own above the first",
    () =>
      withSlackTeam(
        (team) =>
          Effect.gen(function* () {
            yield* setUp(team, [text(1, "one"), text(2, "two")]);
            const first = yield* link(team);
            yield* team.takeHistory();
            const unlinked = yield* team.fetchSlack(
              workspaceSlackLinkPath(team.workspaceId, first.linkId),
              { method: "DELETE", headers: jsonHeaders(team.ada.token) },
            );
            assert.strictEqual(unlinked.status, 200);
            team.slack.addMessage(general, text(3, "missed three"));
            team.slack.addMessage(general, text(4, "missed four"));
            const again = yield* link(team);
            assert.strictEqual(again.linkId, first.linkId);
            yield* team.takeHistory();
            const copies = yield* copiesOf(team, again);
            assert.strictEqual(copies.length, 2);
            assert.strictEqual(copies[1]?.fromTs, at(2));
            assert.strictEqual(copies[1]?.copiedCount, 2);
            assert.isAbove(copies[1]?.top ?? 0, copies[0]?.top ?? 0);
            const rows = yield* rowsOf(team, again);
            assert.deepStrictEqual(shownTexts(rows), ["one", "two", "missed three", "missed four"]);
          }),
        undefined,
        { history: smallSteps },
      ),
    timeout,
  );

  it.live(
    "a live reply whose thread the copy reaches late waits for it, its tries not counted; one older than the copy reaches is dropped",
    () =>
      withSlackTeam(
        (team) =>
          Effect.gen(function* () {
            yield* setUp(team, [
              text(1, "old thread", { thread_ts: at(1), reply_count: 1 }),
              text(2, "old reply", { thread_ts: at(1) }),
              ...[3, 4, 5, 6, 7, 8].map((n) => text(n, `message ${n}`)),
            ]);
            const linked = yield* link(team);
            yield* deliver(team, event(team, text(20, "late reply", { thread_ts: at(1) })));
            // Older than the 180 days a copy reaches: nothing will ever write its parent.
            const ancient = `${base - 200 * 86_400}.000100`;
            yield* deliver(team, event(team, text(21, "ancient reply", { thread_ts: ancient })));
            const results = yield* team.takeQueued();
            assert.isTrue(results.every((result) => result.retryInSeconds === null));
            const [held] = yield* holdsOf(team);
            assert.strictEqual(held?.heldTs, at(1));
            assert.strictEqual((yield* holdsOf(team)).length, 1);
            const rows = yield* onDatabase(team.database, slackInboxRowsForTests(team.workspaceId));
            const row = rows.find((entry) => entry.id === held?.inboxId);
            assert.strictEqual(row?.state, "queued");
            assert.strictEqual(row?.attempts, 0);
            assert.include(
              team.logLines.join("\n"),
              "A Slack reply whose thread is older than the copied history was skipped.",
            );

            // A step that does not reach the thread leaves it waiting.
            yield* team.takeHistory(1);
            assert.strictEqual((yield* holdsOf(team)).length, 1);
            assert.deepStrictEqual(team.queued, []);

            yield* team.takeHistory();
            assert.deepStrictEqual(team.queued, [held?.inboxId]);
            assert.deepStrictEqual(yield* holdsOf(team), []);
            yield* team.takeQueued();
            const written = yield* rowsOf(team, linked);
            const parent = written.find((entry) => entry.text === "old thread");
            assert.deepStrictEqual(
              written.filter((entry) => entry.parentMessageId === parent?.id).map((e) => e.text),
              ["old reply", "late reply"],
            );
            assert.isUndefined(written.find((entry) => entry.text === "ancient reply"));
          }),
        undefined,
        { history: smallSteps },
      ),
    timeout,
  );

  it.live(
    "an edit and reactions that land between a step's read and its write are not lost",
    () =>
      withSlackTeam(
        (team) =>
          Effect.gen(function* () {
            const teamId = team.slack.teams.test.id;
            const { linus } = team.slack.people;
            // Slack's own copy stays as the step reads it: the events come after that read.
            yield* setUp(team, [
              text(1, "before the edit"),
              text(2, "no reaction yet"),
              text(3, "a reaction taken back", {
                reactions: [{ name: "thumbsup", users: [dana], count: 1 }],
              }),
            ]);
            const linked = yield* link(team);
            yield* deliver(
              team,
              slackEvents.messageChanged(
                teamId,
                general,
                { type: "message", user: dana, text: "after the edit", ts: at(1) },
                at(30),
              ),
            );
            yield* deliver(
              team,
              slackEvents.reaction(teamId, {
                type: "reaction_added",
                user: linus.id,
                reaction: "tada",
                channel: general,
                ts: at(2),
              }),
            );
            yield* deliver(
              team,
              slackEvents.reaction(teamId, {
                type: "reaction_removed",
                user: dana,
                reaction: "thumbsup",
                channel: general,
                ts: at(3),
              }),
            );
            yield* team.takeQueued();
            assert.sameMembers(
              (yield* holdsOf(team)).map((wait) => wait.heldTs),
              [at(1), at(2), at(3)],
            );

            yield* team.takeHistory();
            assert.strictEqual(team.queued.length, 3);
            yield* team.takeQueued();
            assert.deepStrictEqual(yield* holdsOf(team), []);

            const page = yield* pageOf(team, linked);
            const byTs = (words: string) => page.find((message) => message.text === words);
            assert.isDefined(byTs("after the edit"));
            assert.isUndefined(byTs("before the edit"));
            assert.deepStrictEqual(
              byTs("no reaction yet")?.reactions.map((reaction) => reaction.count),
              [1],
            );
            assert.deepStrictEqual(byTs("a reaction taken back")?.reactions, []);
          }),
        undefined,
        { history: smallSteps },
      ),
    timeout,
  );

  it.live(
    "a link whose boundary read failed: the band is reserved at once, the copy waits however long, and starts in the step that finds the boundary",
    () =>
      withSlackTeam(
        (team) =>
          Effect.gen(function* () {
            yield* setUp(team, []);
            // The boundary's read after the link's commit fails.
            team.slack.failNext("conversations.history");
            const linked = yield* link(team);
            const [copyId = ""] = team.historyQueued;
            assert.deepStrictEqual(yield* team.takeHistory(1), [{ kind: "retry", seconds: 30 }]);
            const [waiting] = yield* copiesOf(team, linked);
            assert.strictEqual(waiting?.boundaryTs, null);
            assert.strictEqual(waiting?.state, "queued");
            // The window says why it does not move yet.
            assert.strictEqual(waiting?.waiting, "starting");
            const band = (yield* rowsOf(team, linked)).find((row) => row.deletedAt !== null);
            assert.strictEqual(band?.sequence, waiting?.top);

            // The sweep reads the boundary later; the copy starts and copies in one step.
            team.slack.addMessage(general, text(1, "one"));
            team.slack.addMessage(general, text(2, "two"));
            yield* onDatabase(team.database, setSlackLinkBoundaryForTests(linked.linkId, at(2)));
            team.historyQueued.push(copyId);
            yield* team.takeHistory();
            const [copy] = yield* copiesOf(team, linked);
            assert.strictEqual(copy?.state, "done");
            assert.strictEqual(copy?.boundaryTs, at(2));
            const rows = yield* rowsOf(team, linked);
            assert.deepStrictEqual(shownTexts(rows), ["one", "two"]);
            assert.isTrue(rows.every((row) => row.sequence <= (copy?.top ?? 0)));
          }),
        undefined,
        { history: smallSteps },
      ),
    timeout,
  );

  it.live(
    "a boundary still not read when the steps stop waiting leaves the copy to the hourly sweep, never done",
    () =>
      withSlackTeam(
        (team) =>
          Effect.gen(function* () {
            yield* setUp(team, [text(1, "one")]);
            team.slack.failNext("conversations.history");
            const linked = yield* link(team);
            assert.deepStrictEqual(yield* team.takeHistory(), [{ kind: "ended" }]);
            const [waiting] = yield* copiesOf(team, linked);
            assert.strictEqual(waiting?.state, "queued");
            const list = yield* expectJson(
              yield* team.fetchSlack(workspaceChannelsPath(team.workspaceId), {
                headers: bearer(team.ada.token),
              }),
              200,
              ChannelList,
            );
            assert.strictEqual(
              list.channels.find((channel) => channel.id === linked.channelId)?.slack?.history
                ?.state,
              "copying",
            );

            yield* onDatabase(team.database, setSlackLinkBoundaryForTests(linked.linkId, at(1)));
            yield* onDatabase(
              team.database,
              ageSlackHistoryCopiesForTests({
                workspaceId: team.workspaceId,
                channelId: linked.channelId,
              }),
            );
            yield* team.slackService.sweepHistory;
            yield* team.takeHistory();
            const [copy] = yield* copiesOf(team, linked);
            assert.strictEqual(copy?.state, "done");
            assert.deepStrictEqual(shownTexts(yield* rowsOf(team, linked)), ["one"]);
          }),
        undefined,
        { history: { ...smallSteps, boundaryWaitSeconds: 0 } },
      ),
    timeout,
  );

  it.live(
    "an empty Slack channel's copy ends with nothing copied",
    () =>
      withSlackTeam(
        (team) =>
          Effect.gen(function* () {
            yield* setUp(team, []);
            const linked = yield* link(team);
            assert.deepStrictEqual(yield* team.takeHistory(), [{ kind: "ended" }]);
            const [copy] = yield* copiesOf(team, linked);
            assert.strictEqual(copy?.state, "done");
            assert.strictEqual(copy?.copiedCount, 0);
          }),
        undefined,
        { history: smallSteps },
      ),
    timeout,
  );

  it.live(
    "a copied author and reactor are the member matched and active at the step's write, never what the step was handed",
    () =>
      withSlackTeam(
        (team) =>
          Effect.gen(function* () {
            yield* setUp(team, [text(1, "from dana")]);
            const linked = yield* link(team);
            const [copyId = ""] = team.historyQueued;
            const outcome = yield* onDatabase(
              team.database,
              Effect.gen(function* () {
                const found = yield* findSlackHistoryCopy(copyId);
                if (found?.kind !== "unstarted") {
                  return yield* Effect.die(new Error("The copy was not waiting to start."));
                }
                yield* startSlackHistoryCopy(found.linked, copyId);
                const started = yield* findSlackHistoryCopy(copyId);
                if (started?.kind !== "started") {
                  return yield* Effect.die(new Error("The copy did not start."));
                }
                const authors = yield* findSlackAuthors(started.linked, {
                  slackUserIds: [dana],
                  botIds: [],
                });
                // A stale read the step must not trust: Dana is matched to nobody.
                const claimed = {
                  slackPersonId: authors.byUser.get(dana)?.slackPersonId ?? "",
                  matchedUserId: team.linus.user.id,
                };
                assert.notStrictEqual(claimed.slackPersonId, "");
                const saved = yield* saveSlackHistoryStep(started.linked, {
                  copyId,
                  version: started.copy.version,
                  messages: [
                    {
                      ts: at(1),
                      threadTs: null,
                      alsoInChannel: false,
                      text: "from dana",
                      author: claimed,
                      deleted: false,
                      openInSlackUrl: null,
                      clientMessageId: "6f1d8b7e-1c2a-4f5e-9a3b-2d4c6e8f0a1b",
                      versionTs: at(1),
                      aboveBand: false,
                      hasReplies: false,
                      reactions: [{ emoji: "👍", reactor: claimed }],
                      files: [],
                      linkPreviews: null,
                    },
                  ],
                  skipped: [],
                  walkTs: at(1),
                  walkDone: true,
                  threads: [],
                  done: true,
                });
                return saved.kind;
              }),
            );
            assert.strictEqual(outcome, "saved");
            const copied = (yield* rowsOf(team, linked)).filter((row) => row.slackHistory);
            assert.deepStrictEqual(
              copied.map((row) => [row.text, row.authorUserId, row.memberReactions]),
              [["from dana", null, 0]],
            );
          }),
        undefined,
        { history: smallSteps },
      ),
    timeout,
  );

  it.live(
    "a link Zeke turns off because its Slack channel became private stops its copy for good",
    () =>
      withSlackTeam(
        (team) =>
          Effect.gen(function* () {
            yield* setUp(
              team,
              [1, 2, 3, 4, 5, 6].map((n) => text(n, `message ${n}`)),
            );
            const linked = yield* link(team);
            const [copyId = ""] = team.historyQueued;
            assert.deepStrictEqual(yield* team.takeHistory(1), [{ kind: "next" }]);
            const copiedBefore = (yield* rowsOf(team, linked)).filter((row) => row.slackHistory);
            assert.isAbove(copiedBefore.length, 0);

            team.slack.changeChannel(general, { isPrivate: true });
            yield* deliver(
              team,
              slackEvents.channel(
                team.slack.teams.test.id,
                {
                  type: "message",
                  subtype: "channel_convert_to_private",
                  channel: general,
                  channel_type: "group",
                  user: team.slack.people.linus.id,
                  text: "made this channel *private*.",
                  ts: at(30),
                },
                team.slack.people.linus.id,
              ),
            );
            const [copy] = yield* copiesOf(team, linked);
            assert.strictEqual(copy?.state, "failed");
            assert.strictEqual(copy?.failure, "now-private");

            // A step still in the queue copies nothing more.
            team.historyQueued.splice(0, team.historyQueued.length, copyId);
            assert.deepStrictEqual(yield* team.takeHistory(), [{ kind: "ended" }]);
            const copiedAfter = (yield* rowsOf(team, linked)).filter((row) => row.slackHistory);
            assert.strictEqual(copiedAfter.length, copiedBefore.length);
          }),
        undefined,
        { history: smallSteps },
      ),
    timeout,
  );

  it.live(
    "an unlink mid-copy stops the copy, failed as unlinked; linking the pair again resumes it in its own band, below the copy of what was missed",
    () =>
      withSlackTeam(
        (team) =>
          Effect.gen(function* () {
            yield* setUp(
              team,
              [1, 2, 3, 4, 5, 6].map((n) => text(n, `message ${n}`)),
            );
            const first = yield* link(team);
            const [copyId = ""] = team.historyQueued;
            assert.deepStrictEqual(yield* team.takeHistory(1), [{ kind: "next" }]);
            const copiedBefore = (yield* rowsOf(team, first)).filter((row) => row.slackHistory);
            assert.strictEqual(copiedBefore.length, 2);

            const unlinked = yield* team.fetchSlack(
              workspaceSlackLinkPath(team.workspaceId, first.linkId),
              { method: "DELETE", headers: jsonHeaders(team.ada.token) },
            );
            assert.strictEqual(unlinked.status, 200);
            const [stopped] = yield* copiesOf(team, first);
            assert.strictEqual(stopped?.state, "failed");
            assert.strictEqual(stopped?.failure, "unlinked");
            // A step still in the queue writes nothing into the turned-off link.
            team.historyQueued.splice(0, team.historyQueued.length, copyId);
            assert.deepStrictEqual(yield* team.takeHistory(), [{ kind: "ended" }]);
            assert.strictEqual(
              (yield* rowsOf(team, first)).filter((row) => row.slackHistory).length,
              2,
            );

            team.slack.addMessage(general, text(7, "missed seven"));
            const again = yield* link(team);
            assert.strictEqual(again.linkId, first.linkId);
            assert.strictEqual(team.historyQueued.length, 2);
            assert.include(team.historyQueued, copyId);
            yield* team.takeHistory();
            const copies = yield* copiesOf(team, again);
            assert.deepStrictEqual(
              copies.map((copy) => [copy.state, copy.failure]),
              [
                ["done", null],
                ["done", null],
              ],
            );
            assert.strictEqual(copies[1]?.fromTs, at(6));
            const rows = yield* rowsOf(team, again);
            // Slack's order: the resumed copy's band below the new one's.
            assert.deepStrictEqual(shownTexts(rows), [
              "message 1",
              "message 2",
              "message 3",
              "message 4",
              "message 5",
              "message 6",
              "missed seven",
            ]);
          }),
        undefined,
        { history: smallSteps },
      ),
    timeout,
  );

  it.live(
    "a link turned off before its copy started hands its whole range to the next link's copy",
    () =>
      withSlackTeam(
        (team) =>
          Effect.gen(function* () {
            yield* setUp(team, [text(1, "one"), text(2, "two")]);
            const first = yield* link(team);
            const unlinked = yield* team.fetchSlack(
              workspaceSlackLinkPath(team.workspaceId, first.linkId),
              { method: "DELETE", headers: jsonHeaders(team.ada.token) },
            );
            assert.strictEqual(unlinked.status, 200);
            const [stopped] = yield* copiesOf(team, first);
            assert.strictEqual(stopped?.failure, "unlinked");
            assert.isNull(stopped?.boundaryTs);
            team.historyQueued.splice(0);
            team.slack.addMessage(general, text(3, "three"));
            const again = yield* link(team);
            yield* team.takeHistory();
            const copies = yield* copiesOf(team, again);
            assert.strictEqual(copies.length, 1);
            assert.strictEqual(copies[0]?.state, "done");
            assert.isNull(copies[0]?.fromTs);
            assert.deepStrictEqual(shownTexts(yield* rowsOf(team, again)), ["one", "two", "three"]);
          }),
        undefined,
        { history: smallSteps },
      ),
    timeout,
  );

  it.live(
    "a Slack channel archived mid-copy pauses the copy, even between a step's read and its write, and unarchived it goes on to the end",
    () =>
      withSlackTeam(
        (team) =>
          Effect.gen(function* () {
            const teamId = team.slack.teams.test.id;
            yield* setUp(
              team,
              [1, 2, 3, 4, 5, 6].map((n) => text(n, `message ${n}`)),
            );
            const linked = yield* link(team);
            const [copyId = ""] = team.historyQueued;
            assert.deepStrictEqual(yield* team.takeHistory(1), [{ kind: "next" }]);
            // A step read the copy and its link before the archive...
            const found = yield* onDatabase(team.database, findSlackHistoryCopy(copyId));
            assert.strictEqual(found?.kind, "started");
            team.slack.changeChannel(general, { isArchived: true });
            yield* deliver(
              team,
              slackEvents.channel(teamId, {
                type: "channel_archive",
                channel: general,
                user: team.slack.people.linus.id,
              }),
            );
            // ...and saves after it: nothing is written, and the copy waits.
            if (found?.kind === "started") {
              const saved = yield* onDatabase(
                team.database,
                saveSlackHistoryStep(found.linked, {
                  copyId,
                  version: found.copy.version,
                  messages: [
                    {
                      ts: at(4),
                      threadTs: null,
                      alsoInChannel: false,
                      text: "message 4",
                      author: null,
                      deleted: false,
                      openInSlackUrl: null,
                      clientMessageId: "4f1f0e37-6a0c-4b8e-9d55-0c55e8a1d001",
                      versionTs: at(4),
                      aboveBand: false,
                      hasReplies: false,
                      reactions: [],
                      files: [],
                      linkPreviews: null,
                    },
                  ],
                  skipped: [],
                  walkTs: at(3),
                  walkDone: false,
                  threads: [],
                  done: false,
                }),
              );
              assert.deepStrictEqual(saved, { kind: "archived" });
            }
            const [waiting] = yield* copiesOf(team, linked);
            assert.deepStrictEqual([waiting?.state, waiting?.waiting], ["copying", "archived"]);
            assert.strictEqual(
              (yield* rowsOf(team, linked)).filter((row) => row.slackHistory).length,
              2,
            );
            team.historyQueued.splice(0, team.historyQueued.length, copyId);
            assert.deepStrictEqual(yield* team.takeHistory(), [{ kind: "ended" }]);
            // Unarchived: the copy goes on where it was, and finishes.
            team.slack.changeChannel(general, { isArchived: false });
            yield* deliver(
              team,
              slackEvents.channel(teamId, {
                type: "channel_unarchive",
                channel: general,
                user: team.slack.people.linus.id,
              }),
            );
            team.historyQueued.splice(0, team.historyQueued.length, copyId);
            yield* team.takeHistory();
            const [copy] = yield* copiesOf(team, linked);
            assert.deepStrictEqual([copy?.state, copy?.waiting], ["done", null]);
            assert.deepStrictEqual(
              shownTexts(yield* rowsOf(team, linked)),
              [1, 2, 3, 4, 5, 6].map((n) => `message ${n}`),
            );
          }),
        undefined,
        { history: smallSteps },
      ),
    timeout,
  );

  it.live(
    "a copy whose Slack channel closed while it waited is ended by its next step, writing nothing",
    () =>
      withSlackTeam(
        (team) =>
          Effect.gen(function* () {
            const teamId = team.slack.teams.test.id;
            yield* setUp(
              team,
              [1, 2, 3, 4].map((n) => text(n, `message ${n}`)),
            );
            const linked = yield* link(team);
            team.slack.changeChannel(general, { isArchived: true });
            yield* deliver(
              team,
              slackEvents.channel(teamId, {
                type: "channel_deleted",
                channel: general,
              }),
            );
            assert.deepStrictEqual(yield* team.takeHistory(), [{ kind: "ended" }]);
            const [copy] = yield* copiesOf(team, linked);
            assert.strictEqual(copy?.state, "failed");
            assert.strictEqual(copy?.failure, "slack-channel-closed");
            assert.deepStrictEqual(
              (yield* rowsOf(team, linked)).filter((row) => row.slackHistory),
              [],
            );
          }),
        undefined,
        { history: smallSteps },
      ),
    timeout,
  );

  it.live(
    "disconnecting the workspace stops every copy, failed as unlinked",
    () =>
      withSlackTeam(
        (team) =>
          Effect.gen(function* () {
            yield* setUp(
              team,
              [1, 2, 3, 4].map((n) => text(n, `message ${n}`)),
            );
            const linked = yield* link(team);
            const disconnected = yield* team.fetchSlack(
              workspaceSlackDisconnectPath(team.workspaceId),
              jsonRequest("POST", team.ada.token, {}),
            );
            assert.strictEqual(disconnected.status, 200);
            const [copy] = yield* copiesOf(team, linked);
            assert.strictEqual(copy?.state, "failed");
            assert.strictEqual(copy?.failure, "unlinked");
            assert.deepStrictEqual(yield* team.takeHistory(), [{ kind: "ended" }]);
            assert.deepStrictEqual(
              (yield* rowsOf(team, linked)).filter((row) => row.slackHistory),
              [],
            );
          }),
        undefined,
        { history: smallSteps },
      ),
    timeout,
  );

  it.live(
    "every event about a reply of an old thread waits until the copy has read that thread: a reply at or before the boundary lands among the copied ones, a later one after them with its edit, and an added then removed reaction",
    () =>
      withSlackTeam(
        (team) =>
          Effect.gen(function* () {
            const teamId = team.slack.teams.test.id;
            const { linus } = team.slack.people;
            yield* setUp(team, [
              text(1, "old thread", { thread_ts: at(1), reply_count: 3 }),
              text(2, "reply a", { thread_ts: at(1) }),
              text(3, "reply b", { thread_ts: at(1) }),
              text(4, "reply c", { thread_ts: at(1) }),
              ...[5, 6, 7, 8].map((n) => text(n, `message ${n}`)),
            ]);
            const linked = yield* link(team);
            // Slack delivers reply b's event late, after the link.
            yield* deliver(team, event(team, text(3, "reply b", { thread_ts: at(1) })));
            // A reply after the boundary in the old thread, first its edit, then
            // the message, then a reaction added and taken back.
            const late = text(20, "late reply", { thread_ts: at(1) });
            team.slack.addMessage(general, { ...late, text: "late reply, edited" });
            yield* deliver(
              team,
              slackEvents.messageChanged(
                teamId,
                general,
                { ...late, text: "late reply, edited" },
                at(21),
              ),
            );
            yield* deliver(team, event(team, late));
            for (const type of ["reaction_added", "reaction_removed"] as const) {
              yield* deliver(
                team,
                slackEvents.reaction(teamId, {
                  type,
                  user: linus.id,
                  reaction: "tada",
                  channel: general,
                  ts: at(20),
                }),
              );
            }
            const results = yield* team.takeQueued();
            assert.isTrue(results.every((result) => result.retryInSeconds === null));
            const holds = yield* holdsOf(team);
            // Every one waits for the copy to read the old thread.
            assert.deepStrictEqual(
              holds.map((hold) => [hold.heldTs, hold.kind]),
              Array.from({ length: 5 }, () => [at(1), "thread"]),
            );

            // A step at a time, each woken event worked before the next step
            // (while the copy still runs): none comes back for a retry.
            while (team.historyQueued.length > 0) {
              yield* team.takeHistory(1);
              const replayed = yield* team.takeQueued();
              assert.isTrue(replayed.every((result) => result.retryInSeconds === null));
            }
            assert.deepStrictEqual(team.queued, []);
            assert.deepStrictEqual(yield* holdsOf(team), []);
            const inbox = yield* onDatabase(
              team.database,
              slackInboxRowsForTests(team.workspaceId),
            );
            assert.isTrue(inbox.every((row) => row.state === "done"));
            const rows = yield* rowsOf(team, linked);
            const parent = rows.find((row) => row.text === "old thread");
            const thread = rows.filter((row) => row.parentMessageId === parent?.id);
            assert.deepStrictEqual(
              thread.map((row) => [row.text, row.slackHistory]),
              [
                ["reply a", true],
                ["reply b", true],
                ["reply c", true],
                ["late reply, edited", false],
              ],
            );
            // The reaction was added, then taken back: none is left.
            assert.strictEqual(
              thread.find((row) => row.text === "late reply, edited")?.slackReactions,
              0,
            );
          }),
        undefined,
        { history: smallSteps },
      ),
    timeout,
  );

  it.live(
    "replies posted before the link after the newest top-level message are copied: at or before the boundary into the band, after it above the band as copied messages, in order, never twice, counting and notifying for nobody",
    () =>
      withSlackTeam(
        (team) =>
          Effect.gen(function* () {
            const reply = (n: number, thread: number, words: string) =>
              text(n, words, { thread_ts: at(thread) });
            yield* setUp(team, [
              text(1, "one"),
              text(2, "older thread", { thread_ts: at(2), reply_count: 2 }),
              reply(3, 2, "older reply in band"),
              text(4, "four"),
              // The newest top-level message, so the boundary: a week-old
              // thread whose replies came after it, before the link.
              text(5, "week-old thread", { thread_ts: at(5), reply_count: 2 }),
              text(6, `yesterday one, asking <@${team.slack.people.linus.id}>`, {
                thread_ts: at(5),
              }),
              reply(7, 5, "yesterday two"),
              reply(8, 2, "older reply after the boundary"),
            ]);
            const linked = yield* link(team);
            const [copy] = yield* copiesOf(team, linked);
            // Slack delivers one of the old replies again after the link,
            // and a reply posted while the copy runs arrives live.
            yield* deliver(team, event(team, reply(7, 5, "yesterday two")));
            team.slack.addMessage(general, reply(30, 5, "during the copy"));
            yield* deliver(team, event(team, reply(30, 5, "during the copy")));
            const held = yield* team.takeQueued();
            assert.isTrue(held.every((result) => result.retryInSeconds === null));
            assert.deepStrictEqual(
              (yield* holdsOf(team)).map((hold) => [hold.heldTs, hold.kind]),
              [
                [at(5), "thread"],
                [at(5), "thread"],
              ],
            );

            team.recordedRooms.told.splice(0);
            while (team.historyQueued.length > 0) {
              yield* team.takeHistory(1);
              const replayed = yield* team.takeQueued();
              assert.isTrue(replayed.every((result) => result.retryInSeconds === null));
            }
            assert.deepStrictEqual(yield* holdsOf(team), []);
            const rows = yield* rowsOf(team, linked);
            // Written as copied messages above the band: dated by Slack, no
            // mention row, and the rooms told with no facts to notify with.
            const asking = rows.find((row) => row.text.startsWith("yesterday one"));
            assert.strictEqual(asking?.createdAt.getTime(), (base + 6) * 1000);
            assert.strictEqual(asking?.mentionRows, 0);
            assert.isTrue(rows.every((row) => row.mentionRows === 0));
            const notices = team.recordedRooms.told
              .map((entry) => entry.command)
              .filter((command) => command.kind === "ChannelMessage");
            assert.isAbove(notices.length, 0);
            assert.isTrue(
              notices.every(
                (command) => command.kind === "ChannelMessage" && command.sent === null,
              ),
            );
            const threadOf = (words: string) => {
              const parent = rows.find((row) => row.text === words);
              return rows
                .filter((row) => row.parentMessageId === parent?.id)
                .map((row) => [row.text, row.slackHistory, (row.sequence ?? 0) > (copy?.top ?? 0)]);
            };
            assert.deepStrictEqual(threadOf("week-old thread"), [
              [`yesterday one, asking <@${team.linus.user.id}>`, false, true],
              ["yesterday two", false, true],
              ["during the copy", false, true],
            ]);
            assert.deepStrictEqual(threadOf("older thread"), [
              ["older reply in band", true, false],
              ["older reply after the boundary", false, true],
            ]);
            // One row per Slack message.
            const texts = shownTexts(rows);
            assert.strictEqual(new Set(texts).size, texts.length);
          }),
        undefined,
        { history: smallSteps },
      ),
    timeout,
  );

  it.live(
    "linked again, replies posted while it was off in an earlier link's threads are copied: into the new band up to the new boundary, after it above the band",
    () =>
      withSlackTeam(
        (team) =>
          Effect.gen(function* () {
            yield* setUp(team, [
              text(1, "old thread", { thread_ts: at(1), reply_count: 1 }),
              text(2, "old reply", { thread_ts: at(1) }),
              text(3, "three"),
            ]);
            const first = yield* link(team);
            yield* team.takeHistory();
            const unlinked = yield* team.fetchSlack(
              workspaceSlackLinkPath(team.workspaceId, first.linkId),
              { method: "DELETE", headers: jsonHeaders(team.ada.token) },
            );
            assert.strictEqual(unlinked.status, 200);
            team.slack.addMessage(general, text(10, "reply while off", { thread_ts: at(1) }));
            team.slack.addMessage(general, text(11, "new top"));
            team.slack.addMessage(general, text(12, "reply after new top", { thread_ts: at(1) }));
            const again = yield* link(team);
            yield* team.takeHistory();
            yield* team.takeQueued();
            const copies = yield* copiesOf(team, again);
            assert.deepStrictEqual(
              copies.map((copy) => copy.state),
              ["done", "done"],
            );
            const rows = yield* rowsOf(team, again);
            const parent = rows.find((row) => row.text === "old thread");
            assert.deepStrictEqual(
              rows
                .filter((row) => row.parentMessageId === parent?.id)
                .map((row) => [row.text, row.slackHistory]),
              [
                ["old reply", true],
                ["reply while off", true],
                ["reply after new top", false],
              ],
            );
            assert.deepStrictEqual(
              rows
                .filter((row) => row.parentMessageId === null && row.deletedAt === null)
                .map((row) => row.text),
              ["old thread", "three", "new top"],
            );
          }),
        undefined,
        { history: smallSteps },
      ),
    timeout,
  );

  it.live(
    "a copy that ends tells the channel's latest change and the lowest sequence written since the last telling",
    () =>
      withSlackTeam(
        (team) =>
          Effect.gen(function* () {
            yield* setUp(
              team,
              [1, 2, 3, 4, 5, 6].map((n) => text(n, `message ${n}`)),
            );
            const linked = yield* link(team);
            team.recordedRooms.told.splice(0);
            yield* team.takeHistory();
            const told = team.recordedRooms.told
              .map((entry) => entry.command)
              .filter((command) => command.kind === "MessagesChanged");
            // The first step tells; the next ones within the minute do not,
            // and the last tells for them.
            assert.strictEqual(told.length, 2);
            const rows = yield* rowsOf(team, linked);
            const copied = rows.filter((row) => row.slackHistory);
            const last = told.at(-1);
            assert.strictEqual(
              last?.kind === "MessagesChanged" ? last.deletedSequence : undefined,
              Math.min(...copied.slice(0, 4).map((row) => row.sequence ?? 0)),
            );
            assert.strictEqual(
              last?.kind === "MessagesChanged" ? last.change : undefined,
              Math.max(...rows.map((row) => row.change ?? 0)),
            );
          }),
        undefined,
        { history: smallSteps },
      ),
    timeout,
  );

  it.live(
    "with too many events held, a live reply waits to be tried again, never dropped",
    () =>
      withSlackTeam(
        (team) =>
          Effect.gen(function* () {
            yield* setUp(team, [
              text(1, "old thread", { thread_ts: at(1), reply_count: 1 }),
              text(2, "two"),
            ]);
            yield* link(team);
            yield* onDatabase(team.database, fillSlackHistoryHoldsForTests(team.workspaceId));
            yield* deliver(team, event(team, text(20, "late reply", { thread_ts: at(1) })));
            const results = yield* team.takeQueued();
            assert.isNumber(results[0]?.retryInSeconds);
            const inbox = yield* onDatabase(
              team.database,
              slackInboxRowsForTests(team.workspaceId),
            );
            const row = inbox.find((entry) => entry.id === results[0]?.rowId);
            assert.deepStrictEqual([row?.state, row?.attempts], ["queued", 0]);
            assert.include(
              team.logLines.join("\n"),
              "A Slack event waits: too many events are held for the history copy.",
            );
          }),
        undefined,
        { history: smallSteps },
      ),
    timeout,
  );

  it.live(
    "a message of files alone is recorded as skipped and its reply settles; a copied edit's version orders later edits",
    () =>
      withSlackTeam(
        (team) =>
          Effect.gen(function* () {
            const teamId = team.slack.teams.test.id;
            yield* setUp(team, [
              text(1, "", { thread_ts: at(1), reply_count: 1 }),
              text(2, "reply to files", { thread_ts: at(1) }),
              text(3, "edited in Slack", { edited: { user: dana, ts: `${base + 5}.000100` } }),
              text(4, "four"),
            ]);
            const linked = yield* link(team);
            yield* team.takeHistory();
            assert.deepStrictEqual(
              yield* onDatabase(team.database, skippedSlackMessagesForTests(team.workspaceId)),
              [at(1)],
            );
            const rows = yield* rowsOf(team, linked);
            assert.isUndefined(rows.find((row) => row.text === "reply to files"));
            // An edit older than the version copied changes nothing; a newer one does.
            const older = { type: "message", user: dana, text: "an older edit", ts: at(3) };
            yield* deliver(
              team,
              slackEvents.messageChanged(teamId, general, older, `${base + 4}.000100`),
            );
            yield* team.takeQueued();
            assert.include(shownTexts(yield* rowsOf(team, linked)), "edited in Slack");
            const newer = { type: "message", user: dana, text: "a newer edit", ts: at(3) };
            yield* deliver(
              team,
              slackEvents.messageChanged(teamId, general, newer, `${base + 6}.000100`),
            );
            yield* team.takeQueued();
            const texts = shownTexts(yield* rowsOf(team, linked));
            assert.include(texts, "a newer edit");
            assert.notInclude(texts, "edited in Slack");
          }),
        undefined,
        { history: smallSteps },
      ),
    timeout,
  );

  it.live(
    "a public channel's copy asks Slack whether the channel is private before it writes, and a private one turns the link off and stops the copy",
    () =>
      withSlackTeam(
        (team) =>
          Effect.gen(function* () {
            yield* setUp(
              team,
              [1, 2, 3, 4, 5, 6].map((n) => text(n, `message ${n}`)),
            );
            const linked = yield* link(team);
            assert.deepStrictEqual(yield* team.takeHistory(1), [{ kind: "next" }]);
            const before = (yield* rowsOf(team, linked)).filter((row) => row.slackHistory).length;
            assert.isAbove(before, 0);
            // Made private in Slack with no event Zeke kept.
            team.slack.changeChannel(general, { isPrivate: true });
            assert.deepStrictEqual(yield* team.takeHistory(), [{ kind: "ended" }]);
            const [copy] = yield* copiesOf(team, linked);
            assert.deepStrictEqual([copy?.state, copy?.failure], ["failed", "now-private"]);
            assert.strictEqual(
              (yield* rowsOf(team, linked)).filter((row) => row.slackHistory).length,
              before,
            );
          }),
        undefined,
        { history: smallSteps },
      ),
    timeout,
  );

  it.live(
    "a copy whose Slack channel Zeke last read as private, linked to a public channel, turns the link off and writes nothing",
    () =>
      withSlackTeam(
        (team) =>
          Effect.gen(function* () {
            yield* setUp(
              team,
              [1, 2, 3, 4].map((n) => text(n, `message ${n}`)),
            );
            const linked = yield* link(team);
            yield* onDatabase(
              team.database,
              markSlackChannelPrivateForTests({
                workspaceId: team.workspaceId,
                slackChannelId: general,
              }),
            );
            assert.deepStrictEqual(yield* team.takeHistory(), [{ kind: "ended" }]);
            const [copy] = yield* copiesOf(team, linked);
            assert.deepStrictEqual([copy?.state, copy?.failure], ["failed", "now-private"]);
            assert.deepStrictEqual(
              (yield* rowsOf(team, linked)).filter((row) => row.slackHistory),
              [],
            );
          }),
        undefined,
        { history: smallSteps },
      ),
    timeout,
  );

  it.live(
    "a Slack channel id that changes mid-copy: a step found with the old id writes nothing and comes back, and the copy goes on under the new id, nothing twice",
    () =>
      withSlackTeam(
        (team) =>
          Effect.gen(function* () {
            const teamId = team.slack.teams.test.id;
            const { ada, linus } = team.slack.people;
            const oldId = "C0000HIS01";
            const newId = "C0000HIS02";
            const messages = [1, 2, 3, 4, 5, 6].map((n) => text(n, `message ${n}`));
            yield* setUp(team, messages, {
              id: oldId,
              isPrivate: true,
              members: [ada.id, linus.id, dana],
            });
            const linked = yield* link(team, oldId, "new");
            const [copyId = ""] = team.historyQueued;
            assert.deepStrictEqual(yield* team.takeHistory(1), [{ kind: "next" }]);
            const found = yield* onDatabase(team.database, findSlackHistoryCopy(copyId));
            assert.strictEqual(found?.kind, "started");

            // Shared with another company: Slack gives the channel a new id.
            team.slack.removeChannel(oldId);
            team.slack.addChannel({
              id: newId,
              teamId,
              name: "history",
              isPrivate: true,
              isShared: true,
              members: [ada.id, linus.id, dana],
            });
            for (const message of messages) {
              team.slack.addMessage(newId, message);
            }
            yield* deliver(
              team,
              slackEvents.channel(teamId, {
                type: "channel_id_changed",
                old_channel_id: oldId,
                new_channel_id: newId,
                event_ts: `${base + 40}.000000`,
              }),
            );
            if (found?.kind === "started") {
              const saved = yield* onDatabase(
                team.database,
                saveSlackHistoryStep(found.linked, {
                  copyId,
                  version: found.copy.version,
                  messages: [],
                  skipped: [],
                  walkTs: found.copy.walkTs,
                  walkDone: false,
                  threads: [],
                  done: false,
                }),
              );
              assert.deepStrictEqual(saved, { kind: "changed" });
            }
            yield* team.takeHistory();
            const [copy] = yield* copiesOf(team, linked);
            assert.strictEqual(copy?.state, "done");
            const texts = shownTexts(yield* rowsOf(team, linked));
            assert.deepStrictEqual(
              texts,
              messages.map((message) => message.text),
            );
            const map = yield* onDatabase(team.database, slackMessageMapForTests(team.workspaceId));
            assert.isTrue(map.length >= messages.length);
            assert.isTrue(map.every(([slackChannelId]) => slackChannelId === newId));
          }),
        undefined,
        { history: smallSteps },
      ),
    timeout,
  );

  it.live(
    "a copy that stops tells the rows it wrote since its last telling",
    () =>
      withSlackTeam(
        (team) =>
          Effect.gen(function* () {
            const teamId = team.slack.teams.test.id;
            yield* setUp(
              team,
              [1, 2, 3, 4, 5, 6].map((n) => text(n, `message ${n}`)),
            );
            const linked = yield* link(team);
            // The first step tells; the second, within the minute, does not.
            assert.deepStrictEqual(yield* team.takeHistory(2), [
              { kind: "next" },
              { kind: "next" },
            ]);
            const untold = (yield* rowsOf(team, linked))
              .filter((row) => row.slackHistory)
              .slice(0, 2)
              .map((row) => row.sequence ?? 0);
            team.recordedRooms.told.splice(0);
            yield* deliver(
              team,
              slackEvents.channel(teamId, { type: "channel_deleted", channel: general }),
            );
            assert.deepStrictEqual(yield* team.takeHistory(), [{ kind: "ended" }]);
            const told = team.recordedRooms.told
              .map((entry) => entry.command)
              .filter((command) => command.kind === "MessagesChanged");
            assert.strictEqual(told.length, 1);
            const [notice] = told;
            assert.strictEqual(
              notice?.kind === "MessagesChanged" ? notice.deletedSequence : undefined,
              Math.min(...untold),
            );
          }),
        undefined,
        { history: smallSteps },
      ),
    timeout,
  );

  it.live(
    "a parent deleted while the copy runs keeps its place for its replies, as a tombstone",
    () =>
      withSlackTeam(
        (team) =>
          Effect.gen(function* () {
            const teamId = team.slack.teams.test.id;
            yield* setUp(team, [
              text(1, "a question", { thread_ts: at(1), reply_count: 2 }),
              text(2, "first answer", { thread_ts: at(1) }),
              text(3, "second answer", { thread_ts: at(1) }),
              ...[4, 5, 6, 7].map((n) => text(n, `message ${n}`)),
            ]);
            const linked = yield* link(team);
            // Deleted in Slack before the walk reaches it: Slack keeps a
            // tombstone for its replies, and its delete event comes first.
            team.slack.addMessage(general, {
              type: "message",
              subtype: "tombstone",
              text: "This message was deleted.",
              user: "USLACKBOT",
              ts: at(1),
              thread_ts: at(1),
              reply_count: 2,
            });
            yield* deliver(team, slackEvents.messageDeleted(teamId, general, at(1), at(30)));
            yield* team.takeQueued();
            yield* team.takeHistory();
            const rows = yield* rowsOf(team, linked);
            const parent = rows.find((row) => row.replyCount > 0);
            assert.isDefined(parent);
            assert.isNotNull(parent?.deletedAt);
            assert.deepStrictEqual(
              rows.filter((row) => row.parentMessageId === parent?.id).map((row) => row.text),
              ["first answer", "second answer"],
            );
            // A page of one reply at a time, the second through Slack's cursor.
            assert.include(team.slack.repliesCursors, "next:1@0");
            const [copy] = yield* copiesOf(team, linked);
            assert.strictEqual(copy?.state, "done");
          }),
        undefined,
        { history: smallSteps },
      ),
    timeout,
  );

  it.live(
    "replies the copy writes above the band never move where a link made again starts",
    () =>
      withSlackTeam(
        (team) =>
          Effect.gen(function* () {
            yield* setUp(team, [
              text(1, "one"),
              text(2, "thread", { thread_ts: at(2), reply_count: 1 }),
              text(3, "boundary"),
              text(10, "a reply after the boundary", { thread_ts: at(2) }),
            ]);
            const first = yield* link(team);
            yield* team.takeHistory();
            const unlinked = yield* team.fetchSlack(
              workspaceSlackLinkPath(team.workspaceId, first.linkId),
              { method: "DELETE", headers: jsonHeaders(team.ada.token) },
            );
            assert.strictEqual(unlinked.status, 200);
            const again = yield* link(team);
            const copies = yield* copiesOf(team, again);
            // From the first link's boundary, not the copied reply's time.
            assert.strictEqual(copies[1]?.fromTs, at(3));
          }),
        undefined,
        { history: smallSteps },
      ),
    timeout,
  );

  // The map is kept per Zeke channel: the first channel's rows are never
  // the second link's, as a mapped message or a parent.
  it.live(
    "linked to another channel after an unlink, the new channel's copy holds the whole history, a reply in an old thread and a new message included",
    () =>
      withSlackTeam(
        (team) =>
          Effect.gen(function* () {
            yield* setUp(team, [
              text(1, "old thread", { thread_ts: at(1), reply_count: 1 }),
              text(2, "old reply", { thread_ts: at(1) }),
              text(3, "three"),
            ]);
            const first = yield* link(team);
            yield* team.takeHistory();
            const unlinked = yield* team.fetchSlack(
              workspaceSlackLinkPath(team.workspaceId, first.linkId),
              { method: "DELETE", headers: jsonHeaders(team.ada.token) },
            );
            assert.strictEqual(unlinked.status, 200);
            team.slack.addMessage(general, text(10, "reply while off", { thread_ts: at(1) }));
            team.slack.addMessage(general, text(11, "new top"));
            const second = yield* link(team, general, "new");
            assert.notStrictEqual(second.channelId, first.channelId);
            yield* team.takeHistory();
            const [copy] = yield* copiesOf(team, second);
            assert.strictEqual(copy?.state, "done");
            const rows = yield* rowsOf(team, second);
            // In Slack's order, a reply at its own time.
            assert.deepStrictEqual(shownTexts(rows), [
              "old thread",
              "old reply",
              "three",
              "reply while off",
              "new top",
            ]);
            const parent = rows.find((row) => row.text === "old thread");
            assert.deepStrictEqual(
              rows.filter((row) => row.parentMessageId === parent?.id).map((row) => row.text),
              ["old reply", "reply while off"],
            );
          }),
        undefined,
        { history: smallSteps },
      ),
    timeout,
  );

  it.live(
    "a reply posted after the link in an old thread is written by its live event, after the copied ones, counting as a mention and notifying; one posted before the link counts for nobody",
    () =>
      withSlackTeam(
        (team) =>
          Effect.gen(function* () {
            const { linus } = team.slack.people;
            yield* setUp(team, [
              text(1, "old thread", { thread_ts: at(1), reply_count: 2 }),
              text(2, "old reply", { thread_ts: at(1) }),
              text(3, "boundary"),
              // After the boundary, before the link: the copy's.
              text(10, `before the link, <@${linus.id}>`, { thread_ts: at(1) }),
            ]);
            const linked = yield* link(team);
            // After the link (later than its activation): Slack sends its event.
            const afterLink = `${Math.floor(Date.now() / 1000) + 30}.000100`;
            const posted = {
              type: "message",
              user: dana,
              text: `hey <@${linus.id}> look`,
              ts: afterLink,
              thread_ts: at(1),
            };
            team.slack.addMessage(general, posted);
            yield* deliver(team, event(team, posted));
            yield* team.takeQueued();
            assert.deepStrictEqual(
              (yield* holdsOf(team)).map((hold) => hold.kind),
              ["thread"],
            );
            team.recordedRooms.told.splice(0);
            while (team.historyQueued.length > 0) {
              yield* team.takeHistory(1);
              yield* team.takeQueued();
            }
            const rows = yield* rowsOf(team, linked);
            const parent = rows.find((row) => row.text === "old thread");
            const thread = rows.filter((row) => row.parentMessageId === parent?.id);
            assert.deepStrictEqual(
              thread.map((row) => [row.text, row.mentionRows]),
              [
                ["old reply", 0],
                [`before the link, <@${team.linus.user.id}>`, 0],
                [`hey <@${team.linus.user.id}> look`, 1],
              ],
            );
            // The live reply's notice says whom it mentions, for a notification.
            const notices = team.recordedRooms.told
              .map((entry) => entry.command)
              .filter((command) => command.kind === "ChannelMessage");
            assert.isTrue(
              notices.some(
                (command) =>
                  command.kind === "ChannelMessage" &&
                  command.sent !== null &&
                  JSON.stringify(command.sent.mentions).includes(team.linus.user.id),
              ),
            );
          }),
        undefined,
        { history: smallSteps },
      ),
    timeout,
  );

  it.live(
    "a reply above the band whose parent is a message of files alone takes no sequence, and the notice names the highest written",
    () =>
      withSlackTeam(
        (team) =>
          Effect.gen(function* () {
            yield* setUp(team, [
              text(1, "a thread", { thread_ts: at(1), reply_count: 1 }),
              text(2, "", { thread_ts: at(2), reply_count: 1 }),
              text(3, "boundary"),
              text(10, "a reply to files", { thread_ts: at(2) }),
              text(11, "a reply", { thread_ts: at(1) }),
            ]);
            const linked = yield* link(team);
            const [copy] = yield* copiesOf(team, linked);
            team.recordedRooms.told.splice(0);
            yield* team.takeHistory();
            const rows = yield* rowsOf(team, linked);
            assert.isUndefined(rows.find((row) => row.text === "a reply to files"));
            assert.isDefined(rows.find((row) => row.text === "a reply"));
            const notices = team.recordedRooms.told
              .map((entry) => entry.command)
              .filter((command) => command.kind === "ChannelMessage");
            assert.strictEqual(notices.length, 1);
            // The notice names the channel's latest sequence, a message's.
            const latest = Math.max(...rows.map((row) => row.sequence ?? 0));
            assert.deepStrictEqual(
              notices.map((command) => (command.kind === "ChannelMessage" ? command.sequence : 0)),
              [latest],
            );
            assert.strictEqual(rows.find((row) => row.sequence === latest)?.text, "a reply");
            // No sequence went to the reply that was not written.
            assert.strictEqual(
              rows.find((row) => row.text === "a reply")?.sequence,
              (copy?.top ?? 0) + 1,
            );
          }),
        undefined,
        { history: { ...smallSteps, pageSize: 10 } },
      ),
    timeout,
  );

  it.live(
    "a saved replies cursor Slack no longer takes reads the thread again from its start, copying nothing twice",
    () =>
      withSlackTeam(
        (team) =>
          Effect.gen(function* () {
            yield* setUp(team, [
              text(1, "thread", { thread_ts: at(1), reply_count: 3 }),
              text(2, "reply a", { thread_ts: at(1) }),
              text(3, "reply b", { thread_ts: at(1) }),
              text(4, "reply c", { thread_ts: at(1) }),
              text(5, "boundary"),
            ]);
            const linked = yield* link(team);
            // The main list, then the thread's first page: a cursor is saved.
            yield* team.takeHistory(2);
            const [saved] = yield* copiesOf(team, linked);
            assert.isFalse(saved?.state === "done");
            team.slack.expireCursors();
            yield* team.takeHistory();
            const [copy] = yield* copiesOf(team, linked);
            assert.strictEqual(copy?.state, "done");
            const rows = yield* rowsOf(team, linked);
            const parent = rows.find((row) => row.text === "thread");
            assert.deepStrictEqual(
              rows.filter((row) => row.parentMessageId === parent?.id).map((row) => row.text),
              ["reply a", "reply b", "reply c"],
            );
            assert.isTrue(team.slack.repliesCursors.includes("next:1@0"));
          }),
        undefined,
        { history: smallSteps },
      ),
    timeout,
  );

  it.live(
    "a reply posted while the link waits for its locks, before it commits, is still copied: replies stop at the commit",
    () =>
      withSlackTeam(
        (team) =>
          Effect.gen(function* () {
            yield* setUp(team, [
              text(1, "old thread", { thread_ts: at(1), reply_count: 1 }),
              text(2, "old reply", { thread_ts: at(1) }),
              text(3, "boundary"),
            ]);
            const release = yield* Deferred.make<void>();
            const holding = yield* onDatabase(
              team.database,
              holdSlackLockForTests({
                workspaceId: team.workspaceId,
                until: Deferred.await(release),
              }),
            ).pipe(Effect.forkChild);
            yield* Effect.sleep("200 millis");
            // The link's transaction starts, then waits for the Slack lock.
            const linkStartedAt = Date.now();
            const linking = yield* link(team).pipe(Effect.forkChild);
            yield* Effect.sleep("2 seconds");
            // A reply whose `ts` is the link's start plus 5.9 seconds: past
            // a cut-off stamped at the link's start (start + 5 s), within
            // one stamped at its commit (at least start + 2 s, so + 7 s).
            // Slack's event for it is not stored, so the copy must take it.
            // A `ts` ahead of the clock stands in for waiting six seconds.
            const posted = {
              type: "message",
              user: dana,
              text: "posted while linking",
              ts: (linkStartedAt / 1000 + 5.9).toFixed(6),
              thread_ts: at(1),
            };
            team.slack.addMessage(general, posted);
            yield* Deferred.succeed(release, undefined);
            yield* Fiber.join(holding);
            const linked = yield* Fiber.join(linking);
            yield* team.takeHistory();
            const rows = yield* rowsOf(team, linked);
            const parent = rows.find((row) => row.text === "old thread");
            assert.deepStrictEqual(
              rows.filter((row) => row.parentMessageId === parent?.id).map((row) => row.text),
              ["old reply", "posted while linking"],
            );
          }),
        undefined,
        { history: smallSteps },
      ),
    timeout,
  );

  it.live(
    "Slack's wait in the middle of a replies step keeps the threads read and the rest for after the wait, saying the copy is paused",
    () =>
      withSlackTeam(
        (team) =>
          Effect.gen(function* () {
            yield* setUp(team, [
              text(1, "thread one", { thread_ts: at(1), reply_count: 1 }),
              text(2, "reply one", { thread_ts: at(1) }),
              text(3, "thread two", { thread_ts: at(3), reply_count: 1 }),
              text(4, "reply two", { thread_ts: at(3) }),
              text(5, "boundary"),
            ]);
            const linked = yield* link(team);
            const [copyId = ""] = team.historyQueued.splice(0);
            // The main list in one step, then its two threads in the next.
            assert.strictEqual((yield* team.slackService.takeHistoryStep(copyId)).kind, "next");
            // The slow tier: the second thread's read is told to wait a minute.
            team.slack.rateLimitCall("conversations.replies", 2, 60);
            const paused = yield* team.slackService.takeHistoryStep(copyId);
            assert.deepStrictEqual(paused, { kind: "retry", seconds: 60 });
            const [waiting] = yield* copiesOf(team, linked);
            assert.strictEqual(waiting?.waiting, "rate-limited");
            const rows = yield* rowsOf(team, linked);
            // The first thread's reply was saved; the second waits.
            assert.isDefined(rows.find((row) => row.text === "reply two"));
            assert.isUndefined(rows.find((row) => row.text === "reply one"));
            // After the wait the copy goes on to the end.
            yield* onDatabase(
              team.database,
              ageSlackHistoryCopiesForTests({
                workspaceId: team.workspaceId,
                channelId: linked.channelId,
              }),
            );
            team.historyQueued.push(copyId);
            yield* team.takeHistory();
            const [copy] = yield* copiesOf(team, linked);
            assert.deepStrictEqual([copy?.state, copy?.waiting], ["done", null]);
            assert.isDefined((yield* rowsOf(team, linked)).find((row) => row.text === "reply one"));
          }),
        undefined,
        { history: { ...smallSteps, pageSize: 10, repliesPageSize: 10 } },
      ),
    timeout,
  );

  it.live(
    "a thread Slack no longer has is dropped, so the copy reaches its end",
    () =>
      withSlackTeam(
        (team) =>
          Effect.gen(function* () {
            yield* setUp(team, [
              text(1, "a thread", { thread_ts: at(1), reply_count: 1 }),
              text(2, "its reply", { thread_ts: at(1) }),
              text(3, "boundary"),
            ]);
            const linked = yield* link(team);
            team.slack.refuseCalls("conversations.replies", "thread_not_found");
            yield* team.takeHistory();
            const [copy] = yield* copiesOf(team, linked);
            assert.strictEqual(copy?.state, "done");
            assert.deepStrictEqual(shownTexts(yield* rowsOf(team, linked)), [
              "a thread",
              "boundary",
            ]);
          }),
        undefined,
        { history: smallSteps },
      ),
    timeout,
  );

  it.live(
    "a write Postgres refuses for its data gives the copy up as bad-data, releasing what it held; any other failure retries",
    () =>
      withSlackTeam(
        (team) =>
          Effect.gen(function* () {
            const refused = yield* onDatabase(team.database, constraintFailureForTests);
            assert.instanceOf(copyQueryFailure(refused), CopyBroken);
            yield* setUp(team, [
              text(1, "old thread", { thread_ts: at(1), reply_count: 1 }),
              text(2, "boundary"),
            ]);
            const linked = yield* link(team);
            const [copyId = ""] = team.historyQueued;
            yield* deliver(team, event(team, text(20, "late reply", { thread_ts: at(1) })));
            yield* team.takeQueued();
            assert.strictEqual((yield* holdsOf(team)).length, 1);
            assert.isTrue(yield* onDatabase(team.database, giveUpSlackHistoryCopy(copyId)));
            const [copy] = yield* copiesOf(team, linked);
            assert.deepStrictEqual([copy?.state, copy?.failure], ["failed", "bad-data"]);
            assert.deepStrictEqual(yield* holdsOf(team), []);
          }),
        undefined,
        { history: smallSteps },
      ),
    timeout,
  );

  it.live(
    "a page whose reactions take more parameters than one statement allows is written in pieces",
    () =>
      withSlackTeam(
        (team) =>
          Effect.gen(function* () {
            yield* setUp(team, [text(1, "popular"), text(2, "boundary")]);
            const linked = yield* link(team);
            const [copyId = ""] = team.historyQueued;
            const people = yield* onDatabase(
              team.database,
              insertSlackPeopleForTests(team.workspaceId, 9000),
            );
            const outcome = yield* onDatabase(
              team.database,
              Effect.gen(function* () {
                const unstarted = yield* findSlackHistoryCopy(copyId);
                if (unstarted?.kind === "unstarted") {
                  yield* startSlackHistoryCopy(unstarted.linked, copyId);
                }
                const found = yield* findSlackHistoryCopy(copyId);
                if (found?.kind !== "started") {
                  return "not started";
                }
                const saved = yield* saveSlackHistoryStep(found.linked, {
                  copyId,
                  version: found.copy.version,
                  messages: [
                    {
                      ts: at(1),
                      threadTs: null,
                      alsoInChannel: false,
                      text: "popular",
                      author: { slackPersonId: people[0] ?? "", matchedUserId: null },
                      deleted: false,
                      openInSlackUrl: null,
                      clientMessageId: "7a2c51c8-3b9e-4c1f-9e8b-1d2f3a4b5c6d",
                      versionTs: at(1),
                      aboveBand: false,
                      hasReplies: false,
                      reactions: people.map((slackPersonId) => ({
                        emoji: "👍",
                        reactor: { slackPersonId, matchedUserId: null },
                      })),
                      files: [],
                      linkPreviews: null,
                    },
                  ],
                  skipped: [],
                  walkTs: at(1),
                  walkDone: true,
                  threads: [],
                  done: true,
                });
                return saved.kind;
              }),
            );
            assert.strictEqual(outcome, "saved");
            const row = (yield* rowsOf(team, linked)).find((entry) => entry.text === "popular");
            assert.strictEqual(row?.slackReactions, 9000);
          }),
        undefined,
        { history: smallSteps },
      ),
    timeout * 2,
  );

  it.live(
    "authors Zeke has no row for are read a bounded number a step, each once, the rest in the step after",
    () =>
      withSlackTeam(
        (team) =>
          Effect.gen(function* () {
            team.slack.addBot({ id: "B0000ONE01", appId: "A0000ONE01", name: "First App" });
            team.slack.addBot({ id: "B0000TWO01", appId: "A0000TWO01", name: "Second App" });
            yield* setUp(team, [
              botMessage(1, "B0000ONE01", "from the first app"),
              botMessage(2, "B0000ONE01", "again from the first app"),
              botMessage(3, "B0000TWO01", "from the second app"),
            ]);
            const linked = yield* link(team);
            const [copyId = ""] = team.historyQueued.splice(0);
            // One author a step: the second waits for the next step.
            assert.strictEqual((yield* team.slackService.takeHistoryStep(copyId)).kind, "retry");
            team.historyQueued.push(copyId);
            yield* team.takeHistory();
            const [copy] = yield* copiesOf(team, linked);
            assert.strictEqual(copy?.state, "done");
            assert.deepStrictEqual(shownTexts(yield* rowsOf(team, linked)), [
              "from the first app",
              "again from the first app",
              "from the second app",
            ]);
            assert.strictEqual(
              team.slack.calls.filter((method) => method === "bots.info").length,
              2,
            );
          }),
        undefined,
        { history: { ...smallSteps, pageSize: 10, authorsReadPerStep: 1 } },
      ),
    timeout,
  );

  it.live(
    "a message that does not read still moves the walk on, so the page is never read again forever",
    () =>
      withSlackTeam(
        (team) =>
          Effect.gen(function* () {
            yield* setUp(team, [
              text(1, "one"),
              { type: "message", user: dana, text: 12345, ts: at(2) },
              text(3, "three"),
            ]);
            const linked = yield* link(team);
            yield* team.takeHistory();
            const [copy] = yield* copiesOf(team, linked);
            assert.strictEqual(copy?.state, "done");
            assert.deepStrictEqual(shownTexts(yield* rowsOf(team, linked)), ["one", "three"]);
            assert.include(team.logLines.join("\n"), "could not read 1 messages of a page");
          }),
        undefined,
        { history: smallSteps },
      ),
    timeout,
  );

  it.live(
    "a public channel's copy asks Slack whether it is private at most once a minute",
    () =>
      withSlackTeam(
        (team) =>
          Effect.gen(function* () {
            yield* setUp(
              team,
              [1, 2, 3, 4, 5, 6].map((n) => text(n, `message ${n}`)),
            );
            const linked = yield* link(team);
            yield* team.takeHistory();
            const [copy] = yield* copiesOf(team, linked);
            assert.strictEqual(copy?.state, "done");
            assert.strictEqual(
              team.slack.calls.filter((method) => method === "conversations.info").length,
              1,
            );
          }),
        undefined,
        { history: { ...smallSteps, publicCheckSeconds: 60 } },
      ),
    timeout,
  );

  it.live(
    "live reads win: a step does not spend a history read while a live event waits on one, and goes on once it has read",
    () =>
      withSlackTeam(
        (team) =>
          Effect.gen(function* () {
            const teamId = team.slack.teams.test.id;
            const { linus } = team.slack.people;
            yield* setUp(team, [text(1, "one"), text(2, "two")]);
            const linked = yield* link(team);
            const [copyId = ""] = team.historyQueued.splice(0);
            // A live reaction on a message Zeke never saw, after the
            // boundary, has to read it, and Slack tells it to wait.
            team.slack.addMessage(general, text(30, "posted after the link"));
            team.slack.rateLimitNext("conversations.history", 1);
            yield* deliver(
              team,
              slackEvents.reaction(teamId, {
                type: "reaction_added",
                user: linus.id,
                reaction: "tada",
                channel: general,
                ts: at(30),
              }),
            );
            const live = yield* team.takeQueued();
            assert.isNumber(live[0]?.retryInSeconds);
            // The pause over, the copy still steps aside while the live read waits.
            yield* onDatabase(
              team.database,
              ageSlackHistoryCopiesForTests({
                workspaceId: team.workspaceId,
                channelId: linked.channelId,
              }),
            );
            const before = team.slack.calls.filter((m) => m === "conversations.history").length;
            const stepped = yield* team.slackService.takeHistoryStep(copyId);
            assert.strictEqual(stepped.kind, "retry");
            assert.strictEqual(
              team.slack.calls.filter((m) => m === "conversations.history").length,
              before,
            );
            const [waiting] = yield* copiesOf(team, linked);
            assert.strictEqual(waiting?.waiting, "rate-limited");
            // The live read goes first; then the copy goes on.
            yield* team.slackService.takeEvents(
              yield* onDatabase(team.database, makeSlackEventsDueForTests(team.workspaceId)),
            );
            team.historyQueued.push(copyId);
            yield* team.takeHistory();
            const [copy] = yield* copiesOf(team, linked);
            assert.strictEqual(copy?.state, "done");
          }),
        undefined,
        { history: smallSteps },
      ),
    timeout,
  );

  it.live(
    "a stopped copy releases the live events it held, at once",
    () =>
      withSlackTeam(
        (team) =>
          Effect.gen(function* () {
            yield* setUp(team, [
              text(1, "old thread", { thread_ts: at(1), reply_count: 1 }),
              text(2, "boundary"),
            ]);
            const linked = yield* link(team);
            yield* deliver(team, event(team, text(20, "late reply", { thread_ts: at(1) })));
            yield* team.takeQueued();
            const [held] = yield* holdsOf(team);
            assert.isDefined(held);
            const unlinked = yield* team.fetchSlack(
              workspaceSlackLinkPath(team.workspaceId, linked.linkId),
              { method: "DELETE", headers: jsonHeaders(team.ada.token) },
            );
            assert.strictEqual(unlinked.status, 200);
            assert.deepStrictEqual(yield* holdsOf(team), []);
            const inbox = yield* onDatabase(
              team.database,
              slackInboxRowsForTests(team.workspaceId),
            );
            const row = inbox.find((entry) => entry.id === held?.inboxId);
            assert.isTrue((row?.nextTryAt.getTime() ?? Infinity) <= Date.now() + 1000);
          }),
        undefined,
        { history: smallSteps },
      ),
    timeout,
  );
});

/** Zeke's general channel's id, as Ada's channel list has it. */
const generalOf = (team: SlackTeam) =>
  Effect.gen(function* () {
    const list = yield* expectJson(
      yield* team.fetchSlack(workspaceChannelsPath(team.workspaceId), {
        headers: bearer(team.ada.token),
      }),
      200,
      ChannelList,
    );
    return list.channels.find((channel) => channel.isGeneral)?.id ?? "";
  });

/** Sends `text` as `session` in the channel, answering the saved message's id and Slack job. */
const sendAs = (team: SlackTeam, session: TestSession, channelId: string, words: string) =>
  onDatabase(
    team.database,
    Effect.gen(function* () {
      const sent = yield* sendMessage(yield* accessOf(team, channelId, session), {
        clientMessageId: crypto.randomUUID(),
        text: words,
        reply: null,
      });
      return { id: sent.message.id, slackJobId: sent.slackJobId };
    }),
  );

/** Ordering `rows` (in sequence order) by position orders them by sequence. */
const assertSequenceOrder = (
  rows: ReadonlyArray<{ readonly sequence: number; readonly position: number }>,
) =>
  assert.deepStrictEqual(
    sequencesByPositionForTests(rows),
    rows.map((row) => row.sequence),
  );

/** The history a test copies: two threads, one with a reply after the boundary. */
const positionsHistory = [
  text(1, "first"),
  text(2, "a thread", { thread_ts: at(2), reply_count: 2 }),
  text(3, "in the band", { thread_ts: at(2) }),
  text(5, "newest", { thread_ts: at(5), reply_count: 1 }),
  // After the boundary, before the link: above the band.
  text(7, "after the boundary", { thread_ts: at(5) }),
];

describe("positions of a linked channel's messages", () => {
  it.live(
    "linked to an existing channel: copied history takes even slots by its time below the link's place, among Zeke's messages; replies after the boundary and live messages after it; nothing from before the link goes to Slack",
    () =>
      withSlackTeam(
        (team) =>
          Effect.gen(function* () {
            yield* setUp(team, positionsHistory);
            const generalId = yield* generalOf(team);
            const before = [
              yield* sendAs(team, team.ada, generalId, "zeke before one"),
              yield* sendAs(team, team.ada, generalId, "zeke before two"),
            ];
            const linked = yield* link(team);
            yield* deliver(team, event(team, text(10, "live one")));
            yield* team.takeHistory();
            yield* team.takeQueued();
            const after = yield* sendAs(team, team.linus, linked.channelId, "zeke after");

            const rows = yield* rowsOf(team, linked);
            const [copy] = yield* copiesOf(team, linked);
            const topRow = rows.find((row) => row.sequence === copy?.top);
            assert.isDefined(copy?.topPosition);
            assert.strictEqual(topRow?.position, copy?.topPosition);
            const top = copy?.topPosition ?? 0;
            const position = (words: string) =>
              rows.find((row) => row.text === words)?.position ?? 0;
            // Copied at or before the boundary: even, by Slack's time, below the link.
            const band = rows.filter((row) => row.slackHistory);
            assert.deepStrictEqual(
              band.map((row) => row.text),
              ["first", "a thread", "in the band", "newest"],
            );
            assert.isTrue(band.every((row) => row.position % 2 === 0));
            assert.isTrue(band.every((row) => row.position < top));
            assert.strictEqual(position("first"), Number(2n * slackTsMicrosForTests(at(1))));
            // Zeke's rows: odd; the copy's month-old history sits below what
            // Zeke said before the link, by time.
            for (const words of ["zeke before one", "zeke before two"]) {
              assert.strictEqual(position(words) % 2, 1);
              assert.isBelow(position("newest"), position(words));
              assert.isBelow(position(words), top);
            }
            for (const words of ["after the boundary", "live one", "zeke after"]) {
              assert.strictEqual(position(words) % 2, 1);
              assert.isAbove(position(words), top);
            }
            // Within each thread, position order is sequence order.
            for (const parentText of ["a thread", "newest"]) {
              const parent = rows.find((row) => row.text === parentText);
              assertSequenceOrder(
                rows.filter((row) => row.id === parent?.id || row.parentMessageId === parent?.id),
              );
            }
            // Zeke's own rows rise in sequence order.
            assertSequenceOrder(rows.filter((row) => !row.slackHistory));

            // Only the write after the link has a job to Slack: none of the
            // messages from before it ever gets one.
            const jobs = yield* onDatabase(team.database, slackJobsForTests(team.workspaceId));
            assert.isDefined(after.slackJobId);
            assert.deepStrictEqual(
              jobs.map((job) => job.messageId),
              [after.id],
            );
            for (const earlier of before) {
              assert.isUndefined(earlier.slackJobId);
            }
          }),
        undefined,
        { history: smallSteps },
      ),
    timeout,
  );

  it.live(
    "linked as a new channel: position order is sequence order over every row, as today's order",
    () =>
      withSlackTeam(
        (team) =>
          Effect.gen(function* () {
            yield* setUp(team, positionsHistory);
            const linked = yield* link(team, general, "new");
            yield* deliver(team, event(team, text(10, "live one")));
            yield* team.takeHistory();
            yield* team.takeQueued();
            yield* deliver(team, event(team, text(11, "live reply", { thread_ts: at(2) })));
            yield* team.takeQueued();
            yield* sendAs(team, team.linus, linked.channelId, "zeke after");
            const rows = yield* rowsOf(team, linked);
            assert.strictEqual(rows.length, 9);
            assertSequenceOrder(rows);
          }),
        undefined,
        { history: smallSteps },
      ),
    timeout,
  );
});

/** A Slack `ts` of a time in microseconds. */
const tsOfMicros = (micros: bigint) =>
  `${micros / 1_000_000n}.${(micros % 1_000_000n).toString().padStart(6, "0")}`;

/** A Slack `ts` of now, for a live message after the link's boundary. */
const nowTs = () => tsOfMicros(BigInt(Date.now()) * 1000n + 500n);

/** The time a Zeke row's (odd) position was taken at, in microseconds. */
const microsOfPosition = (position: number) => {
  assert.strictEqual(position % 2, 1, "a Zeke row's position is odd");
  return (BigInt(position) - 1n) / 2n;
};

/** `GET` `path` as `session`, answering the body as text. */
const rawGet = (team: SlackTeam, path: string, session: TestSession = team.linus) =>
  team
    .fetchSlack(path, { headers: bearer(session.token) })
    .pipe(Effect.flatMap((response) => Effect.promise(() => response.text())));

/** The page by position `path` names, as Linus reads it through the route. */
const pageByPosition = (team: SlackTeam, path: string) =>
  Effect.gen(function* () {
    return yield* expectJson(
      yield* team.fetchSlack(path, { headers: bearer(team.linus.token) }),
      200,
      MessagePage,
    );
  });

/** A page's messages as words: a link's line as `linked #<name>`. */
const wordsOf = (page: MessagePage) =>
  page.messages.map((message) =>
    Predicate.isTagged(message.event, "SlackLinked")
      ? `linked #${message.event.slackChannelName}`
      : message.text,
  );

/** Linus's row of `channel-sequences` for `channelId`, by sequence or by position. */
const sequenceOf = (team: SlackTeam, channelId: string, positions: boolean) =>
  Effect.gen(function* () {
    const list = yield* expectJson(
      yield* team.fetchSlack(channelSequencesPath(team.workspaceId, { positions }), {
        headers: bearer(team.linus.token),
      }),
      200,
      ChannelSequences,
    );
    return list.channels.find((channel) => channel.channelId === channelId);
  });

/** Linus's counts in `channelId`, by sequence and by position. */
const countsOf = (team: SlackTeam, channelId: string) =>
  Effect.gen(function* () {
    return {
      bySequence: yield* sequenceOf(team, channelId, false),
      byPosition: yield* sequenceOf(team, channelId, true),
    };
  });

describe("pages by position of a linked channel", () => {
  it.live(
    "linked to an existing channel: copied history sits among what Zeke said before by time, the line at the link's place, live messages above; pages by sequence, changes and counts as they were",
    () =>
      withSlackTeam(
        (team) =>
          Effect.gen(function* () {
            yield* setUp(team, [text(1, "month old")]);
            const generalId = yield* generalOf(team);
            yield* sendAs(team, team.ada, generalId, `zeke one <@${team.linus.user.id}>`);
            yield* Effect.sleep("5 millis");
            yield* sendAs(team, team.ada, generalId, "zeke two");
            yield* Effect.sleep("5 millis");
            const zeke = (yield* onDatabase(team.database, channelRowsForTests(generalId))).map(
              (row) => microsOfPosition(row.position),
            );
            // Slack said something a millisecond after each of Zeke's two.
            team.slack.addMessage(general, {
              ...text(0, "slack between"),
              ts: tsOfMicros((zeke[0] ?? 0n) + 1000n),
            });
            team.slack.addMessage(general, {
              ...text(0, "slack after two"),
              ts: tsOfMicros((zeke[1] ?? 0n) + 1000n),
            });
            const before = yield* countsOf(team, generalId);
            team.recordedRooms.told.splice(0);

            const linked = yield* link(team);
            const [copy] = yield* copiesOf(team, linked);
            // The link tells its line's place: no facts, so nobody counts it.
            assert.deepInclude(
              team.recordedRooms.told.map((entry) => entry.command),
              {
                kind: "ChannelMessage",
                channelId: generalId,
                sequence: copy?.top ?? 0,
                position: copy?.topPosition ?? 0,
                isPublic: true,
                sent: null,
              },
            );
            yield* team.takeHistory();
            yield* team.takeQueued();

            // Unread and mention counts are what they were: history counts for nobody.
            const copied = yield* countsOf(team, generalId);
            assert.strictEqual(before.bySequence?.unreadCount, 2);
            assert.strictEqual(before.bySequence?.mentionCount, 1);
            for (const counts of [copied.bySequence, copied.byPosition]) {
              assert.strictEqual(counts?.unreadCount, before.bySequence?.unreadCount);
              assert.strictEqual(counts?.mentionCount, before.bySequence?.mentionCount);
            }
            assert.isUndefined(copied.bySequence?.latestPosition);

            yield* deliver(team, event(team, { ...text(0, "live one"), ts: nowTs() }));
            yield* team.takeQueued();
            yield* sendAs(team, team.linus, generalId, "zeke after");

            const newest = yield* pageByPosition(
              team,
              messagesByPositionPath(team.workspaceId, generalId),
            );
            assert.deepStrictEqual(wordsOf(newest), [
              "month old",
              `zeke one <@${team.linus.user.id}>`,
              "slack between",
              "zeke two",
              "slack after two",
              "linked #general",
              "live one",
              "zeke after",
            ]);
            const line = newest.messages.find((message) =>
              Predicate.isTagged(message.event, "SlackLinked"),
            );
            assert.strictEqual(line?.position, copy?.topPosition);
            assert.strictEqual(line?.sequence, copy?.top);
            assert.isNull(line?.deletedAt);
            assert.isNull(line?.author);
            const rows = yield* rowsOf(team, linked);
            assert.strictEqual(
              newest.latestPosition,
              Math.max(...rows.map((row) => row.position ?? 0)),
            );
            const positions = newest.messages.map((message) => message.position ?? 0);
            assert.deepStrictEqual(
              positions,
              positions.toSorted((left, right) => left - right),
            );
            // Paging back by position meets the same rows; after a position, every row.
            const top = yield* pageByPosition(
              team,
              messagesByPositionPath(team.workspaceId, generalId, { limit: 3 }),
            );
            assert.isTrue(top.hasMore);
            const older = yield* pageByPosition(
              team,
              messagesByPositionPath(team.workspaceId, generalId, {
                beforePosition: top.messages[0]?.position ?? 0,
              }),
            );
            assert.deepStrictEqual([...wordsOf(older), ...wordsOf(top)], wordsOf(newest));
            assert.isFalse(older.hasMore);
            const all = yield* pageByPosition(
              team,
              messagesByPositionPath(team.workspaceId, generalId, { afterPosition: 0 }),
            );
            assert.deepStrictEqual(wordsOf(all), wordsOf(newest));
            assert.deepStrictEqual(
              (yield* countsOf(team, generalId)).byPosition?.latestPosition,
              newest.latestPosition,
            );

            // By sequence: the order it always had, and no line anywhere.
            const bySequence = yield* expectJson(
              yield* team.fetchSlack(messagesBeforePath(team.workspaceId, generalId), {
                headers: bearer(team.linus.token),
              }),
              200,
              MessagePage,
            );
            assert.deepStrictEqual(
              bySequence.messages.map((message) => message.text),
              [
                `zeke one <@${team.linus.user.id}>`,
                "zeke two",
                "month old",
                "slack between",
                "slack after two",
                "live one",
                "zeke after",
              ],
            );
            for (const path of [
              messagesBeforePath(team.workspaceId, generalId),
              messagesAfterPath(team.workspaceId, generalId, { after: 0 }),
              messagesChangedAfterPath(team.workspaceId, generalId, { changedAfter: 0 }),
              channelSequencesPath(team.workspaceId),
            ]) {
              assertNothingByPosition(yield* rawGet(team, path));
            }
            // Nor do the changes by position: the line never changes.
            const changes = yield* expectJson(
              yield* team.fetchSlack(
                messagesChangedAfterPath(team.workspaceId, generalId, {
                  changedAfter: 0,
                  positions: true,
                }),
                { headers: bearer(team.linus.token) },
              ),
              200,
              MessageChanges,
            );
            assert.isTrue(changes.messages.every((message) => message.event === null));
            assert.isTrue(changes.messages.every((message) => message.position !== undefined));
          }),
        undefined,
        { history: smallSteps },
      ),
    timeout * 3,
  );

  it.live(
    "a broadcast the copy writes late, when it reads its thread, lands in its place by time",
    () =>
      withSlackTeam(
        (team) =>
          Effect.gen(function* () {
            yield* setUp(team, [
              text(1, "first"),
              text(2, "parent", { thread_ts: at(2), reply_count: 2 }),
              text(3, "reply", { thread_ts: at(2) }),
              text(4, "broadcast", { subtype: "thread_broadcast", thread_ts: at(2) }),
              text(5, "after"),
            ]);
            const linked = yield* link(team);
            yield* team.takeHistory();
            const rows = yield* rowsOf(team, linked);
            const row = (words: string) => rows.find((each) => each.text === words);
            // Written after "after", a step later.
            assert.isAbove(row("broadcast")?.change ?? 0, row("after")?.change ?? 0);
            const page = yield* pageByPosition(
              team,
              messagesByPositionPath(team.workspaceId, linked.channelId),
            );
            assert.deepStrictEqual(wordsOf(page), [
              "first",
              "parent",
              "broadcast",
              "after",
              "linked #general",
            ]);
            const broadcast = page.messages.find((message) => message.text === "broadcast");
            assert.strictEqual(broadcast?.position, Number(2n * slackTsMicrosForTests(at(4))));
            assert.strictEqual(
              broadcast?.reply?.parentPosition,
              page.messages.find((message) => message.text === "parent")?.position,
            );
            // A thread by position: its replies by sequence, with their positions.
            const parentId = row("parent")?.id ?? "";
            const thread = yield* expectJson(
              yield* team.fetchSlack(
                threadRepliesPath(team.workspaceId, linked.channelId, parentId, {
                  positions: true,
                }),
                { headers: bearer(team.linus.token) },
              ),
              200,
              ThreadPage,
            );
            assert.deepStrictEqual(
              thread.replies.map((message) => message.text),
              ["reply", "broadcast"],
            );
            assert.strictEqual(thread.latestPosition, page.latestPosition);
            assert.isTrue(thread.replies.every((message) => message.position !== undefined));
            assertNothingByPosition(
              yield* rawGet(team, threadRepliesPath(team.workspaceId, linked.channelId, parentId)),
            );
          }),
        undefined,
        { history: smallSteps },
      ),
    timeout * 2,
  );

  it.live(
    "linked again: the resumed copy and the new one sit by time below the links, each link with its own line, what Zeke said between them between the lines",
    () =>
      withSlackTeam(
        (team) =>
          Effect.gen(function* () {
            yield* setUp(
              team,
              [1, 2, 3, 4].map((n) => text(n, `message ${n}`)),
            );
            const first = yield* link(team);
            assert.deepStrictEqual(yield* team.takeHistory(1), [{ kind: "next" }]);
            const unlinked = yield* team.fetchSlack(
              workspaceSlackLinkPath(team.workspaceId, first.linkId),
              { method: "DELETE", headers: jsonHeaders(team.ada.token) },
            );
            assert.strictEqual(unlinked.status, 200);
            team.historyQueued.splice(0);
            yield* sendAs(team, team.linus, first.channelId, "between the links");
            team.slack.addMessage(general, text(5, "missed five"));
            const again = yield* link(team);
            assert.strictEqual(team.historyQueued.length, 2);
            yield* team.takeHistory();
            const copies = yield* copiesOf(team, again);
            assert.deepStrictEqual(
              copies.map((copy) => copy.state),
              ["done", "done"],
            );
            const page = yield* pageByPosition(
              team,
              messagesByPositionPath(team.workspaceId, again.channelId),
            );
            assert.deepStrictEqual(wordsOf(page), [
              "message 1",
              "message 2",
              "message 3",
              "message 4",
              "missed five",
              "linked #general",
              "between the links",
              "linked #general",
            ]);
            const lines = page.messages.filter((message) =>
              Predicate.isTagged(message.event, "SlackLinked"),
            );
            assert.deepStrictEqual(
              lines.map((line) => [line.sequence, line.position]),
              copies.map((copy) => [copy.top, copy.topPosition ?? undefined]),
            );
          }),
        undefined,
        { history: smallSteps },
      ),
    timeout * 2,
  );

  it.live(
    "linked to an existing channel, the line's notice makes an app by sequence (the desktop 0.1.6) reload the channel's newest page once, and nothing new is in it: its changes are empty, nobody's counts move, and the channel list keeps its order",
    () =>
      withSlackTeam(
        (team) =>
          Effect.gen(function* () {
            yield* setUp(team, []);
            const generalId = yield* generalOf(team);
            yield* sendAs(team, team.ada, generalId, `before the link <@${team.linus.user.id}>`);
            yield* sendAs(team, team.linus, generalId, "Linus before the link");
            // A conversation too, so the list has entries in order of their newest.
            const opened = yield* expectJson(
              yield* team.fetchSlack(
                conversationsPath(team.workspaceId),
                jsonRequest("POST", team.ada.token, { userIds: [team.linus.user.id] }),
              ),
              200,
              OpenedConversation,
            );
            yield* sendAs(team, team.ada, opened.conversation.id, "a word in private");

            /** What `session`'s app by sequence reads of the workspace and of general. */
            const heldBy = (session: TestSession) =>
              Effect.gen(function* () {
                const page = yield* expectJson(
                  yield* team.fetchSlack(messagesBeforePath(team.workspaceId, generalId), {
                    headers: bearer(session.token),
                  }),
                  200,
                  MessagePage,
                );
                const sequences = yield* expectJson(
                  yield* team.fetchSlack(channelSequencesPath(team.workspaceId), {
                    headers: bearer(session.token),
                  }),
                  200,
                  ChannelSequences,
                );
                const list = yield* expectJson(
                  yield* team.fetchSlack(workspaceChannelsPath(team.workspaceId), {
                    headers: bearer(session.token),
                  }),
                  200,
                  ChannelList,
                );
                return {
                  newest: yield* rawGet(
                    team,
                    messagesBeforePath(team.workspaceId, generalId),
                    session,
                  ),
                  messages: page.messages,
                  latestSequence: page.latestSequence,
                  latestChange: page.latestChange ?? 0,
                  counts: sequences.channels.map((channel) => ({
                    channelId: channel.channelId,
                    unreadCount: channel.unreadCount,
                    mentionCount: channel.mentionCount,
                  })),
                  // The link gives general its Slack mark; the rest, the
                  // order and each conversation's place, stays.
                  list: {
                    ...list,
                    channels: list.channels.map(({ slack: _slack, ...channel }) => channel),
                  },
                };
              });
            const sessions = [team.ada, team.linus];
            const before = yield* Effect.forEach(sessions, heldBy);
            assert.deepStrictEqual(
              before.map((held) => held.counts.find((row) => row.channelId === generalId)),
              [
                { channelId: generalId, unreadCount: 1, mentionCount: 0 },
                { channelId: generalId, unreadCount: 1, mentionCount: 1 },
              ],
            );
            for (const held of before) {
              assert.strictEqual(held.messages.length, 2);
              assert.deepInclude(
                held.list.conversations.map((conversation) => conversation.id),
                opened.conversation.id,
              );
            }
            team.recordedRooms.told.splice(0);

            const linked = yield* link(team);
            assert.strictEqual(linked.channelId, generalId);
            const [copy] = yield* copiesOf(team, linked);
            // The notice an app by sequence hears: no facts, at the band's top.
            assert.deepInclude(
              team.recordedRooms.told.map((entry) => entry.command),
              {
                kind: "ChannelMessage",
                channelId: generalId,
                sequence: copy?.top ?? 0,
                position: copy?.topPosition ?? 0,
                isPublic: true,
                sent: null,
              },
            );
            // The band's top is far past the newest message the app holds,
            // further than the 0.1.6 app catches up after (its
            // `maxCatchUpDistance`), so it reloads the newest page in place
            // of reading after it. Once: before the line was told, the first
            // notice above the band after a link did the same.
            assert.isAbove((copy?.top ?? 0) - (before[0]?.latestSequence ?? 0), 500);

            /** What each app by sequence reads on the notice: what it read before. */
            const assertNothingNew = Effect.forEach(sessions, (session, index) =>
              Effect.gen(function* () {
                const held = before[index];
                const changesPath = messagesChangedAfterPath(team.workspaceId, generalId, {
                  changedAfter: held?.latestChange ?? 0,
                });
                const changes = yield* expectJson(
                  yield* team.fetchSlack(changesPath, { headers: bearer(session.token) }),
                  200,
                  MessageChanges,
                );
                assert.deepStrictEqual(changes.messages, []);
                assertNothingByPosition(yield* rawGet(team, changesPath, session));
                const now = yield* heldBy(session);
                // The newest page holds the same messages, with no position and no line.
                assertNothingByPosition(now.newest);
                assert.deepStrictEqual(now.messages, held?.messages);
                assert.deepStrictEqual(now.counts, held?.counts);
                assert.deepStrictEqual(now.list, held?.list);
              }),
            );
            yield* assertNothingNew;
            // The same once the copy, of a channel with no history, has run.
            yield* team.takeHistory();
            yield* assertNothingNew;
          }),
        undefined,
        { history: smallSteps },
      ),
    timeout * 2,
  );

  it.live("linked as a new channel: no line, its band's row stays hidden", () =>
    withSlackTeam(
      (team) =>
        Effect.gen(function* () {
          yield* setUp(team, [text(1, "first"), text(2, "second")]);
          const linked = yield* link(team, general, "new");
          yield* team.takeHistory();
          const page = yield* pageByPosition(
            team,
            messagesByPositionPath(team.workspaceId, linked.channelId, { afterPosition: 0 }),
          );
          assert.deepStrictEqual(wordsOf(page), ["first", "second"]);
          const rows = yield* rowsOf(team, linked);
          assert.strictEqual(rows.filter((row) => row.deletedAt !== null).length, 1);
        }),
      undefined,
      { history: smallSteps },
    ),
  );
});

/** A Slack `ts` an hour ago plus `n` seconds: young enough for every choice of Keep messages. */
const recent = (n: number) => `${Math.floor(Date.now() / 1000) - 3_600 + n}.000100`;

/** Sets the workspace's Keep messages, as Ada, its owner. */
const keepFor = (team: SlackTeam, keep: "7d" | "forever") =>
  onDatabase(
    team.database,
    Effect.gen(function* () {
      const member = yield* findWorkspaceMember({
        workspaceId: team.workspaceId,
        userId: team.ada.user.id,
      });
      yield* setWorkspaceMessageRetention(member, keep);
    }),
  );

describe("Keep messages in a linked channel", () => {
  it.live(
    "the history copy never copies a message older than the cutoff, nor a thread of one",
    () =>
      withSlackTeam(
        (team) =>
          Effect.gen(function* () {
            yield* setUp(team, [
              text(1, "old"),
              text(2, "old parent", { thread_ts: at(2), reply_count: 1 }),
              { type: "message", user: dana, text: "young reply", ts: recent(1), thread_ts: at(2) },
              { type: "message", user: dana, text: "young", ts: recent(2) },
            ]);
            yield* keepFor(team, "7d");
            const linked = yield* link(team);
            const steps = yield* team.takeHistory();
            assert.deepStrictEqual(steps.at(-1), { kind: "ended" });
            const rows = yield* rowsOf(team, linked);
            assert.deepStrictEqual(shownTexts(rows), ["young"]);
          }),
        undefined,
        { history: smallSteps },
      ),
    timeout,
  );

  it.live(
    "the sweep deletes copied messages only in Zeke, and Slack's later events never bring them back",
    () =>
      withSlackTeam(
        (team) =>
          Effect.gen(function* () {
            const teamId = team.slack.teams.test.id;
            const { linus } = team.slack.people;
            yield* setUp(team, [
              text(1, "old"),
              text(2, "old parent", { thread_ts: at(2), reply_count: 1 }),
              text(3, "old reply", { thread_ts: at(2) }),
              { type: "message", user: dana, text: "young", ts: recent(1) },
            ]);
            const linked = yield* link(team);
            yield* team.takeHistory();
            assert.deepStrictEqual(shownTexts(yield* rowsOf(team, linked)), [
              "old",
              "old parent",
              "old reply",
              "young",
            ]);

            yield* keepFor(team, "7d");
            const counts = yield* makeRetentionSweep(team.database, {
              onlyWorkspaceIds: [team.workspaceId],
            })(team.files.store, team.messageFiles).pipe(Effect.provideService(Rooms, team.rooms));
            assert.strictEqual(counts.deleted, 3);
            assert.deepStrictEqual(shownTexts(yield* rowsOf(team, linked)), ["young"]);
            // Nothing for Slack: no job, no call.
            assert.deepStrictEqual(
              yield* onDatabase(team.database, slackJobsForTests(team.workspaceId)),
              [],
            );
            assert.deepStrictEqual(team.outbound, []);

            // An edit and a reaction in Slack afterwards change nothing in
            // Zeke; a young reply is kept by its own age, under its parent's
            // tombstone, which shows again.
            yield* deliver(
              team,
              slackEvents.messageChanged(
                teamId,
                general,
                { type: "message", user: dana, text: "edited in Slack", ts: at(1) },
                recent(10),
              ),
            );
            yield* deliver(
              team,
              slackEvents.reaction(teamId, {
                type: "reaction_added",
                user: linus.id,
                reaction: "tada",
                channel: general,
                ts: at(1),
              }),
            );
            yield* deliver(
              team,
              event(team, { user: dana, text: "late reply", ts: recent(11), thread_ts: at(2) }),
            );
            const worked = yield* team.takeQueued();
            assert.lengthOf(worked, 3);
            assert.isTrue(worked.every((result) => result.retryInSeconds === null));
            assert.deepStrictEqual(yield* holdsOf(team), []);
            const rows = yield* rowsOf(team, linked);
            assert.deepStrictEqual(shownTexts(rows), ["young", "late reply"]);
            assert.isFalse(rows.some((row) => row.text !== "" && row.deletedAt !== null));
            const parent = rows.find((row) => row.replyCount > 0);
            assert.isDefined(parent);
            assert.isNotNull(parent?.deletedAt);
            assert.strictEqual(
              rows.find((row) => row.text === "late reply")?.parentMessageId,
              parent?.id,
            );
            const page = yield* pageOf(team, linked);
            assert.deepStrictEqual(
              page.map((message) => message.text),
              ["", "young"],
            );
          }),
        undefined,
        { history: smallSteps },
      ),
    timeout,
  );

  it.live(
    "a live message older than the cutoff is never written, nor told: a new one and an edit of one Zeke never saw",
    () =>
      withSlackTeam(
        (team) =>
          Effect.gen(function* () {
            const teamId = team.slack.teams.test.id;
            // An empty channel: its boundary is 0, so every message is live.
            yield* setUp(team, []);
            const linked = yield* link(team);
            yield* team.takeHistory();
            yield* keepFor(team, "7d");
            team.recordedRooms.told.splice(0);
            yield* deliver(team, event(team, { user: dana, text: "old words", ts: at(1) }));
            yield* deliver(
              team,
              slackEvents.messageChanged(
                teamId,
                general,
                { type: "message", user: dana, text: "old edit", ts: at(2) },
                recent(1),
              ),
            );
            const worked = yield* team.takeQueued();
            assert.lengthOf(worked, 2);
            assert.isTrue(worked.every((result) => result.retryInSeconds === null));
            assert.deepStrictEqual(shownTexts(yield* rowsOf(team, linked)), []);
            assert.deepStrictEqual(
              team.recordedRooms.told.filter((entry) => entry.command.kind === "ChannelMessage"),
              [],
            );
            // A young one still goes.
            yield* deliver(team, event(team, { user: dana, text: "young words", ts: recent(2) }));
            yield* team.takeQueued();
            assert.deepStrictEqual(shownTexts(yield* rowsOf(team, linked)), ["young words"]);
          }),
        undefined,
        { history: smallSteps },
      ),
    timeout,
  );

  it.live(
    "a young live reply whose parent Zeke never stored and is older than the cutoff goes under a tombstone with no body",
    () =>
      withSlackTeam(
        (team) =>
          Effect.gen(function* () {
            yield* setUp(team, []);
            const linked = yield* link(team);
            yield* team.takeHistory();
            yield* keepFor(team, "7d");
            const slackCalls = team.slack.calls.length;
            team.recordedRooms.told.splice(0);
            yield* deliver(
              team,
              event(team, { user: dana, text: "young reply", ts: recent(1), thread_ts: at(2) }),
            );
            const worked = yield* team.takeQueued();
            assert.isTrue(worked.every((result) => result.retryInSeconds === null));
            // Nothing read from Slack for the parent.
            assert.isFalse(
              team.slack.calls
                .slice(slackCalls)
                .some((call) => call.startsWith("conversations.history")),
            );
            const rows = yield* rowsOf(team, linked);
            const reply = rows.find((row) => row.text === "young reply");
            const parent = rows.find((row) => row.id === reply?.parentMessageId);
            assert.isDefined(parent);
            assert.isNotNull(parent?.deletedAt);
            assert.strictEqual(parent?.text, "");
            assert.isNull(parent?.authorUserId);
            assert.strictEqual(parent?.replyCount, 1);
            assert.deepStrictEqual(shownTexts(rows), ["young reply"]);
            // The parent shows as "This message was deleted.", and the apps are told.
            const page = yield* pageOf(team, linked);
            assert.deepStrictEqual(
              page.map((message) => message.text),
              [""],
            );
            const told = team.recordedRooms.told.map((entry) => entry.command);
            assert.isTrue(told.some((command) => command.kind === "ChannelMessage"));
            assert.isTrue(
              told.some(
                (command) =>
                  command.kind === "MessagesChanged" && command.change === parent?.change,
              ),
            );
            // A second reply goes under the same parent.
            yield* deliver(
              team,
              event(team, { user: dana, text: "second reply", ts: recent(2), thread_ts: at(2) }),
            );
            yield* team.takeQueued();
            const after = yield* rowsOf(team, linked);
            assert.strictEqual(after.find((row) => row.id === parent?.id)?.replyCount, 2);
            assert.strictEqual(
              after.find((row) => row.text === "second reply")?.parentMessageId,
              parent?.id,
            );
          }),
        undefined,
        { history: smallSteps },
      ),
    timeout,
  );

  it.live(
    "the history copy keeps a young reply of a thread whose parent passed the cutoff since the copy started",
    () =>
      withSlackTeam(
        (team) =>
          Effect.gen(function* () {
            yield* setUp(team, [
              text(2, "old parent", { thread_ts: at(2), reply_count: 2 }),
              text(3, "old reply", { thread_ts: at(2) }),
              { type: "message", user: dana, text: "young reply", ts: recent(1), thread_ts: at(2) },
              { type: "message", user: dana, text: "young", ts: recent(2) },
              { type: "message", user: dana, text: "newer", ts: recent(3) },
              { type: "message", user: dana, text: "newest", ts: recent(4) },
            ]);
            // The copy starts keeping everything; the cutoff moves before it
            // writes the old parent (its first page holds the two newest).
            const linked = yield* link(team);
            yield* team.takeHistory(1);
            assert.isFalse((yield* rowsOf(team, linked)).some((row) => row.text === "old parent"));
            yield* keepFor(team, "7d");
            const steps = yield* team.takeHistory();
            assert.deepStrictEqual(steps.at(-1), { kind: "ended" });
            const rows = yield* rowsOf(team, linked);
            assert.sameMembers(shownTexts(rows), ["young reply", "young", "newer", "newest"]);
            const parent = rows.find((row) => row.parentMessageId === null && row.replyCount > 0);
            assert.isDefined(parent);
            assert.strictEqual(parent?.text, "");
            assert.isNull(parent?.authorUserId);
            assert.strictEqual(parent?.replyCount, 1);
            assert.isFalse(rows.some((row) => row.text.startsWith("old")));
          }),
        undefined,
        { history: smallSteps },
      ),
    timeout,
  );
});

describe("Block Kit in history copy", () => {
  it.live(
    "the history copy extracts Block Kit blocks and resolves mentions inside them",
    () =>
      withSlackTeam(
        (team) =>
          Effect.gen(function* () {
            team.slack.addBot({ id: "B0000HIS01", appId: "A0000HIS01", name: "Acme Reports" });
            const ts = recent(1);
            yield* setUp(team, [
              {
                type: "message",
                subtype: "bot_message",
                bot_id: "B0000HIS01",
                text: "Daily report",
                ts,
                blocks: [
                  { type: "header", text: { type: "plain_text", text: "Daily report" } },
                  {
                    type: "section",
                    text: {
                      type: "mrkdwn",
                      text: `Owner: <@${team.slack.people.ada.id}> — all checks green.`,
                    },
                  },
                  {
                    type: "actions",
                    elements: [{ type: "button", text: { type: "plain_text", text: "Details" } }],
                  },
                ],
              },
            ]);
            const linked = yield* link(team);
            const steps = yield* team.takeHistory();
            assert.deepStrictEqual(steps.at(-1), { kind: "ended" });
            const copied = (yield* pageOf(team, linked)).find(
              (entry) => entry.slackAuthor?.name === "Acme Reports",
            );
            assert.strictEqual(
              copied?.text,
              `*Daily report*\n\nOwner: <@${team.ada.user.id}> — all checks green.`,
            );
            assert.strictEqual(
              copied?.openInSlackUrl,
              `https://example-team.slack.com/archives/${general}/p${ts.replace(".", "")}`,
            );
          }),
        undefined,
        { history: smallSteps },
      ),
    timeout,
  );
});
