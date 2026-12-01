import { assert, describe, it } from "@effect/vitest";
import { eq, sql } from "drizzle-orm";
import { Effect } from "effect";
import { Database, drizzleOf } from "../src/Database.ts";
import {
  createWorkspace,
  disconnectSlackWorkspace,
  findSlackConnectFinish,
  findSlackConnection,
  findWorkspaceMember,
  finishSlackConnect,
  holdSlackConnectResult,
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
    "leaving the workspace takes the person's account and attempts; the sweep takes expired attempts",
    () =>
      atLocalDatabase(
        Effect.gen(function* () {
          const team = yield* makeTeam;
          const admin = yield* team.add("Admin", "admin");
          const held = yield* holdResult(team.memberOf, admin, {
            teamId: newTeamId(),
            slackUserId: "U0000ADA01",
          });
          yield* finishSlackConnect(yield* team.memberOf(admin), held.finishCodeHash);
          const pending = yield* holdResult(team.memberOf, team.owner, {
            teamId: newTeamId(),
            slackUserId: "U0000LIN01",
          });
          yield* ageAttempt(pending.attemptId);
          assert.isAtLeast(yield* sweepSlackConnectAttempts(), 1);
          const left = yield* drizzleOf(yield* Database)
            .select({ id: slackOAuthAttempts.id })
            .from(slackOAuthAttempts)
            .where(eq(slackOAuthAttempts.id, pending.attemptId));
          assert.deepStrictEqual(left, []);

          yield* removeWorkspaceMember(yield* team.memberOf(team.owner), admin);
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
