import { assert, describe, it } from "@effect/vitest";
import { slackPauseLeft } from "@zeke/db";
import { endSlackPausesForTests } from "@zeke/db/testing";
import {
  type SlackChannel,
  SlackChannelLinked,
  SlackChannelsPage,
  SlackConnection,
  SlackConnectFinished,
  SlackConnectStarted,
  slackEventsPath,
  SlackLinkBotAdded,
  SlackLinkNotFound,
  WorkspaceActionNotAllowed,
  workspaceSlackChannelsPath,
  workspaceSlackConnectPath,
  workspaceSlackLinkBotPath,
  workspaceSlackLinkPath,
  workspaceSlackLinksPath,
  workspaceSlackRefreshPath,
} from "@zeke/shared";
import { Effect } from "effect";
import type { SlackSetUp } from "../src/Slack.ts";
import {
  type FakeBotApproval,
  fakeBotUserId,
  fakeSlackSetUp,
  signedEventRequest,
  slackEvents,
} from "./fakeSlack.ts";
import { callback, pageCode, redirectUri, type SlackTeam, withSlackTeam } from "./slackTestTeam.ts";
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
 * The Zeke Sync bot's membership of linked channels against the local
 * Postgres and the local stand-in for Slack: joining a linked public
 * channel with the bot's token, inviting it to a private one with the
 * acting person's own token only (never a bystander's), the step by hand
 * when nobody can, no rejoin after someone took it out in Slack but an
 * owner's or admin's "Add Zeke Sync", Slack's rate limit kept in
 * `slack_pauses`, the bot put in every linked channel when Zeke Sync is
 * approved, the sweep, the bot's membership events and the read of its own
 * channels. First: with `SLACK_BOT=off` (the settings file from before the
 * bot, or a server rolled back), nothing of it happens.
 */

const botOn: SlackSetUp = { ...fakeSlackSetUp, botOn: true };

const ids = {
  general: "C0000GEN01",
  design: "C0000DES01",
  hiring: "G0000HIR01",
  secret: "G0000SEC01",
} as const;

/** Ada in general and hiring; Linus in general, design, hiring and secret. */
const addChannels = (team: SlackTeam) => {
  const teamId = team.slack.teams.test.id;
  const { ada, linus } = team.slack.people;
  team.slack.addChannel({ id: ids.general, teamId, name: "general", members: [ada.id, linus.id] });
  team.slack.addChannel({ id: ids.design, teamId, name: "design", members: [linus.id] });
  team.slack.addChannel({
    id: ids.hiring,
    teamId,
    name: "hiring",
    isPrivate: true,
    members: [ada.id, linus.id],
  });
  team.slack.addChannel({
    id: ids.secret,
    teamId,
    name: "secret",
    isPrivate: true,
    members: [linus.id],
  });
};

/** The scopes a person grants who declined both optional scopes that invite. */
const noInviteScopes =
  "channels:read,groups:read,channels:history,groups:history,chat:write,reactions:read,reactions:write,files:read,files:write,users:read,users:read.email,team:read";

/**
 * Connects as `session` with `person`'s Slack account (`purpose`
 * `workspace` unless said), approving the bot when `bot` is given, as
 * Slack does when `scope=` asked for it.
 */
const connect = (
  team: SlackTeam,
  session: TestSession,
  person: { readonly id: string; readonly teamId: string },
  options: {
    readonly purpose?: "workspace" | "own";
    readonly bot?: FakeBotApproval;
    readonly scopes?: string;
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
      code: team.slack.approve(person, redirectUri, options.scopes, options.bot),
      state,
    });
    const { code } = pageCode(yield* bodyText(page));
    return yield* expectJson(
      yield* fetchSlack("/api/slack/connect/finish", jsonRequest("POST", session.token, { code })),
      200,
      SlackConnectFinished,
    );
  });

const tabRaw = (team: SlackTeam, session: TestSession, fetchSlack = team.fetchSlack) =>
  Effect.gen(function* () {
    const response = yield* fetchSlack(workspaceSlackChannelsPath(team.workspaceId), {
      headers: bearer(session.token),
    });
    const raw = yield* bodyText(response.clone());
    const page = yield* expectJson(response, 200, SlackChannelsPage);
    return { rows: page.channels, raw };
  });

const tab = (team: SlackTeam, session: TestSession, fetchSlack = team.fetchSlack) =>
  tabRaw(team, session, fetchSlack).pipe(Effect.map(({ rows }) => rows));

const named = (rows: ReadonlyArray<SlackChannel>, name: string) => {
  const row = rows.find((entry) => entry.name === name);
  assert.isDefined(row, `no row ${name}`);
  return row;
};

/** Links the Slack channel `name` to a new channel as `session`: answers the link's id. */
const link = (team: SlackTeam, session: TestSession, name: string, fetchSlack = team.fetchSlack) =>
  Effect.gen(function* () {
    const row = named(yield* tab(team, session, fetchSlack), name);
    const made = yield* expectJson(
      yield* fetchSlack(
        workspaceSlackLinksPath(team.workspaceId),
        jsonRequest("POST", session.token, { slackChannelId: row.id, target: { kind: "new" } }),
      ),
      200,
      SlackChannelLinked,
    );
    return made;
  });

const pressAdd = (
  team: SlackTeam,
  session: TestSession,
  linkId: string,
  fetchSlack = team.fetchSlack,
) =>
  fetchSlack(
    workspaceSlackLinkBotPath(team.workspaceId, linkId),
    jsonRequest("POST", session.token, {}),
  );

const sendEvent = (team: SlackTeam, event: Record<string, unknown>, userId?: string) =>
  Effect.gen(function* () {
    const response = yield* team.fetchSlack(
      slackEventsPath,
      yield* signedEventRequest(slackEvents.channel(team.slack.teams.test.id, event, userId)),
    );
    assert.strictEqual(response.status, 200);
  });

const botUserOf = (team: SlackTeam) => fakeBotUserId(team.slack.teams.test.id);

/** The calls made with the bot's token, by method. */
const botCalls = (team: SlackTeam) =>
  team.slack.callers.filter((call) => call.userId === botUserOf(team)).map((call) => call.method);

/** Every join and invite made, whoever's token. */
const membershipCalls = (team: SlackTeam) =>
  team.slack.calls.filter(
    (method) => method === "conversations.join" || method === "conversations.invite",
  );

const isIn = (team: SlackTeam, slackChannelId: string) =>
  team.slack.membersOf(slackChannelId).includes(botUserOf(team));

const refresh = (team: SlackTeam, session: TestSession, fetchSlack = team.fetchSlack) =>
  fetchSlack(workspaceSlackRefreshPath(team.workspaceId), jsonRequest("POST", session.token, {}));

describe("with SLACK_BOT=off", () => {
  it.live(
    "and the settings file from before the bot: no join, no invite, no bot key, Add Zeke Sync unknown",
    () =>
      withSlackTeam((team) =>
        Effect.gen(function* () {
          addChannels(team);
          yield* connect(team, team.ada, team.slack.people.ada);
          const design = yield* link(team, team.ada, "design");
          const hiring = yield* link(team, team.ada, "hiring");
          yield* expectJson(yield* refresh(team, team.ada), 200, SlackConnection);
          yield* team.slackService.sweep;
          assert.deepStrictEqual(membershipCalls(team), []);
          assert.deepStrictEqual(botCalls(team), []);
          for (const session of [team.ada, team.linus]) {
            const { raw } = yield* tabRaw(team, session);
            assert.notInclude(raw, '"bot"');
            assert.notInclude(raw, "canAddBot");
          }
          for (const linkId of [design.linkId, hiring.linkId]) {
            assert.strictEqual((yield* pressAdd(team, team.ada, linkId)).status, 404);
            // The same 404 for a member, and with no JSON body.
            assert.strictEqual((yield* pressAdd(team, team.linus, linkId)).status, 404);
            const bare = yield* team.fetchSlack(
              workspaceSlackLinkBotPath(team.workspaceId, linkId),
              { method: "POST", headers: bearer(team.ada.token) },
            );
            assert.strictEqual(bare.status, 404);
          }
          // A bot user's membership event is a stranger's, as before the bot.
          yield* sendEvent(team, {
            type: "member_joined_channel",
            user: botUserOf(team),
            channel: ids.design,
            channel_type: "C",
            team: team.slack.teams.test.id,
          });
          assert.notInclude((yield* tabRaw(team, team.ada)).raw, '"bot"');
          assert.deepStrictEqual(membershipCalls(team), []);
        }),
      ),
    timeout * 2,
  );

  it.live(
    "after a rollback with a bot approved: nothing is joined, invited or read as the bot, and no key shows",
    () =>
      withSlackTeam(
        (team) =>
          Effect.gen(function* () {
            addChannels(team);
            yield* connect(team, team.ada, team.slack.people.ada, { bot: {} });
            const off = team.withSetUp(fakeSlackSetUp);
            const callsBefore = botCalls(team).length;
            const design = yield* link(team, team.ada, "design", off.fetchSlack);
            yield* link(team, team.ada, "hiring", off.fetchSlack);
            yield* refresh(team, team.ada, off.fetchSlack);
            yield* off.service.sweep;
            assert.deepStrictEqual(membershipCalls(team), []);
            assert.strictEqual(botCalls(team).length, callsBefore);
            const { raw } = yield* tabRaw(team, team.ada, off.fetchSlack);
            assert.notInclude(raw, '"bot"');
            assert.notInclude(raw, "canAddBot");
            assert.strictEqual(
              (yield* pressAdd(team, team.ada, design.linkId, off.fetchSlack)).status,
              404,
            );
            assert.strictEqual(
              (yield* pressAdd(team, team.linus, design.linkId, off.fetchSlack)).status,
              404,
            );
            assert.deepStrictEqual(membershipCalls(team), []);
          }),
        botOn,
      ),
    timeout * 2,
  );

  it.live(
    "after a rollback, the bot's membership events are a stranger's: nothing written, no read",
    () =>
      withSlackTeam(
        (team) =>
          Effect.gen(function* () {
            addChannels(team);
            yield* connect(team, team.ada, team.slack.people.ada, { bot: {} });
            yield* link(team, team.ada, "design");
            assert.strictEqual(named(yield* tab(team, team.ada), "design").link?.bot, "in");
            const off = team.withSetUp(fakeSlackSetUp);
            const reads = () =>
              team.slack.calls.filter(
                (method) => method === "conversations.list" || method === "users.conversations",
              ).length;
            const readsBefore = reads();
            const event = (type: string, channel: string) => ({
              type,
              user: botUserOf(team),
              channel,
              channel_type: "C",
              team: team.slack.teams.test.id,
            });
            for (const body of [
              event("member_left_channel", ids.design),
              // With the bot on, a channel Zeke does not know would make a read due.
              event("member_joined_channel", "C0000ZZZ01"),
            ]) {
              const response = yield* off.fetchSlack(
                slackEventsPath,
                yield* signedEventRequest(slackEvents.channel(team.slack.teams.test.id, body)),
              );
              assert.strictEqual(response.status, 200);
            }
            assert.strictEqual(reads(), readsBefore);
            assert.strictEqual(named(yield* tab(team, team.ada), "design").link?.bot, "in");
          }),
        botOn,
      ),
    timeout * 2,
  );
});

describe("with SLACK_BOT=on and Zeke Sync approved", () => {
  it.live(
    "a linked public channel is joined with the bot's token; a private one invited by the linker's own",
    () =>
      withSlackTeam(
        (team) =>
          Effect.gen(function* () {
            addChannels(team);
            yield* connect(team, team.ada, team.slack.people.ada, { bot: {} });
            const design = yield* link(team, team.ada, "design");
            assert.strictEqual(design.channel?.link?.bot, "in");
            assert.isTrue(isIn(team, ids.design));
            assert.include(botCalls(team), "conversations.join");
            const hiring = yield* link(team, team.ada, "hiring");
            assert.strictEqual(hiring.channel?.link?.bot, "in");
            const invites = team.slack.written.filter(
              (entry) => entry.method === "conversations.invite",
            );
            assert.deepStrictEqual(
              invites.map((entry) => [entry.userId, entry.form["channel"], entry.form["users"]]),
              [[team.slack.people.ada.id, ids.hiring, botUserOf(team)]],
            );
            // Linus, a member, sees where it stands, never the button.
            const linusRow = named(yield* tab(team, team.linus), "design");
            assert.strictEqual(linusRow.link?.bot, "in");
            assert.notProperty(linusRow.link ?? {}, "canAddBot");
            // In already: a press calls nothing and answers the row.
            const callsBefore = membershipCalls(team).length;
            const pressed = yield* expectJson(
              yield* pressAdd(team, team.ada, design.linkId),
              200,
              SlackLinkBotAdded,
            );
            assert.strictEqual(pressed.channel?.link?.bot, "in");
            assert.strictEqual(membershipCalls(team).length, callsBefore);
            const members = yield* expectJson(
              yield* pressAdd(team, team.linus, design.linkId),
              403,
              WorkspaceActionNotAllowed,
            );
            assert.isDefined(members);
          }),
        botOn,
      ),
    timeout * 2,
  );

  it.live(
    "with nobody able to invite it: the step by hand, never a bystander's token, not even the sweep's",
    () =>
      withSlackTeam(
        (team) =>
          Effect.gen(function* () {
            addChannels(team);
            // Ada declined the scopes that invite; Linus, in "hiring" too, granted them.
            yield* connect(team, team.ada, team.slack.people.ada, {
              bot: {},
              scopes: noInviteScopes,
            });
            yield* connect(team, team.linus, team.slack.people.linus, { purpose: "own" });
            const hiring = yield* link(team, team.ada, "hiring");
            assert.strictEqual(hiring.channel?.link?.bot, "add-by-hand");
            // Ada cannot invite it either: no button for her.
            assert.notProperty(hiring.channel?.link ?? {}, "canAddBot");
            yield* team.slackService.sweep;
            assert.deepStrictEqual(
              team.slack.written.filter((entry) => entry.method === "conversations.invite"),
              [],
            );
            assert.isFalse(isIn(team, ids.hiring));
            // Ada presses anyway: still nobody's token but hers, and she cannot.
            const pressed = yield* expectJson(
              yield* pressAdd(team, team.ada, hiring.linkId),
              200,
              SlackLinkBotAdded,
            );
            assert.strictEqual(pressed.channel?.link?.bot, "add-by-hand");
            assert.deepStrictEqual(membershipCalls(team), []);
            // Added by hand in Slack: its join puts it in.
            team.slack.changeChannel(ids.hiring, {
              members: [team.slack.people.ada.id, team.slack.people.linus.id, botUserOf(team)],
            });
            yield* sendEvent(team, {
              type: "member_joined_channel",
              user: botUserOf(team),
              channel: ids.hiring,
              channel_type: "G",
              team: team.slack.teams.test.id,
            });
            assert.strictEqual(named(yield* tab(team, team.ada), "hiring").link?.bot, "in");
          }),
        botOn,
      ),
    timeout * 2,
  );

  it.live(
    "taken out in Slack: no rejoin by a link again, the sweep or an approval, only Add Zeke Sync",
    () =>
      withSlackTeam(
        (team) =>
          Effect.gen(function* () {
            addChannels(team);
            yield* connect(team, team.ada, team.slack.people.ada, { bot: {} });
            const design = yield* link(team, team.ada, "design");
            assert.isTrue(isIn(team, ids.design));
            // Someone removes the bot: Slack tells the bot itself (`channel_left`).
            team.slack.changeChannel(ids.design, { members: [team.slack.people.linus.id] });
            yield* sendEvent(team, { type: "channel_left", channel: ids.design }, botUserOf(team));
            const removed = named(yield* tab(team, team.ada), "design");
            assert.strictEqual(removed.link?.bot, "removed");
            assert.strictEqual(removed.link?.canAddBot, true);
            const joins = () => botCalls(team).filter((method) => method === "conversations.join");
            const before = joins().length;
            // The sweep, an unlink and link again, and Zeke Sync approved again.
            yield* team.slackService.sweep;
            const unlinked = yield* team.fetchSlack(
              workspaceSlackLinkPath(team.workspaceId, design.linkId),
              { method: "DELETE", headers: jsonHeaders(team.ada.token) },
            );
            assert.strictEqual(unlinked.status, 200);
            const again = yield* link(team, team.ada, "design");
            assert.strictEqual(again.channel?.link?.bot, "removed");
            yield* connect(team, team.ada, team.slack.people.ada, { bot: {} });
            assert.strictEqual(joins().length, before);
            assert.isFalse(isIn(team, ids.design));
            // An owner's press puts it back.
            const pressed = yield* expectJson(
              yield* pressAdd(team, team.ada, again.linkId),
              200,
              SlackLinkBotAdded,
            );
            assert.strictEqual(pressed.channel?.link?.bot, "in");
            assert.isTrue(isIn(team, ids.design));
            assert.strictEqual(joins().length, before + 1);
          }),
        botOn,
      ),
    timeout * 3,
  );

  it.live(
    "Slack's rate limit pauses joins for the workspace in slack_pauses; the sweep joins once it is over",
    () =>
      withSlackTeam(
        (team) =>
          Effect.gen(function* () {
            addChannels(team);
            yield* connect(team, team.ada, team.slack.people.ada, { bot: {} });
            team.slack.rateLimitNext("conversations.join", 30);
            const design = yield* link(team, team.ada, "design");
            assert.strictEqual(design.channel?.link?.bot, "adding");
            assert.isAbove(
              yield* onDatabase(
                team.database,
                slackPauseLeft(team.workspaceId, "conversations.join"),
              ),
              0,
            );
            // Paused: another link calls nothing, and the sweep neither.
            const before = membershipCalls(team).length;
            const general = yield* link(team, team.ada, "general");
            assert.strictEqual(general.channel?.link?.bot, "adding");
            yield* team.slackService.sweep;
            assert.strictEqual(membershipCalls(team).length, before);
            // Over: the sweep joins both.
            yield* onDatabase(team.database, endSlackPausesForTests(team.workspaceId));
            yield* team.slackService.sweep;
            assert.isTrue(isIn(team, ids.design));
            assert.isTrue(isIn(team, ids.general));
            const rows = yield* tab(team, team.ada);
            assert.strictEqual(named(rows, "design").link?.bot, "in");
            assert.strictEqual(named(rows, "general").link?.bot, "in");
          }),
        botOn,
      ),
    timeout * 2,
  );

  it.live(
    "a refused join is the step by hand; the sweep tries it again only a day later",
    () =>
      withSlackTeam(
        (team) =>
          Effect.gen(function* () {
            addChannels(team);
            yield* connect(team, team.ada, team.slack.people.ada, { bot: {} });
            team.slack.refuseCalls("conversations.join", "restricted_action");
            const design = yield* link(team, team.ada, "design");
            assert.strictEqual(design.channel?.link?.bot, "add-by-hand");
            assert.strictEqual(design.channel?.link?.canAddBot, true);
            team.slack.refuseCalls("conversations.join", null);
            const before = membershipCalls(team).length;
            yield* team.slackService.sweep;
            assert.strictEqual(membershipCalls(team).length, before);
          }),
        botOn,
      ),
    timeout,
  );
});

describe("approving Zeke Sync", () => {
  it.live(
    "puts the bot in every linked channel, a private one by the approver's own token",
    () =>
      withSlackTeam(
        (team) =>
          Effect.gen(function* () {
            addChannels(team);
            // Connected before the bot: links with no bot key.
            yield* connect(team, team.ada, team.slack.people.ada);
            yield* link(team, team.ada, "design");
            yield* link(team, team.ada, "hiring");
            const before = yield* tabRaw(team, team.ada);
            assert.notInclude(before.raw, '"bot"');
            assert.deepStrictEqual(membershipCalls(team), []);
            // Approve: the bot joins design and Ada invites it to hiring.
            yield* connect(team, team.ada, team.slack.people.ada, { bot: {} });
            assert.isTrue(isIn(team, ids.design));
            assert.isTrue(isIn(team, ids.hiring));
            const invites = team.slack.written.filter(
              (entry) => entry.method === "conversations.invite",
            );
            assert.deepStrictEqual(
              invites.map((entry) => entry.userId),
              [team.slack.people.ada.id],
            );
            const rows = yield* tab(team, team.ada);
            assert.strictEqual(named(rows, "design").link?.bot, "in");
            assert.strictEqual(named(rows, "hiring").link?.bot, "in");
            // Approved again: asked again, and Slack's `already_in_channel`
            // (a warning on the join, an error of the invite) is a success.
            const joins = () => botCalls(team).filter((method) => method === "conversations.join");
            const joined = joins().length;
            yield* connect(team, team.ada, team.slack.people.ada, { bot: {} });
            assert.strictEqual(joins().length, joined + 1);
            assert.strictEqual(
              team.slack.calls.filter((method) => method === "conversations.invite").length,
              2,
            );
            const after = yield* tab(team, team.ada);
            assert.strictEqual(named(after, "design").link?.bot, "in");
            assert.strictEqual(named(after, "hiring").link?.bot, "in");
          }),
        botOn,
      ),
    timeout * 2,
  );
});

describe("the fixes of where the bot is", () => {
  it.live(
    "revoked, then approved again: what Zeke held is asked again, the read marks nothing removed, it rejoins",
    () =>
      withSlackTeam(
        (team) =>
          Effect.gen(function* () {
            addChannels(team);
            yield* connect(team, team.ada, team.slack.people.ada, { bot: {} });
            yield* link(team, team.ada, "design");
            yield* link(team, team.ada, "general");
            // Slack revokes the bot's token; the app's bot leaves the channels with it.
            const revoked = yield* team.fetchSlack(
              slackEventsPath,
              yield* signedEventRequest(
                slackEvents.tokensRevoked(team.slack.teams.test.id, [], [botUserOf(team)]),
              ),
            );
            assert.strictEqual(revoked.status, 200);
            const { ada, linus } = team.slack.people;
            team.slack.changeChannel(ids.design, { members: [linus.id] });
            team.slack.changeChannel(ids.general, { members: [ada.id, linus.id] });
            // Approved again while Slack asks joins to wait: nothing rejoins yet.
            team.slack.rateLimitNext("conversations.join", 30);
            yield* connect(team, team.ada, team.slack.people.ada, { bot: {} });
            // A complete read finds the bot in neither: no removal (nobody took it out).
            yield* refresh(team, team.ada);
            assert.include(botCalls(team), "users.conversations");
            const waiting = yield* tab(team, team.ada);
            assert.strictEqual(named(waiting, "design").link?.bot, "adding");
            assert.strictEqual(named(waiting, "general").link?.bot, "adding");
            // The pause over, the sweep rejoins both.
            yield* onDatabase(team.database, endSlackPausesForTests(team.workspaceId));
            yield* team.slackService.sweep;
            const rows = yield* tab(team, team.ada);
            assert.strictEqual(named(rows, "design").link?.bot, "in");
            assert.strictEqual(named(rows, "general").link?.bot, "in");
            assert.isTrue(isIn(team, ids.design));
            assert.isTrue(isIn(team, ids.general));
          }),
        botOn,
      ),
    timeout * 2,
  );

  it.live("a leave committed while the sweep works through its list is never undone", () =>
    withSlackTeam(
      (team) =>
        Effect.gen(function* () {
          addChannels(team);
          yield* connect(team, team.ada, team.slack.people.ada, { bot: {} });
          // Both links wait for the sweep: the first join answered 429.
          team.slack.rateLimitNext("conversations.join", 30);
          yield* link(team, team.ada, "design");
          yield* link(team, team.ada, "general");
          yield* onDatabase(team.database, endSlackPausesForTests(team.workspaceId));
          const joinsSoFar = team.slack.calls.filter(
            (method) => method === "conversations.join",
          ).length;
          // While the sweep joins design, someone takes the bot out of general.
          team.slack.afterCall("conversations.join", joinsSoFar + 1, () =>
            Effect.runPromise(
              sendEvent(team, {
                type: "member_left_channel",
                user: botUserOf(team),
                channel: ids.general,
                channel_type: "C",
                team: team.slack.teams.test.id,
              }),
            ),
          );
          yield* team.slackService.sweep;
          assert.isTrue(isIn(team, ids.design));
          assert.isFalse(isIn(team, ids.general));
          assert.strictEqual(
            team.slack.calls.filter((method) => method === "conversations.join").length,
            joinsSoFar + 1,
          );
          assert.strictEqual(named(yield* tab(team, team.ada), "general").link?.bot, "removed");
        }),
      botOn,
    ),
  );

  it.live(
    "a rate-limited invite becomes the step by hand at the sweep, which never invites",
    () =>
      withSlackTeam(
        (team) =>
          Effect.gen(function* () {
            addChannels(team);
            yield* connect(team, team.ada, team.slack.people.ada, { bot: {} });
            team.slack.rateLimitNext("conversations.invite", 30);
            const hiring = yield* link(team, team.ada, "hiring");
            assert.strictEqual(hiring.channel?.link?.bot, "adding");
            const invites = () =>
              team.slack.calls.filter((method) => method === "conversations.invite").length;
            const before = invites();
            yield* onDatabase(team.database, endSlackPausesForTests(team.workspaceId));
            yield* team.slackService.sweep;
            assert.strictEqual(invites(), before);
            const row = named(yield* tab(team, team.ada), "hiring");
            assert.strictEqual(row.link?.bot, "add-by-hand");
            // Ada can still invite it herself.
            assert.strictEqual(row.link?.canAddBot, true);
          }),
        botOn,
      ),
    timeout * 2,
  );
});

describe("where the bot is", () => {
  it.live(
    "the read of its own channels notes a removal Zeke never heard, and the sweep leaves it out",
    () =>
      withSlackTeam(
        (team) =>
          Effect.gen(function* () {
            addChannels(team);
            yield* connect(team, team.ada, team.slack.people.ada, { bot: {} });
            yield* link(team, team.ada, "design");
            assert.isTrue(isIn(team, ids.design));
            // Taken out with no event Zeke heard.
            team.slack.changeChannel(ids.design, { members: [team.slack.people.linus.id] });
            yield* refresh(team, team.ada);
            assert.include(botCalls(team), "users.conversations");
            assert.strictEqual(named(yield* tab(team, team.ada), "design").link?.bot, "removed");
            const before = membershipCalls(team).length;
            yield* team.slackService.sweep;
            assert.strictEqual(membershipCalls(team).length, before);
          }),
        botOn,
      ),
    timeout * 2,
  );

  it.live("its join and leave events say where it is; another bot's change nothing", () =>
    withSlackTeam(
      (team) =>
        Effect.gen(function* () {
          addChannels(team);
          yield* connect(team, team.ada, team.slack.people.ada, { bot: {} });
          team.slack.refuseCalls("conversations.join", "restricted_action");
          yield* link(team, team.ada, "design");
          team.slack.refuseCalls("conversations.join", null);
          const event = (type: string, user: string) => ({
            type,
            user,
            channel: ids.design,
            channel_type: "C",
            team: team.slack.teams.test.id,
          });
          yield* sendEvent(team, event("member_joined_channel", "U0BOTOTHER"));
          assert.strictEqual(named(yield* tab(team, team.ada), "design").link?.bot, "add-by-hand");
          yield* sendEvent(team, event("member_joined_channel", botUserOf(team)));
          assert.strictEqual(named(yield* tab(team, team.ada), "design").link?.bot, "in");
          yield* sendEvent(team, event("member_left_channel", botUserOf(team)));
          assert.strictEqual(named(yield* tab(team, team.ada), "design").link?.bot, "removed");
        }),
      botOn,
    ),
  );
});

describe("an unseen row, and links that keep failing", () => {
  it.live(
    "an admin who cannot see a private linked channel gets the link's not-found, and nothing is written",
    () =>
      withSlackTeam(
        (team) =>
          Effect.gen(function* () {
            addChannels(team);
            yield* connect(team, team.ada, team.slack.people.ada, { bot: {} });
            // Ada's invite waits for Slack: the row says adding.
            team.slack.rateLimitNext("conversations.invite", 30);
            const hiring = yield* link(team, team.ada, "hiring");
            assert.strictEqual(hiring.channel?.link?.bot, "adding");
            // Grace, an admin with no Slack account and not in the private channel.
            assert.isUndefined((yield* tab(team, team.grace)).find((row) => row.name === "hiring"));
            yield* expectJson(
              yield* pressAdd(team, team.grace, hiring.linkId),
              404,
              SlackLinkNotFound,
            );
            assert.strictEqual(named(yield* tab(team, team.ada), "hiring").link?.bot, "adding");
          }),
        botOn,
      ),
    timeout * 2,
  );

  it.live(
    "Approve skips a private linked channel the approver's tab does not list",
    () =>
      withSlackTeam(
        (team) =>
          Effect.gen(function* () {
            addChannels(team);
            yield* connect(team, team.ada, team.slack.people.ada, { bot: {} });
            yield* link(team, team.ada, "design");
            // Ada's invite waits for Slack, then the pause ends: hiring is adding.
            team.slack.rateLimitNext("conversations.invite", 30);
            const hiring = yield* link(team, team.ada, "hiring");
            assert.strictEqual(hiring.channel?.link?.bot, "adding");
            yield* onDatabase(team.database, endSlackPausesForTests(team.workspaceId));
            // Grace approves with a Slack account in neither hiring nor its Zeke channel.
            const grace = { id: "U0000GRC01", teamId: team.slack.teams.test.id };
            team.slack.changeChannel(ids.design, { members: [team.slack.people.linus.id] });
            yield* connect(team, team.grace, grace, { bot: {} });
            assert.isUndefined((yield* tab(team, team.grace)).find((row) => row.name === "hiring"));
            // design (which she sees) is joined again; hiring is left as it was.
            assert.isTrue(isIn(team, ids.design));
            assert.strictEqual(named(yield* tab(team, team.ada), "hiring").link?.bot, "adding");
            assert.deepStrictEqual(
              team.slack.written
                .filter((entry) => entry.method === "conversations.invite")
                .map((entry) => entry.userId),
              [],
            );
          }),
        botOn,
      ),
    timeout * 2,
  );

  it.live(
    "25 public links Slack never answers do not starve a newer one: the sweep takes the least recently tried",
    () =>
      withSlackTeam(
        (team) =>
          Effect.gen(function* () {
            const teamId = team.slack.teams.test.id;
            const names = Array.from(
              { length: 25 },
              (_, index) => `old-${String(index).padStart(2, "0")}`,
            );
            names.forEach((name, index) =>
              team.slack.addChannel({
                id: `C0000O${String(index).padStart(4, "0")}`,
                teamId,
                name,
                members: [team.slack.people.ada.id],
              }),
            );
            team.slack.addChannel({
              id: "C0000NEWER1",
              teamId,
              name: "newer",
              members: [team.slack.people.ada.id],
            });
            yield* connect(team, team.ada, team.slack.people.ada, { bot: {} });
            // Slack is out of reach for every join (`internal_error`).
            team.slack.refuseCalls("conversations.join", "internal_error");
            for (const name of names) {
              yield* link(team, team.ada, name);
            }
            const newer = yield* link(team, team.ada, "newer");
            // No answer is no failure and no removal.
            assert.strictEqual(newer.channel?.link?.bot, "adding");
            yield* team.slackService.sweep;
            // Slack answers again: the second sweep reaches the newer link.
            team.slack.refuseCalls("conversations.join", null);
            yield* team.slackService.sweep;
            assert.isTrue(isIn(team, "C0000NEWER1"));
            assert.strictEqual(named(yield* tab(team, team.ada), "newer").link?.bot, "in");
          }),
        botOn,
      ),
    timeout * 6,
  );
});
