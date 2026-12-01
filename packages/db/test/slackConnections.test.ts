import { assert, describe, it } from "@effect/vitest";
import { eq, sql } from "drizzle-orm";
import { Effect, Exit } from "effect";
import { Database, drizzleOf } from "../src/Database.ts";
import {
  createWorkspace,
  disconnectSlackWorkspace,
  endSlackConnectAttempt,
  findSlackConnectFinish,
  findSlackConnection,
  findWorkspaceMember,
  finishSlackConnect,
  holdSlackConnectResult,
  leaveWorkspace,
  markSlackAppUninstalled,
  markSlackTokensRevoked,
  removeWorkspaceMember,
  spendSlackConnectState,
  startSlackConnectAttempt,
  sweepSlackConnectAttempts,
  SlackAccountInUse,
  SlackFinishNotFound,
  SlackTeamInUse,
  SlackWorkspaceOnOtherTeam,
  WorkspaceRoleNotAllowed,
} from "../src/index.ts";
import { slackAccounts, slackOAuthAttempts, type WorkspaceRole } from "../src/schema.ts";
import { addWorkspaceMemberForTests } from "../src/testing.ts";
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
  result: { teamId: string; slackUserId: string; tokenByte?: number },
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

/** How often the race of two first connections is run. */
const raceRounds = 20;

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
  assert.deepStrictEqual([...(ended?.ciphertext ?? [])], winnerIsOwner ? [8, 8, 8] : [7, 7, 7]);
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
    "a refused finish ends the attempt: its code stops working and its token is answered once",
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
          assert.deepStrictEqual([...(ended?.ciphertext ?? [])], [5, 5, 5]);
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

describe("tokens of a Slack user still connected elsewhere", () => {
  it.live(
    "a refused finish and the sweep answer no token while the same Slack user is connected, and empty it all the same",
    () =>
      atLocalDatabase(
        Effect.gen(function* () {
          const first = yield* makeTeam;
          const second = yield* makeTeam;
          const third = yield* makeTeam;
          const teamId = newTeamId();
          const otherTeamId = newTeamId();
          yield* finishSlackConnect(
            yield* first.memberOf(first.owner),
            (yield* holdResult(first.memberOf, first.owner, {
              teamId,
              slackUserId: "U0000ADA01",
            })).finishCodeHash,
          );
          yield* finishSlackConnect(
            yield* third.memberOf(third.owner),
            (yield* holdResult(third.memberOf, third.owner, {
              teamId: otherTeamId,
              slackUserId: "U0000GRA01",
            })).finishCodeHash,
          );
          // SlackTeamInUse, for the Slack account connected in the first workspace.
          const teamInUse = yield* holdResult(second.memberOf, second.owner, {
            teamId,
            slackUserId: "U0000ADA01",
          });
          const secondOwner = yield* second.memberOf(second.owner);
          assert.instanceOf(
            yield* finishSlackConnect(secondOwner, teamInUse.finishCodeHash).pipe(Effect.flip),
            SlackTeamInUse,
          );
          assert.isUndefined(yield* endSlackConnectAttempt(secondOwner, teamInUse.finishCodeHash));
          assert.isNull(yield* tokenOfAttempt(teamInUse.attemptId));
          assert.isUndefined(yield* findSlackConnectFinish(teamInUse.finishCodeHash, second.owner));

          // SlackAccountInUse: another member here with the same Slack account.
          const admin = yield* first.add("Admin", "admin");
          const accountInUse = yield* holdResult(first.memberOf, admin, {
            teamId,
            slackUserId: "U0000ADA01",
          });
          const adminMember = yield* first.memberOf(admin);
          assert.instanceOf(
            yield* finishSlackConnect(adminMember, accountInUse.finishCodeHash).pipe(Effect.flip),
            SlackAccountInUse,
          );
          assert.isUndefined(
            yield* endSlackConnectAttempt(adminMember, accountInUse.finishCodeHash),
          );
          assert.isNull(yield* tokenOfAttempt(accountInUse.attemptId));

          // SlackWorkspaceOnOtherTeam, for a Slack account connected in the third workspace.
          const firstOwner = yield* first.memberOf(first.owner);
          const onOther = yield* holdResult(first.memberOf, first.owner, {
            teamId: otherTeamId,
            slackUserId: "U0000GRA01",
          });
          assert.instanceOf(
            yield* finishSlackConnect(firstOwner, onOther.finishCodeHash).pipe(Effect.flip),
            SlackWorkspaceOnOtherTeam,
          );
          assert.isUndefined(yield* endSlackConnectAttempt(firstOwner, onOther.finishCodeHash));
          assert.isNull(yield* tokenOfAttempt(onOther.attemptId));

          // The same refusal for a Slack account connected nowhere answers its token.
          const plain = yield* holdResult(first.memberOf, first.owner, {
            teamId: newTeamId(),
            slackUserId: "U0000LIN01",
            tokenByte: 2,
          });
          assert.instanceOf(
            yield* finishSlackConnect(firstOwner, plain.finishCodeHash).pipe(Effect.flip),
            SlackWorkspaceOnOtherTeam,
          );
          const ended = yield* endSlackConnectAttempt(firstOwner, plain.finishCodeHash);
          assert.deepStrictEqual([...(ended?.ciphertext ?? [])], [2, 2, 2]);

          // The sweep deletes an expired attempt of a connected Slack account without answering its token.
          const expired = yield* holdResult(second.memberOf, second.owner, {
            teamId,
            slackUserId: "U0000ADA01",
            tokenByte: 6,
          });
          yield* ageAttempt(expired.attemptId);
          const swept = yield* sweepSlackConnectAttempts();
          assert.isUndefined(
            swept.tokens.find(
              (entry) => entry.workspaceId === second.workspaceId && entry.userId === second.owner,
            ),
          );
          const left = yield* drizzleOf(yield* Database)
            .select({ id: slackOAuthAttempts.id })
            .from(slackOAuthAttempts)
            .where(eq(slackOAuthAttempts.id, expired.attemptId));
          assert.deepStrictEqual(left, []);
        }),
      ),
    timeout,
  );

  it.live(
    "leaving or being removed answers no token of a Slack user still connected in another workspace",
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

          // An attempt refused for the team in use and not ended yet.
          const admin = yield* second.add("Admin", "admin");
          const pending = yield* holdResult(second.memberOf, admin, {
            teamId,
            slackUserId: "U0000ADA01",
          });
          assert.instanceOf(
            yield* finishSlackConnect(yield* second.memberOf(admin), pending.finishCodeHash).pipe(
              Effect.flip,
            ),
            SlackTeamInUse,
          );
          assert.deepStrictEqual(yield* leaveWorkspace(yield* second.memberOf(admin)), []);
          const attemptsLeft = yield* drizzleOf(yield* Database)
            .select({ id: slackOAuthAttempts.id })
            .from(slackOAuthAttempts)
            .where(eq(slackOAuthAttempts.workspaceId, second.workspaceId));
          assert.deepStrictEqual(attemptsLeft, []);

          // An account of the same Slack user, connected here as well
          // (written directly: connecting refuses a team in use).
          const member = yield* second.add("Member", "member");
          yield* drizzleOf(yield* Database)
            .insert(slackAccounts)
            .values({
              workspaceId: second.workspaceId,
              userId: member,
              slackTeamId: teamId,
              slackUserId: "U0000ADA01",
              tokenCiphertext: new Uint8Array([4, 4, 4]),
              tokenIv: new Uint8Array(12).fill(4),
              tokenKeyVersion: 1,
              scopes: "channels:read",
              status: "connected",
              connectedAt: sql`now()`,
            });
          assert.deepStrictEqual(
            yield* removeWorkspaceMember(yield* second.memberOf(second.owner), member),
            [],
          );
          const accountsLeft = yield* drizzleOf(yield* Database)
            .select({ userId: slackAccounts.userId })
            .from(slackAccounts)
            .where(eq(slackAccounts.workspaceId, second.workspaceId));
          assert.deepStrictEqual(accountsLeft, []);
        }),
      ),
    timeout,
  );
});

describe("disconnecting and Slack's revocations", () => {
  it.live(
    "a disconnect is an owner's or admin's, answers the tokens and deletes them",
    () =>
      atLocalDatabase(
        Effect.gen(function* () {
          const team = yield* makeTeam;
          const member = yield* team.add("Member", "member");
          const teamId = newTeamId();
          const held = yield* holdResult(team.memberOf, team.owner, {
            teamId,
            slackUserId: "U0000ADA01",
          });
          yield* finishSlackConnect(yield* team.memberOf(team.owner), held.finishCodeHash);

          const refused = yield* disconnectSlackWorkspace(yield* team.memberOf(member)).pipe(
            Effect.flip,
          );
          assert.instanceOf(refused, WorkspaceRoleNotAllowed);

          const removed = yield* disconnectSlackWorkspace(yield* team.memberOf(team.owner));
          assert.deepStrictEqual(
            removed.map((entry) => [entry.userId, [...entry.token.ciphertext]]),
            [[team.owner, [7, 7, 7]]],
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
    "tokens_revoked marks only that team's accounts, and app_uninstalled disconnects",
    () =>
      atLocalDatabase(
        Effect.gen(function* () {
          const team = yield* makeTeam;
          const teamId = newTeamId();
          const held = yield* holdResult(team.memberOf, team.owner, {
            teamId,
            slackUserId: "U0000ADA01",
          });
          yield* finishSlackConnect(yield* team.memberOf(team.owner), held.finishCodeHash);

          assert.deepStrictEqual(
            yield* markSlackTokensRevoked({ teamId: newTeamId(), slackUserIds: ["U0000ADA01"] }),
            [],
          );
          assert.deepStrictEqual(
            yield* markSlackTokensRevoked({ teamId, slackUserIds: ["U0000ADA01", "U0000NOBODY"] }),
            [team.workspaceId],
          );
          const revoked = yield* findSlackConnection(yield* team.memberOf(team.owner));
          assert.strictEqual(revoked.account?.status, "revoked");
          assert.strictEqual(revoked.workspace?.status, "connected");
          const [row] = yield* drizzleOf(yield* Database)
            .select({ token: slackAccounts.tokenCiphertext })
            .from(slackAccounts)
            .where(eq(slackAccounts.workspaceId, team.workspaceId));
          assert.isNull(row?.token);

          assert.isUndefined(yield* markSlackAppUninstalled({ teamId: newTeamId() }));
          assert.strictEqual(yield* markSlackAppUninstalled({ teamId }), team.workspaceId);
          const uninstalled = yield* findSlackConnection(yield* team.memberOf(team.owner));
          assert.strictEqual(uninstalled.workspace?.status, "disconnected");
          assert.strictEqual(uninstalled.workspace?.disconnectedBy, "slack");
        }),
      ),
    timeout,
  );

  it.live(
    "leaving or being removed answers the person's tokens; the sweep answers expired attempts' tokens",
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
          const swept = yield* sweepSlackConnectAttempts();
          assert.isAtLeast(swept.deleted, 1);
          const pendingToken = swept.tokens.find(
            (entry) => entry.workspaceId === team.workspaceId && entry.userId === team.owner,
          );
          assert.deepStrictEqual([...(pendingToken?.token.ciphertext ?? [])], [6, 6, 6]);
          const left = yield* drizzleOf(yield* Database)
            .select({ id: slackOAuthAttempts.id })
            .from(slackOAuthAttempts)
            .where(eq(slackOAuthAttempts.id, pending.attemptId));
          assert.deepStrictEqual(left, []);

          // Someone with no Slack account leaves with nothing to revoke.
          assert.deepStrictEqual(yield* leaveWorkspace(yield* team.memberOf(member)), []);

          const removed = yield* removeWorkspaceMember(yield* team.memberOf(team.owner), admin);
          assert.deepStrictEqual(
            removed.map((entry) => [entry.userId, [...entry.token.ciphertext]]),
            [[admin, [3, 3, 3]]],
          );
          const leaving = yield* leaveWorkspace(yield* team.memberOf(otherAdmin));
          assert.deepStrictEqual(
            leaving.map((entry) => [entry.userId, [...entry.token.ciphertext]]),
            [[otherAdmin, [4, 4, 4]]],
          );
          const accounts = yield* drizzleOf(yield* Database)
            .select({ userId: slackAccounts.userId })
            .from(slackAccounts)
            .where(eq(slackAccounts.workspaceId, team.workspaceId));
          assert.deepStrictEqual(accounts, []);
        }),
      ),
    timeout,
  );
});
