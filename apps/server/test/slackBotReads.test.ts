import { assert, describe, it } from "@effect/vitest";
import {
  ageSlackPersonForTests,
  makeSlackEventsDueForTests,
  makeSlackJobsDueForTests,
  slackJobsForTests,
  slackTsOfMessageForTests,
} from "@zeke/db/testing";
import {
  ChannelList,
  channelMessagesPath,
  MessagePage,
  MessageSent,
  SlackChannelLinked,
  SlackChannelsPage,
  SlackConnectFinished,
  SlackConnectStarted,
  slackEventsPath,
  workspaceChannelsPath,
  workspaceSlackChannelsPath,
  workspaceSlackConnectPath,
  workspaceSlackLinkPath,
  workspaceSlackLinksPath,
  workspaceSlackRefreshPath,
} from "@zeke/shared";
import { maxFileSize } from "@zeke/shared/messageFileRules";
import { messageSlackFileDownloadPath } from "@zeke/shared/slackFiles";
import { Effect } from "effect";
import type { SlackSetUp } from "../src/Slack.ts";
import {
  type FakeBotApproval,
  type FakeSlackFile,
  fakeBotId,
  fakeBotScopes,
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
const design = "C0000DES01";
const hiring = "G0000HIR01";
const boundary = "1700000000.000100";

/** What Slack says when the file is shared: past Zeke's copy limit, so it stays in Slack. */
const claimedTooLarge = maxFileSize + 1;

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
const setUp = (
  team: SlackTeam,
  options: { readonly bot?: boolean; readonly botScopes?: string } = {},
) =>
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
    yield* connect(
      team,
      team.ada,
      ada,
      options.bot === false
        ? {}
        : { bot: options.botScopes === undefined ? {} : { scopes: options.botScopes } },
    );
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
    return { channelId: linked.channelId, linkId: linked.linkId } satisfies Linked;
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

/** Links the Slack channel named `name` to a new Zeke channel as Ada. */
const linkNew = (team: SlackTeam, name: string, fetchSlack = team.fetchSlack) =>
  Effect.gen(function* () {
    const row = (yield* tabOf(team, team.ada, fetchSlack)).find((entry) => entry.name === name);
    const made = yield* expectJson(
      yield* fetchSlack(
        workspaceSlackLinksPath(team.workspaceId),
        jsonRequest("POST", team.ada.token, {
          slackChannelId: row?.id ?? "",
          target: { kind: "new" },
        }),
      ),
      200,
      SlackChannelLinked,
    );
    return { channelId: made.channelId, linkId: made.linkId } satisfies Linked;
  });

/**
 * The people connected and in general. Which of them a boundary read
 * starts with turns by the hour (`boundaryReadersOf`), so a test never
 * names one.
 */
const peopleInGeneral = (team: SlackTeam) => [team.slack.people.ada.id, team.slack.people.linus.id];

/** Unlinks general and links it to Zeke's general again: its boundary is read afresh. */
const relink = (team: SlackTeam, linked: Linked, fetchSlack = team.fetchSlack) =>
  Effect.gen(function* () {
    const response = yield* fetchSlack(
      workspaceSlackLinkPath(team.workspaceId, linked.linkId),
      jsonRequest("DELETE", team.ada.token, {}),
    );
    assert.strictEqual(response.status, 200);
    team.slack.callers.splice(0);
    const row = (yield* tabOf(team, team.ada, fetchSlack)).find(
      (entry) => entry.name === "general",
    );
    return yield* expectJson(
      yield* fetchSlack(
        workspaceSlackLinksPath(team.workspaceId),
        jsonRequest("POST", team.ada.token, {
          slackChannelId: row?.id ?? "",
          target: { kind: "existing", channelId: linked.channelId },
        }),
      ),
      200,
      SlackChannelLinked,
    );
  });

/** The general row's attention and bot state, as Ada's tab shows them. */
const generalRow = (team: SlackTeam) =>
  Effect.gen(function* () {
    const row = (yield* tabOf(team, team.ada)).find((entry) => entry.name === "general");
    return { attention: row?.link?.attention ?? null, bot: row?.link?.bot };
  });

/** Puts the Slack user out of the Slack channel, as Slack holds it, telling Zeke nothing. */
const leaveQuietly = (team: SlackTeam, slackChannelId: string, slackUserId: string) =>
  team.slack.changeChannel(slackChannelId, {
    members: team.slack.membersOf(slackChannelId).filter((member) => member !== slackUserId),
  });

/** A reaction in Slack on a message of general Zeke never saw, at a live `ts`. */
const reactOnUnseen = (team: SlackTeam, text: string) =>
  Effect.gen(function* () {
    const ts = liveTs();
    team.slack.addMessage(general, {
      type: "message",
      user: team.slack.people.ada.id,
      text,
      ts,
    });
    team.slack.callers.splice(0);
    yield* deliverAndTake(
      team,
      slackEvents.reaction(team.slack.teams.test.id, {
        type: "reaction_added",
        user: team.slack.people.linus.id,
        reaction: "eyes",
        channel: general,
        ts,
      }),
    );
  });

const textsOf = (team: SlackTeam, linked: Linked, fetchSlack = team.fetchSlack) =>
  Effect.gen(function* () {
    return (yield* pageOf(team, linked, team.ada, fetchSlack))
      .map((message) => message.text)
      .filter((text) => text !== "");
  });

describe("a link's boundary", () => {
  it.live(
    "with SLACK_BOT=off, after a rollback with the bot in the channel: read with a person's token, as before",
    () =>
      withSlackTeam(
        (team) =>
          Effect.gen(function* () {
            const linked = yield* setUp(team);
            assert.include(team.slack.membersOf(general), botUserOf(team));
            const off = team.withSetUp(fakeSlackSetUp);
            yield* relink(team, linked, off.fetchSlack);
            const [reader, ...more] = callersOf(team, "conversations.history");
            assert.include(peopleInGeneral(team), reader);
            assert.deepStrictEqual(more, []);
            assert.deepStrictEqual(botCalls(team), []);
          }),
        botOn,
      ),
    timeout * 2,
  );

  it.live(
    "the bot in the channel reads it first",
    () =>
      withSlackTeam(
        (team) =>
          Effect.gen(function* () {
            const linked = yield* setUp(team);
            yield* relink(team, linked);
            assert.deepStrictEqual(callersOf(team, "conversations.history"), [botUserOf(team)]);
            assert.isNull((yield* generalRow(team)).attention);
          }),
        botOn,
      ),
    timeout * 2,
  );

  it.live(
    "a bot no longer in the channel in Slack is noted out (no removal) and a person reads it in the same run",
    () =>
      withSlackTeam(
        (team) =>
          Effect.gen(function* () {
            const linked = yield* setUp(team);
            leaveQuietly(team, general, botUserOf(team));
            yield* relink(team, linked);
            const [first, second] = callersOf(team, "conversations.history");
            assert.strictEqual(first, botUserOf(team));
            assert.include(peopleInGeneral(team), second);
            assert.isNull((yield* generalRow(team)).attention);
            // Not a person's removal: Zeke puts it back in the public channel.
            assert.notStrictEqual((yield* generalRow(team)).bot, "removed");
            assert.include(team.slack.membersOf(general), botUserOf(team));
          }),
        botOn,
      ),
    timeout * 2,
  );

  it.live(
    "Slack's rate limit on the bot's read pauses the boundary reads, and no person's token is tried",
    () =>
      withSlackTeam(
        (team) =>
          Effect.gen(function* () {
            const linked = yield* setUp(team);
            team.slack.rateLimitNext("conversations.history", 30);
            yield* relink(team, linked);
            assert.deepStrictEqual(callersOf(team, "conversations.history"), [botUserOf(team)]);
            assert.strictEqual((yield* generalRow(team)).attention, "not-read");
            // The sweep skips the paused workspace: still no call.
            yield* team.slackService.sweep;
            assert.deepStrictEqual(callersOf(team, "conversations.history"), [botUserOf(team)]);
          }),
        botOn,
      ),
    timeout * 2,
  );
});

describe("live reads", () => {
  it.live(
    "with SLACK_BOT=off, after a rollback with the bot in the channel: a reaction's message is read with a person's token",
    () =>
      withSlackTeam(
        (team) =>
          Effect.gen(function* () {
            const linked = yield* setUp(team);
            const off = team.withSetUp(fakeSlackSetUp);
            team.slack.callers.splice(0);
            const ts = liveTs();
            team.slack.addMessage(general, {
              type: "message",
              user: team.slack.people.ada.id,
              text: "Seen through a reaction",
              ts,
            });
            const response = yield* off.fetchSlack(
              slackEventsPath,
              yield* signedEventRequest(
                slackEvents.reaction(team.slack.teams.test.id, {
                  type: "reaction_added",
                  user: team.slack.people.linus.id,
                  reaction: "eyes",
                  channel: general,
                  ts,
                }),
              ),
            );
            assert.strictEqual(response.status, 200);
            yield* onDatabase(team.database, makeSlackEventsDueForTests(team.workspaceId));
            yield* off.service.takeEvents(team.queued.splice(0));
            assert.deepStrictEqual(callersOf(team, "conversations.history"), [
              team.slack.people.ada.id,
            ]);
            assert.deepStrictEqual(botCalls(team), []);
            assert.include(yield* textsOf(team, linked, off.fetchSlack), "Seen through a reaction");
          }),
        botOn,
      ),
    timeout * 2,
  );

  it.live(
    "a reaction's message Zeke never saw is read as the bot first (liveMessageAt)",
    () =>
      withSlackTeam(
        (team) =>
          Effect.gen(function* () {
            const linked = yield* setUp(team);
            yield* reactOnUnseen(team, "Read as the bot");
            assert.deepStrictEqual(callersOf(team, "conversations.history"), [botUserOf(team)]);
            assert.include(yield* textsOf(team, linked), "Read as the bot");
          }),
        botOn,
      ),
    timeout * 2,
  );

  it.live(
    "a bot whose token Slack ended is marked revoked and a person reads it in the same run",
    () =>
      withSlackTeam(
        (team) =>
          Effect.gen(function* () {
            const linked = yield* setUp(team);
            team.slack.revokeToken(team.slack.botTokenOf(team.slack.teams.test.id) ?? "");
            yield* reactOnUnseen(team, "Read after the bot");
            assert.deepStrictEqual(callersOf(team, "conversations.history"), [
              botUserOf(team),
              team.slack.people.ada.id,
            ]);
            assert.include(yield* textsOf(team, linked), "Read after the bot");
            // Revoked: the next read never asks the bot.
            yield* reactOnUnseen(team, "Read by a person only");
            assert.deepStrictEqual(callersOf(team, "conversations.history"), [
              team.slack.people.ada.id,
            ]);
          }),
        botOn,
      ),
    timeout * 2,
  );

  it.live(
    "a bot out of the channel in Slack is noted out, a person reads it, and the next read is a person's",
    () =>
      withSlackTeam(
        (team) =>
          Effect.gen(function* () {
            const linked = yield* setUp(team);
            leaveQuietly(team, general, botUserOf(team));
            yield* reactOnUnseen(team, "Bot not there");
            assert.deepStrictEqual(callersOf(team, "conversations.history"), [
              botUserOf(team),
              team.slack.people.ada.id,
            ]);
            assert.include(yield* textsOf(team, linked), "Bot not there");
            assert.strictEqual((yield* generalRow(team)).bot, "adding");
            yield* reactOnUnseen(team, "A person reads it");
            assert.deepStrictEqual(callersOf(team, "conversations.history"), [
              team.slack.people.ada.id,
            ]);
          }),
        botOn,
      ),
    timeout * 2,
  );

  it.live(
    "Slack's rate limit on the bot's read waits for the pause, with no person's token tried",
    () =>
      withSlackTeam(
        (team) =>
          Effect.gen(function* () {
            yield* setUp(team);
            team.slack.rateLimitNext("conversations.history", 30);
            yield* reactOnUnseen(team, "Waits");
            assert.deepStrictEqual(callersOf(team, "conversations.history"), [botUserOf(team)]);
            // Tried again while the pause runs: no call at all.
            yield* onDatabase(team.database, makeSlackEventsDueForTests(team.workspaceId));
            yield* team.takeQueued();
            assert.deepStrictEqual(callersOf(team, "conversations.history"), [botUserOf(team)]);
          }),
        botOn,
      ),
    timeout * 2,
  );
});

describe("the history copy", () => {
  it.live(
    "a newly linked channel's history is read as the bot once it is in, people's tokens untouched",
    () =>
      withSlackTeam(
        (team) =>
          Effect.gen(function* () {
            yield* setUp(team);
            const teamId = team.slack.teams.test.id;
            const { ada, linus } = team.slack.people;
            const hour = Math.floor(Date.now() / 1000) - 3600;
            team.slack.addChannel({
              id: design,
              teamId,
              name: "design",
              members: [ada.id, linus.id],
            });
            for (const [index, text] of ["First idea", "Second idea", "Third idea"].entries()) {
              team.slack.addMessage(design, {
                type: "message",
                user: ada.id,
                text,
                ts: `${hour + index}.000100`,
              });
            }
            yield* team.fetchSlack(
              workspaceSlackRefreshPath(team.workspaceId),
              jsonRequest("POST", team.ada.token, {}),
            );
            const linked = yield* linkNew(team, "design");
            assert.include(team.slack.membersOf(design), botUserOf(team));
            team.slack.callers.splice(0);
            yield* team.takeHistory();
            const reads = [
              ...callersOf(team, "conversations.history"),
              ...callersOf(team, "conversations.replies"),
            ];
            assert.isAbove(reads.length, 0);
            assert.deepStrictEqual(new Set(reads), new Set([botUserOf(team)]));
            assert.deepStrictEqual(yield* textsOf(team, linked), [
              "First idea",
              "Second idea",
              "Third idea",
            ]);
          }),
        botOn,
      ),
    timeout * 3,
  );
});

describe("the lost-post read", () => {
  it.live(
    "a bot post whose answer was lost is looked for with the bot's token once a page, never twice",
    () =>
      withSlackTeam(
        (team) =>
          Effect.gen(function* () {
            const linked = yield* setUp(team);
            team.slack.loseAnswerNext("chat.postMessage");
            const saved = yield* expectJson(
              yield* team.fetchSlack(
                channelMessagesPath(team.workspaceId, linked.channelId),
                jsonRequest("POST", team.grace.token, {
                  clientMessageId: crypto.randomUUID(),
                  text: "Lost through the bot",
                }),
              ),
              200,
              MessageSent,
            );
            yield* team.takeOutbound();
            const jobs = () => onDatabase(team.database, slackJobsForTests(team.workspaceId));
            assert.strictEqual((yield* jobs())[0]?.poster, "bot");
            team.slack.callers.splice(0);
            yield* onDatabase(team.database, makeSlackJobsDueForTests(team.workspaceId));
            team.outbound.push(...(yield* jobs()).map((job) => job.id));
            yield* team.takeOutbound();
            assert.deepStrictEqual(callersOf(team, "conversations.history"), [botUserOf(team)]);
            assert.isDefined(
              yield* onDatabase(team.database, slackTsOfMessageForTests(saved.message.id)),
            );
          }),
        botOn,
      ),
    timeout * 2,
  );

  it.live(
    "a person's post whose answer was lost is looked for as the bot first, and found",
    () =>
      withSlackTeam(
        (team) =>
          Effect.gen(function* () {
            const linked = yield* setUp(team);
            team.slack.loseAnswerNext("chat.postMessage");
            const saved = yield* expectJson(
              yield* team.fetchSlack(
                channelMessagesPath(team.workspaceId, linked.channelId),
                jsonRequest("POST", team.linus.token, {
                  clientMessageId: crypto.randomUUID(),
                  text: "Lost on the way",
                }),
              ),
              200,
              MessageSent,
            );
            yield* team.takeOutbound();
            const jobs = () => onDatabase(team.database, slackJobsForTests(team.workspaceId));
            assert.strictEqual((yield* jobs())[0]?.state, "unknown");
            team.slack.callers.splice(0);
            yield* onDatabase(team.database, makeSlackJobsDueForTests(team.workspaceId));
            team.outbound.push(...(yield* jobs()).map((job) => job.id));
            yield* team.takeOutbound();
            assert.deepStrictEqual(callersOf(team, "conversations.history"), [botUserOf(team)]);
            assert.isDefined(
              yield* onDatabase(team.database, slackTsOfMessageForTests(saved.message.id)),
            );
            assert.lengthOf(
              team.slack.written.filter((entry) => entry.method === "chat.postMessage"),
              1,
            );
          }),
        botOn,
      ),
    timeout * 2,
  );

  it.live(
    "with the bot out of the channel in Slack: noted out, and the author's token finds it in the same run",
    () =>
      withSlackTeam(
        (team) =>
          Effect.gen(function* () {
            const linked = yield* setUp(team);
            team.slack.loseAnswerNext("chat.postMessage");
            const saved = yield* expectJson(
              yield* team.fetchSlack(
                channelMessagesPath(team.workspaceId, linked.channelId),
                jsonRequest("POST", team.linus.token, {
                  clientMessageId: crypto.randomUUID(),
                  text: "Lost again",
                }),
              ),
              200,
              MessageSent,
            );
            yield* team.takeOutbound();
            leaveQuietly(team, general, botUserOf(team));
            team.slack.callers.splice(0);
            const jobs = () => onDatabase(team.database, slackJobsForTests(team.workspaceId));
            yield* onDatabase(team.database, makeSlackJobsDueForTests(team.workspaceId));
            team.outbound.push(...(yield* jobs()).map((job) => job.id));
            yield* team.takeOutbound();
            assert.deepStrictEqual(callersOf(team, "conversations.history"), [
              botUserOf(team),
              team.slack.people.linus.id,
            ]);
            assert.isDefined(
              yield* onDatabase(team.database, slackTsOfMessageForTests(saved.message.id)),
            );
            assert.strictEqual((yield* generalRow(team)).bot, "adding");
          }),
        botOn,
      ),
    timeout * 2,
  );

  it.live(
    "with SLACK_BOT=off, after a rollback with the bot in the channel: looked for with the author's token alone",
    () =>
      withSlackTeam(
        (team) =>
          Effect.gen(function* () {
            const linked = yield* setUp(team);
            const off = team.withSetUp(fakeSlackSetUp);
            team.slack.loseAnswerNext("chat.postMessage");
            const saved = yield* expectJson(
              yield* off.fetchSlack(
                channelMessagesPath(team.workspaceId, linked.channelId),
                jsonRequest("POST", team.linus.token, {
                  clientMessageId: crypto.randomUUID(),
                  text: "Lost while off",
                }),
              ),
              200,
              MessageSent,
            );
            const jobs = () => onDatabase(team.database, slackJobsForTests(team.workspaceId));
            yield* off.service.takeOutbound(team.outbound.splice(0));
            team.slack.callers.splice(0);
            yield* onDatabase(team.database, makeSlackJobsDueForTests(team.workspaceId));
            yield* off.service.takeOutbound((yield* jobs()).map((job) => job.id));
            assert.deepStrictEqual(callersOf(team, "conversations.history"), [
              team.slack.people.linus.id,
            ]);
            assert.deepStrictEqual(botCalls(team), []);
            assert.isDefined(
              yield* onDatabase(team.database, slackTsOfMessageForTests(saved.message.id)),
            );
          }),
        botOn,
      ),
    timeout * 2,
  );
});

/** Slack's signed channel event, delivered to the events address. */
const sendEvent = (team: SlackTeam, event: Record<string, unknown>) =>
  Effect.gen(function* () {
    const response = yield* team.fetchSlack(
      slackEventsPath,
      yield* signedEventRequest(slackEvents.channel(team.slack.teams.test.id, event)),
    );
    assert.strictEqual(response.status, 200);
  });

/** A `message` event of hiring (private), delivered through `authorizations`. */
const hiringMessage = (
  team: SlackTeam,
  fields: Record<string, unknown> & { readonly ts: string },
  authorizations: ReadonlyArray<{ readonly userId: string; readonly isBot: boolean }>,
) => {
  const teamId = team.slack.teams.test.id;
  const event = slackEvents.message(teamId, hiring, { type: "message", ...fields });
  return {
    ...event,
    event: { ...event.event, channel_type: "group" },
    authorizations: authorizations.map((entry) => ({
      team_id: teamId,
      user_id: entry.userId,
      is_bot: entry.isBot,
      is_enterprise_install: false,
    })),
  };
};

/**
 * Slack's private hiring (Ada alone) is linked by Ada to a new private
 * Zeke channel, which only she is in, and the bot is invited with her
 * token. Then Ada leaves hiring in Slack: nobody who connected their
 * Slack is in it any more, only the bot. Linus (connected) and Grace
 * (not) were never in it, in Slack or in Zeke.
 */
const linkHiringThenLeave = (team: SlackTeam) =>
  Effect.gen(function* () {
    const teamId = team.slack.teams.test.id;
    const { ada } = team.slack.people;
    team.slack.addChannel({
      id: hiring,
      teamId,
      name: "hiring",
      isPrivate: true,
      members: [ada.id],
      messages: [boundary],
    });
    yield* team.fetchSlack(
      workspaceSlackRefreshPath(team.workspaceId),
      jsonRequest("POST", team.ada.token, {}),
    );
    const linked = yield* linkNew(team, "hiring");
    leaveQuietly(team, hiring, ada.id);
    yield* sendEvent(team, {
      type: "member_left_channel",
      user: ada.id,
      channel: hiring,
      channel_type: "G",
      team: teamId,
    });
    return linked;
  });

/** The hiring row as `session`'s tab shows it, or `undefined` when it is not listed. */
const hiringRow = (team: SlackTeam, session: TestSession, fetchSlack = team.fetchSlack) =>
  Effect.gen(function* () {
    return (yield* tabOf(team, session, fetchSlack)).find((entry) => entry.name === "hiring");
  });

describe("a private linked channel nobody connected is in", () => {
  it.live(
    "with the bot in it: no longer needs attention, Slack's deliveries through the bot are written once, and nobody new sees it",
    () =>
      withSlackTeam(
        (team) =>
          Effect.gen(function* () {
            yield* setUp(team);
            const linked = yield* linkHiringThenLeave(team);
            assert.deepStrictEqual(team.slack.membersOf(hiring), [botUserOf(team)]);
            // Listed as before: for Ada, who is in its Zeke channel; never for
            // Linus or Grace, whatever the bot's membership.
            const row = yield* hiringRow(team, team.ada);
            assert.isNull(row?.link?.attention);
            assert.strictEqual(row?.link?.bot, "in");
            assert.isUndefined(yield* hiringRow(team, team.linus));
            assert.isUndefined(yield* hiringRow(team, team.grace));
            const bot = { userId: botUserOf(team), isBot: true };
            const person = { userId: team.slack.people.ada.id, isBot: false };
            // Delivered through the bot's subscription alone.
            const first = {
              user: team.slack.people.ada.id,
              text: "Only the bot sees this",
              ts: liveTs(),
            };
            yield* deliverAndTake(team, hiringMessage(team, first, [bot]));
            // Through both subscriptions under two event ids, and in one
            // delivery naming both (with Slack's retry of it).
            const second = { user: team.slack.people.ada.id, text: "Seen twice", ts: liveTs() };
            const third = {
              user: team.slack.people.ada.id,
              text: "One delivery, two readers",
              ts: liveTs(),
            };
            const both = hiringMessage(team, third, [person, bot]);
            yield* deliverAndTake(
              team,
              hiringMessage(team, second, [person]),
              hiringMessage(team, second, [bot]),
              both,
              both,
            );
            // The bot's own post, delivered through its own subscription: never new.
            yield* deliverAndTake(
              team,
              hiringMessage(
                team,
                {
                  subtype: "bot_message",
                  bot_id: fakeBotId(team.slack.teams.test.id),
                  username: "Someone",
                  text: "Ours",
                  ts: liveTs(),
                },
                [bot],
              ),
            );
            // Authorizations of a shape Zeke does not expect never drop the event.
            yield* deliverAndTake(team, {
              ...hiringMessage(
                team,
                { user: team.slack.people.ada.id, text: "Odd authorizations", ts: liveTs() },
                [],
              ),
              authorizations: "not a list",
            });
            assert.deepStrictEqual(yield* textsOf(team, linked), [
              "Only the bot sees this",
              "Seen twice",
              "One delivery, two readers",
              "Odd authorizations",
            ]);
            // A reaction's message Zeke never saw: only the bot can read it.
            const ts = liveTs();
            team.slack.addMessage(hiring, {
              type: "message",
              user: team.slack.people.ada.id,
              text: "Read by the bot alone",
              ts,
            });
            team.slack.callers.splice(0);
            yield* deliverAndTake(team, {
              ...slackEvents.reaction(team.slack.teams.test.id, {
                type: "reaction_added",
                user: team.slack.people.ada.id,
                reaction: "eyes",
                channel: hiring,
                ts,
              }),
              authorizations: [
                {
                  team_id: team.slack.teams.test.id,
                  user_id: botUserOf(team),
                  is_bot: true,
                  is_enterprise_install: false,
                },
              ],
            });
            assert.deepStrictEqual(callersOf(team, "conversations.history"), [botUserOf(team)]);
            assert.include(yield* textsOf(team, linked), "Read by the bot alone");
          }),
        botOn,
      ),
    timeout * 3,
  );

  it.live(
    "with SLACK_BOT=off, after a rollback with the bot still in it: as before, a delivery through the bot alone is skipped, and a person's is written",
    () =>
      withSlackTeam(
        (team) =>
          Effect.gen(function* () {
            yield* setUp(team);
            const linked = yield* linkHiringThenLeave(team);
            const off = team.withSetUp(fakeSlackSetUp);
            const callsBefore = botCalls(team).length;
            const row = yield* hiringRow(team, team.ada, off.fetchSlack);
            assert.strictEqual(row?.link?.attention, "no-member");
            assert.isUndefined(row?.link?.bot);
            assert.isUndefined(yield* hiringRow(team, team.linus, off.fetchSlack));
            assert.isUndefined(yield* hiringRow(team, team.grace, off.fetchSlack));
            // A reaction's message Zeke never saw: nobody may read it now.
            const ts = liveTs();
            team.slack.addMessage(hiring, {
              type: "message",
              user: team.slack.people.ada.id,
              text: "Unread while off",
              ts,
            });
            const response = yield* off.fetchSlack(
              slackEventsPath,
              yield* signedEventRequest(
                slackEvents.reaction(team.slack.teams.test.id, {
                  type: "reaction_added",
                  user: team.slack.people.ada.id,
                  reaction: "eyes",
                  channel: hiring,
                  ts,
                }),
              ),
            );
            assert.strictEqual(response.status, 200);
            yield* onDatabase(team.database, makeSlackEventsDueForTests(team.workspaceId));
            yield* off.service.takeEvents(team.queued.splice(0));
            assert.notInclude(yield* textsOf(team, linked, off.fetchSlack), "Unread while off");
            // Slack still delivers its messages through the bot: none is written.
            const delivered = yield* off.fetchSlack(
              slackEventsPath,
              yield* signedEventRequest(
                hiringMessage(
                  team,
                  { user: team.slack.people.ada.id, text: "Delivered while off", ts: liveTs() },
                  [{ userId: botUserOf(team), isBot: true }],
                ),
              ),
            );
            assert.strictEqual(delivered.status, 200);
            yield* onDatabase(team.database, makeSlackEventsDueForTests(team.workspaceId));
            yield* off.service.takeEvents(team.queued.splice(0));
            assert.notInclude(yield* textsOf(team, linked, off.fetchSlack), "Delivered while off");
            assert.isTrue(
              team.logLines.some((line) =>
                line.includes(
                  "A message delivered through Zeke Sync alone, with the bot off, was skipped.",
                ),
              ),
            );
            // Ada joins it again in Slack, Zeke not knowing yet: her own
            // delivery is written, as before the bot.
            team.slack.changeChannel(hiring, {
              members: [...team.slack.membersOf(hiring), team.slack.people.ada.id],
            });
            const throughAda = yield* off.fetchSlack(
              slackEventsPath,
              yield* signedEventRequest(
                hiringMessage(
                  team,
                  { user: team.slack.people.ada.id, text: "Through Ada while off", ts: liveTs() },
                  [{ userId: team.slack.people.ada.id, isBot: false }],
                ),
              ),
            );
            assert.strictEqual(throughAda.status, 200);
            yield* onDatabase(team.database, makeSlackEventsDueForTests(team.workspaceId));
            yield* off.service.takeEvents(team.queued.splice(0));
            assert.include(yield* textsOf(team, linked, off.fetchSlack), "Through Ada while off");
            // Authorizations that do not read count as not the bot's alone: written.
            const odd = yield* off.fetchSlack(
              slackEventsPath,
              yield* signedEventRequest({
                ...hiringMessage(
                  team,
                  { user: team.slack.people.ada.id, text: "Odd while off", ts: liveTs() },
                  [],
                ),
                authorizations: [{ is_bot: "yes" }],
              }),
            );
            assert.strictEqual(odd.status, 200);
            yield* onDatabase(team.database, makeSlackEventsDueForTests(team.workspaceId));
            yield* off.service.takeEvents(team.queued.splice(0));
            assert.include(yield* textsOf(team, linked, off.fetchSlack), "Odd while off");
            assert.strictEqual(botCalls(team).length, callsBefore);
          }),
        botOn,
      ),
    timeout * 3,
  );

  it.live(
    "with the settings file from before the bot: it needs attention, and is listed, as before",
    () =>
      withSlackTeam((team) =>
        Effect.gen(function* () {
          yield* setUp(team, { bot: false });
          yield* linkHiringThenLeave(team);
          const row = yield* hiringRow(team, team.ada);
          assert.strictEqual(row?.link?.attention, "no-member");
          assert.isUndefined(row?.link?.bot);
          assert.isUndefined(yield* hiringRow(team, team.linus));
          assert.isUndefined(yield* hiringRow(team, team.grace));
          assert.deepStrictEqual(botCalls(team), []);
        }),
      ),
    timeout * 2,
  );
});

const dana = "U0000DAN01";

describe("a message's author, read as the bot", () => {
  it.live(
    "in a private channel only the bot is in: an author Zeke never read is read as the bot, and no email is kept",
    () =>
      withSlackTeam(
        (team) =>
          Effect.gen(function* () {
            yield* setUp(team);
            const linked = yield* linkHiringThenLeave(team);
            // Dana's email is Grace's sign-in email: a token that saw it
            // would match them.
            team.slack.addUser({
              id: dana,
              teamId: team.slack.teams.test.id,
              realName: "Dana Okafor",
              email: team.grace.user.email,
              emailConfirmed: true,
            });
            team.slack.callers.splice(0);
            yield* deliverAndTake(
              team,
              hiringMessage(team, { user: dana, text: "From Dana", ts: liveTs() }, [
                { userId: botUserOf(team), isBot: true },
              ]),
            );
            assert.deepStrictEqual(callersOf(team, "users.info"), [botUserOf(team)]);
            const shown = (yield* pageOf(team, linked, team.ada)).find(
              (message) => message.text === "From Dana",
            );
            assert.strictEqual(shown?.slackAuthor?.name, "Dana Okafor");
            assert.isNull(shown?.author);
          }),
        botOn,
      ),
    timeout * 2,
  );

  it.live(
    "an app's message is read with bots.info as the bot",
    () =>
      withSlackTeam(
        (team) =>
          Effect.gen(function* () {
            yield* setUp(team);
            const linked = yield* linkHiringThenLeave(team);
            team.slack.addBot({ id: "B0000NOR01", appId: "A0000NOR01", name: "Northwind Alerts" });
            team.slack.callers.splice(0);
            yield* deliverAndTake(
              team,
              hiringMessage(
                team,
                {
                  subtype: "bot_message",
                  bot_id: "B0000NOR01",
                  text: "Deploy finished",
                  ts: liveTs(),
                },
                [{ userId: botUserOf(team), isBot: true }],
              ),
            );
            assert.deepStrictEqual(callersOf(team, "bots.info"), [botUserOf(team)]);
            const shown = (yield* pageOf(team, linked, team.ada)).find(
              (message) => message.text === "Deploy finished",
            );
            assert.strictEqual(shown?.slackAuthor?.name, "Northwind Alerts");
            assert.strictEqual(shown?.slackAuthor?.kind, "app");
          }),
        botOn,
      ),
    timeout * 2,
  );

  it.live(
    "with SLACK_BOT=off, after a rollback: an author is read with a person's token, as before",
    () =>
      withSlackTeam(
        (team) =>
          Effect.gen(function* () {
            const linked = yield* setUp(team);
            const off = team.withSetUp(fakeSlackSetUp);
            team.slack.addUser({
              id: dana,
              teamId: team.slack.teams.test.id,
              realName: "Dana Okafor",
            });
            team.slack.changeChannel(general, {
              members: [...team.slack.membersOf(general), dana],
            });
            team.slack.callers.splice(0);
            const callsBefore = botCalls(team).length;
            const response = yield* off.fetchSlack(
              slackEventsPath,
              yield* signedEventRequest(
                slackEvents.message(team.slack.teams.test.id, general, {
                  type: "message",
                  user: dana,
                  text: "Dana while off",
                  ts: liveTs(),
                }),
              ),
            );
            assert.strictEqual(response.status, 200);
            yield* onDatabase(team.database, makeSlackEventsDueForTests(team.workspaceId));
            yield* off.service.takeEvents(team.queued.splice(0));
            assert.deepStrictEqual(callersOf(team, "users.info"), [team.slack.people.ada.id]);
            assert.strictEqual(botCalls(team).length, callsBefore);
            assert.include(yield* textsOf(team, linked, off.fetchSlack), "Dana while off");
          }),
        botOn,
      ),
    timeout * 2,
  );
});

describe("a message whose author nobody can read", () => {
  it.live(
    "is kept under a Slack user, whom the next read of Slack's people names and matches",
    () =>
      withSlackTeam(
        (team) =>
          Effect.gen(function* () {
            yield* setUp(team);
            const linked = yield* linkHiringThenLeave(team);
            team.slack.refuseCalls("users.info", "user_not_found");
            yield* deliverAndTake(
              team,
              hiringMessage(team, { user: dana, text: "Unread author", ts: liveTs() }, [
                { userId: botUserOf(team), isBot: true },
              ]),
            );
            const before = (yield* pageOf(team, linked, team.ada)).find(
              (message) => message.text === "Unread author",
            );
            assert.strictEqual(before?.slackAuthor?.name, "Slack user");
            assert.isNull(before?.author);
            // Slack answers again, and Dana's email is Grace's: the next read
            // of Slack's people (here Refresh) names her, and the authors'
            // pass names and matches her message.
            team.slack.refuseCalls("users.info", null);
            team.slack.addUser({
              id: dana,
              teamId: team.slack.teams.test.id,
              realName: "Dana Okafor",
              email: team.grace.user.email,
              emailConfirmed: true,
            });
            const refreshed = yield* team.fetchSlack(
              workspaceSlackRefreshPath(team.workspaceId),
              jsonRequest("POST", team.ada.token, {}),
            );
            assert.strictEqual(refreshed.status, 200);
            yield* team.takeAuthors();
            const after = (yield* pageOf(team, linked, team.ada)).find(
              (message) => message.text === "Unread author",
            );
            assert.deepInclude(after?.author ?? {}, { userId: team.grace.user.id });
          }),
        botOn,
      ),
    timeout * 3,
  );

  it.live(
    "with SLACK_BOT=off: skipped, as before the bot",
    () =>
      withSlackTeam(
        (team) =>
          Effect.gen(function* () {
            const linked = yield* setUp(team);
            const off = team.withSetUp(fakeSlackSetUp);
            team.slack.refuseCalls("users.info", "user_not_found");
            const response = yield* off.fetchSlack(
              slackEventsPath,
              yield* signedEventRequest(
                slackEvents.message(team.slack.teams.test.id, general, {
                  type: "message",
                  user: dana,
                  text: "Unread while off",
                  ts: liveTs(),
                }),
              ),
            );
            assert.strictEqual(response.status, 200);
            yield* onDatabase(team.database, makeSlackEventsDueForTests(team.workspaceId));
            yield* off.service.takeEvents(team.queued.splice(0));
            assert.notInclude(yield* textsOf(team, linked, off.fetchSlack), "Unread while off");
            assert.isTrue(
              team.logLines.some((line) =>
                line.includes("A Slack message with no author Zeke can read was skipped."),
              ),
            );
          }),
        botOn,
      ),
    timeout * 2,
  );
});

/** Dana's message in hiring, delivered through the bot. */
const fromDana = (team: SlackTeam, text: string) =>
  deliverAndTake(
    team,
    hiringMessage(team, { user: dana, text, ts: liveTs() }, [
      { userId: botUserOf(team), isBot: true },
    ]),
  );

/** The Slack author's name of the message with `text`, as Ada reads it. */
const authorNameOf = (team: SlackTeam, linked: Linked, text: string) =>
  Effect.gen(function* () {
    return (yield* pageOf(team, linked, team.ada)).find((message) => message.text === text)
      ?.slackAuthor?.name;
  });

describe("a Slack user not read yet", () => {
  it.live(
    "is read again an hour after the last try, and named by it",
    () =>
      withSlackTeam(
        (team) =>
          Effect.gen(function* () {
            yield* setUp(team);
            const linked = yield* linkHiringThenLeave(team);
            team.slack.refuseCalls("users.info", "user_not_found");
            yield* fromDana(team, "First");
            assert.strictEqual(yield* authorNameOf(team, linked, "First"), "Slack user");
            team.slack.refuseCalls("users.info", null);
            team.slack.addUser({
              id: dana,
              teamId: team.slack.teams.test.id,
              realName: "Dana Okafor",
            });
            // Within the hour: not asked again.
            team.slack.callers.splice(0);
            yield* fromDana(team, "Second");
            assert.deepStrictEqual(callersOf(team, "users.info"), []);
            assert.strictEqual(yield* authorNameOf(team, linked, "Second"), "Slack user");
            // An hour later: asked, and named; the authors' pass names the rest.
            yield* onDatabase(
              team.database,
              ageSlackPersonForTests(team.workspaceId, dana, 2 * 3600),
            );
            yield* fromDana(team, "Third");
            assert.deepStrictEqual(callersOf(team, "users.info"), [botUserOf(team)]);
            assert.strictEqual(yield* authorNameOf(team, linked, "Third"), "Dana Okafor");
            yield* team.takeAuthors();
            assert.strictEqual(yield* authorNameOf(team, linked, "First"), "Dana Okafor");
          }),
        botOn,
      ),
    timeout * 3,
  );

  it.live(
    "a read that fails again keeps them, and waits another hour",
    () =>
      withSlackTeam(
        (team) =>
          Effect.gen(function* () {
            yield* setUp(team);
            const linked = yield* linkHiringThenLeave(team);
            team.slack.refuseCalls("users.info", "user_not_found");
            yield* fromDana(team, "First");
            yield* onDatabase(
              team.database,
              ageSlackPersonForTests(team.workspaceId, dana, 2 * 3600),
            );
            team.slack.callers.splice(0);
            yield* fromDana(team, "Second");
            assert.deepStrictEqual(callersOf(team, "users.info"), [botUserOf(team)]);
            assert.strictEqual(yield* authorNameOf(team, linked, "Second"), "Slack user");
            team.slack.callers.splice(0);
            yield* fromDana(team, "Third");
            assert.deepStrictEqual(callersOf(team, "users.info"), []);
            assert.strictEqual(yield* authorNameOf(team, linked, "Third"), "Slack user");
          }),
        botOn,
      ),
    timeout * 3,
  );

  it.live(
    "a member whose own account is that Slack user is matched at once",
    () =>
      withSlackTeam(
        (team) =>
          Effect.gen(function* () {
            yield* setUp(team);
            const linked = yield* linkHiringThenLeave(team);
            const grace = "U0000GRA01";
            yield* connect(
              team,
              team.grace,
              { id: grace, teamId: team.slack.teams.test.id },
              { purpose: "own" },
            );
            team.slack.refuseCalls("users.info", "user_not_found");
            yield* deliverAndTake(
              team,
              hiringMessage(team, { user: grace, text: "Grace in Slack", ts: liveTs() }, [
                { userId: botUserOf(team), isBot: true },
              ]),
            );
            const shown = (yield* pageOf(team, linked, team.ada)).find(
              (message) => message.text === "Grace in Slack",
            );
            assert.deepInclude(shown?.author ?? {}, { userId: team.grace.user.id });
          }),
        botOn,
      ),
    timeout * 3,
  );
});

/** An unknown app's message in hiring, delivered through the bot. */
const appMessage = (team: SlackTeam, text: string) =>
  hiringMessage(team, { subtype: "bot_message", bot_id: "B0000UNK01", text, ts: liveTs() }, [
    { userId: botUserOf(team), isBot: true },
  ]);

describe("an app's message nobody can read", () => {
  it.live(
    "is skipped when Slack refused it, as before, with no retry",
    () =>
      withSlackTeam(
        (team) =>
          Effect.gen(function* () {
            yield* setUp(team);
            const linked = yield* linkHiringThenLeave(team);
            const results = yield* deliverAndTake(team, appMessage(team, "Unknown app"));
            assert.deepStrictEqual(callersOf(team, "bots.info").slice(-1), [botUserOf(team)]);
            assert.deepStrictEqual(
              results.map((result) => result.retryInSeconds),
              [null],
            );
            assert.notInclude(yield* textsOf(team, linked), "Unknown app");
          }),
        botOn,
      ),
    timeout * 2,
  );

  it.live(
    "is tried again later when nobody could ask Slack",
    () =>
      withSlackTeam(
        (team) =>
          Effect.gen(function* () {
            yield* setUp(team);
            yield* linkHiringThenLeave(team);
            // The bot is taken out too: nobody may read hiring now.
            leaveQuietly(team, hiring, botUserOf(team));
            yield* sendEvent(team, {
              type: "member_left_channel",
              user: botUserOf(team),
              channel: hiring,
              channel_type: "G",
              team: team.slack.teams.test.id,
            });
            const results = yield* deliverAndTake(team, appMessage(team, "Nobody to ask"));
            assert.lengthOf(results, 1);
            assert.isNotNull(results[0]?.retryInSeconds);
          }),
        botOn,
      ),
    timeout * 2,
  );
});

describe("a bot missing a scope", () => {
  it.live(
    "is not asked again for that method for a while: people's tokens read meanwhile",
    () =>
      withSlackTeam(
        (team) =>
          Effect.gen(function* () {
            // Approved without channels:history: its reads of general are refused.
            const linked = yield* setUp(team, {
              botScopes: fakeBotScopes.replace(",channels:history", ""),
            });
            assert.include(team.slack.membersOf(general), botUserOf(team));
            yield* reactOnUnseen(team, "First read");
            assert.deepStrictEqual(callersOf(team, "conversations.history"), [
              botUserOf(team),
              team.slack.people.ada.id,
            ]);
            yield* reactOnUnseen(team, "Second read");
            assert.deepStrictEqual(callersOf(team, "conversations.history"), [
              team.slack.people.ada.id,
            ]);
            const texts = yield* textsOf(team, linked);
            assert.include(texts, "First read");
            assert.include(texts, "Second read");
            assert.lengthOf(
              team.logLines.filter((line) =>
                line.includes("Zeke Sync lacks a scope for a Slack read"),
              ),
              1,
            );
          }),
        botOn,
      ),
    timeout * 2,
  );
});
