import { assert, describe, it } from "@effect/vitest";
import { and, eq, inArray, isNotNull, sql } from "drizzle-orm";
import { Effect, Exit } from "effect";
import { Database, drizzleOf } from "../src/Database.ts";
import {
  claimSlackTokensToRevoke,
  createWorkspace,
  disconnectSlackWorkspace,
  endSlackConnectAttempt,
  findSlackBotToken,
  findSlackConnectFinish,
  findSlackConnection,
  findWorkspaceMember,
  finishSlackConnect,
  holdSlackConnectResult,
  leaveWorkspace,
  markSlackAccountDead,
  markSlackAppUninstalled,
  markSlackBotDead,
  markSlackTokensRevoked,
  queueSlackTokenRevoke,
  releaseSlackBotsOfDisconnected,
  removeWorkspaceMember,
  settleSlackTokenRevoke,
  spendSlackConnectState,
  startSlackConnectAttempt,
  sweepSlackConnectAttempts,
  SlackAccountInUse,
  SlackAttemptsWaiting,
  SlackFinishNotFound,
  SlackTeamInUse,
  SlackWorkspaceOnOtherTeam,
  WorkspaceRoleNotAllowed,
} from "../src/index.ts";
import {
  slackAccounts,
  slackOAuthAttempts,
  slackTokensToRevoke,
  slackWorkspaces,
  type WorkspaceRole,
} from "../src/schema.ts";
import { addWorkspaceMemberForTests } from "../src/testing.ts";
import { maxWaitingSlackAttempts } from "../src/slack/slackConnections.ts";
import { atLocalDatabase, insertUser, timeout } from "./testDatabase.ts";

/**
 * A workspace's Slack connection against the real local Postgres: the
 * three steps of connecting, who may take each, the one-time values, the
 * one-team-one-workspace rule, disconnecting, and Slack's revocations.
 * Slack ids are invented, and each test makes its own so tests never
 * share a team.
 */

const fakeToken = (byte: number) => ({
  ciphertext: new Uint8Array([byte, byte, byte]),
  iv: new Uint8Array(12).fill(byte),
  keyVersion: 1,
});

/** A Slack team id no other test uses. */
const newTeamId = () => `T0TEST${crypto.randomUUID().slice(0, 8).toUpperCase()}`;

const makeTeam = Effect.gen(function* () {
  const owner = yield* insertUser("Owner");
  const workspace = yield* createWorkspace({ name: "Team", userId: owner });
  const add = (name: string, role: WorkspaceRole) =>
    Effect.gen(function* () {
      const userId = yield* insertUser(name);
      yield* addWorkspaceMemberForTests({ workspaceId: workspace.id, userId, role });
      return userId;
    });
  const memberOf = (userId: string) => findWorkspaceMember({ workspaceId: workspace.id, userId });
  return { owner, workspaceId: workspace.id, add, memberOf };
});

/** Runs the three steps for `userId` as far as the pending result, and answers the finish code's hash. */
const holdResult = (
  memberOf: (userId: string) => ReturnType<typeof findWorkspaceMember>,
  userId: string,
  result: {
    teamId: string;
    slackUserId: string;
    tokenByte?: number;
    /** The Zeke Sync bot Slack gave too: its Slack user and its fake token's byte. */
    bot?: { botUserId: string; tokenByte: number };
  },
) =>
  Effect.gen(function* () {
    const stateHash = `state-${crypto.randomUUID()}`;
    yield* startSlackConnectAttempt(yield* memberOf(userId), {
      purpose: "workspace",
      desktopBuild: "development",
      stateHash,
    });
    const spent = yield* spendSlackConnectState(stateHash);
    assert.isDefined(spent);
    const finishCodeHash = `finish-${crypto.randomUUID()}`;
    const held = yield* holdSlackConnectResult(spent?.attemptId ?? "", {
      slackTeamId: result.teamId,
      slackTeamName: "Example Team",
      slackUserId: result.slackUserId,
      scopes: "channels:read,chat:write",
      token: fakeToken(result.tokenByte ?? 7),
      finishCodeHash,
      ...(result.bot === undefined
        ? {}
        : {
            bot: {
              token: fakeToken(result.bot.tokenByte),
              botUserId: result.bot.botUserId,
              botId: `B${result.bot.botUserId}`,
              appId: "A0000TEST1",
              scopes: "chat:write,chat:write.customize",
            },
          }),
    });
    assert.isTrue(held);
    return { stateHash, finishCodeHash, attemptId: spent?.attemptId ?? "" };
  });

const ageAttempt = (attemptId: string) =>
  Effect.gen(function* () {
    yield* drizzleOf(yield* Database)
      .update(slackOAuthAttempts)
      .set({
        expiresAt: sql`now() - interval '1 minute'`,
        finishExpiresAt: sql`case when finish_code_hash is null then null else now() - interval '1 minute' end`,
      })
      .where(eq(slackOAuthAttempts.id, attemptId));
  });

/** The token an attempt still holds, or `null`. */
const tokenOfAttempt = (attemptId: string) =>
  Effect.gen(function* () {
    const [row] = yield* drizzleOf(yield* Database)
      .select({ token: slackOAuthAttempts.tokenCiphertext })
      .from(slackOAuthAttempts)
      .where(eq(slackOAuthAttempts.id, attemptId));
    return row?.token ?? null;
  });

/**
 * The queued tokens with these ids, as `[user id, first byte of the
 * ciphertext]`, in the order of `ids`: what the tests' fake tokens tell
 * apart.
 */
const queuedTokens = (ids: ReadonlyArray<string>) =>
  Effect.gen(function* () {
    if (ids.length === 0) {
      return [];
    }
    const rows = yield* drizzleOf(yield* Database)
      .select({
        id: slackTokensToRevoke.id,
        userId: slackTokensToRevoke.userId,
        token: slackTokensToRevoke.tokenCiphertext,
      })
      .from(slackTokensToRevoke)
      .where(inArray(slackTokensToRevoke.id, [...ids]));
    return ids.flatMap((id) => {
      const row = rows.find((candidate) => candidate.id === id);
      return row === undefined ? [] : [[row.userId, row.token[0]] as const];
    });
  });

/** The queued tokens of a workspace's rows, as {@link queuedTokens} shows them, sorted. */
const queuedTokensOf = (workspaceId: string) =>
  Effect.gen(function* () {
    const rows = yield* drizzleOf(yield* Database)
      .select({ userId: slackTokensToRevoke.userId, token: slackTokensToRevoke.tokenCiphertext })
      .from(slackTokensToRevoke)
      .where(eq(slackTokensToRevoke.workspaceId, workspaceId));
    return rows
      .map((row) => [row.userId, row.token[0]] as const)
      .toSorted((left, right) => (left[1] ?? 0) - (right[1] ?? 0));
  });

/** How often the race of two first connections is run. */
const raceRounds = 5;

/**
 * Two admins of a new workspace finish connecting at once, for two Slack
 * workspaces: exactly one wins, the other is refused, and no account is
 * lost.
 */
const firstConnectionRace = Effect.gen(function* () {
  const team = yield* makeTeam;
  const admin = yield* team.add("Admin", "admin");
  const firstTeam = newTeamId();
  const secondTeam = newTeamId();
  const owners = yield* holdResult(team.memberOf, team.owner, {
    teamId: firstTeam,
    slackUserId: "U0000ADA01",
  });
  const admins = yield* holdResult(team.memberOf, admin, {
    teamId: secondTeam,
    slackUserId: "U0000GRA01",
    tokenByte: 8,
  });
  const ownerMember = yield* team.memberOf(team.owner);
  const adminMember = yield* team.memberOf(admin);
  const exits = yield* Effect.all(
    [
      Effect.exit(finishSlackConnect(ownerMember, owners.finishCodeHash)),
      Effect.exit(finishSlackConnect(adminMember, admins.finishCodeHash)),
    ],
    { concurrency: "unbounded" },
  );
  const won = exits.filter(Exit.isSuccess);
  assert.strictEqual(won.length, 1);
  const lost = exits.find(Exit.isFailure);
  assert.include(String(lost), "SlackWorkspaceOnOtherTeam");

  // The winner's Slack workspace and account are both there; the
  // loser's attempt still holds its token, for the server to end.
  const winnerIsOwner = Exit.isSuccess(exits[0]);
  const connection = yield* findSlackConnection(winnerIsOwner ? ownerMember : adminMember);
  assert.strictEqual(connection.workspace?.status, "connected");
  assert.strictEqual(connection.account?.status, "connected");
  const accounts = yield* drizzleOf(yield* Database)
    .select({ userId: slackAccounts.userId, team: slackAccounts.slackTeamId })
    .from(slackAccounts)
    .where(eq(slackAccounts.workspaceId, team.workspaceId));
  assert.deepStrictEqual(accounts, [
    winnerIsOwner ? { userId: team.owner, team: firstTeam } : { userId: admin, team: secondTeam },
  ]);
  const loser = winnerIsOwner ? admins : owners;
  const ended = yield* endSlackConnectAttempt(
    winnerIsOwner ? adminMember : ownerMember,
    loser.finishCodeHash,
  );
  assert.deepStrictEqual(yield* queuedTokens(ended === undefined ? [] : [ended]), [
    winnerIsOwner ? [admin, 8] : [team.owner, 7],
  ]);
});

/**
 * An owner removes an admin who holds both a connected Slack account and
 * an attempt waiting to finish, while another admin disconnects the
 * workspace: both writes lock that person's attempt and account, so both
 * must take them in one order. Both succeed, whichever goes first, and
 * each token is queued exactly once.
 */
const removalDisconnectRace = Effect.gen(function* () {
  const team = yield* makeTeam;
  const leaving = yield* team.add("Leaving", "admin");
  const disconnecting = yield* team.add("Disconnecting", "admin");
  const teamId = newTeamId();
  yield* finishSlackConnect(
    yield* team.memberOf(team.owner),
    (yield* holdResult(team.memberOf, team.owner, { teamId, slackUserId: "U0000ADA01" }))
      .finishCodeHash,
  );
  yield* finishSlackConnect(
    yield* team.memberOf(leaving),
    (yield* holdResult(team.memberOf, leaving, {
      teamId,
      slackUserId: "U0000LIN01",
      tokenByte: 3,
    })).finishCodeHash,
  );
  yield* holdResult(team.memberOf, leaving, {
    teamId,
    slackUserId: "U0000LIN01",
    tokenByte: 4,
  });
  const ownerMember = yield* team.memberOf(team.owner);
  const disconnectingMember = yield* team.memberOf(disconnecting);
  const [removed, disconnected] = yield* Effect.all(
    [
      Effect.exit(removeWorkspaceMember(ownerMember, leaving)),
      Effect.exit(disconnectSlackWorkspace(disconnectingMember)),
    ],
    { concurrency: "unbounded" },
  );
  assert.isTrue(Exit.isSuccess(removed), String(removed));
  assert.isTrue(Exit.isSuccess(disconnected), String(disconnected));
  assert.deepStrictEqual(yield* queuedTokensOf(team.workspaceId), [
    [leaving, 3],
    [leaving, 4],
    [team.owner, 7],
  ]);
});

/** How many people one round of the sweep's race removes beside it. */
const sweepRacePeople = 4;

/**
 * The hourly sweep runs while an owner removes admins who each hold two
 * expired attempts: one still holding a token, whose id is the smaller,
 * and one holding none. A removal locks a person's attempts in `id`
 * order, so the sweep must too, whatever each attempt holds, or the two
 * wait in a circle. All succeed, and each token is queued exactly once,
 * by whichever took it.
 */
const sweepRemovalRace = Effect.gen(function* () {
  const team = yield* makeTeam;
  const teamId = newTeamId();
  const db = drizzleOf(yield* Database);
  const people: Array<string> = [];
  for (let index = 0; index < sweepRacePeople; index += 1) {
    const admin = yield* team.add(`Admin ${index}`, "admin");
    const holding = yield* holdResult(team.memberOf, admin, {
      teamId,
      slackUserId: `U0000SW${index}01`,
      tokenByte: 10 + index,
    });
    yield* startSlackConnectAttempt(yield* team.memberOf(admin), {
      purpose: "workspace",
      desktopBuild: "development",
      stateHash: `state-${crypto.randomUUID()}`,
    });
    const [plain] = yield* db
      .select({ id: slackOAuthAttempts.id })
      .from(slackOAuthAttempts)
      .where(
        and(
          eq(slackOAuthAttempts.userId, admin),
          sql`${slackOAuthAttempts.tokenCiphertext} is null`,
        ),
      );
    // The attempt holding a token gets the smaller id.
    yield* db
      .update(slackOAuthAttempts)
      .set({ id: `00000000${crypto.randomUUID().slice(8)}` })
      .where(eq(slackOAuthAttempts.id, holding.attemptId));
    yield* db
      .update(slackOAuthAttempts)
      .set({ id: `ffffffff${crypto.randomUUID().slice(8)}` })
      .where(eq(slackOAuthAttempts.id, plain?.id ?? ""));
    yield* db
      .update(slackOAuthAttempts)
      .set({
        expiresAt: sql`now() - interval '1 minute'`,
        finishExpiresAt: sql`case when finish_code_hash is null then null else now() - interval '1 minute' end`,
      })
      .where(eq(slackOAuthAttempts.userId, admin));
    people.push(admin);
  }
  const ownerMember = yield* team.memberOf(team.owner);
  const exits: ReadonlyArray<Exit.Exit<unknown, unknown>> = yield* Effect.all(
    [
      Effect.exit(sweepSlackConnectAttempts({ onlyWorkspaceIds: [team.workspaceId] })),
      ...people.map((person) => Effect.exit(removeWorkspaceMember(ownerMember, person))),
    ],
    { concurrency: "unbounded" },
  );
  for (const exit of exits) {
    assert.isTrue(Exit.isSuccess(exit), String(exit));
  }
  assert.deepStrictEqual(
    yield* queuedTokensOf(team.workspaceId),
    people.map((person, index) => [person, 10 + index] as const),
  );
});

describe("connecting a workspace to Slack", () => {
  it.live(
    "starts for an owner or admin only, spends its state once, and finishes for its own person",
    () =>
      atLocalDatabase(
        Effect.gen(function* () {
          const team = yield* makeTeam;
          const admin = yield* team.add("Admin", "admin");
          const member = yield* team.add("Member", "member");

          const refused = yield* startSlackConnectAttempt(yield* team.memberOf(member), {
            purpose: "workspace",
            desktopBuild: "installed",
            stateHash: `state-${crypto.randomUUID()}`,
          }).pipe(Effect.flip);
          assert.instanceOf(refused, WorkspaceRoleNotAllowed);

          const teamId = newTeamId();
          const { stateHash, finishCodeHash } = yield* holdResult(team.memberOf, admin, {
            teamId,
            slackUserId: "U0000ADA01",
          });
          // The state works once.
          assert.isUndefined(yield* spendSlackConnectState(stateHash));
          // Another person cannot find, let alone finish, the code.
          assert.isUndefined(yield* findSlackConnectFinish(finishCodeHash, team.owner));
          const ownersTry = yield* finishSlackConnect(
            yield* team.memberOf(team.owner),
            finishCodeHash,
          ).pipe(Effect.flip);
          assert.instanceOf(ownersTry, SlackFinishNotFound);

          assert.deepStrictEqual(yield* findSlackConnectFinish(finishCodeHash, admin), {
            workspaceId: team.workspaceId,
          });
          yield* finishSlackConnect(yield* team.memberOf(admin), finishCodeHash);
          const replay = yield* finishSlackConnect(
            yield* team.memberOf(admin),
            finishCodeHash,
          ).pipe(Effect.flip);
          assert.instanceOf(replay, SlackFinishNotFound);

          const seenByAdmin = yield* findSlackConnection(yield* team.memberOf(admin));
          assert.strictEqual(seenByAdmin.workspace?.status, "connected");
          assert.strictEqual(seenByAdmin.workspace?.teamName, "Example Team");
          assert.strictEqual(seenByAdmin.workspace?.connectedByName, "Admin");
          assert.isNull(seenByAdmin.workspace?.disconnectedBy);
          assert.strictEqual(seenByAdmin.account?.status, "connected");
          const seenByMember = yield* findSlackConnection(yield* team.memberOf(member));
          assert.strictEqual(seenByMember.workspace?.status, "connected");
          assert.isNull(seenByMember.account);

          // The attempt keeps no token once finished.
          const [attempt] = yield* drizzleOf(yield* Database)
            .select({ token: slackOAuthAttempts.tokenCiphertext })
            .from(slackOAuthAttempts)
            .where(eq(slackOAuthAttempts.finishCodeHash, finishCodeHash));
          assert.isNull(attempt?.token);
        }),
      ),
    timeout,
  );

  it.live(
    "refuses an expired state or finish code, and a person demoted before finishing",
    () =>
      atLocalDatabase(
        Effect.gen(function* () {
          const team = yield* makeTeam;
          const admin = yield* team.add("Admin", "admin");

          const stateHash = `state-${crypto.randomUUID()}`;
          yield* startSlackConnectAttempt(yield* team.memberOf(admin), {
            purpose: "workspace",
            desktopBuild: "installed",
            stateHash,
          });
          const [fresh] = yield* drizzleOf(yield* Database)
            .select({ id: slackOAuthAttempts.id })
            .from(slackOAuthAttempts)
            .where(eq(slackOAuthAttempts.stateHash, stateHash));
          yield* ageAttempt(fresh?.id ?? "");
          assert.isUndefined(yield* spendSlackConnectState(stateHash));

          const held = yield* holdResult(team.memberOf, admin, {
            teamId: newTeamId(),
            slackUserId: "U0000ADA01",
          });
          yield* ageAttempt(held.attemptId);
          assert.isUndefined(yield* findSlackConnectFinish(held.finishCodeHash, admin));
          const late = yield* finishSlackConnect(
            yield* team.memberOf(admin),
            held.finishCodeHash,
          ).pipe(Effect.flip);
          assert.instanceOf(late, SlackFinishNotFound);

          const again = yield* holdResult(team.memberOf, admin, {
            teamId: newTeamId(),
            slackUserId: "U0000ADA01",
          });
          const adminMember = yield* team.memberOf(admin);
          yield* drizzleOf(yield* Database).execute(
            sql`update workspace_members set role = 'member' where workspace_id = ${team.workspaceId} and user_id = ${admin}`,
          );
          const demoted = yield* finishSlackConnect(adminMember, again.finishCodeHash).pipe(
            Effect.flip,
          );
          assert.instanceOf(demoted, WorkspaceRoleNotAllowed);
        }),
      ),
    timeout,
  );

  it.live(
    "connects a Slack workspace to one Zeke workspace at a time, and one Slack account to one member",
    () =>
      atLocalDatabase(
        Effect.gen(function* () {
          const first = yield* makeTeam;
          const second = yield* makeTeam;
          const teamId = newTeamId();
          const held = yield* holdResult(first.memberOf, first.owner, {
            teamId,
            slackUserId: "U0000ADA01",
          });
          yield* finishSlackConnect(yield* first.memberOf(first.owner), held.finishCodeHash);

          const taken = yield* holdResult(second.memberOf, second.owner, {
            teamId,
            slackUserId: "U0000LIN01",
          });
          const refused = yield* finishSlackConnect(
            yield* second.memberOf(second.owner),
            taken.finishCodeHash,
          ).pipe(Effect.flip);
          assert.instanceOf(refused, SlackTeamInUse);

          const other = yield* holdResult(first.memberOf, first.owner, {
            teamId: newTeamId(),
            slackUserId: "U0000ADA01",
          });
          const onOther = yield* finishSlackConnect(
            yield* first.memberOf(first.owner),
            other.finishCodeHash,
          ).pipe(Effect.flip);
          assert.instanceOf(onOther, SlackWorkspaceOnOtherTeam);

          // Another admin of the first workspace with the owner's Slack account.
          const admin = yield* first.add("Admin", "admin");
          const sameAccount = yield* holdResult(first.memberOf, admin, {
            teamId,
            slackUserId: "U0000ADA01",
          });
          const inUse = yield* finishSlackConnect(
            yield* first.memberOf(admin),
            sameAccount.finishCodeHash,
          ).pipe(Effect.flip);
          assert.instanceOf(inUse, SlackAccountInUse);

          // Connecting the same Slack workspace again replaces the token.
          const renewed = yield* holdResult(first.memberOf, first.owner, {
            teamId,
            slackUserId: "U0000ADA01",
            tokenByte: 9,
          });
          yield* finishSlackConnect(yield* first.memberOf(first.owner), renewed.finishCodeHash);
          const [row] = yield* drizzleOf(yield* Database)
            .select({ token: slackAccounts.tokenCiphertext })
            .from(slackAccounts)
            .where(eq(slackAccounts.workspaceId, first.workspaceId));
          assert.deepStrictEqual([...(row?.token ?? [])], [9, 9, 9]);
        }),
      ),
    timeout,
  );

  it.live(
    "two admins finishing the first connection at once, for two Slack workspaces: one wins, the other is refused",
    () =>
      atLocalDatabase(
        Effect.gen(function* () {
          // Rounds, since a race shows only sometimes.
          for (let round = 0; round < raceRounds; round += 1) {
            yield* firstConnectionRace;
          }
        }),
      ),
    timeout,
  );

  it.live(
    "removing a member while another admin disconnects: both succeed, with no deadlock",
    () =>
      atLocalDatabase(
        Effect.gen(function* () {
          for (let round = 0; round < raceRounds; round += 1) {
            yield* removalDisconnectRace;
          }
        }),
      ),
    // Twenty rounds of serial round trips: about a second alone, several
    // times that under `pnpm check` beside the desktop tests (AGENTS.md).
    timeout * 3,
  );

  it.live(
    "the sweep while members holding expired attempts are removed: all succeed, with no deadlock",
    () =>
      atLocalDatabase(
        Effect.gen(function* () {
          for (let round = 0; round < raceRounds; round += 1) {
            yield* sweepRemovalRace;
          }
        }),
      ),
    timeout * 3,
  );

  it.live(
    "a refused finish ends the attempt: its code stops working and its token is queued once",
    () =>
      atLocalDatabase(
        Effect.gen(function* () {
          const first = yield* makeTeam;
          const second = yield* makeTeam;
          const teamId = newTeamId();
          const held = yield* holdResult(first.memberOf, first.owner, {
            teamId,
            slackUserId: "U0000ADA01",
          });
          yield* finishSlackConnect(yield* first.memberOf(first.owner), held.finishCodeHash);
          const taken = yield* holdResult(second.memberOf, second.owner, {
            teamId,
            slackUserId: "U0000LIN01",
            tokenByte: 5,
          });
          const owner = yield* second.memberOf(second.owner);
          assert.instanceOf(
            yield* finishSlackConnect(owner, taken.finishCodeHash).pipe(Effect.flip),
            SlackTeamInUse,
          );
          // Only the attempt's own person ends it.
          assert.isUndefined(
            yield* endSlackConnectAttempt(yield* first.memberOf(first.owner), taken.finishCodeHash),
          );
          const ended = yield* endSlackConnectAttempt(owner, taken.finishCodeHash);
          assert.deepStrictEqual(yield* queuedTokens(ended === undefined ? [] : [ended]), [
            [second.owner, 5],
          ]);
          assert.isUndefined(yield* endSlackConnectAttempt(owner, taken.finishCodeHash));
          assert.isUndefined(yield* findSlackConnectFinish(taken.finishCodeHash, second.owner));
          const [row] = yield* drizzleOf(yield* Database)
            .select({ token: slackOAuthAttempts.tokenCiphertext })
            .from(slackOAuthAttempts)
            .where(eq(slackOAuthAttempts.id, taken.attemptId));
          assert.isNull(row?.token);
        }),
      ),
    timeout,
  );
});

/** Orders `[id, first byte, …]` rows by their byte. */
const byByte = (left: readonly unknown[], right: readonly unknown[]) =>
  Number(left[1]) - Number(right[1]);

/** The state hashes of a person's attempts. */
const attemptsOf = (userId: string) =>
  Effect.gen(function* () {
    return yield* drizzleOf(yield* Database)
      .select({ stateHash: slackOAuthAttempts.stateHash })
      .from(slackOAuthAttempts)
      .where(eq(slackOAuthAttempts.userId, userId));
  });

describe("starting again", () => {
  it.live(
    "a start replaces the member's attempts holding no token, and refuses while too many wait to finish",
    () =>
      atLocalDatabase(
        Effect.gen(function* () {
          const team = yield* makeTeam;
          const admin = yield* team.add("Admin", "admin");
          const start = (userId: string) =>
            Effect.gen(function* () {
              const stateHash = `state-${crypto.randomUUID()}`;
              yield* startSlackConnectAttempt(yield* team.memberOf(userId), {
                purpose: "workspace",
                desktopBuild: "installed",
                stateHash,
              });
              return stateHash;
            });
          const first = yield* start(admin);
          const second = yield* start(admin);
          const ownersOwn = yield* start(team.owner);
          // The first state is gone: Slack's page for it now says it expired.
          assert.deepStrictEqual(yield* attemptsOf(admin), [{ stateHash: second }]);
          assert.isUndefined(yield* spendSlackConnectState(first));
          // Another member's attempts are left alone.
          assert.deepStrictEqual(yield* attemptsOf(team.owner), [{ stateHash: ownersOwn }]);

          // Attempts approved at Slack and waiting to finish are kept, up to the cap.
          const teamId = newTeamId();
          for (let index = 0; index < maxWaitingSlackAttempts; index += 1) {
            yield* holdResult(team.memberOf, admin, {
              teamId,
              slackUserId: "U0000ADA01",
              tokenByte: 10 + index,
            });
          }
          const refused = yield* start(admin).pipe(Effect.flip);
          assert.instanceOf(refused, SlackAttemptsWaiting);
          const waiting = yield* drizzleOf(yield* Database)
            .select({ id: slackOAuthAttempts.id })
            .from(slackOAuthAttempts)
            .where(
              and(
                eq(slackOAuthAttempts.userId, admin),
                isNotNull(slackOAuthAttempts.tokenCiphertext),
              ),
            );
          assert.strictEqual(waiting.length, maxWaitingSlackAttempts);
          // One expiring makes room again.
          yield* ageAttempt(waiting[0]?.id ?? "");
          yield* start(admin);
        }),
      ),
    timeout,
  );
});

describe("connecting again", () => {
  it.live(
    "as the same Slack user replaces the token and queues nothing; as another Slack user queues the earlier token",
    () =>
      atLocalDatabase(
        Effect.gen(function* () {
          const team = yield* makeTeam;
          const teamId = newTeamId();
          const owner = () => team.memberOf(team.owner);
          const first = yield* holdResult(team.memberOf, team.owner, {
            teamId,
            slackUserId: "U0000ADA01",
            tokenByte: 1,
          });
          assert.deepStrictEqual(
            (yield* finishSlackConnect(yield* owner(), first.finishCodeHash)).revokeIds,
            [],
          );

          const same = yield* holdResult(team.memberOf, team.owner, {
            teamId,
            slackUserId: "U0000ADA01",
            tokenByte: 2,
          });
          assert.deepStrictEqual(
            (yield* finishSlackConnect(yield* owner(), same.finishCodeHash)).revokeIds,
            [],
          );
          assert.deepStrictEqual(yield* queuedTokensOf(team.workspaceId), []);

          const other = yield* holdResult(team.memberOf, team.owner, {
            teamId,
            slackUserId: "U0000LIN01",
            tokenByte: 3,
          });
          const queued = yield* finishSlackConnect(yield* owner(), other.finishCodeHash);
          assert.deepStrictEqual(yield* queuedTokens(queued.revokeIds), [[team.owner, 2]]);
          const [account] = yield* drizzleOf(yield* Database)
            .select({
              slackUserId: slackAccounts.slackUserId,
              token: slackAccounts.tokenCiphertext,
            })
            .from(slackAccounts)
            .where(eq(slackAccounts.workspaceId, team.workspaceId));
          assert.strictEqual(account?.slackUserId, "U0000LIN01");
          assert.strictEqual(account?.token?.[0], 3);
        }),
      ),
    timeout,
  );
});

describe("the revocation queue", () => {
  it.live(
    "every path that drops a token queues it: a refused finish, a sweep, leaving, removal, a disconnect",
    () =>
      atLocalDatabase(
        Effect.gen(function* () {
          const team = yield* makeTeam;
          const admin = yield* team.add("Admin", "admin");
          const otherAdmin = yield* team.add("Other admin", "admin");
          const member = yield* team.add("Member", "member");
          const teamId = newTeamId();
          const held = yield* holdResult(team.memberOf, admin, {
            teamId,
            slackUserId: "U0000ADA01",
            tokenByte: 3,
          });
          yield* finishSlackConnect(yield* team.memberOf(admin), held.finishCodeHash);
          // An attempt of the other admin's, approved at Slack and not finished.
          yield* holdResult(team.memberOf, otherAdmin, {
            teamId,
            slackUserId: "U0000GRA01",
            tokenByte: 4,
          });

          const pending = yield* holdResult(team.memberOf, team.owner, {
            teamId: newTeamId(),
            slackUserId: "U0000LIN01",
            tokenByte: 6,
          });
          yield* ageAttempt(pending.attemptId);
          const swept = yield* sweepSlackConnectAttempts({ onlyWorkspaceIds: [team.workspaceId] });
          assert.isAtLeast(swept.deleted, 1);
          assert.deepStrictEqual(
            (yield* queuedTokens(swept.queued)).filter(([userId]) => userId === team.owner),
            [[team.owner, 6]],
          );
          assert.isNull(yield* tokenOfAttempt(pending.attemptId));

          // Someone with no Slack account leaves with nothing to revoke.
          assert.deepStrictEqual(
            (yield* leaveWorkspace(yield* team.memberOf(member))).slackTokens,
            [],
          );

          const removed = yield* removeWorkspaceMember(yield* team.memberOf(team.owner), admin);
          assert.deepStrictEqual(yield* queuedTokens(removed.slackTokens), [[admin, 3]]);
          const leaving = yield* leaveWorkspace(yield* team.memberOf(otherAdmin));
          assert.deepStrictEqual(yield* queuedTokens(leaving.slackTokens), [[otherAdmin, 4]]);
          const accounts = yield* drizzleOf(yield* Database)
            .select({ userId: slackAccounts.userId })
            .from(slackAccounts)
            .where(eq(slackAccounts.workspaceId, team.workspaceId));
          assert.deepStrictEqual(accounts, []);
          assert.deepStrictEqual(yield* queuedTokensOf(team.workspaceId), [
            [admin, 3],
            [otherAdmin, 4],
            [team.owner, 6],
          ]);
        }),
      ),
    timeout,
  );

  it.live(
    "a claim forgets a token whose Slack user is connected or held by a waiting attempt, and hands out the rest once",
    () =>
      atLocalDatabase(
        Effect.gen(function* () {
          const first = yield* makeTeam;
          const second = yield* makeTeam;
          const teamId = newTeamId();
          yield* finishSlackConnect(
            yield* first.memberOf(first.owner),
            (yield* holdResult(first.memberOf, first.owner, {
              teamId,
              slackUserId: "U0000ADA01",
            })).finishCodeHash,
          );
          // The same Slack user, refused in another Zeke workspace: often
          // the very grant in use there.
          const teamInUse = yield* holdResult(second.memberOf, second.owner, {
            teamId,
            slackUserId: "U0000ADA01",
            tokenByte: 2,
          });
          const secondOwner = yield* second.memberOf(second.owner);
          assert.instanceOf(
            yield* finishSlackConnect(secondOwner, teamInUse.finishCodeHash).pipe(Effect.flip),
            SlackTeamInUse,
          );
          const connectedElsewhere = yield* endSlackConnectAttempt(
            secondOwner,
            teamInUse.finishCodeHash,
          );
          // A Slack user whose grant an attempt waiting to finish holds.
          const admin = yield* second.add("Admin", "admin");
          yield* holdResult(second.memberOf, admin, {
            teamId: newTeamId(),
            slackUserId: "U0000GRA01",
            tokenByte: 5,
          });
          const [heldByAttempt] = yield* drizzleOf(yield* Database)
            .select({ team: slackOAuthAttempts.slackTeamId })
            .from(slackOAuthAttempts)
            .where(eq(slackOAuthAttempts.userId, admin));
          const waitingGrant = yield* queueSlackTokenRevoke({
            workspaceId: second.workspaceId,
            userId: admin,
            slackTeamId: heldByAttempt?.team ?? null,
            slackUserId: "U0000GRA01",
            token: fakeToken(6),
          });
          // A token of nobody live, and an Enterprise grant with no team.
          const free = yield* queueSlackTokenRevoke({
            workspaceId: second.workspaceId,
            userId: second.owner,
            slackTeamId: newTeamId(),
            slackUserId: "U0000LIN01",
            token: fakeToken(7),
          });
          const enterprise = yield* queueSlackTokenRevoke({
            workspaceId: second.workspaceId,
            userId: second.owner,
            slackTeamId: null,
            slackUserId: "U0000LIN01",
            token: fakeToken(8),
          });
          const ids = [connectedElsewhere ?? "", waitingGrant, free, enterprise];

          const claim = yield* claimSlackTokensToRevoke({ ids });
          assert.strictEqual(claim.forgotten, 2);
          assert.deepStrictEqual(
            claim.claimed
              .map((row) => [row.id, row.token.ciphertext[0], row.tries] as const)
              .toSorted(byByte),
            [
              [free, 7, 1],
              [enterprise, 8, 1],
            ],
          );
          // Forgotten rows are gone; claimed ones are held for a while.
          assert.deepStrictEqual(yield* queuedTokens([connectedElsewhere ?? "", waitingGrant]), []);
          assert.deepStrictEqual((yield* claimSlackTokensToRevoke({ ids })).claimed, []);

          yield* settleSlackTokenRevoke(free, { kind: "done" });
          yield* settleSlackTokenRevoke(enterprise, { kind: "retry", retryInSeconds: 1 });
          assert.deepStrictEqual(yield* queuedTokens([free]), []);
          yield* drizzleOf(yield* Database)
            .update(slackTokensToRevoke)
            .set({ nextTryAt: sql`now() - interval '1 second'` })
            .where(eq(slackTokensToRevoke.id, enterprise));
          const again = yield* claimSlackTokensToRevoke({ ids: [enterprise] });
          assert.deepStrictEqual(
            again.claimed.map((row) => row.tries),
            [2],
          );
        }),
      ),
    timeout,
  );

  it.live(
    "the sweep's claim gives up on a token queued too long ago",
    () =>
      atLocalDatabase(
        Effect.gen(function* () {
          const team = yield* makeTeam;
          const old = yield* queueSlackTokenRevoke({
            workspaceId: team.workspaceId,
            userId: team.owner,
            slackTeamId: newTeamId(),
            slackUserId: "U0000LIN01",
            token: fakeToken(9),
          });
          yield* drizzleOf(yield* Database)
            .update(slackTokensToRevoke)
            .set({ queuedAt: sql`now() - interval '8 days'` })
            .where(eq(slackTokensToRevoke.id, old));
          const claim = yield* claimSlackTokensToRevoke({ onlyWorkspaceIds: [team.workspaceId] });
          assert.isAtLeast(claim.gaveUp, 1);
          assert.isUndefined(claim.claimed.find((row) => row.id === old));
          assert.deepStrictEqual(yield* queuedTokens([old]), []);
        }),
      ),
    timeout,
  );
});

describe("disconnecting and Slack's revocations", () => {
  it.live(
    "a disconnect is an owner's or admin's, ends attempts holding a token, and queues every token",
    () =>
      atLocalDatabase(
        Effect.gen(function* () {
          const team = yield* makeTeam;
          const member = yield* team.add("Member", "member");
          const admin = yield* team.add("Admin", "admin");
          const teamId = newTeamId();
          const held = yield* holdResult(team.memberOf, team.owner, {
            teamId,
            slackUserId: "U0000ADA01",
          });
          yield* finishSlackConnect(yield* team.memberOf(team.owner), held.finishCodeHash);
          const waiting = yield* holdResult(team.memberOf, admin, {
            teamId,
            slackUserId: "U0000GRA01",
            tokenByte: 4,
          });

          const refused = yield* disconnectSlackWorkspace(yield* team.memberOf(member)).pipe(
            Effect.flip,
          );
          assert.instanceOf(refused, WorkspaceRoleNotAllowed);

          const queued = yield* disconnectSlackWorkspace(yield* team.memberOf(team.owner));
          assert.deepStrictEqual(
            (yield* queuedTokens(queued)).toSorted(
              (left, right) => (left[1] ?? 0) - (right[1] ?? 0),
            ),
            [
              [admin, 4],
              [team.owner, 7],
            ],
          );
          // The waiting attempt can no longer connect the workspace again.
          assert.instanceOf(
            yield* finishSlackConnect(yield* team.memberOf(admin), waiting.finishCodeHash).pipe(
              Effect.flip,
            ),
            SlackFinishNotFound,
          );
          const after = yield* findSlackConnection(yield* team.memberOf(team.owner));
          assert.strictEqual(after.workspace?.status, "disconnected");
          assert.strictEqual(after.workspace?.disconnectedBy, "admin");
          assert.isNull(after.account);
          // Again: nothing more to remove.
          assert.deepStrictEqual(
            yield* disconnectSlackWorkspace(yield* team.memberOf(team.owner)),
            [],
          );
          // The Slack workspace is free for another Zeke workspace now.
          const next = yield* makeTeam;
          const nextHeld = yield* holdResult(next.memberOf, next.owner, {
            teamId,
            slackUserId: "U0000LIN01",
          });
          yield* finishSlackConnect(yield* next.memberOf(next.owner), nextHeld.finishCodeHash);
        }),
      ),
    timeout,
  );

  it.live(
    "tokens_revoked marks only that team's accounts and ends their waiting attempts; app_uninstalled disconnects",
    () =>
      atLocalDatabase(
        Effect.gen(function* () {
          const team = yield* makeTeam;
          const admin = yield* team.add("Admin", "admin");
          const teamId = newTeamId();
          const held = yield* holdResult(team.memberOf, team.owner, {
            teamId,
            slackUserId: "U0000ADA01",
          });
          yield* finishSlackConnect(yield* team.memberOf(team.owner), held.finishCodeHash);
          // A second connected account, written directly, so the workspace
          // keeps one when the owner's is revoked.
          yield* drizzleOf(yield* Database)
            .insert(slackAccounts)
            .values({
              workspaceId: team.workspaceId,
              userId: admin,
              slackTeamId: teamId,
              slackUserId: "U0000KEP01",
              tokenCiphertext: new Uint8Array([2, 2, 2]),
              tokenIv: new Uint8Array(12).fill(2),
              tokenKeyVersion: 1,
              scopes: "channels:read",
              status: "connected",
              connectedAt: sql`now()`,
            });
          const revokedWaiting = yield* holdResult(team.memberOf, admin, {
            teamId,
            slackUserId: "U0000ADA01",
            tokenByte: 3,
          });
          const otherWaiting = yield* holdResult(team.memberOf, admin, {
            teamId,
            slackUserId: "U0000GRA01",
            tokenByte: 4,
          });

          assert.deepStrictEqual(
            yield* markSlackTokensRevoked({ teamId: newTeamId(), slackUserIds: ["U0000ADA01"] }),
            { workspaceIds: [], disconnected: false, queued: [] },
          );
          assert.deepStrictEqual(
            yield* markSlackTokensRevoked({ teamId, slackUserIds: ["U0000ADA01", "U0000NOBODY"] }),
            { workspaceIds: [team.workspaceId], disconnected: false, queued: [] },
          );
          const revoked = yield* findSlackConnection(yield* team.memberOf(team.owner));
          assert.strictEqual(revoked.account?.status, "revoked");
          assert.strictEqual(revoked.account?.revokedReason, "slack");
          assert.strictEqual(revoked.workspace?.status, "connected");
          const [row] = yield* drizzleOf(yield* Database)
            .select({ token: slackAccounts.tokenCiphertext })
            .from(slackAccounts)
            .where(
              and(
                eq(slackAccounts.workspaceId, team.workspaceId),
                eq(slackAccounts.userId, team.owner),
              ),
            );
          assert.isNull(row?.token);
          // The revoked user's waiting attempt ends (dead, so not queued);
          // another user's waits on.
          assert.isNull(yield* tokenOfAttempt(revokedWaiting.attemptId));
          assert.isNotNull(yield* tokenOfAttempt(otherWaiting.attemptId));
          assert.deepStrictEqual(yield* queuedTokensOf(team.workspaceId), []);

          assert.isUndefined(yield* markSlackAppUninstalled({ teamId: newTeamId() }));
          assert.isNotNull(yield* tokenOfAttempt(otherWaiting.attemptId));
          assert.deepStrictEqual(yield* markSlackAppUninstalled({ teamId }), {
            workspaceId: team.workspaceId,
            queued: [],
          });
          const uninstalled = yield* findSlackConnection(yield* team.memberOf(team.owner));
          assert.strictEqual(uninstalled.workspace?.status, "disconnected");
          assert.strictEqual(uninstalled.workspace?.disconnectedBy, "slack");
          assert.isNull(yield* tokenOfAttempt(otherWaiting.attemptId));
          assert.instanceOf(
            yield* finishSlackConnect(
              yield* team.memberOf(admin),
              otherWaiting.finishCodeHash,
            ).pipe(Effect.flip),
            SlackFinishNotFound,
          );
        }),
      ),
    timeout,
  );

  it.live(
    "a dead token turns its account revoked, and the workspace's last one disconnects it; an unreadable one says so",
    () =>
      atLocalDatabase(
        Effect.gen(function* () {
          const team = yield* makeTeam;
          const admin = yield* team.add("Admin", "admin");
          const teamId = newTeamId();
          yield* finishSlackConnect(
            yield* team.memberOf(team.owner),
            (yield* holdResult(team.memberOf, team.owner, {
              teamId,
              slackUserId: "U0000ADA01",
              tokenByte: 1,
            })).finishCodeHash,
          );
          // The admin's account, written directly: connecting is the owner's here.
          yield* drizzleOf(yield* Database)
            .insert(slackAccounts)
            .values({
              workspaceId: team.workspaceId,
              userId: admin,
              slackTeamId: teamId,
              slackUserId: "U0000GRA01",
              tokenCiphertext: new Uint8Array([2, 2, 2]),
              tokenIv: new Uint8Array(12).fill(2),
              tokenKeyVersion: 1,
              scopes: "channels:read",
              status: "connected",
              connectedAt: sql`now()`,
            });

          // A token replaced meanwhile is left alone.
          assert.deepStrictEqual(
            yield* markSlackAccountDead({
              workspaceId: team.workspaceId,
              userId: team.owner,
              tokenIv: new Uint8Array(12).fill(9),
              reason: "slack",
            }),
            { accountRevoked: false, workspaceDisconnected: false, queued: [] },
          );
          // An unreadable token moves to the queue, still encrypted: the
          // old key, put back, can revoke it.
          const unreadable = yield* markSlackAccountDead({
            workspaceId: team.workspaceId,
            userId: admin,
            tokenIv: new Uint8Array(12).fill(2),
            reason: "unreadable",
          });
          assert.deepStrictEqual(
            { ...unreadable, queued: unreadable.queued.length },
            { accountRevoked: true, workspaceDisconnected: false, queued: 1 },
          );
          assert.deepStrictEqual(yield* queuedTokens(unreadable.queued), [[admin, 2]]);
          const adminView = yield* findSlackConnection(yield* team.memberOf(admin));
          assert.strictEqual(adminView.account?.status, "revoked");
          assert.strictEqual(adminView.account?.revokedReason, "unreadable");
          assert.strictEqual(adminView.workspace?.status, "connected");

          assert.deepStrictEqual(
            yield* markSlackAccountDead({
              workspaceId: team.workspaceId,
              userId: team.owner,
              tokenIv: new Uint8Array(12).fill(1),
              reason: "slack",
            }),
            { accountRevoked: true, workspaceDisconnected: true, queued: [] },
          );
          // A token Slack says is dead is dropped, not queued.
          assert.deepStrictEqual(yield* queuedTokensOf(team.workspaceId), [[admin, 2]]);
          const ownerView = yield* findSlackConnection(yield* team.memberOf(team.owner));
          assert.strictEqual(ownerView.account?.revokedReason, "slack");
          assert.strictEqual(ownerView.workspace?.status, "disconnected");
          assert.strictEqual(ownerView.workspace?.disconnectedBy, "slack");

          // Connecting again clears the reason.
          yield* finishSlackConnect(
            yield* team.memberOf(team.owner),
            (yield* holdResult(team.memberOf, team.owner, {
              teamId,
              slackUserId: "U0000ADA01",
              tokenByte: 3,
            })).finishCodeHash,
          );
          const [ownerRow] = yield* drizzleOf(yield* Database)
            .select({ reason: slackAccounts.revokedReason, status: slackAccounts.status })
            .from(slackAccounts)
            .where(
              and(
                eq(slackAccounts.workspaceId, team.workspaceId),
                eq(slackAccounts.userId, team.owner),
              ),
            );
          assert.deepStrictEqual(ownerRow, { reason: null, status: "connected" });
        }),
      ),
    timeout,
  );
});

/** The queued tokens of a workspace, as `[kind, user id, Slack user, first byte]`, sorted by byte. */
const queuedWithKindOf = (workspaceId: string) =>
  Effect.gen(function* () {
    const rows = yield* drizzleOf(yield* Database)
      .select({
        kind: slackTokensToRevoke.kind,
        userId: slackTokensToRevoke.userId,
        slackUserId: slackTokensToRevoke.slackUserId,
        token: slackTokensToRevoke.tokenCiphertext,
      })
      .from(slackTokensToRevoke)
      .where(eq(slackTokensToRevoke.workspaceId, workspaceId));
    return rows
      .map((row) => [row.kind, row.userId, row.slackUserId, row.token[0]] as const)
      .toSorted((left, right) => (left[3] ?? 0) - (right[3] ?? 0));
  });

/** The workspace's bot as its row holds it. */
const botOf = (workspaceId: string) =>
  Effect.gen(function* () {
    const [row] = yield* drizzleOf(yield* Database)
      .select({
        state: slackWorkspaces.botState,
        botUserId: slackWorkspaces.botUserId,
        token: slackWorkspaces.botTokenCiphertext,
        approvedBy: slackWorkspaces.botApprovedBy,
        revokedAt: slackWorkspaces.botRevokedAt,
      })
      .from(slackWorkspaces)
      .where(eq(slackWorkspaces.workspaceId, workspaceId));
    return row === undefined
      ? undefined
      : {
          state: row.state,
          botUserId: row.botUserId,
          tokenByte: row.token?.[0] ?? null,
          approvedBy: row.approvedBy,
          revoked: row.revokedAt !== null,
        };
  });

/** The bot token an attempt still holds, or `null`. */
const botTokenOfAttempt = (attemptId: string) =>
  Effect.gen(function* () {
    const [row] = yield* drizzleOf(yield* Database)
      .select({ token: slackOAuthAttempts.botTokenCiphertext })
      .from(slackOAuthAttempts)
      .where(eq(slackOAuthAttempts.id, attemptId));
    return row?.token ?? null;
  });

/** Connects the workspace as `userId`, with the bot `bot` when given. */
const connectWith = (
  team: Effect.Success<typeof makeTeam>,
  userId: string,
  result: Parameters<typeof holdResult>[2],
) =>
  Effect.gen(function* () {
    const held = yield* holdResult(team.memberOf, userId, result);
    return yield* finishSlackConnect(yield* team.memberOf(userId), held.finishCodeHash);
  });

/** Disconnects as a Worker from before the bot would: the bot stays ready. */
const oldWorkerDisconnect = (workspaceId: string) =>
  Effect.gen(function* () {
    yield* drizzleOf(yield* Database)
      .update(slackWorkspaces)
      .set({
        status: "disconnected",
        disconnectedAt: sql`now()`,
        disconnectReason: "admin",
      })
      .where(eq(slackWorkspaces.workspaceId, workspaceId));
  });

describe("the Zeke Sync bot's token", () => {
  it.live(
    "a connection with the bot keeps it ready; the same bot user replaces it in place, another bot user's is queued, and one without the bot keeps it",
    () =>
      atLocalDatabase(
        Effect.gen(function* () {
          const team = yield* makeTeam;
          const admin = yield* team.add("Admin", "admin");
          const teamId = newTeamId();
          const first = yield* connectWith(team, team.owner, {
            teamId,
            slackUserId: "U0000ADA01",
            tokenByte: 1,
            bot: { botUserId: "U0000BOT01", tokenByte: 50 },
          });
          assert.deepStrictEqual(first.revokeIds, []);
          assert.deepStrictEqual(yield* botOf(team.workspaceId), {
            state: "ready",
            botUserId: "U0000BOT01",
            tokenByte: 50,
            approvedBy: team.owner,
            revoked: false,
          });
          const view = yield* findSlackConnection(yield* team.memberOf(admin));
          assert.strictEqual(view.workspace?.botState, "ready");
          assert.strictEqual(view.workspace?.botApprovedByName, "Owner");
          assert.deepStrictEqual(yield* findSlackBotToken(team.workspaceId), {
            slackTeamId: teamId,
            botUserId: "U0000BOT01",
            token: fakeToken(50),
          });

          // Approving again (the admin), the same bot user: replaced, nothing queued.
          const again = yield* connectWith(team, admin, {
            teamId,
            slackUserId: "U0000GRA01",
            tokenByte: 2,
            bot: { botUserId: "U0000BOT01", tokenByte: 51 },
          });
          assert.deepStrictEqual(again.revokeIds, []);
          assert.deepStrictEqual(yield* botOf(team.workspaceId), {
            state: "ready",
            botUserId: "U0000BOT01",
            tokenByte: 51,
            approvedBy: admin,
            revoked: false,
          });
          assert.deepStrictEqual(yield* queuedWithKindOf(team.workspaceId), []);

          // A connection without the bot (SLACK_BOT=off) leaves it as it is.
          const plain = yield* connectWith(team, team.owner, {
            teamId,
            slackUserId: "U0000ADA01",
            tokenByte: 3,
          });
          assert.deepStrictEqual(plain.revokeIds, []);
          assert.strictEqual((yield* botOf(team.workspaceId))?.tokenByte, 51);

          // Another bot user: the old one's token is queued, as the bot's.
          const other = yield* connectWith(team, team.owner, {
            teamId,
            slackUserId: "U0000ADA01",
            tokenByte: 3,
            bot: { botUserId: "U0000BOT02", tokenByte: 52 },
          });
          assert.strictEqual(other.revokeIds.length, 1);
          assert.deepStrictEqual(yield* queuedWithKindOf(team.workspaceId), [
            ["bot", "", "U0000BOT01", 51],
          ]);
          assert.deepStrictEqual(
            (yield* claimSlackTokensToRevoke({ ids: other.revokeIds })).claimed.map((row) => [
              row.kind,
              row.userId,
              row.kind === "bot" ? row.slackTeamId : null,
              row.token.ciphertext[0],
            ]),
            [["bot", "", teamId, 51]],
          );
          assert.strictEqual((yield* botOf(team.workspaceId))?.botUserId, "U0000BOT02");
        }),
      ),
    timeout,
  );

  it.live(
    "connecting to another Slack workspace queues the old team's bot, with or without a new one",
    () =>
      atLocalDatabase(
        Effect.gen(function* () {
          const team = yield* makeTeam;
          const oldTeam = newTeamId();
          yield* connectWith(team, team.owner, {
            teamId: oldTeam,
            slackUserId: "U0000ADA01",
            tokenByte: 1,
            bot: { botUserId: "U0000BOT01", tokenByte: 50 },
          });
          yield* disconnectSlackWorkspace(yield* team.memberOf(team.owner));
          // The disconnect queued it already: the row says revoked.
          assert.deepStrictEqual(yield* botOf(team.workspaceId), {
            state: "revoked",
            botUserId: "U0000BOT01",
            tokenByte: null,
            approvedBy: team.owner,
            revoked: true,
          });
          const queuedAtDisconnect = yield* queuedWithKindOf(team.workspaceId);
          assert.deepStrictEqual(queuedAtDisconnect, [
            ["user", team.owner, "U0000ADA01", 1],
            ["bot", "", "U0000BOT01", 50],
          ]);

          const secondTeam = newTeamId();
          yield* connectWith(team, team.owner, {
            teamId: secondTeam,
            slackUserId: "U0000ADA01",
            tokenByte: 2,
            bot: { botUserId: "U0000BOT09", tokenByte: 60 },
          });
          // Disconnected by a Worker from before the bot (a rollback), which
          // leaves the bot ready on the disconnected row.
          yield* drizzleOf(yield* Database)
            .update(slackWorkspaces)
            .set({
              status: "disconnected",
              disconnectedAt: sql`now()`,
              disconnectReason: "admin",
            })
            .where(eq(slackWorkspaces.workspaceId, team.workspaceId));
          const thirdTeam = newTeamId();
          const moved = yield* connectWith(team, team.owner, {
            teamId: thirdTeam,
            slackUserId: "U0000ADA01",
            tokenByte: 3,
          });
          // The second team's account and bot both leave with the new team.
          const queued = yield* queuedTokens(moved.revokeIds);
          assert.deepStrictEqual(queued, [
            [team.owner, 2],
            ["", 60],
          ]);
          assert.strictEqual((yield* botOf(team.workspaceId))?.state, "revoked");
        }),
      ),
    timeout,
  );

  it.live(
    "an uninstall and the last user token going queue the bot; tokens_revoked of the bot ends it alone",
    () =>
      atLocalDatabase(
        Effect.gen(function* () {
          const team = yield* makeTeam;
          const admin = yield* team.add("Admin", "admin");
          const teamId = newTeamId();
          yield* connectWith(team, team.owner, {
            teamId,
            slackUserId: "U0000ADA01",
            tokenByte: 1,
            bot: { botUserId: "U0000BOT01", tokenByte: 50 },
          });
          yield* connectWith(team, admin, { teamId, slackUserId: "U0000GRA01", tokenByte: 2 });
          // An admin's approval waiting to finish holds a bot token of that bot.
          const waiting = yield* holdResult(team.memberOf, admin, {
            teamId,
            slackUserId: "U0000GRA01",
            tokenByte: 3,
            bot: { botUserId: "U0000BOT01", tokenByte: 51 },
          });

          // Slack revoked the bot: it alone, dead (nothing queued); the
          // workspace and both accounts stay; the waiting attempt keeps
          // its person's token and loses the bot's.
          const botGone = yield* markSlackTokensRevoked({
            teamId,
            slackUserIds: [],
            botUserIds: ["U0000BOT01", "U0000NOBOT"],
          });
          assert.deepStrictEqual(botGone, {
            workspaceIds: [team.workspaceId],
            disconnected: false,
            queued: [],
          });
          assert.deepStrictEqual(yield* botOf(team.workspaceId), {
            state: "revoked",
            botUserId: "U0000BOT01",
            tokenByte: null,
            approvedBy: team.owner,
            revoked: true,
          });
          const view = yield* findSlackConnection(yield* team.memberOf(team.owner));
          assert.strictEqual(view.workspace?.status, "connected");
          assert.strictEqual(view.workspace?.botState, "revoked");
          assert.isNull(view.workspace?.botApprovedByName);
          assert.strictEqual(view.account?.status, "connected");
          assert.isNotNull(yield* tokenOfAttempt(waiting.attemptId));
          assert.isNull(yield* botTokenOfAttempt(waiting.attemptId));
          assert.deepStrictEqual(yield* queuedWithKindOf(team.workspaceId), []);
          // A bot user that is not this one changes nothing.
          assert.deepStrictEqual(
            yield* markSlackTokensRevoked({ teamId, slackUserIds: [], botUserIds: ["U0000BOT01"] }),
            { workspaceIds: [], disconnected: false, queued: [] },
          );

          // Approved again, then the last user tokens go: the bot is queued.
          yield* finishSlackConnect(
            yield* team.memberOf(admin),
            (yield* holdResult(team.memberOf, admin, {
              teamId,
              slackUserId: "U0000GRA01",
              tokenByte: 4,
              bot: { botUserId: "U0000BOT01", tokenByte: 52 },
            })).finishCodeHash,
          );
          const oneLeft = yield* markSlackTokensRevoked({ teamId, slackUserIds: ["U0000ADA01"] });
          assert.deepStrictEqual(oneLeft.queued, []);
          assert.strictEqual((yield* botOf(team.workspaceId))?.state, "ready");
          const last = yield* markSlackTokensRevoked({ teamId, slackUserIds: ["U0000GRA01"] });
          assert.isTrue(last.disconnected);
          assert.strictEqual(last.queued.length, 1);
          assert.deepStrictEqual(yield* queuedTokens(last.queued), [["", 52]]);
          assert.strictEqual((yield* botOf(team.workspaceId))?.state, "revoked");

          // An uninstall queues it too.
          const again = yield* connectWith(team, team.owner, {
            teamId,
            slackUserId: "U0000ADA01",
            tokenByte: 5,
            bot: { botUserId: "U0000BOT01", tokenByte: 53 },
          });
          assert.deepStrictEqual(again.revokeIds, []);
          const uninstalled = yield* markSlackAppUninstalled({ teamId });
          assert.strictEqual(uninstalled?.workspaceId, team.workspaceId);
          assert.deepStrictEqual(yield* queuedTokens(uninstalled?.queued ?? []), [["", 53]]);
          assert.strictEqual((yield* botOf(team.workspaceId))?.state, "revoked");
        }),
      ),
    timeout,
  );

  it.live(
    "the last account's dead token queues the bot; a dead bot token is queued by its IV alone",
    () =>
      atLocalDatabase(
        Effect.gen(function* () {
          const team = yield* makeTeam;
          const teamId = newTeamId();
          yield* connectWith(team, team.owner, {
            teamId,
            slackUserId: "U0000ADA01",
            tokenByte: 1,
            bot: { botUserId: "U0000BOT01", tokenByte: 50 },
          });
          // Another IV (a token replaced meanwhile) is left alone.
          assert.deepStrictEqual(
            yield* markSlackBotDead({
              workspaceId: team.workspaceId,
              tokenIv: new Uint8Array(12).fill(49),
            }),
            { botRevoked: false, queued: [] },
          );
          const dead = yield* markSlackBotDead({
            workspaceId: team.workspaceId,
            tokenIv: new Uint8Array(12).fill(50),
          });
          assert.isTrue(dead.botRevoked);
          assert.deepStrictEqual(yield* queuedTokens(dead.queued), [["", 50]]);
          assert.strictEqual((yield* botOf(team.workspaceId))?.state, "revoked");
          assert.isUndefined(yield* findSlackBotToken(team.workspaceId));
          // The workspace stays connected.
          const view = yield* findSlackConnection(yield* team.memberOf(team.owner));
          assert.strictEqual(view.workspace?.status, "connected");

          yield* connectWith(team, team.owner, {
            teamId,
            slackUserId: "U0000ADA01",
            tokenByte: 2,
            bot: { botUserId: "U0000BOT01", tokenByte: 51 },
          });
          const lastDead = yield* markSlackAccountDead({
            workspaceId: team.workspaceId,
            userId: team.owner,
            tokenIv: new Uint8Array(12).fill(2),
            reason: "slack",
          });
          assert.isTrue(lastDead.workspaceDisconnected);
          assert.deepStrictEqual(yield* queuedTokens(lastDead.queued), [["", 51]]);
        }),
      ),
    timeout,
  );

  it.live(
    "an attempt's bot token leaves with it: a refused finish, a member leaving and the sweep queue it",
    () =>
      atLocalDatabase(
        Effect.gen(function* () {
          const team = yield* makeTeam;
          const admin = yield* team.add("Admin", "admin");
          const teamId = newTeamId();
          const refused = yield* holdResult(team.memberOf, team.owner, {
            teamId,
            slackUserId: "U0000ADA01",
            tokenByte: 1,
            bot: { botUserId: "U0000BOT01", tokenByte: 50 },
          });
          const endedId = yield* endSlackConnectAttempt(
            yield* team.memberOf(team.owner),
            refused.finishCodeHash,
          );
          assert.isDefined(endedId);
          assert.isNull(yield* botTokenOfAttempt(refused.attemptId));
          const leaving = yield* holdResult(team.memberOf, admin, {
            teamId,
            slackUserId: "U0000GRA01",
            tokenByte: 2,
            bot: { botUserId: "U0000BOT01", tokenByte: 51 },
          });
          yield* leaveWorkspace(yield* team.memberOf(admin));
          assert.isNull(yield* botTokenOfAttempt(leaving.attemptId));
          const expired = yield* holdResult(team.memberOf, team.owner, {
            teamId,
            slackUserId: "U0000ADA01",
            tokenByte: 3,
            bot: { botUserId: "U0000BOT01", tokenByte: 52 },
          });
          yield* ageAttempt(expired.attemptId);
          yield* sweepSlackConnectAttempts({ onlyWorkspaceIds: [team.workspaceId] });
          assert.deepStrictEqual(yield* queuedWithKindOf(team.workspaceId), [
            ["user", team.owner, "U0000ADA01", 1],
            ["user", admin, "U0000GRA01", 2],
            ["user", team.owner, "U0000ADA01", 3],
            ["bot", "", "U0000BOT01", 50],
            ["bot", "", "U0000BOT01", 51],
            ["bot", "", "U0000BOT01", 52],
          ]);
        }),
      ),
    timeout,
  );

  it.live(
    "an attempt ended for its person's revoked token queues its bot token; a Worker from before the bot can empty the user token alone, and the sweep queues the bot's",
    () =>
      atLocalDatabase(
        Effect.gen(function* () {
          const team = yield* makeTeam;
          const admin = yield* team.add("Admin", "admin");
          const teamId = newTeamId();
          yield* connectWith(team, team.owner, { teamId, slackUserId: "U0000ADA01", tokenByte: 1 });
          const waiting = yield* holdResult(team.memberOf, admin, {
            teamId,
            slackUserId: "U0000GRA01",
            tokenByte: 2,
            bot: { botUserId: "U0000BOT01", tokenByte: 50 },
          });
          const revoked = yield* markSlackTokensRevoked({ teamId, slackUserIds: ["U0000GRA01"] });
          assert.isNull(yield* tokenOfAttempt(waiting.attemptId));
          assert.isNull(yield* botTokenOfAttempt(waiting.attemptId));
          // Grace's own token is dead (dropped); the bot's is queued.
          assert.deepStrictEqual(yield* queuedTokens(revoked.queued), [["", 50]]);

          // A finish by a Worker from before the bot empties only the user
          // token: the check lets it, and the sweep later queues the bot's.
          const old = yield* holdResult(team.memberOf, team.owner, {
            teamId,
            slackUserId: "U0000ADA01",
            tokenByte: 3,
            bot: { botUserId: "U0000BOT01", tokenByte: 51 },
          });
          yield* drizzleOf(yield* Database)
            .update(slackOAuthAttempts)
            .set({
              finishedAt: sql`now()`,
              tokenCiphertext: null,
              tokenIv: null,
              tokenKeyVersion: null,
            })
            .where(eq(slackOAuthAttempts.id, old.attemptId));
          assert.isNotNull(yield* botTokenOfAttempt(old.attemptId));
          // A bot token left on a finished attempt keeps nothing live.
          const queuedAgain = yield* queueSlackTokenRevoke({
            kind: "bot",
            workspaceId: team.workspaceId,
            userId: "",
            slackTeamId: teamId,
            slackUserId: "U0000BOT01",
            token: fakeToken(52),
          });
          assert.strictEqual(
            (yield* claimSlackTokensToRevoke({ ids: [queuedAgain] })).claimed.length,
            1,
          );
          yield* ageAttempt(old.attemptId);
          const swept = yield* sweepSlackConnectAttempts({ onlyWorkspaceIds: [team.workspaceId] });
          assert.deepStrictEqual(yield* queuedTokens(swept.queued), [["", 51]]);
        }),
      ),
    timeout,
  );

  it.live(
    "a ready bot a Worker from before the bot left on a disconnected row is queued by a reconnection without a bot, and by the sweep",
    () =>
      atLocalDatabase(
        Effect.gen(function* () {
          const team = yield* makeTeam;
          const teamId = newTeamId();
          yield* connectWith(team, team.owner, {
            teamId,
            slackUserId: "U0000ADA01",
            tokenByte: 1,
            bot: { botUserId: "U0000BOT01", tokenByte: 50 },
          });
          yield* oldWorkerDisconnect(team.workspaceId);
          assert.strictEqual((yield* botOf(team.workspaceId))?.state, "ready");
          // Reconnected to the same team, without a bot (SLACK_BOT=off).
          const again = yield* connectWith(team, team.owner, {
            teamId,
            slackUserId: "U0000ADA01",
            tokenByte: 1,
          });
          assert.deepStrictEqual(yield* queuedTokens(again.revokeIds), [["", 50]]);
          assert.strictEqual((yield* botOf(team.workspaceId))?.state, "revoked");
          assert.isUndefined(yield* findSlackBotToken(team.workspaceId));

          // The sweep: a disconnected row's ready bot is queued; a connected
          // one's is left alone.
          const left = yield* makeTeam;
          const leftTeam = newTeamId();
          yield* connectWith(left, left.owner, {
            teamId: leftTeam,
            slackUserId: "U0000ADA01",
            tokenByte: 2,
            bot: { botUserId: "U0000BOT02", tokenByte: 60 },
          });
          yield* oldWorkerDisconnect(left.workspaceId);
          const kept = yield* makeTeam;
          yield* connectWith(kept, kept.owner, {
            teamId: newTeamId(),
            slackUserId: "U0000ADA01",
            tokenByte: 3,
            bot: { botUserId: "U0000BOT03", tokenByte: 70 },
          });
          const swept = yield* releaseSlackBotsOfDisconnected({
            onlyWorkspaceIds: [left.workspaceId, kept.workspaceId],
          });
          assert.deepStrictEqual(yield* queuedTokens(swept), [["", 60]]);
          assert.strictEqual((yield* botOf(left.workspaceId))?.state, "revoked");
          assert.strictEqual((yield* botOf(kept.workspaceId))?.state, "ready");
          assert.deepStrictEqual(
            yield* releaseSlackBotsOfDisconnected({ onlyWorkspaceIds: [left.workspaceId] }),
            [],
          );
        }),
      ),
    timeout,
  );

  it.live(
    "the claim forgets a queued bot token while that bot is ready on a connected row of its team, and hands it out otherwise",
    () =>
      atLocalDatabase(
        Effect.gen(function* () {
          const team = yield* makeTeam;
          const teamId = newTeamId();
          yield* connectWith(team, team.owner, {
            teamId,
            slackUserId: "U0000ADA01",
            tokenByte: 1,
            bot: { botUserId: "U0000BOT01", tokenByte: 50 },
          });
          const queueBot = (botUserId: string, byte: number, slackTeamId = teamId) =>
            queueSlackTokenRevoke({
              kind: "bot",
              workspaceId: team.workspaceId,
              userId: "",
              slackTeamId,
              slackUserId: botUserId,
              token: fakeToken(byte),
            });
          const sameBot = yield* queueBot("U0000BOT01", 60);
          const otherBot = yield* queueBot("U0000BOT02", 61);
          const otherTeam = yield* queueBot("U0000BOT01", 62, newTeamId());
          // A person's token named by the bot user's id is not the bot's.
          const asUser = yield* queueSlackTokenRevoke({
            workspaceId: team.workspaceId,
            userId: team.owner,
            slackTeamId: teamId,
            slackUserId: "U0000BOT01",
            token: fakeToken(63),
          });
          const claim = yield* claimSlackTokensToRevoke({
            ids: [sameBot, otherBot, otherTeam, asUser],
          });
          assert.strictEqual(claim.forgotten, 1);
          assert.deepStrictEqual(
            claim.claimed
              .map((row) => [row.kind, row.token.ciphertext[0] ?? 0] as const)
              .toSorted((left, right) => left[1] - right[1]),
            [
              ["bot", 61],
              ["bot", 62],
              ["user", 63],
            ],
          );
          assert.deepStrictEqual(yield* queuedTokens([sameBot]), []);

          // Once the bot is not ready, its queued token is revoked.
          yield* markSlackTokensRevoked({ teamId, slackUserIds: [], botUserIds: ["U0000BOT01"] });
          const later = yield* queueBot("U0000BOT01", 64);
          assert.deepStrictEqual(
            (yield* claimSlackTokensToRevoke({ ids: [later] })).claimed.map(
              (row) => row.token.ciphertext[0],
            ),
            [64],
          );
        }),
      ),
    timeout,
  );

  it.live(
    "the table refuses a ready bot without its token, and a bot's queued row naming a person",
    () =>
      atLocalDatabase(
        Effect.gen(function* () {
          const team = yield* makeTeam;
          yield* connectWith(team, team.owner, { teamId: newTeamId(), slackUserId: "U0000ADA01" });
          const drizzle = drizzleOf(yield* Database);
          const readyWithout = yield* Effect.exit(
            drizzle
              .update(slackWorkspaces)
              .set({ botState: "ready" })
              .where(eq(slackWorkspaces.workspaceId, team.workspaceId)),
          );
          assert.include(String(readyWithout), "slack_workspaces_bot_token_check");
          const botAsPerson = yield* Effect.exit(
            queueSlackTokenRevoke({
              kind: "bot",
              workspaceId: team.workspaceId,
              userId: team.owner,
              slackTeamId: newTeamId(),
              slackUserId: "U0000BOT01",
              token: fakeToken(9),
            }),
          );
          assert.include(String(botAsPerson), "slack_tokens_to_revoke_kind_check");
        }),
      ),
    timeout,
  );
});
