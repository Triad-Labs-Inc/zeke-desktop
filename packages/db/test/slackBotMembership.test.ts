import { assert, describe, it } from "@effect/vitest";
import { eq, sql } from "drizzle-orm";
import { Effect } from "effect";
import { Database, drizzleOf, inTransaction, toDatabaseError } from "../src/Database.ts";
import {
  applySlackChannelEvent,
  canInviteSlackBot,
  claimSlackChannelsRead,
  createWorkspace,
  endSlackChannelsRead,
  findSlackBotReader,
  findSlackBotTarget,
  findSlackChannelRow,
  findWorkspaceMember,
  finishSlackConnect,
  holdSlackConnectResult,
  linkSlackChannel,
  listChannelsOf,
  listSlackBotTargets,
  listSlackBotTargetsDue,
  listSlackChannels,
  markSlackBotDead,
  markSlackBotJoined,
  markSlackBotNotInChannel,
  markSlackBotTried,
  markSlackBotJoinFailed,
  saveSlackBotChannels,
  saveSlackChannelsListPage,
  saveSlackChannelsMemberPage,
  slackBotCheckStart,
  slackChannelHasConnectedMember,
  type SlackChannelInput,
  spendSlackConnectState,
  startSlackConnectAttempt,
  unlinkSlackChannel,
} from "../src/index.ts";
import { slackChannels, slackLinks, type WorkspaceRole } from "../src/schema.ts";
import {
  findSlackBotReaderStatement,
  listSlackBotTargetsDueStatement,
} from "../src/slack/slackBotMembership.ts";
import { addWorkspaceMemberForTests } from "../src/testing.ts";
import {
  analyzePlanDatabase,
  atLocalDatabase,
  atPlanDatabase,
  insertUser,
  planTestTimeout,
  timeout,
} from "./testDatabase.ts";

/**
 * The Zeke Sync bot's membership of linked channels against the real local
 * Postgres: its membership events and the doubt rule, the marks a join, a
 * read of its channels and a post's `not_in_channel` make (never over a
 * newer write), the tries noted on a link, the sweep's targets and its
 * plan, who may invite it, and the Channels tab's `bot` and `canAddBot`.
 * First: with no ready bot (the settings file from before the bot), or
 * with the bot left out (`SLACK_BOT=off`), nothing of it shows or
 * changes. Slack ids are invented, and each test makes its own Slack team.
 */

const newTeamId = () => `T0TEST${crypto.randomUUID().slice(0, 8).toUpperCase()}`;

const fakeToken = (byte: number) => ({
  ciphertext: new Uint8Array([byte, byte, byte]),
  iv: new Uint8Array(12).fill(byte),
  keyVersion: 1,
});

const botUserId = "U0000BOT01";

/**
 * A team (owner, admin, member) whose workspace is connected to a new
 * Slack team by the owner, with the Zeke Sync bot approved unless
 * `withBot` is false.
 */
const makeTeam = (withBot = true) =>
  Effect.gen(function* () {
    const owner = yield* insertUser("Owner");
    const workspace = yield* createWorkspace({ name: "Team", userId: owner });
    const add = (name: string, role: WorkspaceRole) =>
      Effect.gen(function* () {
        const userId = yield* insertUser(name);
        yield* addWorkspaceMemberForTests({ workspaceId: workspace.id, userId, role });
        return userId;
      });
    const memberOf = (userId: string) => findWorkspaceMember({ workspaceId: workspace.id, userId });
    const teamId = newTeamId();
    const connect = (
      userId: string,
      slackUserId: string,
      purpose: "workspace" | "own",
      options: { readonly scopes?: string; readonly bot?: boolean } = {},
    ) =>
      Effect.gen(function* () {
        const stateHash = `state-${crypto.randomUUID()}`;
        yield* startSlackConnectAttempt(yield* memberOf(userId), {
          purpose,
          desktopBuild: "development",
          stateHash,
        });
        const spent = yield* spendSlackConnectState(stateHash);
        const finishCodeHash = `finish-${crypto.randomUUID()}`;
        yield* holdSlackConnectResult(spent?.attemptId ?? "", {
          slackTeamId: teamId,
          slackTeamName: "Example Team",
          slackUserId,
          scopes: options.scopes ?? "channels:read,groups:read",
          token: fakeToken(7),
          finishCodeHash,
          ...(options.bot === true
            ? {
                bot: {
                  token: fakeToken(40),
                  botUserId,
                  botId: "B0000BOT01",
                  appId: "A0000TEST1",
                  scopes: "chat:write,channels:join",
                },
              }
            : {}),
        });
        return yield* finishSlackConnect(yield* memberOf(userId), finishCodeHash);
      });
    const admin = yield* add("Admin", "admin");
    const member = yield* add("Member", "member");
    const finished = yield* connect(owner, "U0000OWN01", "workspace", {
      bot: withBot,
      scopes: "channels:read,groups:read,groups:write.invites",
    });
    assert.strictEqual(finished.botApproved, withBot);
    return { owner, admin, member, workspaceId: workspace.id, teamId, memberOf, connect };
  });

type Team = Effect.Success<ReturnType<typeof makeTeam>>;

const channel = (
  slackChannelId: string,
  name: string,
  fields: Partial<SlackChannelInput> = {},
): SlackChannelInput => ({
  slackChannelId,
  name,
  isPrivate: false,
  isShared: false,
  isArchived: false,
  memberCount: null,
  ...fields,
});

/**
 * A whole read: a public "design", a public "general", and the owner in
 * those and a private "hiring", with `extra` public channels listed too.
 */
const readUsual = (team: Team, extra: ReadonlyArray<SlackChannelInput> = []) =>
  Effect.gen(function* () {
    const lease = yield* claimSlackChannelsRead({ workspaceId: team.workspaceId, seconds: 60 });
    assert.isDefined(lease);
    yield* saveSlackChannelsListPage({
      lease,
      channels: [channel("C0000GEN01", "general"), channel("C0000DES01", "design"), ...extra],
      nextCursor: null,
    });
    yield* saveSlackChannelsMemberPage({
      lease,
      slackUserId: "U0000OWN01",
      channels: [
        channel("C0000GEN01", "general"),
        channel("C0000DES01", "design"),
        channel("G0000HIR01", "hiring", { isPrivate: true }),
      ],
      nextCursor: null,
    });
    assert.isTrue(yield* endSlackChannelsRead({ lease }));
  });

const tabOf = (team: Team, userId: string, withBot = true) =>
  Effect.gen(function* () {
    const page = yield* listSlackChannels(yield* team.memberOf(userId), {
      query: "",
      after: null,
      limit: 100,
      withBot,
    });
    return page.channels;
  });

const rowNamed = <Row extends { readonly name: string }>(
  rows: ReadonlyArray<Row>,
  name: string,
) => {
  const row = rows.find((entry) => entry.name === name);
  assert.isDefined(row, `no row ${name}`);
  return row as Row;
};

/** Links the Slack channel named `name` to a new channel, as the owner: answers the link's id. */
const linkNamed = (team: Team, name: string) =>
  Effect.gen(function* () {
    const made = yield* linkSlackChannel(yield* team.memberOf(team.owner), {
      slackChannelRowId: rowNamed(yield* tabOf(team, team.owner), name).id,
      target: { kind: "new" },
    });
    return made.linkId;
  });

/** The bot columns of a Slack channel's row. */
const botColumnsOf = (team: Team, slackChannelId: string) =>
  Effect.gen(function* () {
    const [row] = yield* drizzleOf(yield* Database)
      .select({
        botMember: slackChannels.botMember,
        botRemoved: sql<boolean>`(${slackChannels.botRemovedAt} is not null)`,
        // float8 may come back as text: read as a number below.
        eventTime: sql<
          number | string | null
        >`extract(epoch from ${slackChannels.botMemberEventTime})::float8`,
      })
      .from(slackChannels)
      .where(
        sql`${slackChannels.workspaceId} = ${team.workspaceId}::uuid and ${slackChannels.slackChannelId} = ${slackChannelId}`,
      );
    assert.isDefined(row);
    return {
      botMember: row.botMember,
      botRemoved: row.botRemoved,
      eventTime: row.eventTime === null ? null : Number(row.eventTime),
    };
  });

const botEvent = (
  team: Team,
  kind: "memberJoined" | "memberLeft",
  slackChannelId: string,
  eventTime: number | null,
  slackUserId = botUserId,
  withBot = true,
) =>
  applySlackChannelEvent({
    teamId: team.teamId,
    event: { kind, slackChannelId, slackUserId },
    eventTime,
    withBot,
  });

const targetOf = (team: Team, linkId: string) =>
  Effect.gen(function* () {
    const target = yield* findSlackBotTarget({ workspaceId: team.workspaceId, linkId });
    assert.isDefined(target);
    return target;
  });

/** The workspace's Slack channel rows, whole, but for the time of the last update. */
const readRows = (team: Team) =>
  Effect.gen(function* () {
    const rows = yield* drizzleOf(yield* Database)
      .select()
      .from(slackChannels)
      .where(eq(slackChannels.workspaceId, team.workspaceId))
      .orderBy(slackChannels.slackChannelId);
    return rows.map(({ updatedAt: _updatedAt, ...rest }) => rest);
  });

describe("with no ready bot, or the bot left out", () => {
  it.live(
    "shows no bot key, lists no target, and a bot user's events change nothing",
    () =>
      atLocalDatabase(
        Effect.gen(function* () {
          const team = yield* makeTeam(false);
          yield* readUsual(team);
          const linkId = yield* linkNamed(team, "design");
          // The settings file from before the bot: no ready bot.
          for (const userId of [team.owner, team.admin, team.member]) {
            const row = rowNamed(yield* tabOf(team, userId), "design");
            assert.notProperty(row.link ?? {}, "bot");
            assert.notProperty(row.link ?? {}, "canAddBot");
          }
          assert.isUndefined(yield* findSlackBotTarget({ workspaceId: team.workspaceId, linkId }));
          assert.lengthOf(
            yield* listSlackBotTargets({ workspaceId: team.workspaceId, limit: 10 }),
            0,
          );
          assert.lengthOf(
            yield* listSlackBotTargetsDue({ limit: 10, onlyWorkspaceIds: [team.workspaceId] }),
            0,
          );
          // A bot user's membership events are those of anyone not connected: nothing.
          const before = yield* readRows(team);
          const joined = yield* botEvent(team, "memberJoined", "C0000DES01", 1_800_000_000);
          const left = yield* botEvent(team, "memberLeft", "C0000GEN01", 1_800_000_001);
          for (const outcome of [joined, left]) {
            assert.deepStrictEqual(outcome, {
              workspaceId: team.workspaceId,
              changed: false,
              readDue: false,
              linksChanged: false,
            });
          }
          assert.deepStrictEqual(yield* readRows(team), before);
        }),
      ),
    timeout,
  );

  it.live(
    "with a ready bot but the bot left out (SLACK_BOT=off), the tab has no bot key",
    () =>
      atLocalDatabase(
        Effect.gen(function* () {
          const team = yield* makeTeam();
          yield* readUsual(team);
          yield* linkNamed(team, "design");
          for (const userId of [team.owner, team.admin, team.member]) {
            const row = rowNamed(yield* tabOf(team, userId, false), "design");
            assert.notProperty(row.link ?? {}, "bot");
            assert.notProperty(row.link ?? {}, "canAddBot");
            const found = yield* findSlackChannelRow(yield* team.memberOf(userId), row.id);
            assert.notProperty(found?.link ?? {}, "bot");
          }
        }),
      ),
    timeout,
  );

  it.live(
    "with a ready bot but the bot left out (SLACK_BOT=off), its events are a stranger's: no write, no read",
    () =>
      atLocalDatabase(
        Effect.gen(function* () {
          const team = yield* makeTeam();
          yield* readUsual(team);
          yield* linkNamed(team, "design");
          const before = yield* readRows(team);
          const outcomes = [
            yield* botEvent(team, "memberJoined", "C0000DES01", 1_800_000_000, botUserId, false),
            // A tie, an undated one and an unknown channel would each read with the bot on.
            yield* botEvent(team, "memberLeft", "C0000DES01", 1_800_000_000, botUserId, false),
            yield* botEvent(team, "memberJoined", "C0000GEN01", null, botUserId, false),
            yield* botEvent(team, "memberJoined", "C0000NEW01", 1_800_000_001, botUserId, false),
          ];
          for (const outcome of outcomes) {
            assert.deepStrictEqual(outcome, {
              workspaceId: team.workspaceId,
              changed: false,
              readDue: false,
              linksChanged: false,
            });
          }
          assert.deepStrictEqual(yield* readRows(team), before);
        }),
      ),
    timeout,
  );

  it.live("a revoked bot's events are a stranger's: nothing changes", () =>
    atLocalDatabase(
      Effect.gen(function* () {
        const team = yield* makeTeam();
        yield* readUsual(team);
        yield* linkNamed(team, "design");
        yield* markSlackBotDead({ workspaceId: team.workspaceId, tokenIv: fakeToken(40).iv });
        const before = yield* readRows(team);
        const outcome = yield* botEvent(team, "memberJoined", "C0000DES01", 1_800_000_000);
        assert.isFalse(outcome?.changed);
        assert.isFalse(outcome?.readDue);
        assert.deepStrictEqual(yield* readRows(team), before);
        assert.notProperty(rowNamed(yield* tabOf(team, team.owner), "design").link ?? {}, "bot");
      }),
    ),
  );
});

describe("the bot's membership events", () => {
  it.live(
    "a newer join puts it in, a leave takes it out and notes it, an older one changes nothing",
    () =>
      atLocalDatabase(
        Effect.gen(function* () {
          const team = yield* makeTeam();
          yield* readUsual(team);
          yield* linkNamed(team, "design");
          const joined = yield* botEvent(team, "memberJoined", "C0000DES01", 1_800_000_010);
          assert.isTrue(joined?.changed);
          assert.isFalse(joined?.readDue);
          assert.deepStrictEqual(yield* botColumnsOf(team, "C0000DES01"), {
            botMember: true,
            botRemoved: false,
            eventTime: 1_800_000_010,
          });
          assert.strictEqual(rowNamed(yield* tabOf(team, team.owner), "design").link?.bot, "in");

          // A leave dispatched before that join came late: nothing.
          const late = yield* botEvent(team, "memberLeft", "C0000DES01", 1_800_000_005);
          assert.isFalse(late?.changed);
          assert.isTrue((yield* botColumnsOf(team, "C0000DES01")).botMember);

          const left = yield* botEvent(team, "memberLeft", "C0000DES01", 1_800_000_020);
          assert.isTrue(left?.changed);
          assert.isFalse(left?.readDue);
          assert.deepStrictEqual(yield* botColumnsOf(team, "C0000DES01"), {
            botMember: false,
            botRemoved: true,
            eventTime: 1_800_000_020,
          });
          assert.strictEqual(
            rowNamed(yield* tabOf(team, team.owner), "design").link?.bot,
            "removed",
          );
          // A join dispatched before the leave: nothing.
          yield* botEvent(team, "memberJoined", "C0000DES01", 1_800_000_015);
          assert.isFalse((yield* botColumnsOf(team, "C0000DES01")).botMember);
          // Someone puts it back in Slack: in, no longer taken out.
          yield* botEvent(team, "memberJoined", "C0000DES01", 1_800_000_030);
          assert.deepStrictEqual(yield* botColumnsOf(team, "C0000DES01"), {
            botMember: true,
            botRemoved: false,
            eventTime: 1_800_000_030,
          });
        }),
      ),
    timeout,
  );

  it.live(
    "a doubt never puts it in: a join in the same second, or undated, makes a read due instead",
    () =>
      atLocalDatabase(
        Effect.gen(function* () {
          const team = yield* makeTeam();
          yield* readUsual(team);
          yield* botEvent(team, "memberLeft", "C0000DES01", 1_800_000_040);
          const tie = yield* botEvent(team, "memberJoined", "C0000DES01", 1_800_000_040);
          assert.isTrue(tie?.readDue);
          assert.isFalse(tie?.changed);
          assert.deepStrictEqual(yield* botColumnsOf(team, "C0000DES01"), {
            botMember: false,
            botRemoved: true,
            eventTime: 1_800_000_040,
          });
          const undated = yield* botEvent(team, "memberJoined", "C0000DES01", null);
          assert.isTrue(undated?.readDue);
          assert.isFalse((yield* botColumnsOf(team, "C0000DES01")).botMember);

          // A leave in the same second as its join wins, and reads too.
          yield* botEvent(team, "memberJoined", "C0000GEN01", 1_800_000_050);
          const leaveTie = yield* botEvent(team, "memberLeft", "C0000GEN01", 1_800_000_050);
          assert.isTrue(leaveTie?.readDue);
          assert.deepStrictEqual(yield* botColumnsOf(team, "C0000GEN01"), {
            botMember: false,
            botRemoved: true,
            eventTime: 1_800_000_050,
          });
          // A channel Zeke does not know: a read is due, nothing written.
          const unknown = yield* botEvent(team, "memberJoined", "C0000NEW01", 1_800_000_060);
          assert.isTrue(unknown?.readDue);
          // Another bot user is no connected account: nothing, as before the bot.
          const stranger = yield* botEvent(
            team,
            "memberJoined",
            "C0000DES01",
            1_800_000_070,
            "U0000BOT99",
          );
          assert.isFalse(stranger?.changed);
          assert.isFalse(stranger?.readDue);
        }),
      ),
    timeout,
  );
});

describe("a join's answer and a read of the bot's channels", () => {
  it.live(
    "put the bot in only when nothing wrote it after the check started, and note the try",
    () =>
      atLocalDatabase(
        Effect.gen(function* () {
          const team = yield* makeTeam();
          yield* readUsual(team);
          const linkId = yield* linkNamed(team, "design");
          const target = yield* targetOf(team, linkId);
          assert.deepStrictEqual(
            { ...target, activation: "", linkId: "", slackChannelRowId: "" },
            {
              workspaceId: team.workspaceId,
              linkId: "",
              activation: "",
              slackChannelRowId: "",
              slackChannelId: "C0000DES01",
              isPrivate: false,
              botUserId,
              botMember: false,
              botRemoved: false,
              failure: null,
            },
          );
          const ids = { workspaceId: team.workspaceId, linkId, activation: target.activation };
          assert.isTrue(yield* markSlackBotJoinFailed({ ...ids, failure: "rate-limited" }));
          assert.isFalse(yield* markSlackBotJoinFailed({ ...ids, failure: "rate-limited" }));
          assert.strictEqual((yield* targetOf(team, linkId)).failure, "rate-limited");
          assert.strictEqual(
            rowNamed(yield* tabOf(team, team.owner), "design").link?.bot,
            "adding",
          );

          // A leave Zeke received after the join started keeps the bot out.
          const started = yield* slackBotCheckStart;
          yield* botEvent(team, "memberLeft", "C0000DES01", 1_800_000_100);
          yield* markSlackBotJoined({ ...ids, slackChannelId: "C0000DES01", startedAt: started });
          assert.isFalse((yield* botColumnsOf(team, "C0000DES01")).botMember);
          // The try is noted, the failure gone.
          assert.isNull((yield* targetOf(team, linkId)).failure);

          // Started after it (an admin's "Add Zeke Sync"): in, no longer taken out.
          const again = yield* slackBotCheckStart;
          assert.isTrue(
            yield* markSlackBotJoined({ ...ids, slackChannelId: "C0000DES01", startedAt: again }),
          );
          assert.deepStrictEqual(yield* botColumnsOf(team, "C0000DES01"), {
            botMember: true,
            botRemoved: false,
            eventTime: 1_800_000_100,
          });
        }),
      ),
    timeout,
  );

  it.live(
    "a try of an earlier activation is not noted, and linking again clears the last try",
    () =>
      atLocalDatabase(
        Effect.gen(function* () {
          const team = yield* makeTeam();
          yield* readUsual(team);
          const linkId = yield* linkNamed(team, "design");
          const first = yield* targetOf(team, linkId);
          yield* markSlackBotJoinFailed({
            workspaceId: team.workspaceId,
            linkId,
            activation: first.activation,
            failure: "refused",
          });
          assert.strictEqual(
            rowNamed(yield* tabOf(team, team.owner), "design").link?.bot,
            "add-by-hand",
          );
          const owner = yield* team.memberOf(team.owner);
          yield* unlinkSlackChannel(owner, linkId);
          const [again] = yield* drizzleOf(yield* Database)
            .select({ channelId: slackLinks.channelId })
            .from(slackLinks)
            .where(eq(slackLinks.id, linkId));
          yield* linkSlackChannel(owner, {
            slackChannelRowId: rowNamed(yield* tabOf(team, team.owner), "design").id,
            target: { kind: "existing", channelId: again?.channelId ?? "" },
          });
          const second = yield* targetOf(team, linkId);
          assert.notStrictEqual(second.activation, first.activation);
          assert.isNull(second.failure);
          assert.isFalse(
            yield* markSlackBotJoinFailed({
              workspaceId: team.workspaceId,
              linkId,
              activation: first.activation,
              failure: "no-inviter",
            }),
          );
          assert.isNull((yield* targetOf(team, linkId)).failure);
        }),
      ),
    timeout,
  );

  it.live(
    "a read of the bot's channels says where it is, a removal where it was, and keeps newer writes",
    () =>
      atLocalDatabase(
        Effect.gen(function* () {
          const team = yield* makeTeam();
          yield* readUsual(team);
          const started = yield* slackBotCheckStart;
          assert.isTrue(
            yield* saveSlackBotChannels({
              workspaceId: team.workspaceId,
              botUserId,
              startedAt: started,
              slackChannelIds: ["C0000DES01", "C0000GEN01"],
              complete: true,
            }),
          );
          assert.isTrue((yield* botColumnsOf(team, "C0000DES01")).botMember);
          assert.isTrue((yield* botColumnsOf(team, "C0000GEN01")).botMember);

          // Not listed any more where it was: out, and taken out (a leave Zeke missed).
          const next = yield* slackBotCheckStart;
          // ...but a join Zeke received after the read started keeps "general".
          yield* botEvent(team, "memberJoined", "C0000GEN01", 1_800_000_200);
          yield* saveSlackBotChannels({
            workspaceId: team.workspaceId,
            botUserId,
            startedAt: next,
            slackChannelIds: [],
            complete: true,
          });
          assert.deepStrictEqual(yield* botColumnsOf(team, "C0000DES01"), {
            botMember: false,
            botRemoved: true,
            eventTime: null,
          });
          assert.isTrue((yield* botColumnsOf(team, "C0000GEN01")).botMember);

          // A list cut short says only where it is.
          const partial = yield* slackBotCheckStart;
          yield* saveSlackBotChannels({
            workspaceId: team.workspaceId,
            botUserId,
            startedAt: partial,
            slackChannelIds: ["C0000DES01"],
            complete: false,
          });
          assert.deepStrictEqual(yield* botColumnsOf(team, "C0000DES01"), {
            botMember: true,
            botRemoved: false,
            eventTime: null,
          });
          assert.isTrue((yield* botColumnsOf(team, "C0000GEN01")).botMember);

          // Another bot user's list writes nothing.
          const other = yield* slackBotCheckStart;
          assert.isFalse(
            yield* saveSlackBotChannels({
              workspaceId: team.workspaceId,
              botUserId: "U0000BOT99",
              startedAt: other,
              slackChannelIds: [],
              complete: true,
            }),
          );
          assert.isTrue((yield* botColumnsOf(team, "C0000DES01")).botMember);
        }),
      ),
    timeout,
  );
});

describe("who adds the bot, and the sweep's targets", () => {
  it.live(
    "only a connected account in the private channel with a scope that invites may invite it",
    () =>
      atLocalDatabase(
        Effect.gen(function* () {
          const team = yield* makeTeam();
          yield* readUsual(team);
          // The owner granted groups:write.invites and is in "hiring".
          assert.isTrue(yield* canInviteSlackBot(yield* team.memberOf(team.owner), "G0000HIR01"));
          // Not in the channel, as far as Zeke read.
          assert.isFalse(yield* canInviteSlackBot(yield* team.memberOf(team.owner), "G0000OTH01"));
          // The admin's account without the scope; then with read marks' groups:write.
          yield* team.connect(team.admin, "U0000ADM01", "own");
          yield* applySlackChannelEvent({
            teamId: team.teamId,
            event: {
              kind: "memberJoined",
              slackChannelId: "G0000HIR01",
              slackUserId: "U0000ADM01",
            },
            eventTime: 1_800_000_300,
          });
          assert.isFalse(yield* canInviteSlackBot(yield* team.memberOf(team.admin), "G0000HIR01"));
          yield* team.connect(team.admin, "U0000ADM01", "own", {
            scopes: "channels:read,groups:read,channels:write,groups:write",
          });
          assert.isTrue(yield* canInviteSlackBot(yield* team.memberOf(team.admin), "G0000HIR01"));
          // No account at all.
          assert.isFalse(yield* canInviteSlackBot(yield* team.memberOf(team.member), "G0000HIR01"));
        }),
      ),
    timeout,
  );

  it.live(
    "the tab says where the bot stands, and offers Add Zeke Sync only to who can",
    () =>
      atLocalDatabase(
        Effect.gen(function* () {
          const team = yield* makeTeam();
          yield* readUsual(team);
          yield* linkNamed(team, "design");
          const hiringLink = yield* linkNamed(team, "hiring");
          const owners = yield* tabOf(team, team.owner);
          assert.deepStrictEqual(rowNamed(owners, "design").link?.bot, "adding");
          assert.strictEqual(rowNamed(owners, "design").link?.canAddBot, true);
          // A private one: the owner's own account is in it, with the scope.
          assert.strictEqual(rowNamed(owners, "hiring").link?.canAddBot, true);
          // The admin may add it to a public one only.
          const admins = yield* tabOf(team, team.admin);
          assert.strictEqual(rowNamed(admins, "design").link?.canAddBot, true);
          assert.isUndefined(admins.find((row) => row.name === "hiring"));
          // A member sees where it stands, never the button.
          const members = yield* tabOf(team, team.member);
          assert.strictEqual(rowNamed(members, "design").link?.bot, "adding");
          assert.notProperty(rowNamed(members, "design").link ?? {}, "canAddBot");
          // Nobody to invite it: by hand.
          const hiring = yield* targetOf(team, hiringLink);
          yield* markSlackBotJoinFailed({
            workspaceId: team.workspaceId,
            linkId: hiringLink,
            activation: hiring.activation,
            failure: "no-inviter",
          });
          assert.strictEqual(
            rowNamed(yield* tabOf(team, team.owner), "hiring").link?.bot,
            "add-by-hand",
          );
          // In: no button.
          yield* botEvent(team, "memberJoined", "C0000DES01", 1_800_000_400);
          const after = rowNamed(yield* tabOf(team, team.owner), "design");
          assert.strictEqual(after.link?.bot, "in");
          assert.notProperty(after.link ?? {}, "canAddBot");
          // An unlinked row says nothing of the bot.
          assert.notProperty(rowNamed(yield* tabOf(team, team.owner), "general"), "bot");
          assert.isNull(rowNamed(yield* tabOf(team, team.owner), "general").link);
        }),
      ),
    timeout,
  );

  it.live(
    "the sweep takes public links to try again and private ones never tried, never a removed bot",
    () =>
      atLocalDatabase(
        Effect.gen(function* () {
          const team = yield* makeTeam();
          // Approved two days ago, so a try a day old counts.
          yield* drizzleOf(yield* Database).execute(
            sql`update slack_workspaces set bot_approved_at = now() - interval '2 days' where workspace_id = ${team.workspaceId}::uuid`,
          );
          yield* readUsual(team);
          const design = yield* linkNamed(team, "design");
          const general = yield* linkNamed(team, "general");
          const hiring = yield* linkNamed(team, "hiring");
          const due = () =>
            listSlackBotTargetsDue({ limit: 10, onlyWorkspaceIds: [team.workspaceId] }).pipe(
              Effect.map((targets) => targets.map((target) => target.slackChannelId).toSorted()),
            );
          assert.deepStrictEqual(yield* due(), ["C0000DES01", "C0000GEN01", "G0000HIR01"]);
          const fail = (linkId: string, failure: "no-inviter" | "refused" | "rate-limited") =>
            Effect.gen(function* () {
              const target = yield* targetOf(team, linkId);
              yield* markSlackBotJoinFailed({
                workspaceId: team.workspaceId,
                linkId,
                activation: target.activation,
                failure,
              });
            });
          yield* fail(design, "rate-limited");
          yield* fail(general, "refused");
          yield* fail(hiring, "no-inviter");
          // Rate-limited goes again; refused waits a day; a private one waits for a person.
          assert.deepStrictEqual(yield* due(), ["C0000DES01"]);
          yield* drizzleOf(yield* Database).execute(
            sql`update slack_links set bot_join_tried_at = now() - interval '25 hours' where id in (${general}::uuid, ${hiring}::uuid)`,
          );
          assert.deepStrictEqual(yield* due(), ["C0000DES01", "C0000GEN01"]);
          // Taken out: never by itself; approval's list leaves it out too.
          yield* botEvent(team, "memberLeft", "C0000DES01", 1_800_000_500);
          assert.deepStrictEqual(yield* due(), ["C0000GEN01"]);
          assert.deepStrictEqual(
            (yield* listSlackBotTargets({ workspaceId: team.workspaceId, limit: 10 }))
              .map((target) => target.slackChannelId)
              .toSorted(),
            ["C0000GEN01", "G0000HIR01"],
          );
          // In: not due.
          yield* botEvent(team, "memberJoined", "C0000GEN01", 1_800_000_510);
          assert.deepStrictEqual(yield* due(), []);
        }),
      ),
    timeout,
  );

  it.live(
    "the sweep's statement reads the ready bots, then their active links, never every link",
    () =>
      atPlanDatabase(
        Effect.gen(function* () {
          // Many workspaces with links and no bot, one with a bot.
          for (let index = 0; index < 6; index += 1) {
            const other = yield* makeTeam(false);
            yield* readUsual(other);
            yield* linkNamed(other, "design");
            yield* linkNamed(other, "general");
          }
          const team = yield* makeTeam();
          yield* readUsual(team);
          yield* linkNamed(team, "design");
          assert.lengthOf(
            yield* listSlackBotTargetsDue({ limit: 10, onlyWorkspaceIds: [team.workspaceId] }),
            1,
          );
          const statement = yield* listSlackBotTargetsDueStatement({ limit: 20 });
          const drizzle = drizzleOf(yield* Database);
          yield* analyzePlanDatabase;
          const plan = yield* inTransaction(drizzle, (tx) =>
            Effect.gen(function* () {
              yield* tx.execute(sql`set local enable_seqscan = off`);
              const result = yield* tx.execute(sql`explain (format json) ${statement}`);
              return JSON.stringify(result.rows);
            }).pipe(Effect.mapError(toDatabaseError)),
          );
          assert.include(plan, `"Index Name":"slack_workspaces_ready_bot_idx"`);
          assert.include(plan, `"Index Name":"slack_links_active_slack_channel_idx"`);
          assert.notInclude(plan, `"Node Type":"Seq Scan"`);
        }),
      ),
    planTestTimeout,
  );
});

describe("a bot approved again, and a channel's id that changes", () => {
  it.live(
    "what Zeke held under an earlier approval is asked again, and a read finding it gone is no removal",
    () =>
      atLocalDatabase(
        Effect.gen(function* () {
          const team = yield* makeTeam();
          yield* readUsual(team);
          const design = yield* linkNamed(team, "design");
          const general = yield* linkNamed(team, "general");
          yield* botEvent(team, "memberJoined", "C0000DES01", 1_800_000_600);
          yield* botEvent(team, "memberJoined", "C0000GEN01", 1_800_000_601);
          const failed = yield* targetOf(team, general);
          // Revoked, then approved again (the same bot user).
          yield* markSlackBotDead({ workspaceId: team.workspaceId, tokenIv: fakeToken(40).iv });
          yield* team.connect(team.owner, "U0000OWN01", "workspace", {
            bot: true,
            scopes: "channels:read,groups:read,groups:write.invites",
          });
          for (const linkId of [design, general]) {
            const target = yield* targetOf(team, linkId);
            assert.isFalse(target.botMember);
            assert.isFalse(target.botRemoved);
          }
          const rows = yield* tabOf(team, team.owner);
          assert.strictEqual(rowNamed(rows, "design").link?.bot, "adding");
          // Both are due to join again.
          assert.deepStrictEqual(
            (yield* listSlackBotTargetsDue({ limit: 10, onlyWorkspaceIds: [team.workspaceId] }))
              .map((target) => target.slackChannelId)
              .toSorted(),
            ["C0000DES01", "C0000GEN01"],
          );
          // A complete read that lists neither: out, never taken out.
          yield* saveSlackBotChannels({
            workspaceId: team.workspaceId,
            botUserId,
            startedAt: yield* slackBotCheckStart,
            slackChannelIds: [],
            complete: true,
          });
          assert.deepStrictEqual(yield* botColumnsOf(team, "C0000DES01"), {
            botMember: false,
            botRemoved: false,
            eventTime: 1_800_000_600,
          });
          // A try from before the approval does not count either.
          assert.isNull((yield* targetOf(team, general)).failure);
          // It joins again.
          const target = yield* targetOf(team, design);
          yield* markSlackBotJoined({
            workspaceId: team.workspaceId,
            linkId: design,
            activation: target.activation,
            slackChannelId: "C0000DES01",
            startedAt: yield* slackBotCheckStart,
          });
          assert.strictEqual(rowNamed(yield* tabOf(team, team.owner), "design").link?.bot, "in");
          assert.isDefined(failed);
        }),
      ),
    timeout,
  );

  it.live(
    "the sweep takes a rate-limited private invite (for no-inviter) and a public channel once no-inviter",
    () =>
      atLocalDatabase(
        Effect.gen(function* () {
          const team = yield* makeTeam();
          yield* readUsual(team);
          const hiring = yield* linkNamed(team, "hiring");
          const design = yield* linkNamed(team, "design");
          const fail = (linkId: string, failure: "no-inviter" | "rate-limited") =>
            Effect.gen(function* () {
              const target = yield* targetOf(team, linkId);
              yield* markSlackBotJoinFailed({
                workspaceId: team.workspaceId,
                linkId,
                activation: target.activation,
                failure,
              });
            });
          yield* fail(hiring, "rate-limited");
          // A public channel noted no-inviter while it was private.
          yield* fail(design, "no-inviter");
          assert.deepStrictEqual(
            (yield* listSlackBotTargetsDue({ limit: 10, onlyWorkspaceIds: [team.workspaceId] }))
              .map((target) => target.slackChannelId)
              .toSorted(),
            ["C0000DES01", "G0000HIR01"],
          );
          yield* fail(hiring, "no-inviter");
          assert.deepStrictEqual(
            (yield* listSlackBotTargetsDue({
              limit: 10,
              onlyWorkspaceIds: [team.workspaceId],
            })).map((target) => target.slackChannelId),
            ["C0000DES01"],
          );
        }),
      ),
    timeout,
  );

  it.live(
    "a join's answer or a read that started before a new approval writes nothing under it",
    () =>
      atLocalDatabase(
        Effect.gen(function* () {
          const team = yield* makeTeam();
          yield* readUsual(team);
          const design = yield* linkNamed(team, "design");
          const target = yield* targetOf(team, design);
          yield* markSlackBotJoinFailed({
            workspaceId: team.workspaceId,
            linkId: design,
            activation: target.activation,
            failure: "rate-limited",
          });
          // Both started, then Zeke Sync is approved again before they answer.
          const joinStarted = yield* slackBotCheckStart;
          const readStarted = yield* slackBotCheckStart;
          yield* team.connect(team.owner, "U0000OWN01", "workspace", {
            bot: true,
            scopes: "channels:read,groups:read,groups:write.invites",
          });
          assert.isFalse(
            yield* markSlackBotJoined({
              workspaceId: team.workspaceId,
              linkId: design,
              activation: target.activation,
              slackChannelId: "C0000DES01",
              startedAt: joinStarted,
            }),
          );
          assert.isFalse(
            yield* saveSlackBotChannels({
              workspaceId: team.workspaceId,
              botUserId,
              startedAt: readStarted,
              slackChannelIds: ["C0000DES01", "C0000GEN01"],
              complete: true,
            }),
          );
          assert.isFalse((yield* botColumnsOf(team, "C0000DES01")).botMember);
          assert.isFalse((yield* botColumnsOf(team, "C0000GEN01")).botMember);
          // The try was not noted either: the raw failure is still the old one.
          const [link] = yield* drizzleOf(yield* Database)
            .select({ failure: slackLinks.botJoinFailure })
            .from(slackLinks)
            .where(eq(slackLinks.id, design));
          assert.strictEqual(link?.failure, "rate-limited");
          // One started after it counts.
          assert.isTrue(
            yield* markSlackBotJoined({
              workspaceId: team.workspaceId,
              linkId: design,
              activation: target.activation,
              slackChannelId: "C0000DES01",
              startedAt: yield* slackBotCheckStart,
            }),
          );
          assert.strictEqual(rowNamed(yield* tabOf(team, team.owner), "design").link?.bot, "in");
          // In already: a second answer writes nothing the tab shows.
          assert.isFalse(
            yield* markSlackBotJoined({
              workspaceId: team.workspaceId,
              linkId: design,
              activation: target.activation,
              slackChannelId: "C0000DES01",
              startedAt: yield* slackBotCheckStart,
            }),
          );
        }),
      ),
    timeout,
  );

  it.live("a channel's new id keeps a removal noted on either row", () =>
    atLocalDatabase(
      Effect.gen(function* () {
        const team = yield* makeTeam();
        yield* readUsual(team, [channel("C0000NEW01", "design-shared")]);
        // The bot was taken out of the row of the new id.
        yield* botEvent(team, "memberLeft", "C0000NEW01", 1_800_000_700);
        yield* applySlackChannelEvent({
          teamId: team.teamId,
          event: { kind: "idChanged", oldChannelId: "C0000DES01", newChannelId: "C0000NEW01" },
          eventTime: 1_800_000_701,
        });
        assert.isTrue((yield* botColumnsOf(team, "C0000NEW01")).botRemoved);
      }),
    ),
  );
});

describe("a try with no answer", () => {
  it.live(
    "is neither a failure nor a removal, stays due, and the sweep takes the least recently tried first",
    () =>
      atLocalDatabase(
        Effect.gen(function* () {
          const team = yield* makeTeam();
          yield* readUsual(team);
          const design = yield* linkNamed(team, "design");
          const general = yield* linkNamed(team, "general");
          const designTarget = yield* targetOf(team, design);
          // design: tried with no answer; general never tried.
          yield* markSlackBotTried({
            workspaceId: team.workspaceId,
            linkId: design,
            activation: designTarget.activation,
          });
          const tried = yield* targetOf(team, design);
          assert.isNull(tried.failure);
          assert.isFalse(tried.botRemoved);
          assert.strictEqual(
            rowNamed(yield* tabOf(team, team.owner), "design").link?.bot,
            "adding",
          );
          const due = () =>
            listSlackBotTargetsDue({ limit: 10, onlyWorkspaceIds: [team.workspaceId] }).pipe(
              Effect.map((targets) => targets.map((target) => target.slackChannelId)),
            );
          // Never tried first, though linked later.
          assert.deepStrictEqual(yield* due(), ["C0000GEN01", "C0000DES01"]);
          const generalTarget = yield* targetOf(team, general);
          yield* markSlackBotTried({
            workspaceId: team.workspaceId,
            linkId: general,
            activation: generalTarget.activation,
          });
          assert.deepStrictEqual(yield* due(), ["C0000DES01", "C0000GEN01"]);
          // A failure of this approval is kept; one from before it is not.
          yield* markSlackBotJoinFailed({
            workspaceId: team.workspaceId,
            linkId: design,
            activation: designTarget.activation,
            failure: "refused",
          });
          yield* markSlackBotTried({
            workspaceId: team.workspaceId,
            linkId: design,
            activation: designTarget.activation,
          });
          assert.strictEqual((yield* targetOf(team, design)).failure, "refused");
          yield* drizzleOf(yield* Database).execute(
            sql`update slack_workspaces set bot_approved_at = now() where workspace_id = ${team.workspaceId}::uuid`,
          );
          yield* markSlackBotTried({
            workspaceId: team.workspaceId,
            linkId: design,
            activation: designTarget.activation,
          });
          assert.isNull((yield* targetOf(team, design)).failure);
          // A later join still counts.
          yield* markSlackBotJoined({
            workspaceId: team.workspaceId,
            linkId: design,
            activation: designTarget.activation,
            slackChannelId: "C0000DES01",
            startedAt: yield* slackBotCheckStart,
          });
          assert.strictEqual(rowNamed(yield* tabOf(team, team.owner), "design").link?.bot, "in");
        }),
      ),
    timeout,
  );
});

describe("a bot post's not_in_channel", () => {
  it.live(
    "notes the bot out with no removal, never over a newer write, and only for the ready bot of the approval",
    () =>
      atLocalDatabase(
        Effect.gen(function* () {
          const team = yield* makeTeam();
          yield* readUsual(team);
          const linkId = yield* linkNamed(team, "design");
          const target = yield* targetOf(team, linkId);
          const ids = { workspaceId: team.workspaceId, linkId, activation: target.activation };
          const joined = yield* slackBotCheckStart;
          yield* markSlackBotJoined({ ...ids, slackChannelId: "C0000DES01", startedAt: joined });
          assert.isTrue((yield* botColumnsOf(team, "C0000DES01")).botMember);
          const out = { workspaceId: team.workspaceId, slackChannelId: "C0000DES01" };

          // Another bot user's answer changes nothing.
          const started = yield* slackBotCheckStart;
          assert.isFalse(
            yield* markSlackBotNotInChannel({
              ...out,
              botUserId: "U0000BOT99",
              startedAt: started,
            }),
          );
          assert.isTrue((yield* botColumnsOf(team, "C0000DES01")).botMember);

          // A join Zeke received after the post started keeps the bot in.
          yield* botEvent(team, "memberJoined", "C0000DES01", 1_800_000_200);
          assert.isFalse(
            yield* markSlackBotNotInChannel({ ...out, botUserId, startedAt: started }),
          );
          assert.isTrue((yield* botColumnsOf(team, "C0000DES01")).botMember);

          // Started after it: out, but not taken out; the tab says adding.
          const later = yield* slackBotCheckStart;
          assert.isTrue(yield* markSlackBotNotInChannel({ ...out, botUserId, startedAt: later }));
          const columns = yield* botColumnsOf(team, "C0000DES01");
          assert.isFalse(columns.botMember);
          assert.isFalse(columns.botRemoved);
          assert.isFalse((yield* targetOf(team, linkId)).botRemoved);
          // Out already: a second answer changes nothing.
          assert.isFalse(
            yield* markSlackBotNotInChannel({
              ...out,
              botUserId,
              startedAt: yield* slackBotCheckStart,
            }),
          );
          // A shape that is not a timestamp is never sent.
          assert.isFalse(
            yield* markSlackBotNotInChannel({ ...out, botUserId, startedAt: "yesterday" }),
          );
        }),
      ),
    timeout,
  );

  it.live("writes nothing for a workspace with no ready bot", () =>
    atLocalDatabase(
      Effect.gen(function* () {
        const team = yield* makeTeam(false);
        yield* readUsual(team);
        yield* linkNamed(team, "design");
        assert.isFalse(
          yield* markSlackBotNotInChannel({
            workspaceId: team.workspaceId,
            slackChannelId: "C0000DES01",
            botUserId,
            startedAt: yield* slackBotCheckStart,
          }),
        );
      }),
    ),
  );
});

describe("the bot as a reader", () => {
  it.live(
    "reads a linked channel it is in under the current approval, and nothing else",
    () =>
      atLocalDatabase(
        Effect.gen(function* () {
          const team = yield* makeTeam();
          yield* readUsual(team);
          const design = { workspaceId: team.workspaceId, slackChannelId: "C0000DES01" };
          const general = { workspaceId: team.workspaceId, slackChannelId: "C0000GEN01" };
          const linkId = yield* linkNamed(team, "design");
          // Linked, the bot not in it yet: people read it.
          assert.isUndefined(yield* findSlackBotReader(design));
          const target = yield* targetOf(team, linkId);
          yield* markSlackBotJoined({
            workspaceId: team.workspaceId,
            linkId,
            activation: target.activation,
            slackChannelId: "C0000DES01",
            startedAt: yield* slackBotCheckStart,
          });
          const before = yield* slackBotCheckStart;
          const reader = yield* findSlackBotReader(design);
          assert.strictEqual(reader?.botUserId, botUserId);
          // Our clock as the statement read it, for a not_in_channel after it.
          assert.isTrue(Date.parse(reader?.startedAt ?? "") >= Date.parse(before));
          // In a channel that is not linked (its own channels' read says so): never.
          yield* saveSlackBotChannels({
            workspaceId: team.workspaceId,
            botUserId,
            startedAt: yield* slackBotCheckStart,
            slackChannelIds: ["C0000DES01", "C0000GEN01"],
            complete: true,
          });
          assert.isTrue((yield* botColumnsOf(team, "C0000GEN01")).botMember);
          assert.isUndefined(yield* findSlackBotReader(general));
          // Unlinked: never.
          yield* unlinkSlackChannel(yield* team.memberOf(team.owner), linkId);
          assert.isUndefined(yield* findSlackBotReader(design));
          // Ids of another shape are never read.
          assert.isUndefined(
            yield* findSlackBotReader({ workspaceId: "nope", slackChannelId: "C0000DES01" }),
          );
          assert.isUndefined(
            yield* findSlackBotReader({ workspaceId: team.workspaceId, slackChannelId: "#design" }),
          );
        }),
      ),
    timeout,
  );

  it.live(
    "no ready bot, a bot noted out, a revoked bot, or one approved again: people read it",
    () =>
      atLocalDatabase(
        Effect.gen(function* () {
          // The settings file from before the bot: no ready bot anywhere.
          const without = yield* makeTeam(false);
          yield* readUsual(without);
          yield* linkNamed(without, "design");
          assert.isUndefined(
            yield* findSlackBotReader({
              workspaceId: without.workspaceId,
              slackChannelId: "C0000DES01",
            }),
          );

          const team = yield* makeTeam();
          yield* readUsual(team);
          const linkId = yield* linkNamed(team, "design");
          const design = { workspaceId: team.workspaceId, slackChannelId: "C0000DES01" };
          const join = () =>
            Effect.gen(function* () {
              const target = yield* targetOf(team, linkId);
              yield* markSlackBotJoined({
                workspaceId: team.workspaceId,
                linkId,
                activation: target.activation,
                slackChannelId: "C0000DES01",
                startedAt: yield* slackBotCheckStart,
              });
            });
          yield* join();
          const reader = yield* findSlackBotReader(design);
          assert.isDefined(reader);
          // Its read answered not_in_channel: out, and no longer a reader.
          assert.isTrue(
            yield* markSlackBotNotInChannel({
              ...design,
              botUserId,
              startedAt: reader?.startedAt ?? "",
            }),
          );
          assert.isFalse((yield* botColumnsOf(team, "C0000DES01")).botRemoved);
          assert.isUndefined(yield* findSlackBotReader(design));
          // Approved again: what Zeke held before counts for nothing.
          yield* join();
          assert.isDefined(yield* findSlackBotReader(design));
          yield* team.connect(team.owner, "U0000OWN01", "workspace", {
            bot: true,
            scopes: "channels:read,groups:read,groups:write.invites",
          });
          assert.isUndefined(yield* findSlackBotReader(design));
          // Revoked: never.
          yield* join();
          assert.isDefined(yield* findSlackBotReader(design));
          const revoked = yield* markSlackBotDead({
            workspaceId: team.workspaceId,
            tokenIv: new Uint8Array(12).fill(40),
          });
          assert.isTrue(revoked.botRevoked);
          assert.isUndefined(yield* findSlackBotReader(design));
        }),
      ),
    timeout,
  );

  it.live(
    "nobody connected in a linked channel needs attention, unless the bot is in it (SLACK_BOT=on only)",
    () =>
      atLocalDatabase(
        Effect.gen(function* () {
          const team = yield* makeTeam();
          // A public channel the owner is not in: nobody connected is in it.
          yield* readUsual(team, [channel("C0000RAN01", "random")]);
          const linkId = yield* linkNamed(team, "random");
          const attention = (withBot: boolean) =>
            Effect.gen(function* () {
              return rowNamed(yield* tabOf(team, team.owner, withBot), "random").link?.attention;
            });
          assert.strictEqual(yield* attention(true), "no-member");
          // The live consumer's test with SLACK_BOT=off is the same one.
          assert.isFalse(
            yield* slackChannelHasConnectedMember({
              workspaceId: team.workspaceId,
              slackChannelId: "C0000RAN01",
            }),
          );
          assert.isTrue(
            yield* slackChannelHasConnectedMember({
              workspaceId: team.workspaceId,
              slackChannelId: "C0000GEN01",
            }),
          );
          const target = yield* targetOf(team, linkId);
          yield* markSlackBotJoined({
            workspaceId: team.workspaceId,
            linkId,
            activation: target.activation,
            slackChannelId: "C0000RAN01",
            startedAt: yield* slackBotCheckStart,
          });
          assert.isNull(yield* attention(true));
          // With the bot left out (SLACK_BOT=off): as before.
          assert.strictEqual(yield* attention(false), "no-member");
          // Noted out again: it needs attention again.
          assert.isTrue(
            yield* markSlackBotNotInChannel({
              workspaceId: team.workspaceId,
              slackChannelId: "C0000RAN01",
              botUserId,
              startedAt: yield* slackBotCheckStart,
            }),
          );
          assert.strictEqual(yield* attention(true), "no-member");
        }),
      ),
    timeout,
  );

  it.live(
    "the reader's statement reads the channel and its active link by their keys, never every row",
    () =>
      atPlanDatabase(
        Effect.gen(function* () {
          for (let index = 0; index < 6; index += 1) {
            const other = yield* makeTeam(index % 2 === 0);
            yield* readUsual(other);
            yield* linkNamed(other, "design");
            yield* linkNamed(other, "general");
          }
          // A workspace of many channels: its channel is found by its own key.
          const team = yield* makeTeam();
          yield* readUsual(
            team,
            Array.from({ length: 150 }, (_, index) =>
              channel(`C0000X${String(index).padStart(4, "0")}`, `extra-${index}`),
            ),
          );
          yield* linkNamed(team, "design");
          const statement = yield* findSlackBotReaderStatement({
            workspaceId: team.workspaceId,
            slackChannelId: "C0000DES01",
          });
          const drizzle = drizzleOf(yield* Database);
          yield* analyzePlanDatabase;
          const plan = yield* inTransaction(drizzle, (tx) =>
            Effect.gen(function* () {
              yield* tx.execute(sql`set local enable_seqscan = off`);
              const result = yield* tx.execute(sql`explain (format json) ${statement}`);
              return JSON.stringify(result.rows);
            }).pipe(Effect.mapError(toDatabaseError)),
          );
          assert.include(plan, `"Index Name":"slack_channels_workspace_slack_channel_key"`);
          assert.include(plan, `"Index Name":"slack_links_active_slack_channel_idx"`);
          assert.notInclude(plan, `"Node Type":"Seq Scan"`);
        }),
      ),
    planTestTimeout,
  );
});

/** Each linked channel's `slack` in the list `userId` reads, by its Slack name. */
const slackOfLinked = (team: Team, userId: string, slackBot?: boolean) =>
  Effect.gen(function* () {
    const list = yield* listChannelsOf(
      yield* team.memberOf(userId),
      slackBot === undefined ? {} : { slackBot },
    );
    return new Map(
      list.flatMap((entry) =>
        entry.slack === null ? [] : [[entry.slack.channelName, entry.slack] as const],
      ),
    );
  });

describe("the channel list's botPosts", () => {
  it.live(
    "says where the bot may post: public unless taken out, private once it is in, never once revoked",
    () =>
      atLocalDatabase(
        Effect.gen(function* () {
          const team = yield* makeTeam();
          yield* readUsual(team);
          yield* linkNamed(team, "design");
          yield* linkNamed(team, "hiring");
          // A public channel nobody took the bot out of: a post joins it.
          // A private one: not until the bot is in.
          const first = yield* slackOfLinked(team, team.owner, true);
          assert.isTrue(first.get("design")?.botPosts);
          assert.isFalse(first.get("hiring")?.botPosts);
          // Each tells the apps to read the channel list again.
          const joined = yield* botEvent(team, "memberJoined", "G0000HIR01", 1_800_000_000);
          const left = yield* botEvent(team, "memberLeft", "C0000DES01", 1_800_000_001);
          assert.isTrue(joined?.linksChanged);
          assert.isTrue(left?.linksChanged);
          // In a channel that is not linked, the list says nothing new.
          const unlinked = yield* botEvent(team, "memberJoined", "C0000GEN01", 1_800_000_002);
          assert.isFalse(unlinked?.linksChanged);
          const second = yield* slackOfLinked(team, team.owner, true);
          assert.isFalse(second.get("design")?.botPosts);
          assert.isTrue(second.get("hiring")?.botPosts);
          yield* markSlackBotDead({ workspaceId: team.workspaceId, tokenIv: fakeToken(40).iv });
          assert.isFalse((yield* slackOfLinked(team, team.owner, true)).get("hiring")?.botPosts);
        }),
      ),
    timeout,
  );

  it.live(
    "leaves the key out with the bot off, and says false where no bot is ready",
    () =>
      atLocalDatabase(
        Effect.gen(function* () {
          const withBot = yield* makeTeam();
          yield* readUsual(withBot);
          yield* linkNamed(withBot, "design");
          // SLACK_BOT=off: no key, whatever the bot.
          for (const off of [undefined, false]) {
            const slack = (yield* slackOfLinked(withBot, withBot.owner, off)).get("design");
            assert.isDefined(slack);
            assert.notProperty(slack ?? {}, "botPosts");
          }
          // The settings file from before the bot: on, but never ready.
          const noBot = yield* makeTeam(false);
          yield* readUsual(noBot);
          yield* linkNamed(noBot, "design");
          assert.isFalse((yield* slackOfLinked(noBot, noBot.owner, true)).get("design")?.botPosts);
        }),
      ),
    timeout,
  );
});
