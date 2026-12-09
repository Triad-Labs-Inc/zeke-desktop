import { assert, describe, it } from "@effect/vitest";
import { LinkPreviews } from "../src/LinkPreviews.ts";
import {
  applySlackChannelEvent,
  type ChannelMessage,
  claimSlackInboxRows,
  Database,
  DatabaseError,
  createWorkspace,
  deleteMessage,
  editMessage,
  findSlackAuthor,
  findChannelAccess,
  findLinkedChannel,
  findWorkspaceMember,
  listMessagesBefore,
  listThreadReplies,
  MessageNotDeletable,
  MessageNotEditable,
  ReactionLimitReached,
  sendSlackMessage,
  setReaction,
  setSlackReaction,
  SlackPersonGone,
} from "@zeke/db";
import {
  addOldSlackInboxRowForTests,
  ageSlackInboxRowsForTests,
  constraintFailureForTests,
  detachSlackAuthorForTests,
  markSlackChannelPrivateForTests,
  skippedSlackMessagesForTests,
  slackMessageMapForTests,
  endSlackChannelsReadPauseForTests,
  endSlackInboxLeasesForTests,
  endGuestAccessForTests,
  hasSlackPausesForTests,
  holdSlackPersonMatchForTests,
  makeSlackEventsDueForTests,
  slackAuthorsDueForTests,
  slackHistoryHoldsForTests,
  slackInboxRowsForTests,
} from "@zeke/db/testing";
import {
  channelMembersPath,
  ChannelList,
  SlackChannelLinked,
  SlackChannelsPage,
  slackEventsPath,
  SlackPeoplePage,
  SlackPersonMatched,
  workspaceSlackPeoplePath,
  workspaceSlackPersonMatchPath,
  workspaceSlackPersonPicturePath,
  SlackPersonNotFound,
  WorkspaceNotFound,
  workspaceChannelsPath,
  workspaceMemberPath,
  workspaceSlackChannelsPath,
  workspaceSlackLinkPath,
  workspaceSlackLinksPath,
  SlackConnection,
  workspaceSlackDisconnectPath,
} from "@zeke/shared";
import { maxReactionsPerMessage } from "@zeke/shared/reactionEmoji";
import { emojiOfSlackName } from "@zeke/shared/slackText";
import { Deferred, Effect, Fiber, Logger } from "effect";
import { makeSlackApi } from "../src/slack/slackApi.ts";
import {
  hasInteractiveParts,
  isTsAfter,
  makeSlackInbound,
  slackPermalinkOf,
  slackClientMessageId,
  uuidV5,
} from "../src/slack/slackInbound.ts";
import { queueRetryDelay, queueRetryMaxSeconds } from "../src/slack/slackLiveQueue.ts";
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
 * The Slack bridge's fourth layer against the local Postgres and the local
 * stand-in for Slack: Slack's messages, edits, deletes and reactions in a
 * linked channel, through the inbox and the live queue's consumer (the
 * tests hand the queued ids to it themselves), and the awkward orders the
 * live queue can see. People, channels and texts are invented.
 */

const general = "C0000GEN01";
/** The newest Slack message when the channel is linked: history's, not live sync's. */
const boundary = "1700000000.000100";
const dana = "U0000DAN01";
const partner = "U0000PAR01";

/** A message `ts` after the boundary, numbered. */
const live = (n: number) => `17000001${String(n).padStart(2, "0")}.000100`;

interface Linked {
  readonly channelId: string;
}

/**
 * Ada (owner) and Linus (member) connect their own Slack; Dana is only in
 * Slack; the Slack channel general is linked to Zeke's general. With
 * `boundaryReadFails`, Slack rate limits the boundary's read, so the link
 * stands with no boundary until the hourly sweep reads it.
 */
const linkGeneral = (team: SlackTeam, options: { readonly boundaryReadFails?: boolean } = {}) =>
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
    const own = yield* connectUntilCode(team, team.linus, linus, undefined, { purpose: "own" });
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
    if (options.boundaryReadFails === true) {
      team.slack.rateLimitNext("conversations.history", 30);
    }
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
    return {
      channelId: linked.channelId,
      linkId: linked.linkId,
      slackRowId: row?.id ?? "",
    } satisfies Linked & { readonly linkId: string; readonly slackRowId: string };
  });

/** Sends Slack's signed event to the events address: answers its status. */
const deliver = (team: SlackTeam, body: unknown, headers: Record<string, string> = {}) =>
  Effect.gen(function* () {
    const request = yield* signedEventRequest(body);
    const response = yield* team.fetchSlack(slackEventsPath, {
      ...request,
      headers: { ...request.headers, ...headers },
    });
    return response.status;
  });

/** Delivers the events, then hands what was queued to the consumer as one batch. */
const deliverAndTake = (team: SlackTeam, ...bodies: ReadonlyArray<unknown>) =>
  Effect.gen(function* () {
    for (const body of bodies) {
      assert.strictEqual(yield* deliver(team, body), 200);
    }
    return yield* team.takeQueued();
  });

const message = (team: SlackTeam, fields: FakeSlackMessage) =>
  slackEvents.message(team.slack.teams.test.id, general, { type: "message", ...fields });

const accessOf = (team: SlackTeam, linked: Linked, session: TestSession) =>
  Effect.gen(function* () {
    const member = yield* findWorkspaceMember({
      workspaceId: team.workspaceId,
      userId: session.user.id,
    });
    return yield* findChannelAccess(member, linked.channelId);
  });

/** The channel's newest main-list messages as `session` reads them. */
const mainList = (team: SlackTeam, linked: Linked, session: TestSession = team.ada) =>
  onDatabase(
    team.database,
    Effect.gen(function* () {
      const access = yield* accessOf(team, linked, session);
      return (yield* listMessagesBefore(access, { before: undefined, limit: 50 })).messages;
    }),
  );

const repliesOf = (team: SlackTeam, linked: Linked, parentMessageId: string) =>
  onDatabase(
    team.database,
    Effect.gen(function* () {
      const access = yield* accessOf(team, linked, team.ada);
      return (yield* listThreadReplies(access, { parentMessageId, before: undefined, limit: 50 }))
        .replies;
    }),
  );

const slackPersonId = (team: SlackTeam, name: string) =>
  Effect.gen(function* () {
    const page = yield* expectJson(
      yield* team.fetchSlack(workspaceSlackPeoplePath(team.workspaceId), {
        headers: bearer(team.ada.token),
      }),
      200,
      SlackPeoplePage,
    );
    const person = page.people.find((entry) => entry.name === name);
    assert.isDefined(person);
    return person?.id ?? "";
  });

const matchPerson = (team: SlackTeam, personId: string, userId: string | null) =>
  team.fetchSlack(
    workspaceSlackPersonMatchPath(team.workspaceId, personId),
    jsonRequest(
      "PUT",
      team.ada.token,
      userId === null ? { kind: "notInZeke" } : { kind: "member", userId },
    ),
  );

const only = (messages: ReadonlyArray<ChannelMessage>) => {
  assert.strictEqual(messages.length, 1);
  const [first] = messages;
  assert.isDefined(first);
  return first;
};

describe("Slack's messages in a linked channel", () => {
  it.live(
    "someone only in Slack writes: one message with their Slack name, told to the room, whatever Slack sends twice",
    () =>
      withSlackTeam((team) =>
        Effect.gen(function* () {
          const linked = yield* linkGeneral(team);
          const event = message(team, {
            user: dana,
            text: "Renewal dates for next quarter?",
            ts: live(1),
          });
          yield* deliverAndTake(team, event);
          // Slack's retry of the same event, and a second delivery.
          assert.strictEqual(yield* deliver(team, event, { "x-slack-retry-num": "1" }), 200);
          yield* team.takeQueued();
          yield* deliverAndTake(team, event);

          const saved = only(yield* mainList(team, linked));
          assert.strictEqual(saved.text, "Renewal dates for next quarter?");
          assert.isNull(saved.author);
          assert.deepStrictEqual(saved.slackAuthor, {
            slackPersonId: saved.slackAuthor?.slackPersonId ?? "",
            name: "Dana Okafor",
            kind: "person",
            company: null,
            hasPicture: true,
          });
          assert.strictEqual(saved.clientMessageId, yield* slackClientMessageId(general, live(1)));
          const told = team.recordedRooms.told.map((entry) => entry.command);
          const notices = told.filter((command) => command.kind === "ChannelMessage");
          assert.strictEqual(notices.length, 1);
          assert.deepStrictEqual(
            notices[0]?.kind === "ChannelMessage" ? notices[0].sent : undefined,
            { authorUserId: null, inMainList: true, mentions: null },
          );
          const rows = yield* onDatabase(team.database, slackInboxRowsForTests(team.workspaceId));
          assert.isTrue(rows.every((row) => row.state === "done"));
          assert.isTrue(rows.every((row) => JSON.stringify(row.payload) === "{}"));
          assert.strictEqual(rows.length, 1);
          // Its mobile push job, ids only, once.
          assert.deepStrictEqual(team.pushJobs, [
            {
              kind: "message",
              workspaceId: team.workspaceId,
              channelId: linked.channelId,
              messageId: saved.id,
            },
          ]);
        }),
      ),
    timeout,
  );

  it.live(
    "a matched member writes as themselves, and a mention of them counts for them",
    () =>
      withSlackTeam((team) =>
        Effect.gen(function* () {
          const linked = yield* linkGeneral(team);
          yield* deliverAndTake(
            team,
            message(team, { user: team.slack.people.ada.id, text: "Morning *all*", ts: live(1) }),
            message(team, {
              user: dana,
              text: "<@U0000ADA01> can you look? &lt;!here&gt; is not a ping",
              ts: live(2),
            }),
          );
          const [first, second] = yield* mainList(team, linked);
          assert.strictEqual(first?.author?.userId, team.ada.user.id);
          assert.isNull(first?.slackAuthor ?? null);
          assert.strictEqual(first?.text, "Morning *all*");
          assert.strictEqual(
            second?.text,
            `<@${team.ada.user.id}> can you look? \\<!here> is not a ping`,
          );
          assert.deepStrictEqual(
            second?.mentions?.people.map((person) => person.userId),
            [team.ada.user.id],
          );
          assert.isFalse(second?.mentions?.here ?? true);
          const forAda = yield* mainList(team, linked, team.ada);
          assert.isTrue(forAda[1]?.mentionsReader);
          const notices = team.recordedRooms.told
            .map((entry) => entry.command)
            .filter((command) => command.kind === "ChannelMessage");
          assert.deepStrictEqual(
            notices.map((command) => (command.kind === "ChannelMessage" ? command.sent : null)),
            [
              { authorUserId: team.ada.user.id, inMainList: true, mentions: null },
              {
                authorUserId: null,
                inMainList: true,
                mentions: { userIds: [team.ada.user.id], channel: false, here: false },
              },
            ],
          );
        }),
      ),
    timeout,
  );

  it.live(
    "skips history's messages and unlinked channels, and keeps arrival order",
    () =>
      withSlackTeam((team) =>
        Effect.gen(function* () {
          const linked = yield* linkGeneral(team);
          yield* deliverAndTake(
            team,
            message(team, { user: dana, text: "second", ts: live(2) }),
            message(team, { user: dana, text: "old", ts: "1690000000.000100" }),
            message(team, { user: dana, text: "third", ts: live(3) }),
            slackEvents.message(team.slack.teams.test.id, "C0000NOL01", {
              type: "message",
              user: dana,
              text: "elsewhere",
              ts: live(4),
            }),
          );
          const texts = (yield* mainList(team, linked)).map((entry) => entry.text);
          assert.deepStrictEqual(texts, ["second", "third"]);
        }),
      ),
    timeout,
  );

  it.live(
    "a reply before its parent: a live parent is read from Slack first; one to a parent older than the history copy reaches is dropped",
    () =>
      withSlackTeam((team) =>
        Effect.gen(function* () {
          const linked = yield* linkGeneral(team);
          team.slack.addMessage(general, {
            type: "message",
            user: dana,
            text: "Parent here",
            ts: live(1),
          });
          const results = yield* deliverAndTake(
            team,
            message(team, { user: dana, text: "A reply", ts: live(2), thread_ts: live(1) }),
          );
          assert.deepStrictEqual(
            results.map((result) => result.retryInSeconds),
            [null],
          );
          const parent = only(yield* mainList(team, linked));
          assert.strictEqual(parent.text, "Parent here");
          assert.strictEqual(parent.thread?.replyCount, 1);
          const replies = yield* repliesOf(team, linked, parent.id);
          assert.deepStrictEqual(
            replies.map((reply) => reply.text),
            ["A reply"],
          );

          // A thread_broadcast to a parent from before the link, older than the
          // 180 days a history copy reaches: no copy will write it, so it goes
          // (`slackHistory.test.ts` has one that waits for its copy).
          const dropped = yield* deliverAndTake(
            team,
            message(team, {
              subtype: "thread_broadcast",
              user: dana,
              text: "Also in the channel",
              ts: live(3),
              thread_ts: boundary,
            }),
          );
          assert.strictEqual(dropped[0]?.retryInSeconds, null);
          const rows = yield* onDatabase(team.database, slackInboxRowsForTests(team.workspaceId));
          assert.strictEqual(rows.at(-1)?.state, "done");
          assert.deepStrictEqual(
            yield* onDatabase(team.database, slackHistoryHoldsForTests(team.workspaceId)),
            [],
          );
          assert.include(
            team.logLines.join("\n"),
            "A Slack reply whose thread is older than the copied history was skipped.",
          );
        }),
      ),
    timeout,
  );

  it.live(
    "edits, unchanged edits, deletes, and an edit or a delete of a message not copied yet",
    () =>
      withSlackTeam((team) =>
        Effect.gen(function* () {
          const linked = yield* linkGeneral(team);
          const teamId = team.slack.teams.test.id;
          yield* deliverAndTake(team, message(team, { user: dana, text: "Frist", ts: live(1) }));
          team.recordedRooms.told.splice(0);
          yield* deliverAndTake(
            team,
            slackEvents.messageChanged(
              teamId,
              general,
              { user: dana, text: "First", ts: live(1) },
              live(5),
            ),
            // Slack's language detection: the same text again.
            slackEvents.messageChanged(
              teamId,
              general,
              { user: dana, text: "First", ts: live(1) },
              live(6),
            ),
            // An edit of a live message Zeke never saw: saved as it is now.
            slackEvents.messageChanged(
              teamId,
              general,
              { user: dana, text: "Unseen", ts: live(2) },
              live(7),
            ),
            // An edit of a history message: the history copy brings it.
            slackEvents.messageChanged(
              teamId,
              general,
              { user: dana, text: "Old", ts: boundary },
              live(8),
            ),
          );
          const texts = (yield* mainList(team, linked)).map((entry) => [
            entry.text,
            entry.editedAt !== null,
          ]);
          assert.deepStrictEqual(texts, [
            ["First", true],
            ["Unseen", false],
          ]);
          assert.strictEqual(
            team.recordedRooms.told.filter((entry) => entry.command.kind === "MessagesChanged")
              .length,
            1,
          );

          // Deleted, and deleted before it arrives: a late copy is skipped.
          yield* deliverAndTake(
            team,
            slackEvents.messageDeleted(teamId, general, live(1), live(9)),
            slackEvents.messageDeleted(teamId, general, live(3), live(10)),
            message(team, { user: dana, text: "Too late", ts: live(3) }),
          );
          assert.deepStrictEqual(
            (yield* mainList(team, linked)).map((entry) => entry.text),
            ["Unseen"],
          );
        }),
      ),
    timeout,
  );

  it.live(
    "someone of another company, with their company's name, and an app's message with buttons",
    () =>
      withSlackTeam((team) =>
        Effect.gen(function* () {
          const linked = yield* linkGeneral(team);
          team.slack.addUser({
            id: partner,
            teamId: team.slack.teams.partner.id,
            realName: "Pat Partner",
          });
          team.slack.addBot({ id: "B0000NOR01", appId: "A0000NOR01", name: "Northwind Alerts" });
          yield* deliverAndTake(
            team,
            message(team, { user: partner, text: "Hello from the partner", ts: live(1) }),
            message(team, {
              subtype: "bot_message",
              bot_id: "B0000NOR01",
              text: "Deploy finished: api 4.12.0 is live.",
              ts: live(2),
              blocks: [
                { type: "section", text: { type: "mrkdwn", text: "Deploy finished" } },
                {
                  type: "actions",
                  elements: [{ type: "button", text: { type: "plain_text", text: "Roll back" } }],
                },
              ],
            }),
          );
          const [fromPartner, fromApp] = yield* mainList(team, linked);
          assert.strictEqual(fromPartner?.slackAuthor?.name, "Pat Partner");
          assert.strictEqual(fromPartner?.slackAuthor?.company, "Example Partner");
          assert.strictEqual(fromPartner?.slackAuthor?.kind, "person");
          assert.strictEqual(fromApp?.slackAuthor?.kind, "app");
          assert.strictEqual(fromApp?.slackAuthor?.name, "Northwind Alerts");
          assert.isTrue(fromApp?.slackAuthor?.hasPicture);
          assert.strictEqual(
            fromApp?.openInSlackUrl,
            `https://example-team.slack.com/archives/${general}/p${live(2).replace(".", "")}`,
          );
          assert.isNull(fromPartner?.openInSlackUrl ?? null);
        }),
      ),
    timeout,
  );

  it.live(
    "reactions: someone only in Slack's, a member's, and a custom emoji's",
    () =>
      withSlackTeam((team) =>
        Effect.gen(function* () {
          const linked = yield* linkGeneral(team);
          const teamId = team.slack.teams.test.id;
          yield* deliverAndTake(
            team,
            message(team, { user: team.slack.people.ada.id, text: "Ship it", ts: live(1) }),
          );
          team.recordedRooms.told.splice(0);
          const react = (
            user: string,
            reaction: string,
            type: "reaction_added" | "reaction_removed" = "reaction_added",
          ) =>
            slackEvents.reaction(teamId, { type, user, reaction, channel: general, ts: live(1) });
          yield* deliverAndTake(
            team,
            react(dana, "eyes"),
            react(team.slack.people.linus.id, "eyes"),
            react(dana, "eyes"),
            react(dana, "party-parrot"),
            react(dana, "thumbsup::skin-tone-3"),
            react(dana, "thumbsup::skin-tone-3", "reaction_removed"),
          );
          const saved = only(yield* mainList(team, linked, team.linus));
          assert.deepStrictEqual(
            saved.reactions.map((reaction) => ({
              emoji: reaction.emoji,
              count: reaction.count,
              reacted: reaction.reacted,
              names: reaction.people.map((person) => person.name),
            })),
            [
              { emoji: "👀", count: 2, reacted: true, names: ["Dana Okafor"] },
              // A custom emoji is kept by its name, whether or not Zeke has it.
              { emoji: ":party-parrot:", count: 1, reacted: false, names: ["Dana Okafor"] },
            ],
          );
          assert.match(saved.reactions[0]?.people[0]?.userId ?? "", /^slack:/);
          const changes = team.recordedRooms.told.filter(
            (entry) => entry.command.kind === "MessagesChanged",
          );
          // Dana's eyes, Linus's eyes, the custom emoji, the tone added and taken back.
          assert.strictEqual(changes.length, 5);
          // Linus is a member: Ada, the author, is told of his reaction alone.
          const reacted = changes.flatMap((entry) =>
            entry.command.kind === "MessagesChanged" && entry.command.reacted !== null
              ? [entry.command.reacted?.reactorUserId]
              : [],
          );
          assert.deepStrictEqual(reacted, [team.linus.user.id]);
        }),
      ),
    timeout,
  );

  it.live(
    "Slack's rate limit makes the event wait, for every consumer, and it goes once the pause ends",
    () =>
      withSlackTeam((team) =>
        Effect.gen(function* () {
          const linked = yield* linkGeneral(team);
          team.slack.addUser({
            id: "U0000NEW01",
            teamId: team.slack.teams.test.id,
            realName: "Newcomer Example",
          });
          team.slack.rateLimitNext("users.info", 42);
          const first = yield* deliverAndTake(
            team,
            message(team, { user: "U0000NEW01", text: "Hi all", ts: live(1) }),
          );
          assert.strictEqual(first[0]?.retryInSeconds, 42);
          assert.deepStrictEqual(yield* mainList(team, linked), []);
          // A second event that needs the same method waits for the same pause.
          const second = yield* deliverAndTake(
            team,
            message(team, { user: "U0000NEW02", text: "Hi too", ts: live(2) }),
          );
          assert.isAtLeast(second[0]?.retryInSeconds ?? 0, 40);
          const due = yield* onDatabase(
            team.database,
            makeSlackEventsDueForTests(team.workspaceId),
          );
          yield* team.slackService.takeEvents(due);
          assert.deepStrictEqual(
            (yield* mainList(team, linked)).map((entry) => entry.text),
            ["Hi all"],
          );
        }),
      ),
    timeout,
  );

  it.live(
    "a token revoked while reading marks that account and reads with the next one",
    () =>
      withSlackTeam((team) =>
        Effect.gen(function* () {
          const linked = yield* linkGeneral(team);
          team.slack.addUser({
            id: "U0000NEW01",
            teamId: team.slack.teams.test.id,
            realName: "Newcomer Example",
          });
          team.slack.revokePerson(team.slack.people.ada.id);
          yield* deliverAndTake(
            team,
            message(team, { user: "U0000NEW01", text: "Hi all", ts: live(1) }),
          );
          assert.strictEqual(
            only(yield* mainList(team, linked)).slackAuthor?.name,
            "Newcomer Example",
          );
          assert.isTrue(
            team.recordedRooms.told.some((entry) => entry.command.kind === "SlackChanged"),
          );
        }),
      ),
    timeout,
  );

  it.live(
    "logs no text, name or id",
    () =>
      withSlackTeam((team) =>
        Effect.gen(function* () {
          yield* linkGeneral(team);
          team.slack.addUser({
            id: "U0000NEW01",
            teamId: team.slack.teams.test.id,
            realName: "Newcomer Example",
          });
          team.slack.rateLimitNext("users.info", 5);
          yield* deliverAndTake(
            team,
            message(team, { user: "U0000NEW01", text: "A secret plan", ts: live(1) }),
            message(team, { user: dana, text: "Another secret", ts: live(2) }),
          );
          const logs = team.logLines.join("\n");
          for (const secret of [
            "A secret plan",
            "Another secret",
            "Newcomer Example",
            "Dana Okafor",
            "U0000NEW01",
            dana,
            general,
            team.workspaceId,
            live(1),
          ]) {
            assert.notInclude(logs, secret);
          }
        }),
      ),
    timeout,
  );
  it.live(
    "a reaction on a live reply Zeke never saw reads the reply from its thread, and its parent too when missing",
    () =>
      withSlackTeam((team) =>
        Effect.gen(function* () {
          const linked = yield* linkGeneral(team);
          const teamId = team.slack.teams.test.id;
          const react = (ts: string) =>
            slackEvents.reaction(teamId, {
              type: "reaction_added",
              user: dana,
              reaction: "eyes",
              channel: general,
              ts,
            });
          // The parent is in Zeke; its reply's event never came.
          yield* deliverAndTake(team, message(team, { user: dana, text: "Parent", ts: live(1) }));
          team.slack.addMessage(general, {
            type: "message",
            user: dana,
            text: "Parent",
            ts: live(1),
          });
          team.slack.addMessage(general, {
            type: "message",
            user: team.slack.people.ada.id,
            text: "A reply never delivered",
            ts: live(2),
            thread_ts: live(1),
            reactions: [{ name: "eyes", users: [dana], count: 1 }],
          });
          // Neither the parent nor its reply came.
          team.slack.addMessage(general, {
            type: "message",
            user: dana,
            text: "Lost parent",
            ts: live(3),
          });
          team.slack.addMessage(general, {
            type: "message",
            user: dana,
            text: "Lost reply",
            ts: live(4),
            thread_ts: live(3),
            reactions: [{ name: "eyes", users: [dana], count: 1 }],
          });
          // A reply to a message from before the link: its thread waits for the history copy.
          team.slack.addMessage(general, {
            type: "message",
            user: dana,
            text: "Reply to history",
            ts: live(5),
            thread_ts: boundary,
          });
          const results = yield* deliverAndTake(
            team,
            react(live(2)),
            react(live(4)),
            react(live(5)),
          );
          // The third's thread is older than any history copy reaches: dropped.
          assert.deepStrictEqual(
            results.map((result) => result.retryInSeconds),
            [null, null, null],
          );
          const parents = yield* mainList(team, linked);
          assert.deepStrictEqual(
            parents.map((entry) => entry.text),
            ["Parent", "Lost parent"],
          );
          for (const [parent, text] of [
            [parents[0], "A reply never delivered"],
            [parents[1], "Lost reply"],
          ] as const) {
            const [reply] = yield* repliesOf(team, linked, parent?.id ?? "");
            assert.strictEqual(reply?.text, text);
            assert.deepStrictEqual(
              reply?.reactions.map((reaction) => reaction.emoji),
              ["👀"],
            );
          }
          // A reaction on a history message no copy will write changes nothing and reads nothing.
          const before = team.slack.calls.length;
          const historic = yield* deliverAndTake(team, react(boundary));
          assert.deepStrictEqual(
            historic.map((result) => result.retryInSeconds),
            [null],
          );
          assert.strictEqual(team.slack.calls.length, before);
        }),
      ),
    timeout,
  );

  it.live(
    "a match rewrites the person's messages as the member, reactions too, and undoing it shows them only in Slack again",
    () =>
      withSlackTeam((team) =>
        Effect.gen(function* () {
          const linked = yield* linkGeneral(team);
          const teamId = team.slack.teams.test.id;
          yield* deliverAndTake(
            team,
            message(team, { user: dana, text: "first", ts: live(1) }),
            message(team, { user: dana, text: "second", ts: live(2) }),
            slackEvents.reaction(teamId, {
              type: "reaction_added",
              user: dana,
              reaction: "eyes",
              channel: general,
              ts: live(1),
            }),
          );
          const danaId = yield* slackPersonId(team, "Dana Okafor");
          team.queuedAuthors.splice(0);
          team.recordedRooms.told.splice(0);
          yield* expectJson(
            yield* matchPerson(team, danaId, team.grace.user.id),
            200,
            SlackPersonMatched,
          );
          assert.deepStrictEqual(team.queuedAuthors, [team.workspaceId]);
          yield* team.takeAuthors();
          const matched = yield* mainList(team, linked, team.grace);
          assert.deepStrictEqual(
            matched.map((entry) => [entry.text, entry.author?.userId, entry.slackAuthor ?? null]),
            [
              ["first", team.grace.user.id, null],
              ["second", team.grace.user.id, null],
            ],
          );
          assert.deepStrictEqual(
            matched[0]?.reactions.map((reaction) => [reaction.emoji, reaction.reacted]),
            [["👀", true]],
          );
          const told = team.recordedRooms.told.flatMap((entry) =>
            entry.command.kind === "MessagesChanged" ? [entry.command] : [],
          );
          assert.strictEqual(told.length, 1);
          assert.isTrue(told[0]?.countsChanged);

          yield* expectJson(yield* matchPerson(team, danaId, null), 200, SlackPersonMatched);
          yield* team.takeAuthors();
          const unmatched = yield* mainList(team, linked, team.grace);
          assert.deepStrictEqual(
            unmatched.map((entry) => [entry.author, entry.slackAuthor?.name]),
            [
              [null, "Dana Okafor"],
              [null, "Dana Okafor"],
            ],
          );
          // A reaction from Slack follows its Slack person: Dana's again, not Grace's.
          assert.deepStrictEqual(
            unmatched[0]?.reactions.map((reaction) => [
              reaction.emoji,
              reaction.reacted,
              reaction.people.map((person) => person.name),
            ]),
            [["👀", false, ["Dana Okafor"]]],
          );
        }),
      ),
    timeout,
  );

  it.live(
    "a match changed while a rewrite pass runs: the pass writes no author it read before the change",
    () =>
      withSlackTeam((team) =>
        Effect.gen(function* () {
          const linked = yield* linkGeneral(team);
          yield* deliverAndTake(
            team,
            message(team, { user: dana, text: "first", ts: live(1) }),
            message(team, { user: dana, text: "second", ts: live(2) }),
          );
          const danaId = yield* slackPersonId(team, "Dana Okafor");
          yield* expectJson(
            yield* matchPerson(team, danaId, team.grace.user.id),
            200,
            SlackPersonMatched,
          );
          // Dana is unmatched in a transaction still open while the pass
          // reads Grace as her member, and commits while it waits for the
          // person's lock.
          const release = yield* Deferred.make<void>();
          const holding = yield* onDatabase(
            team.database,
            holdSlackPersonMatchForTests({
              workspaceId: team.workspaceId,
              personId: danaId,
              matchedUserId: null,
              until: Deferred.await(release),
            }),
          ).pipe(Effect.forkChild);
          yield* Effect.sleep("200 millis");
          const pass = yield* team.slackService
            .rewriteAuthors(team.workspaceId)
            .pipe(Effect.forkChild);
          yield* Effect.sleep("300 millis");
          yield* Deferred.succeed(release, undefined);
          yield* Fiber.join(holding);
          yield* Fiber.join(pass);
          assert.deepStrictEqual(
            (yield* mainList(team, linked)).map((entry) => entry.author),
            [null, null],
          );
          assert.include(
            yield* onDatabase(team.database, slackAuthorsDueForTests(team.workspaceId)),
            danaId,
          );
          // The next pass reads the match afresh, finds nothing to change, and settles.
          yield* team.takeAuthors();
          assert.deepStrictEqual(
            yield* onDatabase(team.database, slackAuthorsDueForTests(team.workspaceId)),
            [],
          );
          assert.deepStrictEqual(
            (yield* mainList(team, linked)).map((entry) => entry.slackAuthor?.name),
            ["Dana Okafor", "Dana Okafor"],
          );
        }),
      ),
    timeout,
  );

  it.live(
    "a reaction tells the room the member matched inside its write, never the match read before it",
    () =>
      withSlackTeam((team) =>
        Effect.gen(function* () {
          yield* linkGeneral(team);
          yield* deliverAndTake(
            team,
            message(team, { user: team.slack.people.ada.id, text: "Ship it", ts: live(1) }),
            message(team, { user: dana, text: "hello", ts: live(2) }),
          );
          const danaId = yield* slackPersonId(team, "Dana Okafor");
          yield* expectJson(
            yield* matchPerson(team, danaId, team.grace.user.id),
            200,
            SlackPersonMatched,
          );
          const outcome = yield* onDatabase(
            team.database,
            Effect.gen(function* () {
              const linkedChannel = yield* findLinkedChannel({
                teamId: team.slack.teams.test.id,
                slackChannelId: general,
              });
              assert.isDefined(linkedChannel);
              if (linkedChannel === undefined) {
                return undefined;
              }
              // The reactor as read before the match: only in Slack.
              return yield* setSlackReaction(linkedChannel, {
                slackTs: live(1),
                emoji: emojiOfSlackName("eyes") ?? "",
                on: true,
                reactor: { slackPersonId: danaId, matchedUserId: null },
                eventTs: null,
                readFromSlack: false,
              });
            }),
          );
          assert.strictEqual(outcome?.kind, "changed");
          assert.strictEqual(
            outcome?.kind === "changed" ? outcome.reactorUserId : undefined,
            team.grace.user.id,
          );
        }),
      ),
    timeout,
  );

  it.live(
    "a message_changed that leaves Slack's text as it was is no edit, even when a person it names was unmatched since",
    () =>
      withSlackTeam((team) =>
        Effect.gen(function* () {
          const linked = yield* linkGeneral(team);
          const teamId = team.slack.teams.test.id;
          const text = "<@U0000ADA01> can you look?";
          yield* deliverAndTake(team, message(team, { user: dana, text, ts: live(1) }));
          const adaId = yield* slackPersonId(team, "Ada Lovelace");
          yield* expectJson(yield* matchPerson(team, adaId, null), 200, SlackPersonMatched);
          team.recordedRooms.told.splice(0);
          yield* deliverAndTake(
            team,
            // A reply added to its thread: Slack changes the message, not its text.
            slackEvents.messageChanged(
              teamId,
              general,
              { user: dana, text, ts: live(1) },
              live(5),
              { user: dana, text, ts: live(1) },
            ),
            // A live message Zeke never saw, changed but not edited: saved as it is.
            slackEvents.messageChanged(
              teamId,
              general,
              { user: dana, text: "Unseen", ts: live(2) },
              live(6),
              { user: dana, text: "Unseen", ts: live(2) },
            ),
          );
          const [kept, unseen] = yield* mainList(team, linked);
          assert.strictEqual(kept?.text, `<@${team.ada.user.id}> can you look?`);
          assert.isNull(kept?.editedAt ?? null);
          assert.strictEqual(unseen?.text, "Unseen");
          assert.isFalse(
            team.recordedRooms.told.some((entry) => entry.command.kind === "MessagesChanged"),
          );
          // A real edit of Slack's text is read with the match as it is now.
          yield* deliverAndTake(
            team,
            slackEvents.messageChanged(
              teamId,
              general,
              { user: dana, text: `${text} Please`, ts: live(1) },
              live(7),
              { user: dana, text, ts: live(1) },
            ),
          );
          const [edited] = yield* mainList(team, linked);
          // Matched to nobody now: Ada's Slack person, a chip that counts for nobody.
          assert.strictEqual(edited?.text, `<@${adaId}> can you look? Please`);
          assert.deepStrictEqual(edited?.mentions?.people, [
            { userId: adaId, name: "Ada Lovelace", slack: true },
          ]);
          assert.isFalse((yield* mainList(team, linked, team.ada))[0]?.mentionsReader);
          assert.isNotNull(edited?.editedAt ?? null);
        }),
      ),
    timeout,
  );

  it.live(
    "a message from Slack: its own Slack author edits and deletes it from Zeke, a moderator does not, and a connected member reacts",
    () =>
      withSlackTeam((team) =>
        Effect.gen(function* () {
          const linked = yield* linkGeneral(team);
          yield* deliverAndTake(
            team,
            message(team, { user: team.slack.people.ada.id, text: "From Slack", ts: live(1) }),
          );
          const saved = only(yield* mainList(team, linked));
          assert.strictEqual(saved.author?.userId, team.ada.user.id);
          assert.isTrue(saved.fromSlack);
          const outcomes = yield* onDatabase(
            team.database,
            Effect.gen(function* () {
              const asAda = yield* accessOf(team, linked, team.ada);
              const asGrace = yield* accessOf(team, linked, team.grace);
              const asLinus = yield* accessOf(team, linked, team.linus);
              // Linus wrote none of it: an edit of it is not his.
              const linusEdit = yield* editMessage(asLinus, {
                messageId: saved.id,
                text: "Edited by Linus",
              }).pipe(Effect.flip);
              // Grace, an admin with no Slack account here, is refused as a
              // moderator first: no account would let her delete another's.
              const graceDelete = yield* deleteMessage(asGrace, { messageId: saved.id }).pipe(
                Effect.flip,
              );
              const reaction = yield* setReaction(asLinus, {
                messageId: saved.id,
                emoji: emojiOfSlackName("eyes") ?? "",
                on: true,
              });
              const edit = yield* editMessage(asAda, {
                messageId: saved.id,
                text: "Edited in Zeke",
              });
              return { linusEdit, graceDelete, reaction, edit };
            }),
          );
          assert.instanceOf(outcomes.linusEdit, MessageNotEditable);
          assert.strictEqual(
            "reason" in outcomes.linusEdit ? outcomes.linusEdit.reason : null,
            "not-author",
          );
          assert.instanceOf(outcomes.graceDelete, MessageNotDeletable);
          assert.strictEqual(
            "reason" in outcomes.graceDelete ? outcomes.graceDelete.reason : null,
            "synced",
          );
          assert.isDefined(outcomes.reaction.slackJobId);
          assert.isDefined(outcomes.edit.slackJobId);
          const after = only(yield* mainList(team, linked));
          assert.strictEqual(after.text, "Edited in Zeke");
          assert.deepStrictEqual(
            after.reactions.map((reaction) => reaction.emoji),
            [emojiOfSlackName("eyes")],
          );
        }),
      ),
    timeout,
  );

  it.live(
    "a row a crashed batch left leased keeps its queue message until the lease ends, and a done row is acked",
    () =>
      withSlackTeam((team) =>
        Effect.gen(function* () {
          const linked = yield* linkGeneral(team);
          assert.strictEqual(
            yield* deliver(team, message(team, { user: dana, text: "hello", ts: live(1) })),
            200,
          );
          const ids = team.queued.splice(0);
          // A batch claims the row, then its Worker stops before it settles.
          const crashed = yield* onDatabase(team.database, claimSlackInboxRows(ids));
          assert.strictEqual(crashed.length, 1);
          const [leased] = yield* team.slackService.takeEvents(ids);
          assert.isAbove(leased?.retryInSeconds ?? 0, 4 * 60);
          assert.isAtMost(leased?.retryInSeconds ?? 0, 5 * 60);
          assert.deepStrictEqual(yield* mainList(team, linked), []);
          // Once the lease ends, the same message claims it.
          yield* onDatabase(team.database, endSlackInboxLeasesForTests(ids));
          const [taken] = yield* team.slackService.takeEvents(ids);
          assert.isNull(taken?.retryInSeconds ?? null);
          assert.strictEqual(only(yield* mainList(team, linked)).text, "hello");
          const [again] = yield* team.slackService.takeEvents(ids);
          assert.isNull(again?.retryInSeconds ?? null);
        }),
      ),
    timeout,
  );

  it.live(
    "connected to another Slack workspace: the old one's people are detached from their messages in bounded passes, never in the switch",
    () =>
      withSlackTeam(
        (team) =>
          Effect.gen(function* () {
            const linked = yield* linkGeneral(team);
            const teamId = team.slack.teams.test.id;
            yield* deliverAndTake(
              team,
              message(team, { user: dana, text: "only in Slack", ts: live(1) }),
              message(team, { user: team.slack.people.ada.id, text: "a member's", ts: live(2) }),
              message(team, { user: dana, text: "again", ts: live(3) }),
              slackEvents.reaction(teamId, {
                type: "reaction_added",
                user: dana,
                reaction: "eyes",
                channel: general,
                ts: live(2),
              }),
            );
            yield* expectJson(
              yield* team.fetchSlack(workspaceSlackDisconnectPath(team.workspaceId), {
                method: "POST",
                headers: jsonHeaders(team.ada.token),
              }),
              200,
              SlackConnection,
            );
            team.queuedAuthors.splice(0);
            team.recordedRooms.told.splice(0);
            yield* connectWorkspace(team, team.grace, team.slack.people.grace);
            // The switch wrote no message: they still show as they were.
            const before = yield* mainList(team, linked);
            assert.deepStrictEqual(
              before.map((entry) => [entry.slackAuthor?.name ?? null, entry.fromSlack]),
              [
                ["Dana Okafor", true],
                [null, true],
                ["Dana Okafor", true],
              ],
            );
            assert.strictEqual(before[1]?.reactions.length, 1);
            assert.isFalse(
              team.recordedRooms.told.some((entry) => entry.command.kind === "MessagesChanged"),
            );
            assert.isUndefined(
              yield* onDatabase(
                team.database,
                findLinkedChannel({ teamId, slackChannelId: general }),
              ),
            );
            assert.include(team.queuedAuthors, team.workspaceId);
            assert.isAtLeast(yield* team.takeAuthors(), 2);
            const after = yield* mainList(team, linked);
            assert.deepStrictEqual(
              after.map((entry) => [
                entry.text,
                entry.author?.userId ?? null,
                entry.slackAuthor ?? null,
                entry.fromSlack,
              ]),
              [
                ["only in Slack", null, null, false],
                ["a member's", team.ada.user.id, null, false],
                ["again", null, null, false],
              ],
            );
            assert.deepStrictEqual(after[1]?.reactions, []);
            assert.isTrue(
              team.recordedRooms.told.some((entry) => entry.command.kind === "MessagesChanged"),
            );
            // Nothing is left to do, and the old people are gone.
            assert.deepStrictEqual(
              yield* onDatabase(team.database, slackAuthorsDueForTests(team.workspaceId)),
              [],
            );
          }),
        undefined,
        { authorsPassRows: 2 },
      ),
    timeout,
  );

  it.live(
    "the rewrite goes in bounded passes, and the hourly sweep sends a pass whose queue message was lost",
    () =>
      withSlackTeam(
        (team) =>
          Effect.gen(function* () {
            const linked = yield* linkGeneral(team);
            yield* deliverAndTake(
              team,
              ...[1, 2, 3, 4, 5].map((n) =>
                message(team, { user: dana, text: `note ${n}`, ts: live(n) }),
              ),
            );
            const danaId = yield* slackPersonId(team, "Dana Okafor");
            yield* expectJson(
              yield* matchPerson(team, danaId, team.grace.user.id),
              200,
              SlackPersonMatched,
            );
            team.queuedAuthors.splice(0);
            yield* team.slackService.rewriteAuthors(team.workspaceId);
            const authorsAfterOnePass = (yield* mainList(team, linked)).map(
              (entry) => entry.author?.userId ?? null,
            );
            assert.strictEqual(
              authorsAfterOnePass.filter((userId) => userId === team.grace.user.id).length,
              2,
            );
            // The pass sent the next; it is lost, and the sweep finds the work.
            assert.deepStrictEqual(team.queuedAuthors.splice(0), [team.workspaceId]);
            yield* team.slackService.sweepInbox;
            assert.deepStrictEqual(team.queuedAuthors, [team.workspaceId]);
            assert.isAtLeast(yield* team.takeAuthors(), 2);
            const authors = (yield* mainList(team, linked)).map((entry) => entry.author?.userId);
            assert.deepStrictEqual(authors, Array(5).fill(team.grace.user.id));
            // Done: the sweep has nothing more to send.
            yield* team.slackService.sweepInbox;
            assert.deepStrictEqual(team.queuedAuthors, []);
          }),
        undefined,
        { authorsPassRows: 2 },
      ),
    timeout,
  );

  it.live(
    "the limit of different emoji keeps one from Slack past it out, and counts toward a member's new emoji",
    () =>
      withSlackTeam((team) =>
        Effect.gen(function* () {
          const linked = yield* linkGeneral(team);
          const teamId = team.slack.teams.test.id;
          yield* deliverAndTake(
            team,
            message(team, { user: team.slack.people.ada.id, text: "Vote", ts: live(1) }),
          );
          const names = [
            "eyes",
            "tada",
            "rocket",
            "fire",
            "heart",
            "star",
            "coffee",
            "pizza",
            "apple",
            "banana",
            "cat",
            "dog",
            "fish",
            "frog",
            "horse",
            "koala",
            "lemon",
            "moon",
            "rainbow",
            "snowman",
            "cactus",
          ];
          assert.isTrue(names.length > maxReactionsPerMessage);
          for (const name of names) {
            assert.isNotNull(emojiOfSlackName(name));
          }
          yield* deliverAndTake(
            team,
            ...names.map((reaction) =>
              slackEvents.reaction(teamId, {
                type: "reaction_added",
                user: dana,
                reaction,
                channel: general,
                ts: live(1),
              }),
            ),
          );
          const saved = only(yield* mainList(team, linked));
          assert.strictEqual(saved.reactions.length, maxReactionsPerMessage);
          assert.isFalse(
            saved.reactions.some((reaction) => reaction.emoji === emojiOfSlackName("cactus")),
          );
          // A member's new emoji on it counts Slack's rows toward the
          // limit (`reactionFacts` in `messageReactions.ts`).
          const access = yield* onDatabase(team.database, accessOf(team, linked, team.linus));
          const refused = yield* onDatabase(
            team.database,
            setReaction(access, {
              messageId: saved.id,
              emoji: emojiOfSlackName("cactus") ?? "",
              on: true,
            }).pipe(Effect.flip),
          );
          assert.instanceOf(refused, ReactionLimitReached);
        }),
      ),
    timeout,
  );

  it.live(
    "the hourly sweep sends waiting events again and prunes old ones and ended pauses, only in its own workspaces",
    () =>
      withSlackTeam((team) =>
        Effect.gen(function* () {
          const other = yield* onDatabase(
            team.database,
            createWorkspace({ name: "Elsewhere", userId: team.eve.user.id }),
          );
          const stuck = yield* onDatabase(
            team.database,
            addOldSlackInboxRowForTests(team.workspaceId, "queued"),
          );
          yield* onDatabase(team.database, addOldSlackInboxRowForTests(team.workspaceId, "done"));
          const otherStuck = yield* onDatabase(
            team.database,
            addOldSlackInboxRowForTests(other.id, "queued"),
          );
          yield* onDatabase(team.database, addOldSlackInboxRowForTests(other.id, "done"));
          yield* team.slackService.sweepInbox;
          assert.deepStrictEqual(team.queued, [stuck]);
          const rows = yield* onDatabase(team.database, slackInboxRowsForTests(team.workspaceId));
          assert.deepStrictEqual(
            rows.map((row) => row.id),
            [stuck],
          );
          assert.isFalse(
            yield* onDatabase(team.database, hasSlackPausesForTests(team.workspaceId)),
          );
          const otherRows = yield* onDatabase(team.database, slackInboxRowsForTests(other.id));
          assert.strictEqual(otherRows.length, 2);
          assert.isTrue(otherRows.some((row) => row.id === otherStuck));
          assert.isTrue(yield* onDatabase(team.database, hasSlackPausesForTests(other.id)));
        }),
      ),
    timeout,
  );

  it.live(
    "attribution needs a member active now: a guest whose end date passed with no write writes, and reacts, as someone only in Slack",
    () =>
      withSlackTeam((team) =>
        Effect.gen(function* () {
          const linked = yield* linkGeneral(team);
          const teamId = team.slack.teams.test.id;
          const danaId = yield* slackPersonId(team, "Dana Okafor");
          yield* expectJson(
            yield* matchPerson(team, danaId, team.mary.user.id),
            200,
            SlackPersonMatched,
          );
          yield* deliverAndTake(
            team,
            message(team, { user: dana, text: "while a guest", ts: live(1) }),
          );
          assert.strictEqual(only(yield* mainList(team, linked)).author?.userId, team.mary.user.id);

          // Time passes: nothing is written, the match stays, but Mary is not active.
          yield* onDatabase(
            team.database,
            endGuestAccessForTests({ workspaceId: team.workspaceId, userId: team.mary.user.id }),
          );
          yield* deliverAndTake(
            team,
            message(team, { user: dana, text: "after the end date", ts: live(2) }),
            slackEvents.reaction(teamId, {
              type: "reaction_added",
              user: dana,
              reaction: "eyes",
              channel: general,
              ts: live(2),
            }),
          );
          const [before, after] = yield* mainList(team, linked);
          // The earlier message keeps its author: no match changed.
          assert.strictEqual(before?.author?.userId, team.mary.user.id);
          assert.strictEqual(after?.text, "after the end date");
          assert.isNull(after?.author ?? null);
          assert.strictEqual(after?.slackAuthor?.name, "Dana Okafor");
          assert.deepStrictEqual(
            after?.reactions.map((reaction) => [reaction.emoji, reaction.count, reaction.reacted]),
            [["👀", 1, false]],
          );
          const notices = team.recordedRooms.told
            .map((entry) => entry.command)
            .flatMap((command) => (command.kind === "ChannelMessage" ? [command.sent] : []));
          assert.strictEqual(notices.at(-1)?.authorUserId ?? null, null);
        }),
      ),
    timeout,
  );

  it.live(
    "removing a matched member ends the match and flags the person, and the rewrite shows their messages only in Slack",
    () =>
      withSlackTeam((team) =>
        Effect.gen(function* () {
          const linked = yield* linkGeneral(team);
          const danaId = yield* slackPersonId(team, "Dana Okafor");
          yield* expectJson(
            yield* matchPerson(team, danaId, team.grace.user.id),
            200,
            SlackPersonMatched,
          );
          yield* team.takeAuthors();
          yield* deliverAndTake(team, message(team, { user: dana, text: "hello", ts: live(1) }));
          assert.strictEqual(
            only(yield* mainList(team, linked)).author?.userId,
            team.grace.user.id,
          );

          const removed = yield* team.fetchSlack(
            workspaceMemberPath(team.workspaceId, team.grace.user.id),
            {
              method: "DELETE",
              headers: { ...bearer(team.ada.token), "content-type": "application/json" },
            },
          );
          assert.strictEqual(removed.status, 200);
          assert.deepStrictEqual(
            yield* onDatabase(team.database, slackAuthorsDueForTests(team.workspaceId)),
            [danaId],
          );
          // The hourly sweep sends the rewrite (the removal itself does not).
          team.queuedAuthors.splice(0);
          yield* team.slackService.sweepInbox;
          assert.deepStrictEqual(team.queuedAuthors, [team.workspaceId]);
          yield* team.takeAuthors();
          const rewritten = only(yield* mainList(team, linked));
          assert.isNull(rewritten.author);
          assert.strictEqual(rewritten.slackAuthor?.name, "Dana Okafor");
          assert.deepStrictEqual(
            yield* onDatabase(team.database, slackAuthorsDueForTests(team.workspaceId)),
            [],
          );
        }),
      ),
    timeout,
  );

  it.live(
    "events of a link whose boundary is not read yet are held without counting, and once it is read go to history or live sync; one held a day fails",
    () =>
      withSlackTeam((team) =>
        Effect.gen(function* () {
          const linked = yield* linkGeneral(team, { boundaryReadFails: true });
          const teamId = team.slack.teams.test.id;
          const linkedNow = () =>
            onDatabase(team.database, findLinkedChannel({ teamId, slackChannelId: general }));
          assert.isNull((yield* linkedNow())?.boundaryTs);
          const held = yield* deliverAndTake(
            team,
            message(team, { user: dana, text: "posted while the link was read", ts: live(1) }),
            message(team, { user: dana, text: "history's", ts: "1690000000.000100" }),
            slackEvents.reaction(teamId, {
              type: "reaction_added",
              user: dana,
              reaction: "eyes",
              channel: general,
              ts: live(1),
            }),
          );
          assert.deepStrictEqual(
            held.map((result) => result.retryInSeconds),
            [60, 60, 60],
          );
          // Tried again while still unread: held again, still not counted.
          yield* team.slackService.takeEvents(
            yield* onDatabase(team.database, makeSlackEventsDueForTests(team.workspaceId)),
          );
          const waiting = yield* onDatabase(
            team.database,
            slackInboxRowsForTests(team.workspaceId),
          );
          assert.deepStrictEqual(
            waiting.map((row) => [row.state, row.attempts]),
            [
              ["queued", 0],
              ["queued", 0],
              ["queued", 0],
            ],
          );
          assert.deepStrictEqual(yield* mainList(team, linked), []);

          // An event held for a day is given up.
          const [tooOld] = yield* deliverAndTake(
            team,
            message(team, { user: dana, text: "held too long", ts: live(2) }),
          );
          yield* onDatabase(team.database, ageSlackInboxRowsForTests([tooOld?.rowId ?? ""], 25));
          yield* team.slackService.takeEvents(
            yield* onDatabase(team.database, makeSlackEventsDueForTests(team.workspaceId)),
          );
          const failed = (yield* onDatabase(
            team.database,
            slackInboxRowsForTests(team.workspaceId),
          )).find((row) => row.id === tooOld?.rowId);
          assert.deepStrictEqual([failed?.state, failed?.payload], ["failed", {}]);

          // Slack's pause ends, and the hourly sweep reads the boundary;
          // the held events go.
          yield* onDatabase(team.database, endSlackChannelsReadPauseForTests(team.workspaceId));
          yield* team.slackService.sweep;
          assert.strictEqual((yield* linkedNow())?.boundaryTs, boundary);
          yield* team.slackService.takeEvents(
            yield* onDatabase(team.database, makeSlackEventsDueForTests(team.workspaceId)),
          );
          const saved = only(yield* mainList(team, linked));
          assert.strictEqual(saved.text, "posted while the link was read");
          assert.deepStrictEqual(
            saved.reactions.map((reaction) => [reaction.emoji, reaction.count]),
            [["👀", 1]],
          );
          const rows = yield* onDatabase(team.database, slackInboxRowsForTests(team.workspaceId));
          assert.deepStrictEqual(rows.map((row) => row.state).toSorted(), [
            "done",
            "done",
            "done",
            "failed",
          ]);
        }),
      ),
    timeout,
  );

  it.live(
    "a channel made private in Slack is a channel event: never stored for the live queue, never a message",
    () =>
      withSlackTeam((team) =>
        Effect.gen(function* () {
          const linked = yield* linkGeneral(team);
          const teamId = team.slack.teams.test.id;
          team.slack.changeChannel(general, { isPrivate: true });
          assert.strictEqual(
            yield* deliver(
              team,
              message(team, {
                subtype: "channel_convert_to_private",
                user: team.slack.people.linus.id,
                text: "made this channel *private*.",
                ts: live(1),
              }),
            ),
            200,
          );
          assert.deepStrictEqual(team.queued, []);
          assert.deepStrictEqual(
            yield* onDatabase(team.database, slackInboxRowsForTests(team.workspaceId)),
            [],
          );
          assert.deepStrictEqual(yield* mainList(team, linked), []);
          assert.isUndefined(
            yield* onDatabase(
              team.database,
              findLinkedChannel({ teamId, slackChannelId: general }),
            ),
          );
          const told = team.recordedRooms.told.map((entry) => entry.command);
          assert.isFalse(told.some((command) => command.kind === "ChannelMessage"));
          assert.isTrue(
            told.some((command) => command.kind === "SlackChanged" && command.linksChanged),
          );
        }),
      ),
    timeout,
  );
});

/** A PNG's signature and `IHDR` chunk saying `width` by `height`: enough for a kind and a size. */
const tinyPng = (width: number, height: number) => {
  const bytes = new Uint8Array(33);
  bytes.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52]);
  const view = new DataView(bytes.buffer);
  view.setUint32(16, width);
  view.setUint32(20, height);
  bytes.set([8, 6, 0, 0, 0], 24);
  return bytes;
};

const pictureResponse =
  (bytes: Uint8Array<ArrayBuffer>, headers: Record<string, string> = {}) =>
  () =>
    new Response(bytes, { status: 200, headers: { "content-type": "image/png", ...headers } });

describe("Slack pictures", () => {
  it.live(
    "the server answers a Slack author's picture to members only, from Slack's picture hosts only, bounded and by its bytes",
    () =>
      withSlackTeam((team) =>
        Effect.gen(function* () {
          yield* linkGeneral(team);
          const teamId = team.slack.teams.test.id;
          const good = "https://avatars.slack-edge.com/2026-01-01/pic_72.png";
          const hops = "https://secure.gravatar.com/avatar/0000.jpg?s=72";
          const elsewhere = "https://pictures.example.com/pic.png";
          const people = [
            { id: "U0000PIC01", name: "Pic Good", image: good },
            { id: "U0000PIC02", name: "Pic Elsewhere", image: elsewhere },
            { id: "U0000PIC03", name: "Pic Hops", image: hops },
            { id: "U0000PIC04", name: "Pic Away", image: "https://a.slack-edge.com/away.png" },
            { id: "U0000PIC05", name: "Pic Large", image: "https://a.slack-edge.com/large.png" },
            { id: "U0000PIC06", name: "Pic Long", image: "https://a.slack-edge.com/long.png" },
            { id: "U0000PIC07", name: "Pic Svg", image: "https://a.slack-edge.com/pic.svg" },
          ];
          for (const person of people) {
            team.slack.addUser({
              id: person.id,
              teamId,
              realName: person.name,
              image: person.image,
            });
          }
          team.slack.addPicture(good, pictureResponse(tinyPng(72, 72)));
          // Gravatar sends a picture it lacks on to Slack's own host: followed.
          team.slack.addPicture(
            hops,
            () => new Response("", { status: 302, headers: { location: good } }),
          );
          team.slack.addPicture(
            "https://a.slack-edge.com/away.png",
            () => new Response("", { status: 302, headers: { location: elsewhere } }),
          );
          team.slack.addPicture(
            "https://a.slack-edge.com/large.png",
            pictureResponse(tinyPng(72, 72), { "content-length": String(300 * 1024) }),
          );
          const long = new Uint8Array(300 * 1024);
          long.set(tinyPng(72, 72));
          team.slack.addPicture("https://a.slack-edge.com/long.png", pictureResponse(long));
          team.slack.addPicture(
            "https://a.slack-edge.com/pic.svg",
            pictureResponse(new TextEncoder().encode("<svg xmlns='http://www.w3.org/2000/svg'/>")),
          );
          yield* deliverAndTake(
            team,
            ...people.map((person, index) =>
              message(team, { user: person.id, text: "Hello", ts: live(index + 1) }),
            ),
          );
          const page = yield* expectJson(
            yield* team.fetchSlack(workspaceSlackPeoplePath(team.workspaceId), {
              headers: bearer(team.ada.token),
            }),
            200,
            SlackPeoplePage,
          );
          const idOf = (name: string) => page.people.find((entry) => entry.name === name)?.id ?? "";
          const pictureOf = (name: string, session: TestSession = team.linus) =>
            team.fetchSlack(workspaceSlackPersonPicturePath(team.workspaceId, idOf(name)), {
              headers: bearer(session.token),
            });

          for (const session of [team.linus, team.grace]) {
            const answer = yield* pictureOf("Pic Good", session);
            assert.strictEqual(answer.status, 200);
            assert.strictEqual(answer.headers.get("content-type"), "image/png");
            assert.strictEqual(answer.headers.get("x-content-type-options"), "nosniff");
            assert.match(answer.headers.get("cache-control") ?? "", /^private/);
            assert.deepStrictEqual(
              new Uint8Array(yield* Effect.promise(() => answer.arrayBuffer())),
              tinyPng(72, 72),
            );
          }
          assert.strictEqual((yield* pictureOf("Pic Hops")).status, 200);
          yield* expectJson(yield* pictureOf("Pic Good", team.eve), 404, WorkspaceNotFound);
          const unsigned = yield* team.fetchSlack(
            workspaceSlackPersonPicturePath(team.workspaceId, idOf("Pic Good")),
          );
          assert.strictEqual(unsigned.status, 401);
          for (const name of ["Pic Elsewhere", "Pic Away", "Pic Large", "Pic Long", "Pic Svg"]) {
            yield* expectJson(yield* pictureOf(name), 404, SlackPersonNotFound);
          }
          // Someone with no picture, an unknown id and an id that is not one.
          yield* expectJson(yield* pictureOf("Dana Okafor"), 404, SlackPersonNotFound);
          for (const personId of [crypto.randomUUID(), "not-an-id"]) {
            const answer = yield* team.fetchSlack(
              workspaceSlackPersonPicturePath(team.workspaceId, personId),
              { headers: bearer(team.linus.token) },
            );
            yield* expectJson(answer, 404, SlackPersonNotFound);
          }
          // Nothing outside Slack's picture hosts was ever asked.
          assert.isFalse(team.slack.picturesAsked.includes(elsewhere));
          assert.isFalse(
            team.slack.picturesAsked.some((address) => address.includes("example.invalid")),
          );
          assert.notInclude(team.logLines.join("\n"), "slack-edge");
        }),
      ),
    timeout,
  );

  it.live(
    "a private channel's message for a link to a public Zeke channel turns the link off and copies nothing",
    () =>
      withSlackTeam((team) =>
        Effect.gen(function* () {
          const linked = yield* linkGeneral(team);
          const teamId = team.slack.teams.test.id;
          team.slack.changeChannel(general, { isPrivate: true });
          yield* deliverAndTake(
            team,
            message(team, {
              channel_type: "group",
              user: dana,
              text: "Only for the people in here",
              ts: live(1),
            }),
          );
          assert.deepStrictEqual(yield* mainList(team, linked), []);
          assert.isUndefined(
            yield* onDatabase(
              team.database,
              findLinkedChannel({ teamId, slackChannelId: general }),
            ),
          );
          const told = team.recordedRooms.told.map((entry) => entry.command);
          assert.isFalse(told.some((command) => command.kind === "ChannelMessage"));
          assert.isTrue(
            told.some((command) => command.kind === "SlackChanged" && command.linksChanged),
          );
        }),
      ),
    timeout,
  );

  it.live(
    "a reply is judged by its parent's time, never its own: in an older thread Zeke has and no copy reads, early and late replies are saved",
    () =>
      withSlackTeam((team) =>
        Effect.gen(function* () {
          const linked = yield* linkGeneral(team);
          // The parent is from before the boundary (the channel's newest
          // message when linked), older than any history copy reaches, and
          // in Zeke already (an earlier link copied it; written here as it
          // would be).
          const parentTs = "1699999000.000100";
          yield* onDatabase(
            team.database,
            Effect.gen(function* () {
              const linkedChannel = yield* findLinkedChannel({
                teamId: team.slack.teams.test.id,
                slackChannelId: general,
              });
              const author =
                linkedChannel === undefined
                  ? undefined
                  : yield* findSlackAuthor(linkedChannel, { slackUserId: dana });
              assert.isDefined(linkedChannel);
              assert.isDefined(author);
              if (linkedChannel === undefined || author === undefined) {
                return;
              }
              const sent = yield* sendSlackMessage(linkedChannel, {
                slackTs: parentTs,
                versionTs: parentTs,
                clientMessageId: yield* slackClientMessageId(general, parentTs),
                text: "An older question",
                author,
                threadTs: null,
                alsoInChannel: false,
                openInSlackUrl: null,
                onlineUserIds: [],
                files: [],
                linkPreviews: null,
              });
              assert.strictEqual(sent.kind, "sent");
            }),
          );
          // A reply written after the boundary: live sync's, saved at once.
          const replied = yield* deliverAndTake(
            team,
            message(team, { user: dana, text: "A late reply", ts: live(1), thread_ts: parentTs }),
          );
          assert.strictEqual(replied[0]?.retryInSeconds, null);
          const parent = only(yield* mainList(team, linked));
          assert.strictEqual(parent.text, "An older question");
          assert.deepStrictEqual(
            (yield* repliesOf(team, linked, parent.id)).map((reply) => reply.text),
            ["A late reply"],
          );
          // A reply at or before the boundary, in a thread no running copy
          // reads: saved (live sync's order), never skipped for its own time.
          yield* deliverAndTake(
            team,
            message(team, {
              user: dana,
              text: "An early reply",
              ts: "1699999500.000100",
              thread_ts: parentTs,
            }),
          );
          assert.deepStrictEqual(
            (yield* repliesOf(team, linked, parent.id)).map((reply) => reply.text),
            ["A late reply", "An early reply"],
          );
          assert.deepStrictEqual(
            yield* onDatabase(team.database, slackHistoryHoldsForTests(team.workspaceId)),
            [],
          );
        }),
      ),
    timeout,
  );
});

describe("the consumer's parts", () => {
  it("retries a queue message at most a day ahead, a second after the row is due", () => {
    assert.strictEqual(queueRetryDelay(0), 1);
    assert.strictEqual(queueRetryDelay(29.2), 31);
    assert.strictEqual(queueRetryDelay(100_000), queueRetryMaxSeconds);
    assert.strictEqual(queueRetryMaxSeconds, 86_400);
  });

  it("compares Slack timestamps as numbers", () => {
    assert.isTrue(isTsAfter("1700000001.000001", "1700000000.999999"));
    assert.isFalse(isTsAfter("1700000000.000010", "1700000000.00001"));
    assert.isTrue(isTsAfter("1700000000.00002", "1700000000.000010"));
    assert.isFalse(isTsAfter("1700000000.000100", "1700000000.000100"));
    assert.isTrue(isTsAfter("10000000000.0", "9999999999.9"));
  });

  it.effect("makes RFC 9562's version 5 ids", () =>
    Effect.gen(function* () {
      // RFC 9562 appendix A.4: the DNS namespace and "www.example.com".
      assert.strictEqual(
        yield* uuidV5("6ba7b810-9dad-11d1-80b4-00c04fd430c8", "www.example.com"),
        "2ed6657d-e927-568b-95e1-2665a8aea6a2",
      );
    }),
  );

  it("keeps an Open in Slack address only on Slack's own hosts, over https", () => {
    const permalink = `https://example-team.slack.com/archives/${general}/p1700000100000100`;
    assert.strictEqual(slackPermalinkOf(permalink), permalink);
    assert.strictEqual(
      slackPermalinkOf("https://slack.com/app_redirect"),
      "https://slack.com/app_redirect",
    );
    assert.isNull(slackPermalinkOf("http://example-team.slack.com/archives/C1/p1"));
    assert.isNull(slackPermalinkOf("https://slack.com.evil.example/archives"));
    assert.isNull(slackPermalinkOf("https://evilslack.com/archives"));
    assert.isNull(slackPermalinkOf("https://user@example-team.slack.com/archives"));
    assert.isNull(slackPermalinkOf("javascript:alert(1)"));
    assert.isNull(slackPermalinkOf("not a url"));
  });

  it("knows an app's buttons and menus", () => {
    assert.isTrue(hasInteractiveParts({ blocks: [{ type: "actions", elements: [] }] }));
    assert.isTrue(
      hasInteractiveParts({
        blocks: [{ type: "section", accessory: { type: "static_select" } }],
      }),
    );
    assert.isTrue(hasInteractiveParts({ attachments: [{ actions: [{ type: "button" }] }] }));
    assert.isFalse(hasInteractiveParts({ blocks: [{ type: "section" }] }));
  });
});

describe("live sync's safe side: privacy, order and failures", () => {
  it.live(
    "a reaction on an unseen message of a channel Zeke holds as private, or that Slack says is private now, copies nothing into a public channel and turns its link off",
    () =>
      withSlackTeam((team) =>
        Effect.gen(function* () {
          const teamId = team.slack.teams.test.id;
          const react = (ts: string) =>
            slackEvents.reaction(teamId, {
              type: "reaction_added",
              user: dana,
              reaction: "eyes",
              channel: general,
              ts,
            });
          const linked = yield* linkGeneral(team);
          team.slack.addMessage(general, {
            type: "message",
            user: dana,
            text: "Only for the people in here",
            ts: live(1),
            reactions: [{ name: "eyes", users: [dana], count: 1 }],
          });
          // Slack made the channel private and its event was missed: our rows
          // still say public, so Slack is asked before the message is copied.
          team.slack.changeChannel(general, { isPrivate: true });
          const before = team.slack.calls.length;
          yield* deliverAndTake(team, react(live(1)));
          assert.include(team.slack.calls.slice(before), "conversations.info");
          assert.deepStrictEqual(yield* mainList(team, linked), []);
          assert.isUndefined(
            yield* onDatabase(
              team.database,
              findLinkedChannel({ teamId, slackChannelId: general }),
            ),
          );
        }),
      ).pipe(
        Effect.andThen(
          withSlackTeam((team) =>
            Effect.gen(function* () {
              const teamId = team.slack.teams.test.id;
              const linked = yield* linkGeneral(team);
              // A channel read saw it private, the link is still on: nothing is
              // read from Slack, nothing copied, and the link turns off.
              yield* onDatabase(
                team.database,
                markSlackChannelPrivateForTests({
                  workspaceId: team.workspaceId,
                  slackChannelId: general,
                }),
              );
              const before = team.slack.calls.length;
              yield* deliverAndTake(
                team,
                slackEvents.reaction(teamId, {
                  type: "reaction_added",
                  user: dana,
                  reaction: "eyes",
                  channel: general,
                  ts: live(1),
                }),
              );
              assert.notInclude(team.slack.calls.slice(before), "conversations.history");
              assert.deepStrictEqual(yield* mainList(team, linked), []);
              assert.isUndefined(
                yield* onDatabase(
                  team.database,
                  findLinkedChannel({ teamId, slackChannelId: general }),
                ),
              );
            }),
          ),
        ),
      ),
    timeout,
  );

  it.live(
    "a channel archived, or made private, while the Slack reads run: the write sees it and writes nothing",
    () =>
      withSlackTeam((team) =>
        Effect.gen(function* () {
          const teamId = team.slack.teams.test.id;
          const linked = yield* linkGeneral(team);
          for (const id of ["U0000NEW01", "U0000NEW02"]) {
            team.slack.addUser({ id, teamId, realName: `Newcomer ${id.slice(-2)}` });
          }
          // Archived while Slack answers who the author is.
          const asked = () => team.slack.calls.filter((call) => call === "users.info").length;
          team.slack.afterCall("users.info", asked() + 1, () =>
            Effect.runPromise(
              onDatabase(
                team.database,
                applySlackChannelEvent({
                  teamId,
                  event: { kind: "archived", slackChannelId: general, archived: true },
                  eventTime: Math.floor(Date.now() / 1000),
                }),
              ),
            ),
          );
          const archived = yield* deliverAndTake(
            team,
            message(team, { user: "U0000NEW01", text: "Archived meanwhile", ts: live(1) }),
          );
          assert.deepStrictEqual(
            archived.map((result) => result.retryInSeconds),
            [null],
          );
          assert.deepStrictEqual(yield* mainList(team, linked), []);
        }),
      ).pipe(
        // Only a channel read unarchives: the next case takes a team of its own.
        Effect.andThen(
          withSlackTeam((team) =>
            Effect.gen(function* () {
              const teamId = team.slack.teams.test.id;
              const linked = yield* linkGeneral(team);
              team.slack.addUser({ id: "U0000NEW02", teamId, realName: "Newcomer 02" });
              const asked = () => team.slack.calls.filter((call) => call === "users.info").length;
              // Made private (as a read sees it) while Slack answers: the write
              // finds the link changed, tries again, and then turns it off.
              team.slack.afterCall("users.info", asked() + 1, () =>
                Effect.runPromise(
                  onDatabase(
                    team.database,
                    markSlackChannelPrivateForTests({
                      workspaceId: team.workspaceId,
                      slackChannelId: general,
                    }),
                  ),
                ),
              );
              const changed = yield* deliverAndTake(
                team,
                message(team, { user: "U0000NEW02", text: "Private meanwhile", ts: live(2) }),
              );
              assert.isNumber(changed[0]?.retryInSeconds);
              assert.deepStrictEqual(yield* mainList(team, linked), []);
              yield* team.slackService.takeEvents(
                yield* onDatabase(team.database, makeSlackEventsDueForTests(team.workspaceId)),
              );
              assert.deepStrictEqual(yield* mainList(team, linked), []);
              assert.isUndefined(
                yield* onDatabase(
                  team.database,
                  findLinkedChannel({ teamId, slackChannelId: general }),
                ),
              );
            }),
          ),
        ),
      ),
    timeout,
  );

  it.live(
    "a retried reaction_added after its reaction_removed, or a retried older edit, changes nothing; an order that cannot be known reads Slack",
    () =>
      withSlackTeam((team) =>
        Effect.gen(function* () {
          const teamId = team.slack.teams.test.id;
          const linked = yield* linkGeneral(team);
          const reaction = (type: "reaction_added" | "reaction_removed", eventTs: string) =>
            slackEvents.reaction(teamId, {
              type,
              user: dana,
              reaction: "eyes",
              channel: general,
              ts: live(1),
              eventTs,
            });
          yield* deliverAndTake(team, message(team, { user: dana, text: "v1", ts: live(1) }));
          const reactionsNow = Effect.map(mainList(team, linked), (entries) =>
            entries.flatMap((entry) => entry.reactions.map((shown) => shown.emoji)),
          );
          yield* deliverAndTake(
            team,
            reaction("reaction_added", "1800000100.000001"),
            reaction("reaction_removed", "1800000100.000002"),
          );
          assert.deepStrictEqual(yield* reactionsNow, []);
          // Slack's retry of the add, after the remove: older, so nothing.
          yield* deliverAndTake(team, reaction("reaction_added", "1800000100.000001"));
          assert.deepStrictEqual(yield* reactionsNow, []);
          // A remove that arrives before its add (the add failed once):
          // remembered, so the late add changes nothing either.
          yield* deliverAndTake(team, reaction("reaction_removed", "1800000100.000004"));
          yield* deliverAndTake(team, reaction("reaction_added", "1800000100.000003"));
          assert.deepStrictEqual(yield* reactionsNow, []);
          // The same event_ts the other way: Slack is read, and holds it.
          team.slack.addMessage(general, {
            type: "message",
            user: dana,
            text: "v1",
            ts: live(1),
            reactions: [{ name: "eyes", users: [dana], count: 1 }],
          });
          yield* deliverAndTake(team, reaction("reaction_added", "1800000100.000004"));
          assert.deepStrictEqual(yield* reactionsNow, ["👀"]);

          // Edits: the second, then Slack's retry of the first.
          const changed = (text: string, at: string) =>
            slackEvents.messageChanged(teamId, general, { user: dana, text, ts: live(1) }, at);
          yield* deliverAndTake(team, changed("v3", live(12)));
          yield* deliverAndTake(team, changed("v2", live(11)));
          assert.deepStrictEqual(
            (yield* mainList(team, linked)).map((entry) => entry.text),
            ["v3"],
          );
          // An edit with no version: Slack's text now decides.
          team.slack.addMessage(general, {
            type: "message",
            user: dana,
            text: "v4",
            ts: live(1),
            edited: { user: dana, ts: live(14) },
          });
          const unversioned = slackEvents.messageChanged(
            teamId,
            general,
            { user: dana, text: "v-unknown", ts: live(1) },
            live(13),
          );
          yield* deliverAndTake(team, {
            ...unversioned,
            event: {
              ...unversioned.event,
              message: { type: "message", user: dana, text: "v-unknown", ts: live(1) },
            },
          });
          assert.deepStrictEqual(
            (yield* mainList(team, linked)).map((entry) => entry.text),
            ["v4"],
          );
        }),
      ),
    timeout,
  );

  it.live(
    "a reaction made while unmatched and taken back after a match, and one made while matched and taken back after the match ended, leave nothing",
    () =>
      withSlackTeam((team) =>
        Effect.gen(function* () {
          const teamId = team.slack.teams.test.id;
          const linked = yield* linkGeneral(team);
          const reaction = (type: "reaction_added" | "reaction_removed", name: string) =>
            slackEvents.reaction(teamId, {
              type,
              user: dana,
              reaction: name,
              channel: general,
              ts: live(1),
            });
          const reactionsNow = Effect.map(mainList(team, linked), (entries) =>
            entries.flatMap((entry) =>
              entry.reactions.map((shown) => [shown.emoji, shown.count] as const),
            ),
          );
          yield* deliverAndTake(
            team,
            message(team, { user: dana, text: "React to me", ts: live(1) }),
            reaction("reaction_added", "eyes"),
          );
          const danaId = yield* slackPersonId(team, "Dana Okafor");
          // Matched before she takes it back.
          yield* expectJson(
            yield* matchPerson(team, danaId, team.grace.user.id),
            200,
            SlackPersonMatched,
          );
          yield* team.takeAuthors();
          yield* deliverAndTake(team, reaction("reaction_removed", "eyes"));
          assert.deepStrictEqual(yield* reactionsNow, []);
          // Added while matched, the match ends, then taken back; then added again: once.
          yield* deliverAndTake(team, reaction("reaction_added", "tada"));
          yield* expectJson(yield* matchPerson(team, danaId, null), 200, SlackPersonMatched);
          yield* team.takeAuthors();
          yield* deliverAndTake(team, reaction("reaction_added", "tada"));
          assert.deepStrictEqual(yield* reactionsNow, [["🎉", 1]]);
          yield* deliverAndTake(team, reaction("reaction_removed", "tada"));
          assert.deepStrictEqual(yield* reactionsNow, []);
        }),
      ),
    timeout,
  );

  it.live(
    "only an event of a linked channel is stored: another channel's messages and reactions, a private one's included, never reach the inbox",
    () =>
      withSlackTeam((team) =>
        Effect.gen(function* () {
          const teamId = team.slack.teams.test.id;
          yield* linkGeneral(team);
          const unlinked = "C0000SEC01";
          for (const body of [
            slackEvents.message(teamId, unlinked, {
              type: "message",
              channel_type: "group",
              user: dana,
              text: "A private channel nobody linked",
              ts: live(1),
            }),
            slackEvents.reaction(teamId, {
              type: "reaction_added",
              user: dana,
              reaction: "eyes",
              channel: unlinked,
              ts: live(1),
            }),
          ]) {
            assert.strictEqual(yield* deliver(team, body), 200);
          }
          assert.deepStrictEqual(team.queued, []);
          assert.deepStrictEqual(
            yield* onDatabase(team.database, slackInboxRowsForTests(team.workspaceId)),
            [],
          );
          // The linked channel's event is stored and queued.
          assert.strictEqual(
            yield* deliver(team, message(team, { user: dana, text: "Here", ts: live(2) })),
            200,
          );
          assert.strictEqual(team.queued.length, 1);
        }),
      ),
    timeout,
  );

  it.live(
    "a message of files alone is recorded as skipped: its replies settle at once, never read again, and a later edit with text saves it",
    () =>
      withSlackTeam((team) =>
        Effect.gen(function* () {
          const teamId = team.slack.teams.test.id;
          const linked = yield* linkGeneral(team);
          const results = yield* deliverAndTake(
            team,
            message(team, { subtype: "file_share", user: dana, text: "", ts: live(1) }),
          );
          assert.deepStrictEqual(
            results.map((result) => result.retryInSeconds),
            [null],
          );
          assert.deepStrictEqual(
            yield* onDatabase(team.database, skippedSlackMessagesForTests(team.workspaceId)),
            [live(1)],
          );
          const before = team.slack.calls.length;
          const reply = yield* deliverAndTake(
            team,
            message(team, { user: dana, text: "About that file", ts: live(2), thread_ts: live(1) }),
          );
          assert.deepStrictEqual(
            reply.map((result) => result.retryInSeconds),
            [null],
          );
          assert.deepStrictEqual(team.slack.calls.slice(before), []);
          assert.deepStrictEqual(yield* mainList(team, linked), []);
          // Text added in Slack: saved now, on the skipped row.
          yield* deliverAndTake(
            team,
            slackEvents.messageChanged(
              teamId,
              general,
              { user: dana, text: "Here is the file", ts: live(1) },
              live(3),
              { user: dana, text: "", ts: live(1) },
            ),
          );
          assert.deepStrictEqual(
            (yield* mainList(team, linked)).map((entry) => entry.text),
            ["Here is the file"],
          );
          assert.deepStrictEqual(
            yield* onDatabase(team.database, skippedSlackMessagesForTests(team.workspaceId)),
            [],
          );
        }),
      ),
    timeout,
  );

  it.live(
    "NUL characters and lone surrogates in Slack's event are stored and saved without them",
    () =>
      withSlackTeam((team) =>
        Effect.gen(function* () {
          const linked = yield* linkGeneral(team);
          yield* deliverAndTake(
            team,
            message(team, { user: dana, text: "a\u0000b \ud800c", ts: live(1) }),
          );
          assert.deepStrictEqual(
            (yield* mainList(team, linked)).map((entry) => entry.text),
            ["ab �c"],
          );
        }),
      ),
    timeout,
  );

  it.live(
    "a database failure that would fail again gives the row up at once, and says so; any other is tried again",
    () =>
      withSlackTeam((team) =>
        Effect.gen(function* () {
          yield* linkGeneral(team);
          const failure = yield* onDatabase(team.database, constraintFailureForTests);
          const inboundWith = (fail: DatabaseError) => {
            let calls = 0;
            return makeSlackInbound({
              // The claim, then the link's lookup fails, then the settle.
              run: <A, E>(effect: Effect.Effect<A, E, Database>) => {
                calls += 1;
                if (calls !== 2) {
                  return onDatabase(team.database, effect);
                }
                // The lookup's own error type is a database failure: this is one.
                // oxlint-disable-next-line typescript/no-unsafe-type-assertion
                return Effect.fail(fail) as Effect.Effect<never>;
              },
              slackApi: makeSlackApi(team.slack.fetch),
              withReaderToken: () => Effect.die(new Error("No Slack read expected.")),
              readAsBot: () => Effect.die(new Error("No Slack read expected.")),
              botOn: false,
              rooms: team.rooms,
              channelMadePrivate: () => Effect.void,
              enqueueFiles: () => Effect.void,
              enqueuePush: () => Effect.void,
              removeFiles: () => Effect.void,
              linkPreviews: LinkPreviews.none,
            });
          };
          const logs: Array<string> = [];
          const collect = Logger.layer([
            Logger.make((options) => void logs.push(String(options.message))),
          ]);
          for (const body of [
            message(team, { user: dana, text: "Given up", ts: live(1) }),
            message(team, { user: dana, text: "Tried again", ts: live(2) }),
          ]) {
            assert.strictEqual(yield* deliver(team, body), 200);
          }
          const [givenUp, triedAgain] = team.queued.splice(0);
          const [first] = yield* inboundWith(failure)
            .take([givenUp ?? ""])
            .pipe(Effect.provide(collect));
          assert.isNull(first?.retryInSeconds);
          const [second] = yield* inboundWith(
            new DatabaseError({ reason: "connection", cause: new Error("no connection") }),
          ).take([triedAgain ?? ""]);
          assert.isNumber(second?.retryInSeconds);
          const rows = yield* onDatabase(team.database, slackInboxRowsForTests(team.workspaceId));
          assert.deepStrictEqual(
            rows.map((row) => [row.state, row.attempts]),
            [
              ["failed", 1],
              ["queued", 1],
            ],
          );
          assert.isTrue(logs.some((line) => line.includes("given up")));
        }),
      ),
    timeout,
  );

  it.live(
    "a guest sees the picture of a Slack person only once they wrote or reacted in a channel the guest is in; members see every one",
    () =>
      withSlackTeam((team) =>
        Effect.gen(function* () {
          const teamId = team.slack.teams.test.id;
          const picture = "https://avatars.slack-edge.com/2026-01-01/pic_72.png";
          team.slack.addPicture(picture, pictureResponse(tinyPng(72, 72)));
          const people = [
            { id: "U0000WRI01", realName: "Writes Here" },
            { id: "U0000REA01", realName: "Reacts Here" },
            // Only in the People list, read from Slack when the workspace connects.
            { id: "U0000QUI01", realName: "Quiet Person" },
          ];
          for (const person of people) {
            team.slack.addUser({ ...person, teamId, image: picture });
          }
          const linked = yield* linkGeneral(team);
          yield* deliverAndTake(
            team,
            message(team, { user: "U0000WRI01", text: "Hello", ts: live(1) }),
            slackEvents.reaction(teamId, {
              type: "reaction_added",
              user: "U0000REA01",
              reaction: "eyes",
              channel: general,
              ts: live(1),
            }),
          );
          const page = yield* expectJson(
            yield* team.fetchSlack(workspaceSlackPeoplePath(team.workspaceId), {
              headers: bearer(team.ada.token),
            }),
            200,
            SlackPeoplePage,
          );
          const idOf = (name: string) => page.people.find((entry) => entry.name === name)?.id ?? "";
          const status = (name: string, session: TestSession) =>
            Effect.map(
              team.fetchSlack(workspaceSlackPersonPicturePath(team.workspaceId, idOf(name)), {
                headers: bearer(session.token),
              }),
              (answer) => answer.status,
            );
          const names = ["Writes Here", "Reacts Here", "Quiet Person"];
          for (const name of names) {
            assert.notStrictEqual(idOf(name), "");
            assert.strictEqual(yield* status(name, team.linus), 200);
            assert.strictEqual(yield* status(name, team.mary), 404);
          }
          yield* team.fetchSlack(
            channelMembersPath(team.workspaceId, linked.channelId),
            jsonRequest("POST", team.grace.token, { userId: team.mary.user.id }),
          );
          assert.deepStrictEqual(
            [yield* status("Writes Here", team.mary), yield* status("Reacts Here", team.mary)],
            [200, 200],
          );
          assert.strictEqual(yield* status("Quiet Person", team.mary), 404);
        }),
      ),
    timeout,
  );
});

/** The change number of the message with `text`, 0 when none. */
const changeOf = (entries: ReadonlyArray<ChannelMessage>, text: string) =>
  entries.find((entry) => entry.text === text)?.change ?? 0;

describe("a Slack person's name and their threads", () => {
  it.live(
    "a new name of someone only in Slack stamps their messages again in bounded passes, so apps read it; a matched person's messages are left alone",
    () =>
      withSlackTeam(
        (team) =>
          Effect.gen(function* () {
            const teamId = team.slack.teams.test.id;
            const linked = yield* linkGeneral(team);
            yield* deliverAndTake(
              team,
              message(team, { user: dana, text: "one", ts: live(1) }),
              message(team, { user: dana, text: "two", ts: live(2) }),
              message(team, { user: dana, text: "three", ts: live(3) }),
              message(team, { user: team.slack.people.linus.id, text: "linus", ts: live(4) }),
            );
            const before = yield* mainList(team, linked);
            team.queuedAuthors.splice(0);
            team.recordedRooms.told.splice(0);
            assert.strictEqual(
              yield* deliver(
                team,
                slackEvents.userChange(teamId, { id: dana, teamId, realName: "Dana Renamed" }),
              ),
              200,
            );
            assert.deepStrictEqual(team.queuedAuthors, [team.workspaceId]);
            assert.isAtLeast(yield* team.takeAuthors(), 2);
            const after = yield* mainList(team, linked);
            for (const text of ["one", "two", "three"]) {
              assert.isAbove(changeOf(after, text), changeOf(before, text));
              assert.strictEqual(
                after.find((entry) => entry.text === text)?.slackAuthor?.name,
                "Dana Renamed",
              );
            }
            assert.strictEqual(changeOf(after, "linus"), changeOf(before, "linus"));
            assert.isTrue(
              team.recordedRooms.told.some((entry) => entry.command.kind === "MessagesChanged"),
            );
            assert.deepStrictEqual(
              yield* onDatabase(team.database, slackAuthorsDueForTests(team.workspaceId)),
              [],
            );
            // The same name again changes nothing.
            team.recordedRooms.told.splice(0);
            yield* deliver(
              team,
              slackEvents.userChange(teamId, { id: dana, teamId, realName: "Dana Renamed" }),
            );
            yield* team.takeAuthors();
            assert.deepStrictEqual(
              (yield* mainList(team, linked)).map((entry) => entry.change),
              after.map((entry) => entry.change),
            );
          }),
        undefined,
        { authorsPassRows: 2 },
      ),
    timeout,
  );

  it.live(
    "someone only in Slack turning to another company, and back, stamps their messages again, so apps read whether their company shows",
    () =>
      withSlackTeam((team) =>
        Effect.gen(function* () {
          const teamId = team.slack.teams.test.id;
          const linked = yield* linkGeneral(team);
          yield* deliverAndTake(
            team,
            message(team, { user: dana, text: "one", ts: live(1) }),
            message(team, { user: dana, text: "two", ts: live(2) }),
          );
          const stampedBy = (user: Parameters<typeof slackEvents.userChange>[1]) =>
            Effect.gen(function* () {
              const before = yield* mainList(team, linked);
              team.queuedAuthors.splice(0);
              assert.strictEqual(yield* deliver(team, slackEvents.userChange(teamId, user)), 200);
              yield* team.takeAuthors();
              const after = yield* mainList(team, linked);
              return ["one", "two"].every((text) => changeOf(after, text) > changeOf(before, text));
            });
          // The same name, now of another company's Slack (Slack Connect).
          assert.isTrue(
            yield* stampedBy({
              id: dana,
              teamId: team.slack.teams.partner.id,
              realName: "Dana Okafor",
            }),
          );
          // And back.
          assert.isTrue(yield* stampedBy({ id: dana, teamId, realName: "Dana Okafor" }));
          // Nothing changed: nothing stamped.
          assert.isFalse(yield* stampedBy({ id: dana, teamId, realName: "Dana Okafor" }));
        }),
      ),
    timeout,
  );

  it.live(
    "someone only in Slack is among a thread's recent repliers, as slack: and their Slack person's id with their Slack name, and leaves it when their reply is deleted",
    () =>
      withSlackTeam((team) =>
        Effect.gen(function* () {
          const teamId = team.slack.teams.test.id;
          const linked = yield* linkGeneral(team);
          yield* deliverAndTake(
            team,
            message(team, { user: team.slack.people.linus.id, text: "Question", ts: live(1) }),
            message(team, { user: dana, text: "Answer", ts: live(2), thread_ts: live(1) }),
            message(team, {
              user: team.slack.people.linus.id,
              text: "Thanks",
              ts: live(3),
              thread_ts: live(1),
            }),
          );
          const danaId = yield* slackPersonId(team, "Dana Okafor");
          const [parent] = yield* mainList(team, linked);
          assert.deepStrictEqual(
            parent?.thread?.recentRepliers.map((replier) => [
              replier.userId,
              replier.name,
              replier.hasPicture,
            ]),
            [
              [team.linus.user.id, team.linus.user.name, undefined],
              // Whether the reply line may ask for their Slack picture.
              [`slack:${danaId}`, "Dana Okafor", true],
            ],
          );
          yield* deliverAndTake(
            team,
            slackEvents.messageDeleted(teamId, general, live(2), live(4)),
          );
          const [afterDelete] = yield* mainList(team, linked);
          assert.deepStrictEqual(
            afterDelete?.thread?.recentRepliers.map((replier) => replier.userId),
            [team.linus.user.id],
          );
        }),
      ),
    timeout,
  );
});

describe("every message read from Slack asks whether its channel is private first", () => {
  it.live(
    "a reply's parent, and an edit read again, of a channel made private unseen copy nothing into a public channel",
    () =>
      withSlackTeam((team) =>
        Effect.gen(function* () {
          const teamId = team.slack.teams.test.id;
          const linked = yield* linkGeneral(team);
          team.slack.addMessage(general, {
            type: "message",
            user: dana,
            text: "Private parent",
            ts: live(1),
          });
          // The reply came while the channel was public; the conversion's event was missed.
          team.slack.changeChannel(general, { isPrivate: true });
          const before = team.slack.calls.length;
          yield* deliverAndTake(
            team,
            message(team, { user: dana, text: "A reply", ts: live(2), thread_ts: live(1) }),
          );
          assert.include(team.slack.calls.slice(before), "conversations.info");
          assert.deepStrictEqual(yield* mainList(team, linked), []);
          assert.isUndefined(
            yield* onDatabase(
              team.database,
              findLinkedChannel({ teamId, slackChannelId: general }),
            ),
          );
        }),
      ).pipe(
        Effect.andThen(
          withSlackTeam((team) =>
            Effect.gen(function* () {
              const teamId = team.slack.teams.test.id;
              const linked = yield* linkGeneral(team);
              team.slack.addMessage(general, {
                type: "message",
                user: dana,
                text: "Private now",
                ts: live(1),
                edited: { user: dana, ts: live(3) },
              });
              team.slack.changeChannel(general, { isPrivate: true });
              // An edit with no version of a message Zeke never saw: read again, then asked about.
              const changed = slackEvents.messageChanged(
                teamId,
                general,
                { user: dana, text: "unversioned", ts: live(1) },
                live(2),
              );
              yield* deliverAndTake(team, {
                ...changed,
                event: {
                  ...changed.event,
                  message: { type: "message", user: dana, text: "unversioned", ts: live(1) },
                },
              });
              assert.deepStrictEqual(yield* mainList(team, linked), []);
              assert.isUndefined(
                yield* onDatabase(
                  team.database,
                  findLinkedChannel({ teamId, slackChannelId: general }),
                ),
              );
            }),
          ),
        ),
      ),
    timeout,
  );
});

describe("a reaction's message read from Slack, and the people behind writes", () => {
  it.live(
    "a reaction on a message Zeke never saw saves everyone's reactions Slack holds on it",
    () =>
      withSlackTeam((team) =>
        Effect.gen(function* () {
          const teamId = team.slack.teams.test.id;
          const linked = yield* linkGeneral(team);
          team.slack.addMessage(general, {
            type: "message",
            user: dana,
            text: "Reacted to before the event",
            ts: live(1),
            reactions: [
              { name: "eyes", users: [dana, team.slack.people.linus.id], count: 2 },
              { name: "tada", users: [team.slack.people.ada.id], count: 1 },
              { name: "custom-party", users: [dana], count: 1 },
            ],
          });
          yield* deliverAndTake(
            team,
            slackEvents.reaction(teamId, {
              type: "reaction_added",
              user: dana,
              reaction: "eyes",
              channel: general,
              ts: live(1),
            }),
          );
          const [saved] = yield* mainList(team, linked);
          assert.deepStrictEqual(
            saved?.reactions.map((shown) => [shown.emoji, shown.count]),
            [
              ["👀", 2],
              ["🎉", 1],
              // A custom emoji, kept by its name.
              [":custom-party:", 1],
            ],
          );
        }),
      ),
    timeout,
  );

  it.live(
    "a member counts once on a message whose Slack author was detached, pressing in Zeke beside their Slack reaction",
    () =>
      withSlackTeam((team) =>
        Effect.gen(function* () {
          const teamId = team.slack.teams.test.id;
          const linked = yield* linkGeneral(team);
          yield* deliverAndTake(
            team,
            message(team, { user: dana, text: "Detached later", ts: live(1) }),
            // Linus is matched (his own Slack account): his reaction counts as him.
            slackEvents.reaction(teamId, {
              type: "reaction_added",
              user: team.slack.people.linus.id,
              reaction: "eyes",
              channel: general,
              ts: live(1),
            }),
          );
          const [saved] = yield* mainList(team, linked);
          assert.isDefined(saved);
          yield* onDatabase(team.database, detachSlackAuthorForTests(saved?.id ?? ""));
          const access = yield* onDatabase(team.database, accessOf(team, linked, team.linus));
          yield* onDatabase(
            team.database,
            setReaction(access, {
              messageId: saved?.id ?? "",
              emoji: emojiOfSlackName("eyes") ?? "",
              on: true,
            }),
          );
          const [asLinus] = yield* mainList(team, linked, team.linus);
          assert.deepStrictEqual(
            asLinus?.reactions.map((shown) => [shown.emoji, shown.count, shown.reacted]),
            [["👀", 1, true]],
          );
          const [asAda] = yield* mainList(team, linked, team.ada);
          assert.deepStrictEqual(
            asAda?.reactions.map((shown) => shown.people.map((person) => person.userId)),
            [[team.linus.user.id]],
          );
        }),
      ),
    timeout,
  );

  it.live(
    "a Slack person deleted between the read and the write makes the write wait, never fail for good",
    () =>
      withSlackTeam((team) =>
        Effect.gen(function* () {
          yield* linkGeneral(team);
          const teamId = team.slack.teams.test.id;
          const outcome = yield* onDatabase(
            team.database,
            Effect.gen(function* () {
              const linkedChannel = yield* findLinkedChannel({ teamId, slackChannelId: general });
              assert.isDefined(linkedChannel);
              if (linkedChannel === undefined) {
                return undefined;
              }
              const gone = { slackPersonId: crypto.randomUUID(), matchedUserId: null };
              return [
                yield* sendSlackMessage(linkedChannel, {
                  slackTs: live(1),
                  versionTs: live(1),
                  clientMessageId: yield* slackClientMessageId(general, live(1)),
                  text: "From someone gone",
                  author: gone,
                  threadTs: null,
                  alsoInChannel: false,
                  openInSlackUrl: null,
                  onlineUserIds: [],
                  files: [],
                  linkPreviews: null,
                }).pipe(Effect.flip),
                yield* setSlackReaction(linkedChannel, {
                  slackTs: live(1),
                  emoji: emojiOfSlackName("eyes") ?? "",
                  on: true,
                  reactor: gone,
                  eventTs: null,
                  readFromSlack: false,
                }).pipe(Effect.flip),
              ];
            }),
          );
          for (const failure of outcome ?? []) {
            assert.instanceOf(failure, SlackPersonGone);
          }
          assert.strictEqual(outcome?.length, 2);
        }),
      ),
    timeout,
  );
});

/** What a test compares of each message: its text, whether edited, its reactions, its replies. */
const shape = (entries: ReadonlyArray<ChannelMessage>) =>
  entries.map((entry) => [
    entry.text,
    entry.editedAt !== null,
    entry.reactions.map((shown) => shown.emoji),
    entry.thread?.replyCount ?? 0,
  ]);

describe("a Slack channel linked again to another Zeke channel", () => {
  it.live(
    "keeps a map of its own there: an edit, a reaction, a reply and a delete of messages the old channel holds land in the new one, and the old one stays as it was",
    () =>
      withSlackTeam((team) =>
        Effect.gen(function* () {
          const teamId = team.slack.teams.test.id;
          const first = yield* linkGeneral(team);
          yield* deliverAndTake(
            team,
            message(team, { user: dana, text: "one", ts: live(1) }),
            message(team, { user: dana, text: "two", ts: live(2) }),
            message(team, { user: dana, text: "three", ts: live(3) }),
            slackEvents.reaction(teamId, {
              type: "reaction_added",
              user: dana,
              reaction: "eyes",
              channel: general,
              ts: live(1),
            }),
          );
          const before = shape(yield* mainList(team, first));
          // Unlinked, then linked to a new Zeke channel, as the guide says
          // after a channel turns private.
          const unlinked = yield* team.fetchSlack(
            workspaceSlackLinkPath(team.workspaceId, first.linkId),
            { method: "DELETE", headers: jsonHeaders(team.ada.token) },
          );
          assert.strictEqual(unlinked.status, 200);
          const second = yield* expectJson(
            yield* team.fetchSlack(
              workspaceSlackLinksPath(team.workspaceId),
              jsonRequest("POST", team.ada.token, {
                slackChannelId: first.slackRowId,
                target: { kind: "new" },
              }),
            ),
            200,
            SlackChannelLinked,
          );
          assert.notStrictEqual(second.channelId, first.channelId);
          const mapBefore = (yield* onDatabase(
            team.database,
            slackMessageMapForTests(team.workspaceId),
          )).filter(([, channelId]) => channelId === first.channelId);
          // Slack holds them as they are now (read when Zeke has none of them in B).
          team.slack.addMessage(general, {
            type: "message",
            user: dana,
            text: "two",
            ts: live(2),
          });
          yield* deliverAndTake(
            team,
            slackEvents.messageChanged(
              teamId,
              general,
              { user: dana, text: "one, edited", ts: live(1) },
              live(10),
            ),
            slackEvents.reaction(teamId, {
              type: "reaction_added",
              user: dana,
              reaction: "tada",
              channel: general,
              ts: live(1),
            }),
            message(team, { user: dana, text: "A reply in B", ts: live(11), thread_ts: live(2) }),
            slackEvents.messageDeleted(teamId, general, live(3), live(12)),
          );
          const inB = yield* mainList(team, { channelId: second.channelId });
          assert.deepStrictEqual(shape(inB), [
            ["one, edited", false, ["🎉"], 0],
            ["two", false, [], 1],
          ]);
          const [reply] = yield* repliesOf(team, { channelId: second.channelId }, inB[1]?.id ?? "");
          assert.strictEqual(reply?.text, "A reply in B");
          // The old channel: its messages, reactions and map rows as they were.
          assert.deepStrictEqual(shape(yield* mainList(team, first)), before);
          const map = yield* onDatabase(team.database, slackMessageMapForTests(team.workspaceId));
          assert.deepStrictEqual(
            map.filter(([, channelId]) => channelId === first.channelId),
            mapBefore,
          );
          // B's own map: the two saved, the reply, and the delete of a message it never had.
          assert.deepStrictEqual(
            map
              .filter(([, channelId]) => channelId === second.channelId)
              .map(([, , slackTs, mapsMessage]) => [slackTs, mapsMessage]),
            [
              [live(1), true],
              [live(2), true],
              [live(3), false],
              [live(11), true],
            ],
          );
        }),
      ),
    timeout,
  );
});

/** A Slack unfurl of one link, titled `title`. */
const unfurl = (title: string) => ({
  from_url: "https://news.example.com/a",
  title,
  text: "A <b>story</b> &amp; more",
  service_name: "News",
  image_url: "https://images.example.com/a.png",
  image_width: 800,
  image_height: 400,
});

describe("Slack's unfurls as link previews", () => {
  it.live(
    "keeps a message's unfurls as Slack gave them, follows Slack adding and taking them away, and never fetches",
    () =>
      withSlackTeam((team) =>
        Effect.gen(function* () {
          const linked = yield* linkGeneral(team);
          const text = "Look <https://news.example.com/a>";
          yield* deliverAndTake(
            team,
            message(team, { user: dana, text, ts: live(1), attachments: [unfurl("First")] }),
          );
          const saved = only(yield* mainList(team, linked));
          assert.deepStrictEqual(saved.linkPreviews, [
            {
              position: 0,
              url: "https://news.example.com/a",
              state: "ready",
              source: "slack",
              siteName: "News",
              title: "First",
              description: "A story & more",
              hasImage: true,
              hasIcon: false,
              imageWidth: 800,
              imageHeight: 400,
            },
          ]);
          team.recordedRooms.told.splice(0);

          // Slack's change of the unfurl alone, the text the same.
          yield* deliverAndTake(
            team,
            slackEvents.messageChanged(
              team.slack.teams.test.id,
              general,
              { user: dana, text, ts: live(1), attachments: [unfurl("Second")] },
              live(2),
              { user: dana, text, ts: live(1), attachments: [unfurl("First")] },
            ),
          );
          const changed = only(yield* mainList(team, linked));
          assert.strictEqual(changed.linkPreviews[0]?.title, "Second");
          assert.strictEqual(changed.text, saved.text);
          assert.isNull(changed.editedAt);
          assert.isAbove(changed.change ?? 0, saved.change ?? 0);
          const told = team.recordedRooms.told.map((entry) => entry.command);
          assert.isTrue(
            told.some((command) => command.kind === "MessagesChanged" && command.reactionOnly),
          );

          // The unfurl taken away in Slack.
          yield* deliverAndTake(
            team,
            slackEvents.messageChanged(
              team.slack.teams.test.id,
              general,
              { user: dana, text, ts: live(1) },
              live(3),
              { user: dana, text, ts: live(1), attachments: [unfurl("Second")] },
            ),
          );
          assert.deepStrictEqual(only(yield* mainList(team, linked)).linkPreviews, []);
        }),
      ),
    timeout,
  );
});

describe("Block Kit blocks and non-unfurl attachments", () => {
  it.live(
    "extracts bot Block Kit blocks with mentions and interactive permalink, and applies block-only message_changed edits",
    () =>
      withSlackTeam((team) =>
        Effect.gen(function* () {
          const linked = yield* linkGeneral(team);
          const teamId = team.slack.teams.test.id;
          team.slack.addUser({
            id: partner,
            teamId: team.slack.teams.partner.id,
            realName: "Pat Partner",
          });
          team.slack.addBot({ id: "B0000ACM01", appId: "A0000ACM01", name: "Acme Feedback" });
          // Seed Pat Partner into slack_people via an earlier message so their mention resolves.
          yield* deliverAndTake(
            team,
            message(team, { user: partner, text: "Hello from Acme Partner", ts: live(1) }),
          );
          const partnerPersonId = yield* slackPersonId(team, "Pat Partner");

          const fallback = "New feedback from <@U0000ADA01>";
          const initialBlocks = [
            { type: "header", text: { type: "plain_text", text: "New feedback" } },
            {
              type: "section",
              text: {
                type: "mrkdwn",
                text: `From <@${team.slack.people.ada.id}> and <@${partner}> (cc <@U0000EXT99>):\nPlease add *saved views*.`,
              },
              fields: [{ type: "mrkdwn", text: "*Status*\nOpen" }],
            },
            {
              type: "context",
              elements: [{ type: "plain_text", text: "Acme Feedback" }],
            },
            {
              type: "actions",
              elements: [{ type: "button", text: { type: "plain_text", text: "Triage" } }],
            },
          ];
          yield* deliverAndTake(
            team,
            message(team, {
              subtype: "bot_message",
              bot_id: "B0000ACM01",
              text: fallback,
              ts: live(2),
              blocks: initialBlocks,
            }),
          );
          const [, botMsg] = yield* mainList(team, linked);
          assert.strictEqual(
            botMsg?.text,
            [
              "*New feedback*",
              `From <@${team.ada.user.id}> and <@${partnerPersonId}> (cc @someone):\nPlease add *saved views*.\n*Status*\nOpen`,
              "Acme Feedback",
            ].join("\n\n"),
          );
          assert.strictEqual(
            botMsg?.openInSlackUrl,
            `https://example-team.slack.com/archives/${general}/p${live(2).replace(".", "")}`,
          );
          assert.isNull(botMsg?.editedAt ?? null);

          // Bot updates only blocks while keeping fallback text identical.
          const updatedBlocks = [
            { type: "header", text: { type: "plain_text", text: "New feedback" } },
            {
              type: "section",
              text: {
                type: "mrkdwn",
                text: `From <@${team.slack.people.ada.id}>:\nSaved views shipped.`,
              },
              fields: [{ type: "mrkdwn", text: "*Status*\nClosed" }],
            },
          ];
          yield* deliverAndTake(
            team,
            slackEvents.messageChanged(
              teamId,
              general,
              {
                subtype: "bot_message",
                bot_id: "B0000ACM01",
                text: fallback,
                ts: live(2),
                blocks: updatedBlocks,
              },
              live(3),
              {
                subtype: "bot_message",
                bot_id: "B0000ACM01",
                text: fallback,
                ts: live(2),
                blocks: initialBlocks,
              },
            ),
          );
          const [, editedBotMsg] = yield* mainList(team, linked);
          assert.strictEqual(
            editedBotMsg?.text,
            [
              "*New feedback*",
              `From <@${team.ada.user.id}>:\nSaved views shipped.\n*Status*\nClosed`,
            ].join("\n\n"),
          );
          assert.isNotNull(editedBotMsg?.editedAt);
        }),
      ),
    timeout,
  );

  it.live(
    "extracts non-unfurl attachments alongside URL unfurls without duplicating previews, and detects attachment-only edits",
    () =>
      withSlackTeam((team) =>
        Effect.gen(function* () {
          const linked = yield* linkGeneral(team);
          const teamId = team.slack.teams.test.id;
          team.slack.addBot({ id: "B0000MON01", appId: "A0000MON01", name: "Acme Monitor" });
          const text = "See <https://news.example.com/a>";
          const initialAttachments = [
            unfurl("First"),
            {
              title: "Check status",
              text: "Latency is elevated",
              fields: [{ title: "Region", value: "eu-west" }],
            },
          ];
          yield* deliverAndTake(
            team,
            message(team, {
              subtype: "bot_message",
              bot_id: "B0000MON01",
              text,
              ts: live(1),
              attachments: initialAttachments,
            }),
          );
          const saved = only(yield* mainList(team, linked));
          assert.strictEqual(
            saved.text,
            "See https://news.example.com/a\n\n*Check status*\nLatency is elevated\n*Region*: eu-west",
          );
          assert.strictEqual(saved.linkPreviews.length, 1);
          assert.strictEqual(saved.linkPreviews[0]?.title, "First");

          const updatedAttachments = [
            unfurl("First"),
            {
              title: "Check status",
              text: "Recovered",
              fields: [{ title: "Region", value: "eu-west" }],
            },
          ];
          yield* deliverAndTake(
            team,
            slackEvents.messageChanged(
              teamId,
              general,
              {
                subtype: "bot_message",
                bot_id: "B0000MON01",
                text,
                ts: live(1),
                attachments: updatedAttachments,
              },
              live(2),
              {
                subtype: "bot_message",
                bot_id: "B0000MON01",
                text,
                ts: live(1),
                attachments: initialAttachments,
              },
            ),
          );
          const edited = only(yield* mainList(team, linked));
          assert.strictEqual(
            edited.text,
            "See https://news.example.com/a\n\n*Check status*\nRecovered\n*Region*: eu-west",
          );
          assert.isNotNull(edited.editedAt);
        }),
      ),
    timeout,
  );
});
