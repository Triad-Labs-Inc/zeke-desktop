import { assert, describe, it } from "@effect/vitest";
import { makeSlackEventsDueForTests } from "@zeke/db/testing";
import {
  ChannelList,
  channelMessagesPath,
  MessagePage,
  SlackChannelLinked,
  SlackChannelsPage,
  SlackConnectFinished,
  SlackConnectStarted,
  slackEventsPath,
  workspaceChannelsPath,
  workspaceSlackChannelsPath,
  workspaceSlackConnectPath,
  workspaceSlackLinksPath,
} from "@zeke/shared";
import { messageSlackFileDownloadPath } from "@zeke/shared/slackFiles";
import { Effect } from "effect";
import type { SlackSetUp } from "../src/Slack.ts";
import {
  type FakeBotApproval,
  type FakeSlackFile,
  fakeBotUserId,
  fakeSlackSetUp,
  signedEventRequest,
  slackEvents,
  slackFileObject,
} from "./fakeSlack.ts";
import { callback, pageCode, redirectUri, type SlackTeam, withSlackTeam } from "./slackTestTeam.ts";
import type { TestSession } from "./testBetterAuth.ts";
import { bearer, bodyText, expectJson, jsonRequest, onDatabase, timeout } from "./testRoutes.ts";

/**
 * The Zeke Sync bot as a reader, against the local Postgres and the local
 * stand-in for Slack: in a linked channel the bot is in, Zeke's reads go
 * as the bot first, and people's tokens read only when it does not (a
 * refusal falls back in the same run). First, for each: with
 * `SLACK_BOT=off` (the settings file from before the bot, or a server
 * rolled back with the bot still approved and in its channels), every
 * read is made as before, and never as the bot. People, files and texts
 * are invented.
 */

const botOn: SlackSetUp = { ...fakeSlackSetUp, botOn: true };

const general = "C0000GEN01";
const boundary = "1700000000.000100";

/** What Slack says when the file is shared: past Zeke's copy limit, so it stays in Slack. */
const claimedTooLarge = 200 * 1024 * 1024;

interface Linked {
  readonly channelId: string;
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

/** The Channels tab as `session` sees it. */
const tabOf = (team: SlackTeam, session: TestSession, fetchSlack = team.fetchSlack) =>
  Effect.gen(function* () {
    const page = yield* expectJson(
      yield* fetchSlack(workspaceSlackChannelsPath(team.workspaceId), {
        headers: bearer(session.token),
      }),
      200,
      SlackChannelsPage,
    );
    return page.channels;
  });

/**
 * Ada (owner) connects the workspace, approving Zeke Sync unless `bot` is
 * false; Linus (member) connects his own Slack; Grace (admin) has none.
 * Slack's general (public, Ada and Linus) is linked to Zeke's general,
 * and with the bot on, the bot joins it.
 */
const setUp = (team: SlackTeam, options: { readonly bot?: boolean } = {}) =>
  Effect.gen(function* () {
    const teamId = team.slack.teams.test.id;
    const { ada, linus } = team.slack.people;
    team.slack.addUser({ id: ada.id, teamId, realName: "Ada Lovelace" });
    team.slack.addUser({ id: linus.id, teamId, realName: "Linus Example" });
    team.slack.addChannel({
      id: general,
      teamId,
      name: "general",
      members: [ada.id, linus.id],
      messages: [boundary],
    });
    yield* connect(team, team.ada, ada, options.bot === false ? {} : { bot: {} });
    yield* connect(team, team.linus, linus, { purpose: "own" });
    const row = (yield* tabOf(team, team.ada)).find((channel) => channel.name === "general");
    const zeke = yield* expectJson(
      yield* team.fetchSlack(workspaceChannelsPath(team.workspaceId), {
        headers: bearer(team.ada.token),
      }),
      200,
      ChannelList,
    );
    const linked = yield* expectJson(
      yield* team.fetchSlack(
        workspaceSlackLinksPath(team.workspaceId),
        jsonRequest("POST", team.ada.token, {
          slackChannelId: row?.id ?? "",
          target: {
            kind: "existing",
            channelId: zeke.channels.find((channel) => channel.isGeneral)?.id ?? "",
          },
        }),
      ),
      200,
      SlackChannelLinked,
    );
    team.recordedRooms.told.splice(0);
    return { channelId: linked.channelId } satisfies Linked;
  });

const botUserOf = (team: SlackTeam) => fakeBotUserId(team.slack.teams.test.id);

/** Every call made with the bot's token, by method. */
const botCalls = (team: SlackTeam) =>
  team.slack.callers.filter((call) => call.userId === botUserOf(team)).map((call) => call.method);

/** Who called `method`, in order (a person's Slack user, or the bot's). */
const callersOf = (team: SlackTeam, method: string) =>
  team.slack.callers.filter((call) => call.method === method).map((call) => call.userId);

/** A Slack `ts` just after the link's boundary, and after every one before it here. */
let liveCount = 0;
const liveTs = () => {
  liveCount += 1;
  return `${Math.floor(Date.now() / 1000)}.${String(900_000 + liveCount).padStart(6, "0")}`;
};

/** Delivers Slack's signed events, then hands what was queued to the live queue's consumer. */
const deliverAndTake = (team: SlackTeam, ...bodies: ReadonlyArray<unknown>) =>
  Effect.gen(function* () {
    for (const body of bodies) {
      const response = yield* team.fetchSlack(slackEventsPath, yield* signedEventRequest(body));
      assert.strictEqual(response.status, 200);
    }
    yield* onDatabase(team.database, makeSlackEventsDueForTests(team.workspaceId));
    return yield* team.takeQueued();
  });

/** The channel's newest page as `session` reads it. */
const pageOf = (
  team: SlackTeam,
  linked: Linked,
  session: TestSession,
  fetchSlack = team.fetchSlack,
) =>
  Effect.gen(function* () {
    const response = yield* fetchSlack(channelMessagesPath(team.workspaceId, linked.channelId), {
      headers: bearer(session.token),
    });
    return (yield* expectJson(response, 200, MessagePage)).messages;
  });

/**
 * Linus shares a file in general that Slack first says is too large for
 * Zeke to copy, so it stays in Slack; then Slack describes it with its
 * real size. Answers the Zeke message's id.
 */
const shareLeftInSlack = (team: SlackTeam, linked: Linked, id: string) =>
  Effect.gen(function* () {
    const ts = liveTs();
    const file: FakeSlackFile = {
      id,
      name: `${id}.bin`,
      bytes: new Uint8Array(64).fill(7),
      shares: { [general]: ts },
    };
    team.slack.addFile({ ...file, size: claimedTooLarge });
    yield* deliverAndTake(
      team,
      slackEvents.message(team.slack.teams.test.id, general, {
        type: "message",
        subtype: "file_share",
        user: team.slack.people.linus.id,
        text: "",
        ts,
        files: [slackFileObject({ ...file, size: claimedTooLarge })],
      }),
    );
    team.slack.addFile(file);
    const shown = (yield* pageOf(team, linked, team.grace)).find(
      (message) => message.slackFiles?.[0]?.downloadable === true,
    );
    assert.isDefined(shown);
    return shown?.id ?? "";
  });

/** Grace (no Slack account) downloads the message's first file: answers the status. */
const download = (
  team: SlackTeam,
  linked: Linked,
  messageId: string,
  fetchSlack = team.fetchSlack,
) =>
  Effect.gen(function* () {
    const response = yield* fetchSlack(
      messageSlackFileDownloadPath(team.workspaceId, linked.channelId, messageId, 0),
      { headers: bearer(team.grace.token) },
    );
    yield* Effect.promise(() => response.arrayBuffer());
    return response.status;
  });

describe("downloading a file left in Slack", () => {
  it.live(
    "a file Slack says was deleted, answered to the bot, ends the download at once: no person is asked",
    () =>
      withSlackTeam(
        (team) =>
          Effect.gen(function* () {
            const linked = yield* setUp(team);
            const messageId = yield* shareLeftInSlack(team, linked, "F0000DEL01");
            team.slack.refuseCalls("files.info", "file_deleted");
            assert.strictEqual(yield* download(team, linked, messageId), 409);
            assert.deepStrictEqual(callersOf(team, "files.info"), [botUserOf(team)]);
            assert.isTrue(
              team.logLines.some((line) =>
                line.includes("A Slack file to download was deleted in Slack."),
              ),
            );
          }),
        botOn,
      ),
    timeout * 2,
  );

  it.live(
    "with SLACK_BOT=off and the settings file from before the bot: the author's account reads it, as before",
    () =>
      withSlackTeam((team) =>
        Effect.gen(function* () {
          const linked = yield* setUp(team, { bot: false });
          const messageId = yield* shareLeftInSlack(team, linked, "F0000OFF01");
          assert.strictEqual(yield* download(team, linked, messageId), 200);
          assert.deepStrictEqual(callersOf(team, "files.info"), [team.slack.people.linus.id]);
          assert.deepStrictEqual(botCalls(team), []);
        }),
      ),
    timeout * 2,
  );

  it.live(
    "after a rollback to SLACK_BOT=off with the bot approved and in the channel: never as the bot",
    () =>
      withSlackTeam(
        (team) =>
          Effect.gen(function* () {
            const linked = yield* setUp(team);
            const messageId = yield* shareLeftInSlack(team, linked, "F0000OFF02");
            assert.include(team.slack.membersOf(general), botUserOf(team));
            const callsBefore = botCalls(team).length;
            const off = team.withSetUp(fakeSlackSetUp);
            assert.strictEqual(yield* download(team, linked, messageId, off.fetchSlack), 200);
            assert.deepStrictEqual(callersOf(team, "files.info"), [team.slack.people.linus.id]);
            assert.strictEqual(botCalls(team).length, callsBefore);
          }),
        botOn,
      ),
    timeout * 2,
  );

  it.live(
    "the bot in the channel reads it first, with its own token, and no person's token is spent",
    () =>
      withSlackTeam(
        (team) =>
          Effect.gen(function* () {
            const linked = yield* setUp(team);
            const messageId = yield* shareLeftInSlack(team, linked, "F0000BOT01");
            assert.strictEqual(yield* download(team, linked, messageId), 200);
            assert.deepStrictEqual(callersOf(team, "files.info"), [botUserOf(team)]);
            assert.deepStrictEqual(
              team.slack.fileRequests
                .filter((request) => request.withToken)
                .map((request) =>
                  team.slack.ownerOf(request.authorization?.replace(/^Bearer /, "") ?? ""),
                ),
              [botUserOf(team)],
            );
          }),
        botOn,
      ),
    timeout * 2,
  );

  it.live(
    "a bot whose token Slack ended falls back to the author in the same request, and is not asked again",
    () =>
      withSlackTeam(
        (team) =>
          Effect.gen(function* () {
            const linked = yield* setUp(team);
            const messageId = yield* shareLeftInSlack(team, linked, "F0000BOT02");
            team.slack.revokeToken(team.slack.botTokenOf(team.slack.teams.test.id) ?? "");
            assert.strictEqual(yield* download(team, linked, messageId), 200);
            assert.deepStrictEqual(callersOf(team, "files.info"), [
              botUserOf(team),
              team.slack.people.linus.id,
            ]);
            // The bot is revoked now: the next download goes to the author alone.
            assert.strictEqual(yield* download(team, linked, messageId), 200);
            assert.deepStrictEqual(callersOf(team, "files.info"), [
              botUserOf(team),
              team.slack.people.linus.id,
              team.slack.people.linus.id,
            ]);
          }),
        botOn,
      ),
    timeout * 2,
  );
});
