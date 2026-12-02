import { assert, describe, it } from "@effect/vitest";
import {
  ageSlackJobsForTests,
  makeSlackEventsDueForTests,
  makeSlackJobsDueForTests,
  setUserImageForTests,
  setUserNameForTests,
  slackInboxRowsForTests,
  slackJobsForTests,
  slackTsOfMessageForTests,
} from "@zeke/db/testing";
import {
  Channel,
  ChannelList,
  channelFilesPath,
  channelMembersPath,
  fileCompletePath,
  filePiecePath,
  FilePieceStored,
  FileUploadCompleted,
  FileUploadStarted,
  channelMessagesPath,
  MessagePage,
  MessageSent,
  messagePath,
  messageReactionPath,
  messageSlackRetryPath,
  SlackChannelLinked,
  SlackChannelsPage,
  SlackConnectFinished,
  SlackConnectStarted,
  slackAccountNeededRefusal,
  slackBotPostOffRefusal,
  slackPostedAsYouRefusal,
  slackEventsPath,
  SlackSyncRetried,
  joinChannelPath,
  leaveChannelPath,
  workspaceChannelsPath,
  workspaceMemberPath,
  workspaceSlackChannelsPath,
  workspaceSlackPath,
  workspaceSlackConnectPath,
  workspaceSlackLinkBotPath,
  workspaceSlackLinksPath,
  workspaceSlackAccountDisconnectPath,
} from "@zeke/shared";
import { slackBotUsername } from "@zeke/shared/slackBot";
import { slackIconsPathPrefix } from "@zeke/shared/slackIcons";
import { Effect } from "effect";
import type { SlackSetUp } from "../src/Slack.ts";
import {
  type FakeBotApproval,
  fakeAppId,
  fakeBotId,
  fakeBotUserId,
  fakeSlackSetUp,
  signedEventRequest,
  slackEvents,
} from "./fakeSlack.ts";
import {
  callback,
  pageCode,
  redirectUri,
  slackChangedFor,
  type SlackTeam,
  withSlackTeam,
} from "./slackTestTeam.ts";
import type { TestSession } from "./testBetterAuth.ts";
import {
  bearer,
  bodyText,
  expectJson,
  jsonHeaders,
  jsonRequest,
  onDatabase,
  timeout,
} from "./testRoutes.ts";

/**
 * Posting through the Zeke Sync bot for people without a connected Slack
 * account, against the local Postgres and the local stand-in for Slack:
 * who each write goes as (the poster, decided in the write and kept on
 * its job), the author's Zeke name and picture on every bot post, edits
 * and deletes with the token that posted, reactions that stay in Zeke,
 * Try again deciding again, a bot out of its channel joining once, and
 * the `bot` reason. First: with `SLACK_BOT=off` (the settings file from
 * before the bot, or a server rolled back with bot jobs and posts),
 * everything is as before the bot. People and texts are invented.
 */

const botOn: SlackSetUp = { ...fakeSlackSetUp, botOn: true };

const general = "C0000GEN01";
const design = "C0000DES01";
const hiring = "G0000HIR01";
const boundary = "1700000000.000100";

/** A picture on Google's picture host, as Google's sign-in stores one. */
const picture = "https://lh3.googleusercontent.com/a/example-picture=s96-c";

interface Linked {
  readonly channelId: string;
}

/** Connects as `session` with `person`'s Slack account, approving the bot when `bot` is given. */
const connect = (
  team: SlackTeam,
  session: TestSession,
  person: { readonly id: string; readonly teamId: string },
  options: {
    readonly purpose?: "workspace" | "own";
    readonly bot?: FakeBotApproval;
    readonly fetchSlack?: SlackTeam["fetchSlack"];
  } = {},
) =>
  Effect.gen(function* () {
    const fetchSlack = options.fetchSlack ?? team.fetchSlack;
    const started = yield* expectJson(
      yield* fetchSlack(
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
      yield* fetchSlack("/api/slack/connect/finish", jsonRequest("POST", session.token, { code })),
      200,
      SlackConnectFinished,
    );
  });

/**
 * Ada (owner) connects the workspace, approving Zeke Sync when `bot`;
 * Linus (member) connects his own Slack; Grace (admin) has none. The
 * Slack channel general (public) is linked to Zeke's general, and the
 * bot joins it; hiring (private, Ada and Linus) is there to link.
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
    team.slack.addChannel({
      id: design,
      teamId,
      name: "design",
      members: [ada.id, linus.id],
      messages: [boundary],
    });
    team.slack.addChannel({
      id: hiring,
      teamId,
      name: "hiring",
      isPrivate: true,
      members: [ada.id, linus.id],
      messages: [boundary],
    });
    yield* connect(team, team.ada, ada, options.bot === false ? {} : { bot: {} });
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
    return { channelId: linked.channelId } satisfies Linked;
  });

/** Links the private Slack channel hiring to a new Zeke channel as Ada. */
const linkHiring = (team: SlackTeam) =>
  Effect.gen(function* () {
    const page = yield* expectJson(
      yield* team.fetchSlack(workspaceSlackChannelsPath(team.workspaceId), {
        headers: bearer(team.ada.token),
      }),
      200,
      SlackChannelsPage,
    );
    const row = page.channels.find((channel) => channel.name === "hiring");
    const made = yield* expectJson(
      yield* team.fetchSlack(
        workspaceSlackLinksPath(team.workspaceId),
        jsonRequest("POST", team.ada.token, {
          slackChannelId: row?.id ?? "",
          target: { kind: "new" },
        }),
      ),
      200,
      SlackChannelLinked,
    );
    return { channelId: made.channelId } satisfies Linked;
  });

const send = (
  team: SlackTeam,
  linked: Linked,
  session: TestSession,
  text: string,
  reply: { readonly parentMessageId: string; readonly alsoInChannel?: boolean } | null = null,
  fetchSlack = team.fetchSlack,
) =>
  fetchSlack(
    channelMessagesPath(team.workspaceId, linked.channelId),
    jsonRequest("POST", session.token, {
      clientMessageId: crypto.randomUUID(),
      text,
      ...(reply === null ? {} : reply),
    }),
  );

const sent = (team: SlackTeam, linked: Linked, session: TestSession, text: string) =>
  Effect.gen(function* () {
    return (yield* expectJson(yield* send(team, linked, session, text), 200, MessageSent)).message;
  });

const editRequest = (
  team: SlackTeam,
  linked: Linked,
  session: TestSession,
  messageId: string,
  text: string,
  fetchSlack = team.fetchSlack,
) =>
  fetchSlack(
    messagePath(team.workspaceId, linked.channelId, messageId),
    jsonRequest("PATCH", session.token, { text }),
  );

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

const reactRequest = (
  team: SlackTeam,
  linked: Linked,
  session: TestSession,
  messageId: string,
  fetchSlack = team.fetchSlack,
) =>
  fetchSlack(
    messageReactionPath(team.workspaceId, linked.channelId, messageId, "👍"),
    jsonRequest("PUT", session.token, {}),
  );

const retryRequest = (
  team: SlackTeam,
  linked: Linked,
  session: TestSession,
  messageId: string,
  fetchSlack = team.fetchSlack,
) =>
  fetchSlack(
    messageSlackRetryPath(team.workspaceId, linked.channelId, messageId),
    jsonRequest("POST", session.token, {}),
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

/** Runs every job still to do, made due first, `rounds` times. */
const runJobs = (team: SlackTeam, rounds = 1, service = team.slackService) =>
  Effect.gen(function* () {
    for (let round = 0; round < rounds; round += 1) {
      const due = yield* onDatabase(team.database, makeSlackJobsDueForTests(team.workspaceId));
      team.outbound.splice(0);
      if (due.length === 0) {
        return;
      }
      yield* service.takeOutbound(due);
    }
  });

const writesOf = (team: SlackTeam, method: string) =>
  team.slack.written.filter((entry) => entry.method === method);

const botUserOf = (team: SlackTeam) => fakeBotUserId(team.slack.teams.test.id);

/** Every call made with the bot's token, by method. */
const botCalls = (team: SlackTeam) =>
  team.slack.callers.filter((call) => call.userId === botUserOf(team)).map((call) => call.method);

/** The newest page of the channel as `session` reads it: each message's raw JSON too. */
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
    const raw = yield* bodyText(response.clone());
    const page = yield* expectJson(response, 200, MessagePage);
    return { messages: page.messages, raw };
  });

/** The keys a page's message may carry, as before the bot. */
const keysOf = (raw: string) => {
  const page: unknown = JSON.parse(raw);
  const messages: unknown =
    typeof page === "object" && page !== null ? Reflect.get(page, "messages") : undefined;
  return new Set(
    Array.isArray(messages)
      ? messages.flatMap((message: unknown) =>
          typeof message === "object" && message !== null ? Object.keys(message) : [],
        )
      : [],
  );
};

/** Disconnects `session`'s own Slack account. */
const disconnectOwn = (team: SlackTeam, session: TestSession) =>
  Effect.gen(function* () {
    const response = yield* team.fetchSlack(
      workspaceSlackAccountDisconnectPath(team.workspaceId),
      jsonRequest("POST", session.token, {}),
    );
    assert.strictEqual(response.status, 200);
  });

/** Puts the Slack user in (`on`) or out of the Slack channel, as Slack holds it. */
const setMember = (team: SlackTeam, slackChannelId: string, slackUserId: string, on: boolean) => {
  const others = team.slack.membersOf(slackChannelId).filter((member) => member !== slackUserId);
  team.slack.changeChannel(slackChannelId, { members: on ? [...others, slackUserId] : others });
};

/** Slack's signed channel event, delivered to the events address. */
const sendEvent = (team: SlackTeam, event: Record<string, unknown>) =>
  Effect.gen(function* () {
    const response = yield* team.fetchSlack(
      slackEventsPath,
      yield* signedEventRequest(slackEvents.channel(team.slack.teams.test.id, event)),
    );
    assert.strictEqual(response.status, 200);
  });

/** The bot's identity as a post's form carries it. */
const identityOf = (form: Readonly<Record<string, string>> | undefined) => ({
  username: form?.["username"],
  iconUrl: form?.["icon_url"],
});

describe("with SLACK_BOT=off", () => {
  it.live(
    "and the settings file from before the bot: people without an account are refused as before, and nothing new is on the wire",
    () =>
      withSlackTeam((team) =>
        Effect.gen(function* () {
          const linked = yield* setUp(team, { bot: false });
          const before = yield* sent(team, linked, team.linus, "Hello from Linus");
          // Grace has no account: every write is refused with today's words.
          assert.strictEqual(
            yield* refusalOf(yield* send(team, linked, team.grace, "Hello from Grace")),
            slackAccountNeededRefusal,
          );
          assert.strictEqual(
            yield* refusalOf(yield* reactRequest(team, linked, team.grace, before.id)),
            slackAccountNeededRefusal,
          );
          yield* runJobs(team);
          const [post] = writesOf(team, "chat.postMessage");
          assert.strictEqual(post?.userId, team.slack.people.linus.id);
          assert.deepStrictEqual(identityOf(post?.form), {
            username: undefined,
            iconUrl: undefined,
          });
          // Linus disconnects: changing his message is refused as before.
          yield* disconnectOwn(team, team.linus);
          assert.strictEqual(
            yield* refusalOf(yield* editRequest(team, linked, team.linus, before.id, "Changed")),
            slackAccountNeededRefusal,
          );
          assert.strictEqual(
            yield* refusalOf(yield* deleteRequest(team, linked, team.linus, before.id)),
            slackAccountNeededRefusal,
          );
          const jobsNow = yield* jobs(team);
          assert.deepStrictEqual(
            jobsNow.map((job) => job.poster),
            ["person"],
          );
          assert.deepStrictEqual(botCalls(team), []);
          const { raw } = yield* pageOf(team, linked, team.ada);
          for (const key of keysOf(raw)) {
            assert.notInclude(["poster", "postedBy", "bot", "botPosts"], key);
          }
          assert.notInclude(raw, "Zeke Sync");
        }),
      ),
    timeout * 2,
  );

  it.live(
    "after a rollback with the bot approved: no bot post is chosen, queued bot jobs fail as bot with no call, and bot posts are not changed",
    () =>
      withSlackTeam(
        (team) =>
          Effect.gen(function* () {
            const linked = yield* setUp(team);
            // While on: Grace posts through the bot, and another post waits.
            const posted = yield* sent(team, linked, team.grace, "Through the bot");
            yield* runJobs(team);
            const waiting = yield* sent(team, linked, team.grace, "Still waiting");
            const callsBefore = botCalls(team).length;
            // Rolled back to off, on the same database.
            const off = team.withSetUp(fakeSlackSetUp);
            assert.strictEqual(
              yield* refusalOf(
                yield* send(team, linked, team.grace, "Again", null, off.fetchSlack),
              ),
              slackAccountNeededRefusal,
            );
            assert.strictEqual(
              yield* refusalOf(
                yield* editRequest(team, linked, team.grace, posted.id, "Changed", off.fetchSlack),
              ),
              slackBotPostOffRefusal,
            );
            assert.strictEqual(
              yield* refusalOf(
                yield* deleteRequest(team, linked, team.grace, posted.id, off.fetchSlack),
              ),
              slackBotPostOffRefusal,
            );
            assert.strictEqual(
              yield* refusalOf(
                yield* reactRequest(team, linked, team.grace, posted.id, off.fetchSlack),
              ),
              slackAccountNeededRefusal,
            );
            // The queued bot post goes nowhere and says why; no call as the bot.
            yield* runJobs(team, 1, off.service);
            assert.strictEqual(botCalls(team).length, callsBefore);
            const failed = (yield* jobs(team)).find((job) => job.messageId === waiting.id);
            assert.strictEqual(failed?.state, "failed");
            assert.strictEqual(failed?.failure, "bot");
            const { messages } = yield* pageOf(team, linked, team.grace, off.fetchSlack);
            const shown = messages.find((message) => message.id === waiting.id);
            assert.strictEqual(shown?.slackNotSentReason, "bot");
            // Try again without an account is refused as before.
            assert.strictEqual(
              yield* refusalOf(
                yield* retryRequest(team, linked, team.grace, waiting.id, off.fetchSlack),
              ),
              slackAccountNeededRefusal,
            );
            // Grace connects her own account: Try again posts it as her, never as the bot.
            team.slack.addUser({
              id: "U0000GRA01",
              teamId: team.slack.teams.test.id,
              realName: "Grace Example",
            });
            const grace = { id: "U0000GRA01", teamId: team.slack.teams.test.id };
            setMember(team, general, grace.id, true);
            yield* connect(team, team.grace, grace, { purpose: "own", fetchSlack: off.fetchSlack });
            yield* expectJson(
              yield* retryRequest(team, linked, team.grace, waiting.id, off.fetchSlack),
              200,
              SlackSyncRetried,
            );
            yield* runJobs(team, 1, off.service);
            const last = writesOf(team, "chat.postMessage").at(-1);
            assert.strictEqual(last?.userId, grace.id);
            assert.isUndefined(last?.form["username"]);
            // Connected now, she still cannot change her bot post while the
            // bot is off: refused before Zeke changes anything, no job made.
            const jobsBefore = (yield* jobs(team)).length;
            for (const refused of [
              yield* editRequest(team, linked, team.grace, posted.id, "Changed", off.fetchSlack),
              yield* deleteRequest(team, linked, team.grace, posted.id, off.fetchSlack),
            ]) {
              assert.strictEqual(yield* refusalOf(refused), slackBotPostOffRefusal);
            }
            assert.lengthOf(yield* jobs(team), jobsBefore);
            const { messages: after } = yield* pageOf(team, linked, team.grace, off.fetchSlack);
            assert.strictEqual(
              after.find((message) => message.id === posted.id)?.text,
              "Through the bot",
            );
            assert.strictEqual(botCalls(team).length, callsBefore);
          }),
        botOn,
      ),
    timeout * 3,
  );
});

describe("with SLACK_BOT=off, Try again", () => {
  it.live(
    "still holds a post that may have gone under another account, for someone who may no longer post",
    () =>
      withSlackTeam((team) =>
        Effect.gen(function* () {
          yield* setUp(team, { bot: false });
          // A public Zeke channel linked to Slack's design, which Linus joins.
          const made = yield* expectJson(
            yield* team.fetchSlack(
              workspaceChannelsPath(team.workspaceId),
              jsonRequest("POST", team.ada.token, { name: "design", visibility: "public" }),
            ),
            200,
            Channel,
          );
          const joined = yield* team.fetchSlack(
            joinChannelPath(team.workspaceId, made.id),
            jsonRequest("POST", team.linus.token, {}),
          );
          assert.strictEqual(joined.status, 200);
          const page = yield* expectJson(
            yield* team.fetchSlack(workspaceSlackChannelsPath(team.workspaceId), {
              headers: bearer(team.ada.token),
            }),
            200,
            SlackChannelsPage,
          );
          const row = page.channels.find((channel) => channel.name === "design");
          yield* expectJson(
            yield* team.fetchSlack(
              workspaceSlackLinksPath(team.workspaceId),
              jsonRequest("POST", team.ada.token, {
                slackChannelId: row?.id ?? "",
                target: { kind: "existing", channelId: made.id },
              }),
            ),
            200,
            SlackChannelLinked,
          );
          const linked: Linked = { channelId: made.id };
          // His post's answer is lost, and it is given up while it may have gone.
          team.slack.loseAnswerNext("chat.postMessage");
          const lost = yield* sent(team, linked, team.linus, "Maybe in Slack");
          yield* runJobs(team);
          yield* onDatabase(team.database, ageSlackJobsForTests(team.workspaceId, 600));
          team.slack.refuseCalls("conversations.history", "internal_error");
          yield* runJobs(team);
          team.slack.refuseCalls("conversations.history", null);
          assert.strictEqual((yield* jobs(team))[0]?.failure, "unavailable");
          // He connects another Slack account, then leaves the channel.
          const other = { id: "U0000LIN02", teamId: team.slack.teams.test.id };
          team.slack.addUser({ id: other.id, teamId: other.teamId, realName: "Linus Two" });
          yield* connect(team, team.linus, other, { purpose: "own" });
          const left = yield* team.fetchSlack(
            leaveChannelPath(team.workspaceId, made.id),
            jsonRequest("POST", team.linus.token, {}),
          );
          assert.strictEqual(left.status, 200);
          yield* expectJson(
            yield* retryRequest(team, linked, team.linus, lost.id),
            200,
            SlackSyncRetried,
          );
          const [held] = yield* jobs(team);
          assert.strictEqual(held?.state, "failed");
          assert.strictEqual(held?.failure, "other-account");
          assert.strictEqual(held?.poster, "person");
        }),
      ),
    timeout * 2,
  );
});

describe("who a write goes as", () => {
  it.live(
    "a connected person posts as themselves; someone without an account through the bot, under their Zeke name and picture",
    () =>
      withSlackTeam(
        (team) =>
          Effect.gen(function* () {
            const linked = yield* setUp(team);
            yield* onDatabase(team.database, setUserImageForTests(team.grace.user.id, picture));
            yield* sent(team, linked, team.linus, "As Linus");
            const top = yield* sent(team, linked, team.grace, "As Grace, through Zeke Sync");
            yield* runJobs(team);
            const posts = writesOf(team, "chat.postMessage");
            assert.strictEqual(posts[0]?.userId, team.slack.people.linus.id);
            assert.isUndefined(posts[0]?.form["username"]);
            assert.strictEqual(posts[1]?.userId, botUserOf(team));
            const identity = identityOf(posts[1]?.form);
            assert.strictEqual(identity.username, slackBotUsername("Grace"));
            assert.match(
              identity.iconUrl ?? "",
              new RegExp(`${slackIconsPathPrefix}[A-Za-z0-9_-]{22}$`),
            );
            assert.deepStrictEqual(
              (yield* jobs(team)).map((job) => [job.poster, job.state]),
              [
                ["person", "done"],
                ["bot", "done"],
              ],
            );
            const mapped = yield* onDatabase(team.database, slackTsOfMessageForTests(top.id));
            assert.strictEqual(mapped?.postedBy, "bot");
            // A reply, and one also sent to the channel, go through the bot too.
            yield* send(team, linked, team.grace, "A reply", { parentMessageId: top.id });
            yield* send(team, linked, team.grace, "Broadcast", {
              parentMessageId: top.id,
              alsoInChannel: true,
            });
            yield* runJobs(team, 2);
            const replies = writesOf(team, "chat.postMessage").slice(2);
            assert.deepStrictEqual(
              replies.map((entry) => [
                entry.userId,
                entry.form["thread_ts"],
                entry.form["reply_broadcast"],
                entry.form["username"],
              ]),
              [
                [botUserOf(team), mapped?.slackTs, undefined, "Grace"],
                [botUserOf(team), mapped?.slackTs, "true", "Grace"],
              ],
            );
          }),
        botOn,
      ),
    timeout * 2,
  );

  it.live(
    "no picture leaves icon_url out, and a picture that cannot be read never fails the post",
    () =>
      withSlackTeam(
        (team) =>
          Effect.gen(function* () {
            const linked = yield* setUp(team);
            yield* sent(team, linked, team.grace, "No picture");
            yield* runJobs(team);
            const [first] = writesOf(team, "chat.postMessage");
            assert.deepStrictEqual(identityOf(first?.form), {
              username: "Grace",
              iconUrl: undefined,
            });
            // Grace leaves while her post waits: her picture is no longer
            // hers to serve, and the post goes without it.
            yield* onDatabase(team.database, setUserImageForTests(team.grace.user.id, picture));
            yield* sent(team, linked, team.grace, "Before leaving");
            const removed = yield* team.fetchSlack(
              workspaceMemberPath(team.workspaceId, team.grace.user.id),
              jsonRequest("DELETE", team.ada.token, {}),
            );
            assert.strictEqual(removed.status, 200);
            yield* runJobs(team);
            const second = writesOf(team, "chat.postMessage")[1];
            assert.deepStrictEqual(identityOf(second?.form), {
              username: "Grace",
              iconUrl: undefined,
            });
          }),
        botOn,
      ),
    timeout * 2,
  );

  it.live(
    "a name that carries Slack formatting goes as look-alikes, at most 80 characters",
    () =>
      withSlackTeam(
        (team) =>
          Effect.gen(function* () {
            const linked = yield* setUp(team);
            const hostile = `<!channel> @here *Grace* ${"x".repeat(120)}`;
            yield* onDatabase(team.database, setUserNameForTests(team.grace.user.id, hostile));
            yield* sent(team, linked, team.grace, "Hello");
            yield* runJobs(team);
            const username = writesOf(team, "chat.postMessage")[0]?.form["username"] ?? "";
            assert.strictEqual(username, slackBotUsername(hostile));
            assert.notMatch(username, /[<>&@*_~`]/);
            assert.isAtMost(Array.from(username).length, 80);
          }),
        botOn,
      ),
    timeout * 2,
  );

  it.live(
    "without a ready bot, or where it may not post, someone without an account is refused as before",
    () =>
      withSlackTeam(
        (team) =>
          Effect.gen(function* () {
            // On, but Zeke Sync never approved (the settings file from before the bot).
            const linked = yield* setUp(team, { bot: false });
            assert.strictEqual(
              yield* refusalOf(yield* send(team, linked, team.grace, "Hello")),
              slackAccountNeededRefusal,
            );
          }),
        botOn,
      ),
    timeout * 2,
  );

  it.live(
    "a private channel the bot is not in, and a public one someone took it out of, refuse someone without an account",
    () =>
      withSlackTeam(
        (team) =>
          Effect.gen(function* () {
            const linked = yield* setUp(team);
            // Ada links hiring without the invite scope's use: the fake's
            // grant has groups:write, so the bot is invited. Take it out.
            const privateLinked = yield* linkHiring(team);
            const added = yield* team.fetchSlack(
              channelMembersPath(team.workspaceId, privateLinked.channelId),
              jsonRequest("POST", team.ada.token, { userId: team.grace.user.id }),
            );
            assert.strictEqual(added.status, 200);
            setMember(team, hiring, botUserOf(team), false);
            yield* sendEvent(team, {
              type: "member_left_channel",
              user: botUserOf(team),
              channel: hiring,
              channel_type: "G",
              team: team.slack.teams.test.id,
            });
            assert.strictEqual(
              yield* refusalOf(yield* send(team, privateLinked, team.grace, "Hello")),
              slackAccountNeededRefusal,
            );
            setMember(team, general, botUserOf(team), false);
            yield* sendEvent(team, {
              type: "member_left_channel",
              user: botUserOf(team),
              channel: general,
              channel_type: "C",
              team: team.slack.teams.test.id,
            });
            assert.strictEqual(
              yield* refusalOf(yield* send(team, linked, team.grace, "Hello")),
              slackAccountNeededRefusal,
            );
          }),
        botOn,
      ),
    timeout * 2,
  );
});

/** Grace's own Slack account, connected now: she posts as herself from here on. */
const connectGrace = (team: SlackTeam, fetchSlack = team.fetchSlack) =>
  Effect.gen(function* () {
    const grace = { id: "U0000GRA01", teamId: team.slack.teams.test.id };
    team.slack.addUser({ id: grace.id, teamId: grace.teamId, realName: "Grace Example" });
    setMember(team, general, grace.id, true);
    yield* connect(team, team.grace, grace, { purpose: "own", fetchSlack });
    return grace;
  });

describe("broadcasts from the bot", () => {
  it.live(
    "@channel and @here in a bot post and its edit go with a full-width at sign; a person's post keeps Slack's broadcast",
    () =>
      withSlackTeam(
        (team) =>
          Effect.gen(function* () {
            const linked = yield* setUp(team);
            yield* sent(team, linked, team.linus, "<!channel> from Linus");
            const fromBot = yield* sent(team, linked, team.grace, "<!channel> and <!here> please");
            yield* runJobs(team);
            const [person, bot] = writesOf(team, "chat.postMessage");
            assert.strictEqual(person?.form["text"], "<!channel> from Linus");
            assert.strictEqual(bot?.userId, botUserOf(team));
            assert.strictEqual(bot?.form["text"], "\uff20channel and \uff20here please");
            // Its edit too: chat.update of a bot post carries no broadcast.
            assert.strictEqual(
              (yield* editRequest(team, linked, team.grace, fromBot.id, "<!here> again")).status,
              200,
            );
            yield* runJobs(team);
            const [update] = writesOf(team, "chat.update");
            assert.strictEqual(update?.userId, botUserOf(team));
            assert.strictEqual(update?.form["text"], "\uff20here again");
            for (const call of [bot, update]) {
              assert.notInclude(call?.form["text"] ?? "", "<!");
              assert.notMatch(call?.form["text"] ?? "", /@(channel|here|everyone)/);
            }
          }),
        botOn,
      ),
    timeout * 2,
  );
});

describe("changes go with the token that posted", () => {
  it.live(
    "a bot post is edited and deleted by the bot, even after its author connects",
    () =>
      withSlackTeam(
        (team) =>
          Effect.gen(function* () {
            const linked = yield* setUp(team);
            const first = yield* sent(team, linked, team.grace, "Draft one");
            const second = yield* sent(team, linked, team.grace, "Draft two");
            yield* runJobs(team, 2);
            // Without an account: the bot edits it.
            assert.strictEqual(
              (yield* editRequest(team, linked, team.grace, first.id, "Draft one, fixed")).status,
              200,
            );
            yield* runJobs(team);
            const grace = yield* connectGrace(team);
            // Connected now: still the bot, for both of her bot posts.
            assert.strictEqual(
              (yield* editRequest(team, linked, team.grace, first.id, "Draft one, final")).status,
              200,
            );
            assert.strictEqual(
              (yield* deleteRequest(team, linked, team.grace, second.id)).status,
              200,
            );
            yield* runJobs(team, 2);
            const changes = team.slack.written.filter(
              (entry) => entry.method === "chat.update" || entry.method === "chat.delete",
            );
            assert.deepStrictEqual(
              changes.map((entry) => [entry.method, entry.userId]),
              [
                ["chat.update", botUserOf(team)],
                ["chat.update", botUserOf(team)],
                ["chat.delete", botUserOf(team)],
              ],
            );
            assert.isFalse(changes.some((entry) => entry.userId === grace.id));
            const states = (yield* jobs(team)).map((job) => [job.kind, job.poster, job.state]);
            assert.deepStrictEqual(states, [
              ["post", "bot", "done"],
              ["post", "bot", "done"],
              ["edit", "bot", "done"],
              ["edit", "bot", "done"],
              ["delete", "bot", "done"],
            ]);
            // Her next post goes as herself.
            yield* sent(team, linked, team.grace, "As myself now");
            yield* runJobs(team);
            assert.strictEqual(writesOf(team, "chat.postMessage").at(-1)?.userId, grace.id);
          }),
        botOn,
      ),
    timeout * 2,
  );

  it.live(
    "a post made as its author, who has no account now, is refused with its own words",
    () =>
      withSlackTeam(
        (team) =>
          Effect.gen(function* () {
            const linked = yield* setUp(team);
            const mine = yield* sent(team, linked, team.linus, "As Linus");
            yield* runJobs(team);
            yield* disconnectOwn(team, team.linus);
            assert.strictEqual(
              yield* refusalOf(yield* editRequest(team, linked, team.linus, mine.id, "Changed")),
              slackPostedAsYouRefusal,
            );
            assert.strictEqual(
              yield* refusalOf(yield* deleteRequest(team, linked, team.linus, mine.id)),
              slackPostedAsYouRefusal,
            );
            // A new message of his goes through the bot.
            yield* sent(team, linked, team.linus, "Through the bot now");
            yield* runJobs(team);
            assert.strictEqual(writesOf(team, "chat.postMessage").at(-1)?.userId, botUserOf(team));
          }),
        botOn,
      ),
    timeout * 2,
  );
});

describe("reactions of people without an account", () => {
  it.live(
    "stay in Zeke: no job, no refusal, no call to Slack",
    () =>
      withSlackTeam(
        (team) =>
          Effect.gen(function* () {
            const linked = yield* setUp(team);
            const posted = yield* sent(team, linked, team.linus, "React to me");
            yield* runJobs(team);
            const callsBefore = team.slack.calls.length;
            assert.strictEqual(
              (yield* reactRequest(team, linked, team.grace, posted.id)).status,
              200,
            );
            const taken = yield* team.fetchSlack(
              messageReactionPath(team.workspaceId, linked.channelId, posted.id, "👍"),
              jsonRequest("DELETE", team.grace.token, {}),
            );
            assert.strictEqual(taken.status, 200);
            assert.deepStrictEqual(
              (yield* jobs(team)).map((job) => job.kind),
              ["post"],
            );
            yield* runJobs(team);
            assert.strictEqual(team.slack.calls.length, callsBefore);
          }),
        botOn,
      ),
    timeout * 2,
  );
});

describe("Try again", () => {
  it.live(
    "decides again for a post that never went, and keeps the bot for one that may have",
    () =>
      withSlackTeam(
        (team) =>
          Effect.gen(function* () {
            const linked = yield* setUp(team);
            // Slack refuses the bot's post: it never went.
            team.slack.refuseCalls("chat.postMessage", "invalid_blocks");
            const refused = yield* sent(team, linked, team.grace, "Refused once");
            yield* runJobs(team);
            team.slack.refuseCalls("chat.postMessage", null);
            assert.deepStrictEqual(
              (yield* jobs(team)).map((job) => [job.poster, job.failure]),
              [["bot", "refused"]],
            );
            // Its answer lost: it may have gone.
            team.slack.loseAnswerNext("chat.postMessage");
            const lost = yield* sent(team, linked, team.grace, "Answer lost");
            yield* runJobs(team);
            yield* onDatabase(team.database, ageSlackJobsForTests(team.workspaceId, 600));
            team.slack.refuseCalls("conversations.history", "internal_error");
            yield* runJobs(team);
            team.slack.refuseCalls("conversations.history", null);
            const grace = yield* connectGrace(team);
            yield* expectJson(
              yield* retryRequest(team, linked, team.grace, refused.id),
              200,
              SlackSyncRetried,
            );
            yield* expectJson(
              yield* retryRequest(team, linked, team.grace, lost.id),
              200,
              SlackSyncRetried,
            );
            const byMessage = new Map((yield* jobs(team)).map((job) => [job.messageId, job]));
            assert.deepStrictEqual(
              [byMessage.get(refused.id)?.poster, byMessage.get(refused.id)?.slackUserId],
              ["person", grace.id],
            );
            assert.deepStrictEqual(
              [byMessage.get(lost.id)?.poster, byMessage.get(lost.id)?.slackUserId],
              ["bot", botUserOf(team)],
            );
          }),
        botOn,
      ),
    timeout * 3,
  );
});

describe("the bot reason", () => {
  it.live(
    "a bot post whose bot was revoked meanwhile fails as bot, with no call",
    () =>
      withSlackTeam(
        (team) =>
          Effect.gen(function* () {
            const linked = yield* setUp(team);
            const waiting = yield* sent(team, linked, team.grace, "Waiting");
            const revoked = yield* team.fetchSlack(
              slackEventsPath,
              yield* signedEventRequest(
                slackEvents.tokensRevoked(team.slack.teams.test.id, [], [botUserOf(team)]),
              ),
            );
            assert.strictEqual(revoked.status, 200);
            const callsBefore = botCalls(team).length;
            yield* runJobs(team);
            assert.strictEqual(botCalls(team).length, callsBefore);
            const { messages } = yield* pageOf(team, linked, team.grace);
            assert.strictEqual(
              messages.find((message) => message.id === waiting.id)?.slackNotSentReason,
              "bot",
            );
            // No ready bot now: a new message without an account is refused.
            assert.strictEqual(
              yield* refusalOf(yield* send(team, linked, team.grace, "Again")),
              slackAccountNeededRefusal,
            );
          }),
        botOn,
      ),
    timeout * 2,
  );
});

describe("a bot out of its channel", () => {
  it.live(
    "a public channel: Slack's not_in_channel joins it once, and the post goes",
    () =>
      withSlackTeam(
        (team) =>
          Effect.gen(function* () {
            const linked = yield* setUp(team);
            // Out in Slack, with no event: Zeke still holds it in.
            setMember(team, general, botUserOf(team), false);
            const joinsBefore = botCalls(team).filter((m) => m === "conversations.join").length;
            const posted = yield* sent(team, linked, team.grace, "After a join");
            yield* runJobs(team);
            assert.strictEqual(
              botCalls(team).filter((m) => m === "conversations.join").length,
              joinsBefore + 1,
            );
            assert.include(team.slack.membersOf(general), botUserOf(team));
            const mapped = yield* onDatabase(team.database, slackTsOfMessageForTests(posted.id));
            assert.strictEqual(mapped?.postedBy, "bot");
          }),
        botOn,
      ),
    timeout * 2,
  );

  it.live(
    "a private channel is never joined: the post fails as bot, and the bot is no longer counted in",
    () =>
      withSlackTeam(
        (team) =>
          Effect.gen(function* () {
            yield* setUp(team);
            const privateLinked = yield* linkHiring(team);
            const added = yield* team.fetchSlack(
              channelMembersPath(team.workspaceId, privateLinked.channelId),
              jsonRequest("POST", team.ada.token, { userId: team.grace.user.id }),
            );
            assert.strictEqual(added.status, 200);
            setMember(team, hiring, botUserOf(team), false);
            const callsBefore = team.slack.calls.length;
            const posted = yield* sent(team, privateLinked, team.grace, "Nobody can join this");
            yield* runJobs(team);
            const after = team.slack.calls.slice(callsBefore);
            assert.notInclude(after, "conversations.join");
            assert.notInclude(after, "conversations.invite");
            const job = (yield* jobs(team)).find((entry) => entry.messageId === posted.id);
            assert.strictEqual(job?.failure, "bot");
            // Zeke now holds the bot out: the next message is refused.
            assert.strictEqual(
              yield* refusalOf(yield* send(team, privateLinked, team.grace, "Again")),
              slackAccountNeededRefusal,
            );
          }),
        botOn,
      ),
    timeout * 2,
  );
});

describe("files through the bot", () => {
  it.live(
    "a message with a file is uploaded and shared by the bot, carrying its author's name and picture",
    () =>
      withSlackTeam(
        (team) =>
          Effect.gen(function* () {
            const linked = yield* setUp(team);
            yield* onDatabase(team.database, setUserImageForTests(team.grace.user.id, picture));
            const bytes = new TextEncoder().encode("minutes of the meeting");
            const started = yield* expectJson(
              yield* team.fetchSlack(
                channelFilesPath(team.workspaceId, linked.channelId),
                jsonRequest("POST", team.grace.token, { name: "minutes.txt", size: bytes.length }),
              ),
              200,
              FileUploadStarted,
            );
            yield* expectJson(
              yield* team.fetchSlack(
                filePiecePath(team.workspaceId, linked.channelId, started.fileId, 1),
                {
                  method: "PUT",
                  headers: {
                    ...bearer(team.grace.token),
                    "content-type": "application/octet-stream",
                  },
                  body: bytes,
                },
              ),
              200,
              FilePieceStored,
            );
            yield* expectJson(
              yield* team.fetchSlack(
                fileCompletePath(team.workspaceId, linked.channelId, started.fileId),
                { method: "POST", headers: jsonHeaders(team.grace.token) },
              ),
              200,
              FileUploadCompleted,
            );
            const response = yield* team.fetchSlack(
              channelMessagesPath(team.workspaceId, linked.channelId),
              jsonRequest("POST", team.grace.token, {
                clientMessageId: crypto.randomUUID(),
                text: "<!here> the minutes",
                fileIds: [started.fileId],
              }),
            );
            const saved = (yield* expectJson(response, 200, MessageSent)).message;
            for (let round = 0; round < 4; round += 1) {
              yield* runJobs(team);
              yield* team.takeUploads();
            }
            const [upload] = writesOf(team, "files.getUploadURLExternal");
            assert.strictEqual(upload?.userId, botUserOf(team));
            const [share] = writesOf(team, "files.completeUploadExternal");
            assert.strictEqual(share?.userId, botUserOf(team));
            assert.strictEqual(share?.form["username"], "Grace");
            // A share's comment takes no `parse`: no broadcast there either.
            assert.strictEqual(share?.form["initial_comment"], "\uff20here the minutes");
            assert.match(share?.form["icon_url"] ?? "", new RegExp(slackIconsPathPrefix));
            const mapped = yield* onDatabase(team.database, slackTsOfMessageForTests(saved.id));
            assert.strictEqual(mapped?.postedBy, "bot");
          }),
        botOn,
      ),
    timeout * 2,
  );
});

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

/** The texts of the channel's newest page, oldest first, as Ada reads it. */
const textsOf = (team: SlackTeam, linked: Linked) =>
  Effect.gen(function* () {
    const { messages } = yield* pageOf(team, linked, team.ada);
    return messages.map((message) => message.text).filter((text) => text !== "");
  });

describe("Slack's events of the bot's own posts", () => {
  it.live(
    "a new message of ours adds nothing, a change of ours is ignored, and a delete applies",
    () =>
      withSlackTeam(
        (team) =>
          Effect.gen(function* () {
            const linked = yield* setUp(team);
            const posted = yield* sent(team, linked, team.grace, "Through the bot");
            yield* runJobs(team);
            const mapped = yield* onDatabase(team.database, slackTsOfMessageForTests(posted.id));
            const ts = mapped?.slackTs ?? "";
            const [inSlack] = team.slack.messagesIn(general).filter((entry) => entry.ts === ts);
            assert.strictEqual(inSlack?.["bot_id"], fakeBotId(team.slack.teams.test.id));
            assert.strictEqual(inSlack?.["username"], "Grace");
            const teamId = team.slack.teams.test.id;
            // Slack's event of it, as a person's subscription and the bot's might send it.
            yield* deliverAndTake(
              team,
              slackEvents.message(teamId, general, { type: "message", ...inSlack, ts }),
            );
            // A change of it that Zeke did not make: Zeke keeps its own text.
            const at = liveTs();
            yield* deliverAndTake(
              team,
              slackEvents.messageChanged(
                teamId,
                general,
                { ...inSlack, ts, text: "Changed in Slack" },
                at,
                { ...inSlack, ts },
              ),
            );
            assert.deepStrictEqual(yield* textsOf(team, linked), ["Through the bot"]);
            // A delete of it in Slack (an admin's) deletes the Zeke message.
            yield* deliverAndTake(team, slackEvents.messageDeleted(teamId, general, ts, liveTs()));
            assert.deepStrictEqual(yield* textsOf(team, linked), []);
          }),
        botOn,
      ),
    timeout * 2,
  );

  it.live(
    "a bot post whose answer was lost is adopted by its job from Slack's event, by its text and name",
    () =>
      withSlackTeam(
        (team) =>
          Effect.gen(function* () {
            const linked = yield* setUp(team);
            team.slack.loseAnswerNext("chat.postMessage");
            const posted = yield* sent(team, linked, team.grace, "Answer lost");
            yield* runJobs(team);
            assert.strictEqual((yield* jobs(team))[0]?.state, "unknown");
            const [inSlack] = team.slack
              .messagesIn(general)
              .filter((entry) => entry["text"] === "Answer lost");
            assert.isDefined(inSlack);
            yield* deliverAndTake(
              team,
              slackEvents.message(team.slack.teams.test.id, general, {
                type: "message",
                ...inSlack,
              }),
            );
            const [job] = yield* jobs(team);
            assert.strictEqual(job?.state, "done");
            const mapped = yield* onDatabase(team.database, slackTsOfMessageForTests(posted.id));
            assert.deepStrictEqual(mapped, {
              slackTs: inSlack?.ts ?? "",
              origin: "zeke",
              postedBy: "bot",
            });
            assert.deepStrictEqual(yield* textsOf(team, linked), ["Answer lost"]);
          }),
        botOn,
      ),
    timeout * 2,
  );

  it.live(
    "a post of ours no job waits for is dropped with a fixed log; another app's bot message is written as before",
    () =>
      withSlackTeam(
        (team) =>
          Effect.gen(function* () {
            const linked = yield* setUp(team);
            const teamId = team.slack.teams.test.id;
            team.slack.addBot({ id: "B0000NOR01", appId: "A0000NOR01", name: "Northwind Alerts" });
            yield* deliverAndTake(
              team,
              // Ours, by each of the ids Slack may put on it.
              slackEvents.message(teamId, general, {
                type: "message",
                subtype: "bot_message",
                bot_id: fakeBotId(teamId),
                username: "Someone",
                text: "Ours by bot id",
                ts: liveTs(),
              }),
              slackEvents.message(teamId, general, {
                type: "message",
                user: botUserOf(team),
                text: "Ours by bot user",
                ts: liveTs(),
              }),
              slackEvents.message(teamId, general, {
                type: "message",
                subtype: "bot_message",
                bot_id: "B0000OTH01",
                app_id: fakeAppId,
                text: "Ours by app",
                ts: liveTs(),
              }),
              slackEvents.message(teamId, general, {
                type: "message",
                subtype: "bot_message",
                bot_id: "B0000NOR01",
                text: "Deploy finished",
                ts: liveTs(),
              }),
              // A person's user is never ours, whatever bot id it carries.
              slackEvents.message(teamId, general, {
                type: "message",
                user: team.slack.people.ada.id,
                bot_id: fakeBotId(teamId),
                app_id: fakeAppId,
                text: "Ada through an app",
                ts: liveTs(),
              }),
            );
            assert.deepStrictEqual(yield* textsOf(team, linked), [
              "Deploy finished",
              "Ada through an app",
            ]);
            assert.strictEqual(
              team.logLines.filter((line) =>
                line.includes("A Slack message Zeke Sync posted was not saved as a new message."),
              ).length,
              3,
            );
          }),
        botOn,
      ),
    timeout * 2,
  );

  it.live(
    "with SLACK_BOT=off and no bot, another app's bot message is written as before",
    () =>
      withSlackTeam((team) =>
        Effect.gen(function* () {
          const linked = yield* setUp(team, { bot: false });
          team.slack.addBot({ id: "B0000NOR01", appId: "A0000NOR01", name: "Northwind Alerts" });
          yield* deliverAndTake(
            team,
            slackEvents.message(team.slack.teams.test.id, general, {
              type: "message",
              subtype: "bot_message",
              bot_id: "B0000NOR01",
              app_id: "A0000NOR01",
              text: "Deploy finished",
              ts: liveTs(),
            }),
          );
          assert.deepStrictEqual(yield* textsOf(team, linked), ["Deploy finished"]);
        }),
      ),
    timeout * 2,
  );
});

describe("one Slack message delivered more than once", () => {
  it.live(
    "through two subscriptions, under two event ids: stored once and written once",
    () =>
      withSlackTeam(
        (team) =>
          Effect.gen(function* () {
            const linked = yield* setUp(team);
            const teamId = team.slack.teams.test.id;
            const ts = liveTs();
            const fields = {
              type: "message",
              user: team.slack.people.ada.id,
              text: "Delivered twice",
              ts,
            };
            const asPerson = slackEvents.message(teamId, general, fields);
            const asBot = {
              ...slackEvents.message(teamId, general, fields),
              authorizations: [
                {
                  team_id: teamId,
                  user_id: botUserOf(team),
                  is_bot: true,
                  is_enterprise_install: false,
                },
              ],
            };
            assert.notStrictEqual(asPerson.event_id, asBot.event_id);
            yield* deliverAndTake(team, asPerson, asBot);
            const rows = yield* onDatabase(team.database, slackInboxRowsForTests(team.workspaceId));
            assert.lengthOf(rows, 1);
            assert.deepStrictEqual(yield* textsOf(team, linked), ["Delivered twice"]);
            // A change and a reaction, each delivered twice, are applied once.
            const at = liveTs();
            yield* deliverAndTake(
              team,
              slackEvents.messageChanged(
                teamId,
                general,
                { ...fields, text: "Edited once" },
                at,
                fields,
              ),
              slackEvents.messageChanged(
                teamId,
                general,
                { ...fields, text: "Edited once" },
                at,
                fields,
              ),
            );
            const reaction = {
              type: "reaction_added" as const,
              user: team.slack.people.linus.id,
              reaction: "eyes",
              channel: general,
              ts,
              eventTs: liveTs(),
            };
            yield* deliverAndTake(
              team,
              slackEvents.reaction(teamId, reaction),
              slackEvents.reaction(teamId, reaction),
            );
            assert.lengthOf(
              yield* onDatabase(team.database, slackInboxRowsForTests(team.workspaceId)),
              3,
            );
            const { messages } = yield* pageOf(team, linked, team.ada);
            const shown = messages.find((message) => message.text === "Edited once");
            assert.isDefined(shown);
            assert.deepStrictEqual(
              (shown?.reactions ?? []).map((entry) => entry.count),
              [1],
            );
          }),
        botOn,
      ),
    timeout * 2,
  );

  it.live(
    "in one delivery naming several authorizations: stored once and written once",
    () =>
      withSlackTeam(
        (team) =>
          Effect.gen(function* () {
            const linked = yield* setUp(team);
            const teamId = team.slack.teams.test.id;
            const event = slackEvents.message(teamId, general, {
              type: "message",
              user: team.slack.people.linus.id,
              text: "One delivery, two readers",
              ts: liveTs(),
            });
            const withBoth = {
              ...event,
              authorizations: [
                ...event.authorizations,
                {
                  team_id: teamId,
                  user_id: botUserOf(team),
                  is_bot: true,
                  is_enterprise_install: false,
                },
              ],
            };
            // Slack's retry of the same delivery, too.
            yield* deliverAndTake(team, withBoth, withBoth);
            assert.lengthOf(
              yield* onDatabase(team.database, slackInboxRowsForTests(team.workspaceId)),
              1,
            );
            assert.deepStrictEqual(yield* textsOf(team, linked), ["One delivery, two readers"]);
          }),
        botOn,
      ),
    timeout * 2,
  );
});

/** The channel list `session` reads, raw and decoded. */
const channelListOf = (team: SlackTeam, session: TestSession, fetchSlack = team.fetchSlack) =>
  Effect.gen(function* () {
    const response = yield* fetchSlack(workspaceChannelsPath(team.workspaceId), {
      headers: bearer(session.token),
    });
    const raw = yield* bodyText(response.clone());
    const list = yield* expectJson(response, 200, ChannelList);
    return { raw, list };
  });

/** Each linked channel's `botPosts` in a channel list, by the Slack channel's name. */
const botPostsOf = (list: ChannelList) =>
  Object.fromEntries(
    list.channels.flatMap((entry) =>
      entry.slack === undefined || entry.slack === null
        ? []
        : [[entry.slack.channelName, entry.slack.botPosts] as const],
    ),
  );

describe("the channel list's botPosts", () => {
  it.live(
    "with SLACK_BOT=off, before the bot and after a rollback with it approved, the list never has the key",
    () =>
      withSlackTeam((team) =>
        Effect.gen(function* () {
          yield* setUp(team, { bot: false });
          for (const session of [team.ada, team.linus, team.grace]) {
            const { raw, list } = yield* channelListOf(team, session);
            assert.notInclude(raw, "botPosts");
            assert.deepStrictEqual(botPostsOf(list), { general: undefined });
          }
        }),
      ),
    timeout * 2,
  );

  it.live(
    "after a rollback to off with the bot approved and in the channel, the list never has the key",
    () =>
      withSlackTeam(
        (team) =>
          Effect.gen(function* () {
            yield* setUp(team);
            assert.deepStrictEqual(botPostsOf((yield* channelListOf(team, team.grace)).list), {
              general: true,
            });
            const off = team.withSetUp(fakeSlackSetUp);
            for (const session of [team.ada, team.linus, team.grace]) {
              const { raw } = yield* channelListOf(team, session, off.fetchSlack);
              assert.notInclude(raw, "botPosts");
            }
          }),
        botOn,
      ),
    timeout * 2,
  );

  it.live(
    "says true exactly where someone without an account may post through the bot",
    () =>
      withSlackTeam(
        (team) =>
          Effect.gen(function* () {
            const linked = yield* setUp(team);
            const privateLinked = yield* linkHiring(team);
            const added = yield* team.fetchSlack(
              channelMembersPath(team.workspaceId, privateLinked.channelId),
              jsonRequest("POST", team.ada.token, { userId: team.grace.user.id }),
            );
            assert.strictEqual(added.status, 200);
            // The bot is in both: Grace may post in both, and the list says so.
            assert.deepStrictEqual(botPostsOf((yield* channelListOf(team, team.grace)).list), {
              general: true,
              hiring: true,
            });
            yield* sent(team, linked, team.grace, "Through the bot");
            yield* sent(team, privateLinked, team.grace, "Through the bot too");
            // Taken out of both in Slack: refused in both, and the list says so.
            for (const [channel, type] of [
              [hiring, "G"],
              [general, "C"],
            ] as const) {
              setMember(team, channel, botUserOf(team), false);
              yield* sendEvent(team, {
                type: "member_left_channel",
                user: botUserOf(team),
                channel,
                channel_type: type,
                team: team.slack.teams.test.id,
              });
            }
            assert.deepStrictEqual(botPostsOf((yield* channelListOf(team, team.grace)).list), {
              general: false,
              hiring: false,
            });
            for (const where of [linked, privateLinked]) {
              assert.strictEqual(
                yield* refusalOf(yield* send(team, where, team.grace, "Hello")),
                slackAccountNeededRefusal,
              );
            }
          }),
        botOn,
      ),
    timeout * 2,
  );

  it.live(
    "with SLACK_BOT=on, every change of the bot tells the apps to read the channel list again",
    () =>
      withSlackTeam(
        (team) =>
          Effect.gen(function* () {
            /** Whether the room was told, since `from`, to read the channel list again. */
            const toldLinks = (from: number) =>
              slackChangedFor(team)
                .slice(from)
                .some((entry) => "linksChanged" in entry.command && entry.command.linksChanged);
            const linked = yield* setUp(team, { bot: false });
            // Approve: public linked channels take the bot at once.
            let from = slackChangedFor(team).length;
            yield* connect(team, team.ada, team.slack.people.ada, { bot: {} });
            assert.isTrue(toldLinks(from));
            // Taken out in Slack.
            from = slackChangedFor(team).length;
            setMember(team, general, botUserOf(team), false);
            yield* sendEvent(team, {
              type: "member_left_channel",
              user: botUserOf(team),
              channel: general,
              channel_type: "C",
              team: team.slack.teams.test.id,
            });
            assert.isTrue(toldLinks(from));
            assert.isFalse(botPostsOf((yield* channelListOf(team, team.grace)).list)["general"]);
            // Add Zeke Sync puts it back.
            const row = (yield* expectJson(
              yield* team.fetchSlack(workspaceSlackChannelsPath(team.workspaceId), {
                headers: bearer(team.ada.token),
              }),
              200,
              SlackChannelsPage,
            )).channels.find((channel) => channel.name === "general");
            from = slackChangedFor(team).length;
            const added = yield* team.fetchSlack(
              workspaceSlackLinkBotPath(team.workspaceId, row?.link?.id ?? ""),
              jsonRequest("POST", team.ada.token, {}),
            );
            assert.strictEqual(added.status, 200);
            assert.isTrue(toldLinks(from));
            yield* sent(team, linked, team.grace, "Back through the bot");
            // Slack ends the bot's token.
            from = slackChangedFor(team).length;
            const revoked = yield* team.fetchSlack(
              slackEventsPath,
              yield* signedEventRequest(
                slackEvents.tokensRevoked(team.slack.teams.test.id, [], [botUserOf(team)]),
              ),
            );
            assert.strictEqual(revoked.status, 200);
            assert.isTrue(toldLinks(from));
            assert.isFalse(botPostsOf((yield* channelListOf(team, team.grace)).list)["general"]);
          }),
        botOn,
      ),
    timeout * 2,
  );

  it.live(
    "with SLACK_BOT=off, the bot's events tell nothing new",
    () =>
      withSlackTeam(
        (team) =>
          Effect.gen(function* () {
            yield* setUp(team);
            const off = team.withSetUp(fakeSlackSetUp);
            const from = slackChangedFor(team).length;
            const left = yield* off.fetchSlack(
              slackEventsPath,
              yield* signedEventRequest(
                slackEvents.channel(team.slack.teams.test.id, {
                  type: "member_left_channel",
                  user: botUserOf(team),
                  channel: general,
                  channel_type: "C",
                  team: team.slack.teams.test.id,
                }),
              ),
            );
            assert.strictEqual(left.status, 200);
            const revoked = yield* off.fetchSlack(
              slackEventsPath,
              yield* signedEventRequest(
                slackEvents.tokensRevoked(team.slack.teams.test.id, [], [botUserOf(team)]),
              ),
            );
            assert.strictEqual(revoked.status, 200);
            assert.isFalse(
              slackChangedFor(team)
                .slice(from)
                .some((entry) => "linksChanged" in entry.command && entry.command.linksChanged),
            );
          }),
        botOn,
      ),
    timeout * 2,
  );

  it.live(
    "the connection says whether one's own account invites the bot, only with SLACK_BOT=on",
    () =>
      withSlackTeam(
        (team) =>
          Effect.gen(function* () {
            yield* setUp(team);
            const rawOf = (fetchSlack: SlackTeam["fetchSlack"]) =>
              Effect.gen(function* () {
                const response = yield* fetchSlack(workspaceSlackPath(team.workspaceId), {
                  headers: bearer(team.ada.token),
                });
                return yield* bodyText(response);
              });
            // Ada granted every scope Zeke asks for, the invite scope included.
            assert.include(yield* rawOf(team.fetchSlack), '"invitesBot":true');
            assert.notInclude(
              yield* rawOf(team.withSetUp(fakeSlackSetUp).fetchSlack),
              "invitesBot",
            );
          }),
        botOn,
      ),
    timeout * 2,
  );

  it.live(
    "says false with SLACK_BOT=on but Zeke Sync never approved",
    () =>
      withSlackTeam(
        (team) =>
          Effect.gen(function* () {
            yield* setUp(team, { bot: false });
            assert.deepStrictEqual(botPostsOf((yield* channelListOf(team, team.grace)).list), {
              general: false,
            });
          }),
        botOn,
      ),
    timeout * 2,
  );
});
