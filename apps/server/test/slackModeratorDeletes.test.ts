import { assert, describe, it } from "@effect/vitest";
import {
  deleteMessage,
  findChannelAccess,
  findWorkspaceMember,
  MessageNotDeletable,
  type ModeratorSlackDelete,
} from "@zeke/db";
import {
  leaveSlackPostForTests,
  makeSlackJobsDueForTests,
  slackJobsForTests,
} from "@zeke/db/testing";
import {
  ChannelList,
  ChannelNotFound,
  channelMessagesPath,
  deleteRefusals,
  MessageDeleted,
  MessagePage,
  MessageSent,
  messagePath,
  SlackChannelLinked,
  SlackChannelsPage,
  SlackConnectFinished,
  SlackConnectStarted,
  slackEventsPath,
  slackMessageRefusal,
  slackModeratorDeleteRefusals,
  workspaceChannelsPath,
  workspaceSlackAccountDisconnectPath,
  workspaceSlackChannelsPath,
  workspaceSlackConnectPath,
  workspaceSlackLinkPath,
  workspaceSlackLinksPath,
} from "@zeke/shared";
import { Effect, Fiber } from "effect";
import { channelNotFound } from "../src/Channels.ts";
import type { SlackSetUp } from "../src/Slack.ts";
import {
  type FakeBotApproval,
  fakeBotUserId,
  fakeSlackSetUp,
  signedEventRequest,
  slackEvents,
} from "./fakeSlack.ts";
import { slackApiBase } from "../src/slack/slackApi.ts";
import {
  callback,
  pageCode,
  redirectUri,
  type SlackTeam,
  slackChangedFor,
  withSlackTeam,
} from "./slackTestTeam.ts";
import type { TestSession } from "./testBetterAuth.ts";
import { bearer, bodyText, expectJson, jsonRequest, onDatabase, timeout } from "./testRoutes.ts";

/**
 * An owner's or admin's delete of someone else's message in a channel
 * synced with Slack (issue #121), against the local Postgres and the local
 * stand-in for Slack: deleted in Slack first, in the request, as the Zeke
 * Sync bot for its own post, else with the moderator's own account, and
 * only then in Zeke, with no job; refused, and left everywhere, when Slack
 * says no, nobody can delete it there, its post is on its way, or Slack is
 * out of reach. People and texts are invented.
 */

const botOn: SlackSetUp = { ...fakeSlackSetUp, botOn: true };

const general = "C0000GEN01";
const boundary = "1700000000.000100";
const dana = "U0000DAN01";

interface Linked {
  readonly channelId: string;
  readonly linkId: string;
}

/** Connects as `session` with `person`'s Slack account, approving the bot when `bot` is given. */
const connect = (
  team: SlackTeam,
  session: TestSession,
  person: { readonly id: string; readonly teamId: string },
  options: { readonly purpose?: "workspace" | "own"; readonly bot?: FakeBotApproval } = {},
) =>
  Effect.gen(function* () {
    const started = yield* expectJson(
      yield* team.fetchSlack(
        workspaceSlackConnectPath(team.workspaceId),
        jsonRequest("POST", session.token, {
          purpose: options.purpose ?? "workspace",
          desktopBuild: "development",
        }),
      ),
      200,
      SlackConnectStarted,
    );
    const state = new URL(started.authorizeUrl).searchParams.get("state") ?? "";
    const page = yield* callback(team, {
      code: team.slack.approve(person, redirectUri, undefined, options.bot),
      state,
    });
    const { code } = pageCode(yield* bodyText(page));
    return yield* expectJson(
      yield* team.fetchSlack(
        "/api/slack/connect/finish",
        jsonRequest("POST", session.token, { code }),
      ),
      200,
      SlackConnectFinished,
    );
  });

/**
 * Ada (owner) connects the workspace, approving Zeke Sync unless `bot` is
 * false; Linus (member) connects his own Slack; Grace (admin) has none;
 * Dana is only in Slack. Slack's general is linked to Zeke's general.
 */
const setUp = (team: SlackTeam, options: { readonly bot?: boolean } = {}) =>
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
    yield* connect(team, team.ada, ada, options.bot === true ? { bot: {} } : {});
    yield* connect(team, team.linus, linus, { purpose: "own" });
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

const sent = (
  team: SlackTeam,
  linked: Linked,
  session: TestSession,
  text: string,
  fetchSlack = team.fetchSlack,
) =>
  Effect.gen(function* () {
    const response = yield* fetchSlack(
      channelMessagesPath(team.workspaceId, linked.channelId),
      jsonRequest("POST", session.token, { clientMessageId: crypto.randomUUID(), text }),
    );
    return (yield* expectJson(response, 200, MessageSent)).message;
  });

const deleteRequest = (
  team: SlackTeam,
  linked: Linked,
  session: TestSession,
  messageId: string,
  fetchSlack = team.fetchSlack,
) =>
  fetchSlack(
    messagePath(team.workspaceId, linked.channelId, messageId),
    jsonRequest("DELETE", session.token, {}),
  );

/** The refusal's words, read from a 403 body. */
const refusalOf = (response: Response) =>
  Effect.gen(function* () {
    assert.strictEqual(response.status, 403);
    const body: unknown = JSON.parse(yield* bodyText(response));
    const message: unknown =
      typeof body === "object" && body !== null ? Reflect.get(body, "message") : undefined;
    return typeof message === "string" ? message : undefined;
  });

const jobs = (team: SlackTeam) => onDatabase(team.database, slackJobsForTests(team.workspaceId));

/** Runs every job still to do, made due first. */
const runJobs = (team: SlackTeam, service = team.slackService) =>
  Effect.gen(function* () {
    const due = yield* onDatabase(team.database, makeSlackJobsDueForTests(team.workspaceId));
    team.outbound.splice(0);
    if (due.length > 0) {
      yield* service.takeOutbound(due);
    }
  });

const deletesInSlack = (team: SlackTeam) =>
  team.slack.written.filter((entry) => entry.method === "chat.delete");

/** The newest page of the channel as `session` reads it. */
const pageOf = (team: SlackTeam, linked: Linked, session: TestSession) =>
  Effect.gen(function* () {
    return yield* expectJson(
      yield* team.fetchSlack(channelMessagesPath(team.workspaceId, linked.channelId), {
        headers: bearer(session.token),
      }),
      200,
      MessagePage,
    );
  });

/** Whether the message still shows, with its text, as `session` reads the channel. */
const stillShown = (team: SlackTeam, linked: Linked, messageId: string, text: string) =>
  Effect.gen(function* () {
    const page = yield* pageOf(team, linked, team.ada);
    return page.messages.some((message) => message.id === messageId && message.text === text);
  });

/** Whether the stand-in for Slack still holds message `ts` in general. */
const inSlack = (team: SlackTeam, ts: string) =>
  team.slack.messagesIn(general).some((message) => message.ts === ts);

const slackTsOfPost = (team: SlackTeam, messageId: string) =>
  Effect.gen(function* () {
    const job = (yield* jobs(team)).find(
      (entry) => entry.messageId === messageId && entry.kind === "post",
    );
    return job?.slackTs ?? "";
  });

const disconnectOwn = (team: SlackTeam, session: TestSession) =>
  Effect.gen(function* () {
    const response = yield* team.fetchSlack(
      workspaceSlackAccountDisconnectPath(team.workspaceId),
      jsonRequest("POST", session.token, {}),
    );
    assert.strictEqual(response.status, 200);
  });

/** Slack's signed `message_deleted` for `ts`, handed to the live queue's consumer. */
const slackDeletes = (team: SlackTeam, ts: string) =>
  Effect.gen(function* () {
    const response = yield* team.fetchSlack(
      slackEventsPath,
      yield* signedEventRequest(
        slackEvents.messageDeleted(team.slack.teams.test.id, general, ts, `${ts.split(".")[0]}.9`),
      ),
    );
    assert.strictEqual(response.status, 200);
    return yield* team.takeQueued();
  });

/** `deleteMessage` of `@zeke/db` as Ada, the owner, with what the route would pass. */
const deleteAsAda = (
  team: SlackTeam,
  linked: Linked,
  messageId: string,
  deletedInSlack?: ModeratorSlackDelete,
) =>
  onDatabase(
    team.database,
    Effect.gen(function* () {
      const member = yield* findWorkspaceMember({
        workspaceId: team.workspaceId,
        userId: team.ada.user.id,
      });
      const access = yield* findChannelAccess(member, linked.channelId);
      return yield* deleteMessage(access, {
        messageId,
        ...(deletedInSlack === undefined ? {} : { deletedInSlack }),
      });
    }),
  );

/** Slack's `general` stops being synced: Ada unlinks it. */
const unlinkGeneral = (team: SlackTeam, linked: Linked) =>
  Effect.gen(function* () {
    const response = yield* team.fetchSlack(
      workspaceSlackLinkPath(team.workspaceId, linked.linkId),
      jsonRequest("DELETE", team.ada.token, {}),
    );
    assert.strictEqual(response.status, 200);
  });

/** Dana's message from Slack, delivered live: its id in Zeke. */
const fromDana = (team: SlackTeam, linked: Linked, text: string, micros: string) =>
  Effect.gen(function* () {
    const ts = `${Math.floor(Date.now() / 1000) - 20}.${micros}`;
    const event = { type: "message", user: dana, text, ts };
    team.slack.addMessage(general, event);
    const delivered = yield* team.fetchSlack(
      slackEventsPath,
      yield* signedEventRequest(slackEvents.message(team.slack.teams.test.id, general, event)),
    );
    assert.strictEqual(delivered.status, 200);
    yield* team.takeQueued();
    const message = (yield* pageOf(team, linked, team.ada)).messages.find(
      (entry) => entry.text === text,
    );
    assert.isDefined(message);
    return { id: message?.id ?? "", ts };
  });

/** Waits until the stand-in for Slack has been asked `method`. */
const untilCalled = (team: SlackTeam, method: string) =>
  Effect.gen(function* () {
    while (!team.slack.calls.includes(method)) {
      yield* Effect.sleep("5 millis");
    }
  });

/** No log line names the message, its Slack `ts` or its text. */
const assertQuietLogs = (team: SlackTeam, secrets: ReadonlyArray<string>) => {
  for (const secret of secrets) {
    assert.isFalse(
      team.logLines.some((line) => line.includes(secret)),
      "a log line carries an id, a ts or a text",
    );
  }
};

describe("a moderator's delete of someone else's message, synced with Slack", () => {
  it.live(
    "Zeke Sync's own post: the bot deletes it in Slack, then Zeke, with no job",
    () =>
      withSlackTeam(
        (team) =>
          Effect.gen(function* () {
            const linked = yield* setUp(team, { bot: true });
            // Linus has no account now: his message goes through Zeke Sync.
            yield* disconnectOwn(team, team.linus);
            const posted = yield* sent(team, linked, team.linus, "Through the bot");
            yield* runJobs(team);
            const ts = yield* slackTsOfPost(team, posted.id);
            assert.isTrue(inSlack(team, ts));
            const jobsBefore = (yield* jobs(team)).length;
            // Grace (admin) has no account of her own: the bot deletes its own post.
            const response = yield* deleteRequest(team, linked, team.grace, posted.id);
            const deleted = yield* expectJson(response, 200, MessageDeleted);
            assert.isTrue(deleted.messages.some((message) => message.id === posted.id));
            const [call] = deletesInSlack(team);
            assert.strictEqual(call?.userId, fakeBotUserId(team.slack.teams.test.id));
            assert.isFalse(inSlack(team, ts));
            assert.isFalse(yield* stillShown(team, linked, posted.id, "Through the bot"));
            assert.lengthOf(yield* jobs(team), jobsBefore);
            assertQuietLogs(team, [posted.id, ts, "Through the bot"]);
          }),
        botOn,
      ),
    timeout,
  );

  it.live(
    "with SLACK_BOT=off, Zeke Sync's post falls to the moderator's own account, or to the refusal",
    () =>
      withSlackTeam(
        (team) =>
          Effect.gen(function* () {
            const linked = yield* setUp(team, { bot: true });
            yield* disconnectOwn(team, team.linus);
            const posted = yield* sent(team, linked, team.linus, "Through the bot");
            yield* runJobs(team);
            const ts = yield* slackTsOfPost(team, posted.id);
            const off = team.withSetUp(fakeSlackSetUp);
            // Grace has no account: nobody can delete it in Slack for her.
            assert.strictEqual(
              yield* refusalOf(
                yield* deleteRequest(team, linked, team.grace, posted.id, off.fetchSlack),
              ),
              slackModeratorDeleteRefusals.noAccount,
            );
            // Ada's own account: Slack lets her delete only her own.
            assert.strictEqual(
              yield* refusalOf(
                yield* deleteRequest(team, linked, team.ada, posted.id, off.fetchSlack),
              ),
              slackModeratorDeleteRefusals.refused,
            );
            assert.isTrue(yield* stillShown(team, linked, posted.id, "Through the bot"));
            assert.isTrue(inSlack(team, ts));
            // As a Slack admin, Slack lets her: deleted there, then here.
            team.slack.letDeleteAny(team.slack.people.ada.id);
            yield* expectJson(
              yield* deleteRequest(team, linked, team.ada, posted.id, off.fetchSlack),
              200,
              MessageDeleted,
            );
            assert.isFalse(inSlack(team, ts));
            assert.strictEqual(deletesInSlack(team).at(-1)?.userId, team.slack.people.ada.id);
          }),
        botOn,
      ),
    timeout,
  );

  it.live(
    "with the moderator's own account: deleted in Slack and Zeke when Slack lets them, left in both when it does not",
    () =>
      withSlackTeam((team) =>
        Effect.gen(function* () {
          const linked = yield* setUp(team);
          const posted = yield* sent(team, linked, team.linus, "Linus's words");
          yield* runJobs(team);
          const ts = yield* slackTsOfPost(team, posted.id);
          // Slack refuses: nothing is deleted anywhere.
          assert.strictEqual(
            yield* refusalOf(yield* deleteRequest(team, linked, team.ada, posted.id)),
            slackModeratorDeleteRefusals.refused,
          );
          assert.isTrue(yield* stillShown(team, linked, posted.id, "Linus's words"));
          assert.isTrue(inSlack(team, ts));
          // Grace has no account: pointed to Slack, nothing deleted.
          assert.strictEqual(
            yield* refusalOf(yield* deleteRequest(team, linked, team.grace, posted.id)),
            slackModeratorDeleteRefusals.noAccount,
          );
          assert.isTrue(yield* stillShown(team, linked, posted.id, "Linus's words"));
          // A member and a guest delete nobody else's, as before.
          assert.strictEqual(
            yield* refusalOf(
              yield* deleteRequest(
                team,
                linked,
                team.linus,
                (yield* sent(team, linked, team.ada, "Ada's")).id,
              ),
            ),
            deleteRefusals.notAllowed,
          );
          // Mary, a guest, is not in general: the one answer of a channel she cannot see.
          assert.deepStrictEqual(
            yield* expectJson(
              yield* deleteRequest(team, linked, team.mary, posted.id),
              404,
              ChannelNotFound,
            ),
            channelNotFound,
          );
          const jobsBefore = (yield* jobs(team)).length;
          // As a Slack admin, Ada deletes it there, then here, with no job.
          team.slack.letDeleteAny(team.slack.people.ada.id);
          team.recordedRooms.told.splice(0);
          yield* expectJson(
            yield* deleteRequest(team, linked, team.ada, posted.id),
            200,
            MessageDeleted,
          );
          assert.isFalse(inSlack(team, ts));
          assert.isFalse(yield* stillShown(team, linked, posted.id, "Linus's words"));
          assert.lengthOf(yield* jobs(team), jobsBefore);
          assert.isAbove(team.recordedRooms.told.length, 0);
          // Slack's own event of that delete comes after: nothing changes, nobody is told.
          const latest = (yield* pageOf(team, linked, team.ada)).latestChange;
          team.recordedRooms.told.splice(0);
          yield* slackDeletes(team, ts);
          assert.strictEqual((yield* pageOf(team, linked, team.ada)).latestChange, latest);
          assert.lengthOf(team.recordedRooms.told, 0);
          assertQuietLogs(team, [posted.id, ts, "Linus's words"]);
        }),
      ),
    timeout,
  );

  it.live(
    "a message from Slack, by someone only in Slack: deleted by the moderator's own account",
    () =>
      withSlackTeam((team) =>
        Effect.gen(function* () {
          const linked = yield* setUp(team);
          const ts = `${Math.floor(Date.now() / 1000) - 20}.000500`;
          const event = { type: "message", user: dana, text: "Dana's words", ts };
          team.slack.addMessage(general, event);
          const delivered = yield* team.fetchSlack(
            slackEventsPath,
            yield* signedEventRequest(
              slackEvents.message(team.slack.teams.test.id, general, event),
            ),
          );
          assert.strictEqual(delivered.status, 200);
          yield* team.takeQueued();
          const fromSlack = (yield* pageOf(team, linked, team.ada)).messages.find(
            (message) => message.text === "Dana's words",
          );
          assert.isDefined(fromSlack);
          const id = fromSlack?.id ?? "";
          assert.strictEqual(
            yield* refusalOf(yield* deleteRequest(team, linked, team.ada, id)),
            slackModeratorDeleteRefusals.refused,
          );
          team.slack.letDeleteAny(team.slack.people.ada.id);
          yield* expectJson(yield* deleteRequest(team, linked, team.ada, id), 200, MessageDeleted);
          assert.isFalse(inSlack(team, ts));
          assert.isFalse(yield* stillShown(team, linked, id, "Dana's words"));
          assertQuietLogs(team, [id, ts, "Dana's words"]);
        }),
      ),
    timeout,
  );

  it.live(
    "Slack's answers: gone already is done; a rate limit pauses and refuses",
    () =>
      withSlackTeam((team) =>
        Effect.gen(function* () {
          const linked = yield* setUp(team);
          const first = yield* sent(team, linked, team.linus, "First");
          const second = yield* sent(team, linked, team.linus, "Second");
          // An author's posts go in order: one run each.
          yield* runJobs(team);
          yield* runJobs(team);
          const secondTs = yield* slackTsOfPost(team, second.id);
          // Slack says it is not there: gone in Slack already, so Zeke follows.
          team.slack.refuseCalls("chat.delete", "message_not_found");
          yield* expectJson(
            yield* deleteRequest(team, linked, team.ada, first.id),
            200,
            MessageDeleted,
          );
          assert.isFalse(yield* stillShown(team, linked, first.id, "First"));
          team.slack.refuseCalls("chat.delete", null);
          team.slack.letDeleteAny(team.slack.people.ada.id);
          // Rate limited: refused, and the pause holds the next try back without a call.
          team.slack.rateLimitNext("chat.delete", 30);
          assert.strictEqual(
            yield* refusalOf(yield* deleteRequest(team, linked, team.ada, second.id)),
            slackModeratorDeleteRefusals.unreachable,
          );
          const callsAfterLimit = deletesInSlack(team).length;
          assert.strictEqual(
            yield* refusalOf(yield* deleteRequest(team, linked, team.ada, second.id)),
            slackModeratorDeleteRefusals.unreachable,
          );
          assert.lengthOf(deletesInSlack(team), callsAfterLimit);
          assert.isTrue(yield* stillShown(team, linked, second.id, "Second"));
          assert.isTrue(inSlack(team, secondTs));
          assert.isTrue(team.logLines.some((line) => line.includes("rate limited")));
          assertQuietLogs(team, [second.id, secondTs, "Second"]);
        }),
      ),
    timeout,
  );

  it.live(
    "Slack out of reach refuses; a dead token marks the account and points to Slack",
    () =>
      withSlackTeam((team) =>
        Effect.gen(function* () {
          const linked = yield* setUp(team);
          const posted = yield* sent(team, linked, team.linus, "Linus's words");
          yield* runJobs(team);
          team.slack.letDeleteAny(team.slack.people.ada.id);
          team.slack.failNext("chat.delete");
          assert.strictEqual(
            yield* refusalOf(yield* deleteRequest(team, linked, team.ada, posted.id)),
            slackModeratorDeleteRefusals.unreachable,
          );
          assert.isTrue(yield* stillShown(team, linked, posted.id, "Linus's words"));
          team.slack.revokePerson(team.slack.people.ada.id);
          assert.strictEqual(
            yield* refusalOf(yield* deleteRequest(team, linked, team.ada, posted.id)),
            slackModeratorDeleteRefusals.noAccount,
          );
          assert.isTrue(yield* stillShown(team, linked, posted.id, "Linus's words"));
          // The account is marked dead: the next delete is refused before Slack.
          const calls = deletesInSlack(team).length;
          assert.strictEqual(
            yield* refusalOf(yield* deleteRequest(team, linked, team.ada, posted.id)),
            slackModeratorDeleteRefusals.noAccount,
          );
          assert.lengthOf(deletesInSlack(team), calls);
        }),
      ),
    timeout,
  );

  it.live(
    "a post still on its way to Slack is refused until Slack answers; one never in Slack is deleted in Zeke alone",
    () =>
      withSlackTeam((team) =>
        Effect.gen(function* () {
          const linked = yield* setUp(team);
          team.slack.letDeleteAny(team.slack.people.ada.id);
          const posted = yield* sent(team, linked, team.linus, "On its way");
          assert.strictEqual(
            yield* refusalOf(yield* deleteRequest(team, linked, team.ada, posted.id)),
            slackModeratorDeleteRefusals.onItsWay,
          );
          assert.isTrue(yield* stillShown(team, linked, posted.id, "On its way"));
          yield* runJobs(team);
          yield* expectJson(
            yield* deleteRequest(team, linked, team.ada, posted.id),
            200,
            MessageDeleted,
          );
          // A post Slack refused for good never reached it: Zeke alone, no call.
          team.slack.refuseCalls("chat.postMessage", "restricted_action");
          const refused = yield* sent(team, linked, team.linus, "Never in Slack");
          yield* runJobs(team);
          team.slack.refuseCalls("chat.postMessage", null);
          const failed = (yield* jobs(team)).find((job) => job.messageId === refused.id);
          assert.strictEqual(failed?.state, "failed");
          const calls = deletesInSlack(team).length;
          yield* expectJson(
            yield* deleteRequest(team, linked, team.ada, refused.id),
            200,
            MessageDeleted,
          );
          assert.lengthOf(deletesInSlack(team), calls);
          assert.isFalse(yield* stillShown(team, linked, refused.id, "Never in Slack"));
        }),
      ),
    timeout,
  );

  it.live(
    "Slack's own delete event first: the delete in Zeke after it answers the tombstone and writes nothing",
    () =>
      withSlackTeam((team) =>
        Effect.gen(function* () {
          const linked = yield* setUp(team);
          const posted = yield* sent(team, linked, team.linus, "Deleted in Slack first");
          yield* runJobs(team);
          const ts = yield* slackTsOfPost(team, posted.id);
          yield* slackDeletes(team, ts);
          const latest = (yield* pageOf(team, linked, team.ada)).latestChange;
          const answer = yield* deleteAsAda(team, linked, posted.id, {
            kind: "person",
            slackChannelId: general,
            slackTs: ts,
          });
          assert.strictEqual(answer.kind, "deleted");
          if (answer.kind !== "deleted") {
            return;
          }
          assert.isTrue(answer.alreadyDeleted);
          assert.strictEqual(answer.messages[0]?.id, posted.id);
          assert.isNotNull(answer.messages[0]?.deletedAt ?? null);
          assert.strictEqual((yield* pageOf(team, linked, team.ada)).latestChange, latest);
        }),
      ),
    timeout,
  );
  it.live(
    "Zeke Sync's post while the bot is on but not ready: the moderator's own account deletes it",
    () =>
      withSlackTeam(
        (team) =>
          Effect.gen(function* () {
            const linked = yield* setUp(team, { bot: true });
            yield* disconnectOwn(team, team.linus);
            const posted = yield* sent(team, linked, team.linus, "Through the bot");
            yield* runJobs(team);
            const ts = yield* slackTsOfPost(team, posted.id);
            // Slack revokes the bot's token: the bot is no longer ready.
            const revoked = yield* team.fetchSlack(
              slackEventsPath,
              yield* signedEventRequest(
                slackEvents.tokensRevoked(
                  team.slack.teams.test.id,
                  [],
                  [fakeBotUserId(team.slack.teams.test.id)],
                ),
              ),
            );
            assert.strictEqual(revoked.status, 200);
            const calls = deletesInSlack(team).length;
            // Grace has no account: nobody can delete it in Slack for her.
            assert.strictEqual(
              yield* refusalOf(yield* deleteRequest(team, linked, team.grace, posted.id)),
              slackModeratorDeleteRefusals.noAccount,
            );
            assert.lengthOf(deletesInSlack(team), calls);
            // Ada, a Slack admin, deletes it with her own account.
            team.slack.letDeleteAny(team.slack.people.ada.id);
            yield* expectJson(
              yield* deleteRequest(team, linked, team.ada, posted.id),
              200,
              MessageDeleted,
            );
            assert.strictEqual(deletesInSlack(team).at(-1)?.userId, team.slack.people.ada.id);
            assert.isFalse(inSlack(team, ts));
            assert.isFalse(yield* stillShown(team, linked, posted.id, "Through the bot"));
          }),
        botOn,
      ),
    timeout,
  );

  it.live(
    "a failed post whose call may have gone is on its way; a share of files Slack never named is lost after ten minutes",
    () =>
      withSlackTeam((team) =>
        Effect.gen(function* () {
          const linked = yield* setUp(team);
          team.slack.letDeleteAny(team.slack.people.ada.id);
          // Its call may have gone: it may be in Slack, so never Zeke alone.
          const mayHaveGone = yield* sent(team, linked, team.linus, "May have gone");
          yield* onDatabase(
            team.database,
            leaveSlackPostForTests(mayHaveGone.id, { kind: "failed-may-have-gone" }),
          );
          assert.strictEqual(
            yield* refusalOf(yield* deleteRequest(team, linked, team.ada, mayHaveGone.id)),
            slackModeratorDeleteRefusals.onItsWay,
          );
          assert.isTrue(yield* stillShown(team, linked, mayHaveGone.id, "May have gone"));
          // Files shared, Slack's event never named the message: waited for a while...
          const shared = yield* sent(team, linked, team.linus, "Shared files");
          yield* onDatabase(
            team.database,
            leaveSlackPostForTests(shared.id, { kind: "shared-unmapped", secondsAgo: 60 }),
          );
          assert.strictEqual(
            yield* refusalOf(yield* deleteRequest(team, linked, team.ada, shared.id)),
            slackModeratorDeleteRefusals.onItsWay,
          );
          // ...then, past ten minutes, Zeke says it cannot find it there.
          yield* onDatabase(
            team.database,
            leaveSlackPostForTests(shared.id, { kind: "shared-unmapped", secondsAgo: 11 * 60 }),
          );
          assert.strictEqual(
            yield* refusalOf(yield* deleteRequest(team, linked, team.ada, shared.id)),
            slackModeratorDeleteRefusals.lost,
          );
          assert.isTrue(yield* stillShown(team, linked, shared.id, "Shared files"));
          assert.lengthOf(deletesInSlack(team), 0);
        }),
      ),
    timeout,
  );

  it.live(
    "asked again after Slack's delete, a message Slack holds elsewhere or not yet is never deleted in Zeke alone",
    () =>
      withSlackTeam((team) =>
        Effect.gen(function* () {
          const linked = yield* setUp(team);
          const posted = yield* sent(team, linked, team.linus, "Mapped");
          yield* runJobs(team);
          const ts = yield* slackTsOfPost(team, posted.id);
          // The first ask plans the delete in Slack and writes nothing.
          const first = yield* deleteAsAda(team, linked, posted.id);
          assert.deepStrictEqual(first, {
            kind: "inSlackFirst",
            plan: { kind: "person", slackChannelId: general, slackTs: ts },
          });
          // Done in Slack at another place than the map holds: Slack first again.
          const elsewhere = yield* deleteAsAda(team, linked, posted.id, {
            kind: "person",
            slackChannelId: general,
            slackTs: "1700000000.000999",
          });
          assert.strictEqual(elsewhere.kind, "inSlackFirst");
          assert.isTrue(yield* stillShown(team, linked, posted.id, "Mapped"));
          // A post still on its way when asked again: refused, never deleted here.
          const onItsWay = yield* sent(team, linked, team.linus, "On its way");
          const pending = yield* Effect.flip(
            deleteAsAda(team, linked, onItsWay.id, {
              kind: "person",
              slackChannelId: general,
              slackTs: ts,
            }),
          );
          assert.instanceOf(pending, MessageNotDeletable);
          assert.strictEqual("reason" in pending ? pending.reason : null, "slack-pending");
          assert.isTrue(yield* stillShown(team, linked, onItsWay.id, "On its way"));
          // Done where the map holds it: deleted in Zeke, with no job.
          const jobsBefore = (yield* jobs(team)).length;
          const done = yield* deleteAsAda(
            team,
            linked,
            posted.id,
            first.kind === "inSlackFirst" ? first.plan : undefined,
          );
          assert.strictEqual(done.kind, "deleted");
          assert.isFalse(yield* stillShown(team, linked, posted.id, "Mapped"));
          assert.lengthOf(yield* jobs(team), jobsBefore);
        }),
      ),
    timeout,
  );

  it.live(
    "a channel unlinked while Slack deletes: Zeke follows with no job; unlinked with no delete in Slack, a message from Slack stays",
    () =>
      withSlackTeam((team) =>
        Effect.gen(function* () {
          const linked = yield* setUp(team);
          team.slack.letDeleteAny(team.slack.people.ada.id);
          const first = yield* fromDana(team, linked, "Dana's words", "000500");
          const kept = yield* fromDana(team, linked, "Dana's other words", "000600");
          // Slack holds the delete; the channel is unlinked meanwhile.
          team.slack.holdNextUntilAnother("chat.delete");
          const deleting = yield* deleteRequest(team, linked, team.ada, first.id).pipe(
            Effect.forkChild,
          );
          yield* untilCalled(team, "chat.delete");
          yield* unlinkGeneral(team, linked);
          const jobsBefore = (yield* jobs(team)).length;
          team.recordedRooms.told.splice(0);
          // Any other call to Slack lets the held delete answer.
          yield* Effect.promise(() => team.slack.fetch(new Request(`${slackApiBase}api.test`)));
          const response = yield* Fiber.join(deleting);
          const deleted = yield* expectJson(response, 200, MessageDeleted);
          assert.isTrue(deleted.messages.some((message) => message.id === first.id));
          assert.isFalse(inSlack(team, first.ts));
          assert.isFalse(yield* stillShown(team, linked, first.id, "Dana's words"));
          assert.lengthOf(yield* jobs(team), jobsBefore);
          assert.isAbove(team.recordedRooms.told.length, 0);
          // No longer synced, with no delete in Slack: a message from Slack is Slack's.
          const calls = deletesInSlack(team).length;
          assert.strictEqual(
            yield* refusalOf(yield* deleteRequest(team, linked, team.ada, kept.id)),
            slackMessageRefusal,
          );
          assert.lengthOf(deletesInSlack(team), calls);
          assert.isTrue(yield* stillShown(team, linked, kept.id, "Dana's other words"));
        }),
      ),
    timeout,
  );

  it.live(
    "Zeke Sync's post Slack will not let it delete: refused in words that do not blame the moderator, the bot noted out",
    () =>
      withSlackTeam(
        (team) =>
          Effect.gen(function* () {
            const linked = yield* setUp(team, { bot: true });
            yield* disconnectOwn(team, team.linus);
            const posted = yield* sent(team, linked, team.linus, "Through the bot");
            yield* runJobs(team);
            team.slack.refuseCalls("chat.delete", "cant_delete_message");
            assert.strictEqual(
              yield* refusalOf(yield* deleteRequest(team, linked, team.grace, posted.id)),
              slackModeratorDeleteRefusals.botRefused,
            );
            team.slack.refuseCalls("chat.delete", "not_in_channel");
            const told = slackChangedFor(team).length;
            assert.strictEqual(
              yield* refusalOf(yield* deleteRequest(team, linked, team.grace, posted.id)),
              slackModeratorDeleteRefusals.botRefused,
            );
            assert.strictEqual(slackChangedFor(team).length, told + 1);
            assert.isTrue(yield* stillShown(team, linked, posted.id, "Through the bot"));
          }),
        botOn,
      ),
    timeout,
  );
});
