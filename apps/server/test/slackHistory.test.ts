import { assert, describe, it } from "@effect/vitest";
import {
  findChannelAccess,
  findWorkspaceMember,
  listChannelSequences,
  listMessagesBefore,
  markChannelRead,
  sendMessage,
} from "@zeke/db";
import {
  ageSlackHistoryCopiesForTests,
  channelRowsForTests,
  slackHistoryCopiesForTests,
} from "@zeke/db/testing";
import {
  ChannelList,
  SlackChannelLinked,
  SlackChannelsPage,
  slackEventsPath,
  workspaceChannelsPath,
  workspaceSlackChannelsPath,
  workspaceSlackLinkPath,
  workspaceSlackLinksPath,
} from "@zeke/shared";
import { Effect } from "effect";
import type { HistorySettings } from "../src/slack/slackHistory.ts";
import { type FakeSlackMessage, signedEventRequest, slackEvents } from "./fakeSlack.ts";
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
  channel: { readonly id: string; readonly isPrivate?: boolean; readonly members?: ReadonlyArray<string> } = {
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

/** The rows shown, by text, in sequence order: the hidden band row left out. */
const shownTexts = (rows: ReadonlyArray<{ readonly text: string; readonly deletedAt: Date | null }>) =>
  rows.filter((row) => row.deletedAt === null).map((row) => row.text);

describe("copying a linked Slack channel's history", () => {
  it.live(
    "copies in Slack's order, below Zeke's earlier messages' place and above none, with threads, reactions, no notification, no mention counted, and a live reply that waited",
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
              text(4, `asks <@${linus.id}>`),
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
            assert.isNumber(waiting.find((result) => result.retryInSeconds !== null)?.retryInSeconds);
            team.recordedRooms.told.splice(0);

            const steps = yield* team.takeHistory();
            assert.isAbove(steps.length, 2);
            assert.deepStrictEqual(steps.at(-1), { kind: "ended" });
            // The reply that waited was sent to the live queue again by the step that wrote its parent.
            assert.isAbove(team.queued.length, 0);
            yield* team.takeQueued();

            const rows = yield* rowsOf(team, linked);
            const mainList = rows.filter(
              (row) => row.deletedAt === null && (row.parentMessageId === null || row.alsoInChannel),
            );
            assert.deepStrictEqual(
              mainList.map((row) => row.text),
              ["before the link", "first", "has a thread", `asks <@${team.linus.user.id}>`, "broadcast", "newest", "live one"],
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
            const sequence = (words: string) => rows.find((row) => row.text === words)?.sequence ?? 0;
            assert.isBelow(sequence("before the link"), sequence("first"));
            assert.isBelow(sequence("newest"), sequence("live one"));
            assert.isBelow(sequence("newest"), sequence("live reply"));
            assert.isBelow(sequence("first") , sequence("reply one"));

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
            assert.isTrue(read?.slackHistory);
            const asks = page.messages.find((message) => message.text.startsWith("asks"));
            assert.deepStrictEqual(
              asks?.mentions?.people.map((person) => person.userId),
              [team.linus.user.id],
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
            assert.isAbove((yield* sequences(team.linus))?.unreadCount ?? 0, 5);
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
            for (const secret of ["has a thread", "Dana", dana, general, linked.channelId, linus.id]) {
              assert.notInclude(logs, secret);
            }
          }),
        undefined,
        { history: smallSteps },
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
              [team.slackService.takeHistoryStep(copyId), team.slackService.takeHistoryStep(copyId)],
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
            assert.deepStrictEqual(
              shownTexts(rows),
              ["one", "two", "missed three", "missed four"],
            );
          }),
        undefined,
        { history: smallSteps },
      ),
    timeout,
  );
});
