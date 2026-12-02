import { assert, describe, it } from "@effect/vitest";
import { eq, sql } from "drizzle-orm";
import { Deferred, Effect, Fiber } from "effect";
import { Database, drizzleOf, inTransaction } from "../src/Database.ts";
import { endSlackMatchesOf, matchedUserIdsQuery } from "../src/slackPeople.ts";
import { slackPictureStatement } from "../src/slackMessages.ts";
import { lockSlackOf } from "../src/slackLock.ts";
import {
  acceptInvite,
  changeMemberRole,
  claimSlackPeopleRead,
  createWorkspace,
  createWorkspaceInvite,
  disconnectOwnSlackAccount,
  disconnectSlackWorkspace,
  findSlackConnection,
  findSlackPeopleSummary,
  findWorkspaceMember,
  finishSlackConnect,
  holdSlackConnectResult,
  listDueSlackPeopleReads,
  listSlackPeople,
  listSlackReadTokens,
  matchSlackPerson,
  pauseSlackPeopleRead,
  releaseSlackPeopleRead,
  removeWorkspaceMember,
  requestSlackPeopleRefresh,
  saveSlackPeoplePage,
  saveSlackPersonFromEvent,
  setGuestAccessEnd,
  SlackAccountInUse,
  SlackAccountOnOtherTeam,
  SlackMatchMemberMissing,
  SlackMemberMatched,
  SlackNotConnectedHere,
  SlackPeopleNotConnected,
  type SlackPersonInput,
  SlackPersonMissing,
  spendSlackConnectState,
  startSlackConnectAttempt,
  WorkspaceRoleNotAllowed,
} from "../src/index.ts";
import {
  slackPeopleReads,
  slackTokensToRevoke,
  users,
  workspaceMembers,
  type WorkspaceRole,
} from "../src/schema.ts";
import { addWorkspaceMemberForTests, allowSlackRematchForTests } from "../src/testing.ts";
import {
  atLocalDatabase,
  analyzePlanDatabase,
  atPlanDatabase,
  insertUser,
  planTestTimeout,
  timeout,
} from "./testDatabase.ts";

/**
 * Members' own Slack accounts and the people read from Slack, against the
 * real local Postgres: connecting one's own account (who may, the team
 * rule, one account per member), disconnecting it, the read's lease, pages
 * and pause, email matching and an admin's hand, the People tab's pages
 * and search, and Slack's people events. Slack ids and emails are
 * invented, and each test makes its own Slack team.
 */

const fakeToken = (byte: number) => ({
  ciphertext: new Uint8Array([byte, byte, byte]),
  iv: new Uint8Array(12).fill(byte),
  keyVersion: 1,
});

const newTeamId = () => `T0TEST${crypto.randomUUID().slice(0, 8).toUpperCase()}`;

const emailOf = (userId: string) =>
  Effect.gen(function* () {
    const [row] = yield* drizzleOf(yield* Database)
      .select({ email: users.email })
      .from(users)
      .where(eq(users.id, userId));
    return row?.email ?? "";
  });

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

type Team = Effect.Success<typeof makeTeam>;

/** Runs a connection's steps for `userId` up to the finish, and finishes it. */
const connect = (
  team: Team,
  userId: string,
  input: {
    readonly purpose: "workspace" | "own";
    readonly teamId: string;
    readonly slackUserId: string;
    readonly tokenByte?: number;
  },
) =>
  Effect.gen(function* () {
    const stateHash = `state-${crypto.randomUUID()}`;
    yield* startSlackConnectAttempt(yield* team.memberOf(userId), {
      purpose: input.purpose,
      desktopBuild: "development",
      stateHash,
    });
    const spent = yield* spendSlackConnectState(stateHash);
    const finishCodeHash = `finish-${crypto.randomUUID()}`;
    yield* holdSlackConnectResult(spent?.attemptId ?? "", {
      slackTeamId: input.teamId,
      slackTeamName: "Example Team",
      slackUserId: input.slackUserId,
      scopes: "users:read,users:read.email",
      token: fakeToken(input.tokenByte ?? 7),
      finishCodeHash,
    });
    return yield* finishSlackConnect(yield* team.memberOf(userId), finishCodeHash);
  });

const person = (
  slackUserId: string,
  fields: Partial<SlackPersonInput> & { readonly name: string },
): SlackPersonInput => ({
  slackUserId,
  slackTeamId: null,
  displayName: null,
  imageUrl: null,
  email: null,
  kind: "person",
  botId: null,
  appId: null,
  isExternal: false,
  companyName: null,
  deleted: false,
  emailTold: true,
  ...fields,
});

/** Takes the read's lease and saves `pages`, the last one ending the read. */
const readPages = (workspaceId: string, pages: ReadonlyArray<ReadonlyArray<SlackPersonInput>>) =>
  Effect.gen(function* () {
    const lease = yield* claimSlackPeopleRead({ workspaceId, seconds: 60 });
    assert.isDefined(lease);
    if (lease === undefined) return;
    for (const [index, page] of pages.entries()) {
      const last = index === pages.length - 1;
      const saved = yield* saveSlackPeoplePage({
        lease,
        people: page,
        nextCursor: last ? null : `cursor-${index + 1}`,
      });
      assert.deepStrictEqual(saved, { saved: true, ended: last });
    }
  });

/** The tab's first page as `userId` sees it, with the matches worked out again first. */
const listAll = (team: Team, userId: string, query = "") =>
  Effect.gen(function* () {
    yield* allowSlackRematchForTests(team.workspaceId);
    const page = yield* listSlackPeople(yield* team.memberOf(userId), {
      query,
      after: null,
      limit: 100,
    });
    return page.people;
  });

describe("connecting one's own Slack account", () => {
  it.live(
    "needs the workspace connected, takes any member and guest, and only the same Slack team",
    () =>
      atLocalDatabase(
        Effect.gen(function* () {
          const team = yield* makeTeam;
          const member = yield* team.add("Member", "member");
          const guest = yield* team.add("Guest", "guest");
          const teamId = newTeamId();

          const early = yield* startSlackConnectAttempt(yield* team.memberOf(member), {
            purpose: "own",
            desktopBuild: "installed",
            stateHash: `state-${crypto.randomUUID()}`,
          }).pipe(Effect.flip);
          assert.instanceOf(early, SlackNotConnectedHere);

          const done = yield* connect(team, team.owner, {
            purpose: "workspace",
            teamId,
            slackUserId: "U0000OWN01",
          });
          assert.deepStrictEqual(done, { purpose: "workspace", revokeIds: [], botApproved: false });

          const started = yield* startSlackConnectAttempt(yield* team.memberOf(member), {
            purpose: "own",
            desktopBuild: "installed",
            stateHash: `state-${crypto.randomUUID()}`,
          });
          assert.strictEqual(started.connectedTeamId, teamId);

          const otherTeam = yield* connect(team, member, {
            purpose: "own",
            teamId: newTeamId(),
            slackUserId: "U0000MEM01",
          }).pipe(Effect.flip);
          assert.instanceOf(otherTeam, SlackAccountOnOtherTeam);

          const owners = yield* connect(team, member, {
            purpose: "own",
            teamId,
            slackUserId: "U0000OWN01",
          }).pipe(Effect.flip);
          assert.instanceOf(owners, SlackAccountInUse);

          assert.deepStrictEqual(
            yield* connect(team, guest, { purpose: "own", teamId, slackUserId: "U0000GST01" }),
            { purpose: "own", revokeIds: [], botApproved: false },
          );
          const seen = yield* findSlackConnection(yield* team.memberOf(guest));
          assert.strictEqual(seen.account?.status, "connected");
          // An own connection never touches the workspace's row.
          assert.strictEqual(seen.workspace?.connectedByName, "Owner");
        }),
      ),
    timeout,
  );

  it.live("disconnects one's own account and queues its token, once", () =>
    atLocalDatabase(
      Effect.gen(function* () {
        const team = yield* makeTeam;
        const member = yield* team.add("Member", "member");
        const teamId = newTeamId();
        yield* connect(team, team.owner, {
          purpose: "workspace",
          teamId,
          slackUserId: "U0000OWN01",
        });
        yield* connect(team, member, {
          purpose: "own",
          teamId,
          slackUserId: "U0000MEM01",
          tokenByte: 9,
        });
        const [queuedId] = yield* disconnectOwnSlackAccount(yield* team.memberOf(member));
        const queued = yield* drizzleOf(yield* Database)
          .select({
            id: slackTokensToRevoke.id,
            userId: slackTokensToRevoke.userId,
            keyVersion: slackTokensToRevoke.tokenKeyVersion,
            iv: slackTokensToRevoke.tokenIv,
          })
          .from(slackTokensToRevoke)
          .where(eq(slackTokensToRevoke.workspaceId, team.workspaceId));
        assert.deepStrictEqual(
          queued.map((row) => [row.id, row.userId, row.keyVersion, [...row.iv]]),
          [[queuedId, member, 1, Array(12).fill(9)]],
        );
        assert.deepStrictEqual(yield* disconnectOwnSlackAccount(yield* team.memberOf(member)), []);
        assert.isNull((yield* findSlackConnection(yield* team.memberOf(member))).account);
        // The owner's account and the workspace stay.
        const owners = yield* findSlackConnection(yield* team.memberOf(team.owner));
        assert.strictEqual(owners.account?.status, "connected");
        assert.strictEqual(owners.workspace?.status, "connected");
      }),
    ),
  );
});

describe("reading the people from Slack", () => {
  it.live(
    "is due once connected, held by one run at a time, resumed after a cut, and paused by Slack",
    () =>
      atLocalDatabase(
        Effect.gen(function* () {
          const team = yield* makeTeam;
          const admin = yield* team.add("Admin", "admin");
          const teamId = newTeamId();
          assert.isUndefined(
            yield* claimSlackPeopleRead({ workspaceId: team.workspaceId, seconds: 60 }),
          );
          yield* connect(team, team.owner, {
            purpose: "workspace",
            teamId,
            slackUserId: "U0000OWN01",
          });
          yield* connect(team, admin, { purpose: "own", teamId, slackUserId: "U0000ADM01" });
          const tokens = yield* listSlackReadTokens(team.workspaceId);
          // Whoever connected the workspace first.
          assert.deepStrictEqual(
            tokens.map((token) => token.userId),
            [team.owner, admin],
          );

          const lease = yield* claimSlackPeopleRead({ workspaceId: team.workspaceId, seconds: 60 });
          assert.strictEqual(lease?.teamId, teamId);
          assert.isNull(lease?.cursor);
          assert.isUndefined(
            yield* claimSlackPeopleRead({ workspaceId: team.workspaceId, seconds: 60 }),
          );
          if (lease === undefined) return;
          const first = yield* saveSlackPeoplePage({
            lease,
            people: [person("U0000ONE01", { name: "One Example" })],
            nextCursor: "cursor-1",
          });
          assert.deepStrictEqual(first, { saved: true, ended: false });
          // The run stops (its budget); another takes the read where it was.
          yield* releaseSlackPeopleRead({ lease, stillDue: true });
          const resumed = yield* claimSlackPeopleRead({
            workspaceId: team.workspaceId,
            seconds: 60,
          });
          assert.strictEqual(resumed?.cursor, "cursor-1");
          // The old lease saves nothing any more.
          const stale = yield* saveSlackPeoplePage({ lease, people: [], nextCursor: null });
          assert.deepStrictEqual(stale, { saved: false, ended: false });
          if (resumed === undefined) return;

          yield* pauseSlackPeopleRead({ lease: resumed, seconds: 30 });
          assert.isUndefined(
            yield* claimSlackPeopleRead({ workspaceId: team.workspaceId, seconds: 60 }),
          );
          assert.notInclude(yield* listDueSlackPeopleReads({ limit: 1000 }), team.workspaceId);
          yield* drizzleOf(yield* Database)
            .update(slackPeopleReads)
            .set({ pausedUntil: sql`now() - interval '1 second'` })
            .where(eq(slackPeopleReads.workspaceId, team.workspaceId));
          assert.include(yield* listDueSlackPeopleReads({ limit: 1000 }), team.workspaceId);
          // A sweep kept to other workspaces leaves this one alone.
          assert.deepStrictEqual(
            yield* listDueSlackPeopleReads({
              limit: 1000,
              onlyWorkspaceIds: [crypto.randomUUID()],
            }),
            [],
          );
          assert.deepStrictEqual(
            yield* listDueSlackPeopleReads({ limit: 1000, onlyWorkspaceIds: [team.workspaceId] }),
            [team.workspaceId],
          );
          const again = yield* claimSlackPeopleRead({ workspaceId: team.workspaceId, seconds: 60 });
          assert.strictEqual(again?.cursor, "cursor-1");
          if (again === undefined) return;
          assert.deepStrictEqual(
            yield* saveSlackPeoplePage({
              lease: again,
              people: [person("U0000TWO01", { name: "Two Example" })],
              nextCursor: null,
            }),
            { saved: true, ended: true },
          );
          assert.isUndefined(
            yield* claimSlackPeopleRead({ workspaceId: team.workspaceId, seconds: 60 }),
          );
          const names = (yield* listAll(team, team.owner)).map((row) => row.name);
          assert.deepStrictEqual(names, ["One Example", "Two Example"]);
          const summary = yield* findSlackPeopleSummary(yield* team.memberOf(team.owner));
          assert.strictEqual(summary.count, 2);
          assert.isNotNull(summary.readAt);

          // Refresh: owners and admins only, while connected.
          const refused = yield* requestSlackPeopleRefresh(
            yield* team.memberOf(yield* team.add("Member", "member")),
          ).pipe(Effect.flip);
          assert.instanceOf(refused, WorkspaceRoleNotAllowed);
          yield* requestSlackPeopleRefresh(yield* team.memberOf(admin));
          const fresh = yield* claimSlackPeopleRead({ workspaceId: team.workspaceId, seconds: 60 });
          assert.isNull(fresh?.cursor);
        }),
      ),
    timeout,
  );

  it.live("refuses a refresh and saves nothing once the workspace is disconnected", () =>
    atLocalDatabase(
      Effect.gen(function* () {
        const team = yield* makeTeam;
        const refused = yield* requestSlackPeopleRefresh(yield* team.memberOf(team.owner)).pipe(
          Effect.flip,
        );
        assert.instanceOf(refused, SlackPeopleNotConnected);
      }),
    ),
  );
});

describe("matching Slack people to members", () => {
  it.live(
    "matches by email in any case, only active members and only people of the workspace",
    () =>
      atLocalDatabase(
        Effect.gen(function* () {
          const team = yield* makeTeam;
          const member = yield* team.add("Member", "member");
          const guest = yield* team.add("Guest", "guest");
          const leaver = yield* team.add("Leaver", "member");
          const teamId = newTeamId();
          yield* connect(team, team.owner, {
            purpose: "workspace",
            teamId,
            slackUserId: "U0000OWN01",
          });
          // The guest's access ended.
          yield* drizzleOf(yield* Database)
            .update(workspaceMembers)
            .set({ accessEndsAt: sql`now() - interval '1 day'` })
            .where(eq(workspaceMembers.userId, guest));
          yield* readPages(team.workspaceId, [
            [
              person("U0000MEM01", {
                name: "Member Example",
                email: (yield* emailOf(member)).toUpperCase(),
              }),
              person("U0000GST01", { name: "Guest Example", email: yield* emailOf(guest) }),
              person("U0000EXT01", {
                name: "Outside Example",
                email: yield* emailOf(team.owner),
                isExternal: true,
                slackTeamId: "T0000OUT01",
                companyName: "Example Partner",
              }),
            ],
            [
              person("U0000APP01", {
                name: "Alerts Example",
                kind: "app",
                botId: "B0000APP01",
                email: yield* emailOf(leaver),
              }),
              person("U0000LEV01", { name: "Leaver Example", email: yield* emailOf(leaver) }),
            ],
          ]);
          const rows = yield* listAll(team, team.owner);
          const byName = new Map(rows.map((row) => [row.name, row]));
          assert.deepStrictEqual(byName.get("Member Example")?.match, {
            userId: member,
            name: "Member",
            how: "email",
          });
          assert.isNull(byName.get("Guest Example")?.match);
          assert.isNull(byName.get("Outside Example")?.match);
          assert.strictEqual(byName.get("Outside Example")?.company, "Example Partner");
          assert.isTrue(byName.get("Outside Example")?.external);
          assert.isNull(byName.get("Alerts Example")?.match);
          assert.strictEqual(byName.get("Alerts Example")?.kind, "app");
          assert.strictEqual(byName.get("Leaver Example")?.match?.userId, leaver);

          // Leaving ends the match at once.
          yield* removeWorkspaceMember(yield* team.memberOf(team.owner), leaver);
          const after = new Map((yield* listAll(team, team.owner)).map((row) => [row.name, row]));
          assert.isNull(after.get("Leaver Example")?.match);

          const summary = yield* findSlackPeopleSummary(yield* team.memberOf(member));
          assert.isTrue(summary.ownPersonFound);
          const ownersSummary = yield* findSlackPeopleSummary(yield* team.memberOf(team.owner));
          assert.isFalse(ownersSummary.ownPersonFound);
        }),
      ),
    timeout,
  );

  it.live(
    "lets an admin match and unmatch by hand, over email and across a read, one person per member",
    () =>
      atLocalDatabase(
        Effect.gen(function* () {
          const team = yield* makeTeam;
          const admin = yield* team.add("Admin", "admin");
          const member = yield* team.add("Member", "member");
          const other = yield* team.add("Other", "member");
          const teamId = newTeamId();
          yield* connect(team, team.owner, {
            purpose: "workspace",
            teamId,
            slackUserId: "U0000OWN01",
          });
          const people = [
            person("U0000MEM01", { name: "Member Example", email: yield* emailOf(member) }),
            person("U0000NEW01", { name: "Nobody Example", email: "nobody@test.invalid" }),
            person("U0000APP01", { name: "Alerts Example", kind: "app" }),
          ];
          yield* readPages(team.workspaceId, [people]);
          const ids = new Map((yield* listAll(team, admin)).map((row) => [row.name, row.id]));
          const memberRow = ids.get("Member Example") ?? "";
          const nobodyRow = ids.get("Nobody Example") ?? "";

          const notAdmin = yield* matchSlackPerson(yield* team.memberOf(member), {
            personId: nobodyRow,
            choice: { kind: "member", userId: other },
          }).pipe(Effect.flip);
          assert.instanceOf(notAdmin, WorkspaceRoleNotAllowed);

          // "Not in Zeke" beats the email match, also after a read.
          const unmatched = yield* matchSlackPerson(yield* team.memberOf(admin), {
            personId: memberRow,
            choice: { kind: "notInZeke" },
          });
          assert.isNull(unmatched.person.match);
          assert.isTrue(unmatched.person.pinned);
          yield* requestSlackPeopleRefresh(yield* team.memberOf(admin));
          yield* readPages(team.workspaceId, [people]);
          const kept = new Map((yield* listAll(team, admin)).map((row) => [row.name, row]));
          assert.isNull(kept.get("Member Example")?.match);

          const matched = yield* matchSlackPerson(yield* team.memberOf(admin), {
            personId: nobodyRow,
            choice: { kind: "member", userId: member },
          });
          assert.deepStrictEqual(matched.person.match, {
            userId: member,
            name: "Member",
            how: "admin",
          });
          const taken = yield* matchSlackPerson(yield* team.memberOf(admin), {
            personId: memberRow,
            choice: { kind: "member", userId: member },
          }).pipe(Effect.flip);
          assert.instanceOf(taken, SlackMemberMatched);

          const app = yield* matchSlackPerson(yield* team.memberOf(admin), {
            personId: ids.get("Alerts Example") ?? "",
            choice: { kind: "member", userId: other },
          }).pipe(Effect.flip);
          assert.instanceOf(app, SlackPersonMissing);
          const unknown = yield* matchSlackPerson(yield* team.memberOf(admin), {
            personId: "not-a-uuid",
            choice: { kind: "member", userId: other },
          }).pipe(Effect.flip);
          assert.instanceOf(unknown, SlackPersonMissing);
          const stranger = yield* insertUser("Stranger");
          const notMember = yield* matchSlackPerson(yield* team.memberOf(admin), {
            personId: memberRow,
            choice: { kind: "member", userId: stranger },
          }).pipe(Effect.flip);
          assert.instanceOf(notMember, SlackMatchMemberMissing);

          // The admin's match survives a read and a refresh.
          yield* requestSlackPeopleRefresh(yield* team.memberOf(admin));
          yield* readPages(team.workspaceId, [people]);
          const after = new Map((yield* listAll(team, admin)).map((row) => [row.name, row]));
          assert.strictEqual(after.get("Nobody Example")?.match?.how, "admin");
          assert.isNull(after.get("Member Example")?.match);
        }),
      ),
    timeout,
  );
});

describe("matching people to the members who connected their Slack", () => {
  it.live(
    "matches on the finish or the next read, over email, and keeps the match after a disconnect",
    () =>
      atLocalDatabase(
        Effect.gen(function* () {
          const team = yield* makeTeam;
          const member = yield* team.add("Member", "member");
          const other = yield* team.add("Other", "member");
          const teamId = newTeamId();
          // The owner connects before Zeke read anyone: the read matches them.
          yield* connect(team, team.owner, {
            purpose: "workspace",
            teamId,
            slackUserId: "U0000OWN01",
          });
          const people = [
            person("U0000OWN01", { name: "Owner Slack", email: "owner-slack@test.invalid" }),
            // Other's email, but Member's Slack account.
            person("U0000MEM01", { name: "Member Slack", email: yield* emailOf(other) }),
            person("U0000MEM02", { name: "Member Email", email: yield* emailOf(member) }),
          ];
          yield* readPages(team.workspaceId, [people]);
          const before = new Map((yield* listAll(team, team.owner)).map((row) => [row.name, row]));
          assert.deepStrictEqual(before.get("Owner Slack")?.match, {
            userId: team.owner,
            name: "Owner",
            how: "account",
          });
          assert.strictEqual(before.get("Member Slack")?.match?.userId, other);
          assert.strictEqual(before.get("Member Email")?.match?.userId, member);

          // The finish matches Member to their account's person: over Other's
          // email match, and away from Member's own email match.
          yield* connect(team, member, { purpose: "own", teamId, slackUserId: "U0000MEM01" });
          const after = new Map((yield* listAll(team, team.owner)).map((row) => [row.name, row]));
          assert.deepStrictEqual(after.get("Member Slack")?.match, {
            userId: member,
            name: "Member",
            how: "account",
          });
          assert.isNull(after.get("Member Email")?.match);

          // A read and a disconnect keep it.
          yield* requestSlackPeopleRefresh(yield* team.memberOf(team.owner));
          yield* readPages(team.workspaceId, [people]);
          yield* disconnectOwnSlackAccount(yield* team.memberOf(member));
          const kept = new Map((yield* listAll(team, team.owner)).map((row) => [row.name, row]));
          assert.strictEqual(kept.get("Member Slack")?.match?.how, "account");
          assert.strictEqual(kept.get("Member Slack")?.match?.userId, member);
          assert.isNull(kept.get("Member Email")?.match);
          assert.isTrue(
            (yield* findSlackPeopleSummary(yield* team.memberOf(member))).ownPersonFound,
          );

          // Leaving ends it, as it ends an email match: Other's email
          // matches the person again.
          yield* removeWorkspaceMember(yield* team.memberOf(team.owner), member);
          const gone = new Map((yield* listAll(team, team.owner)).map((row) => [row.name, row]));
          assert.deepStrictEqual(gone.get("Member Slack")?.match, {
            userId: other,
            name: "Other",
            how: "email",
          });
        }),
      ),
    timeout,
  );

  it.live("leaves an admin's unmatch and an admin's match to someone else in place", () =>
    atLocalDatabase(
      Effect.gen(function* () {
        const team = yield* makeTeam;
        const admin = yield* team.add("Admin", "admin");
        const member = yield* team.add("Member", "member");
        const other = yield* team.add("Other", "member");
        const handMatched = yield* team.add("Hand", "member");
        const teamId = newTeamId();
        yield* connect(team, team.owner, {
          purpose: "workspace",
          teamId,
          slackUserId: "U0000OWN01",
        });
        yield* readPages(team.workspaceId, [
          [
            person("U0000MEM01", { name: "Member Slack" }),
            person("U0000OTH01", { name: "Other Slack" }),
            person("U0000HND01", { name: "Hand Slack" }),
            person("U0000HND02", { name: "Hand Account" }),
          ],
        ]);
        const ids = new Map((yield* listAll(team, admin)).map((row) => [row.name, row.id]));
        const adminOf = yield* team.memberOf(admin);
        // "Not in Zeke" for Member's person, Other's person matched to Member,
        // and Hand matched by hand to one person.
        yield* matchSlackPerson(adminOf, {
          personId: ids.get("Member Slack") ?? "",
          choice: { kind: "notInZeke" },
        });
        yield* matchSlackPerson(adminOf, {
          personId: ids.get("Other Slack") ?? "",
          choice: { kind: "member", userId: member },
        });
        yield* matchSlackPerson(adminOf, {
          personId: ids.get("Hand Slack") ?? "",
          choice: { kind: "member", userId: handMatched },
        });

        yield* connect(team, member, { purpose: "own", teamId, slackUserId: "U0000MEM01" });
        yield* connect(team, other, { purpose: "own", teamId, slackUserId: "U0000OTH01" });
        yield* connect(team, handMatched, { purpose: "own", teamId, slackUserId: "U0000HND02" });
        const rows = new Map((yield* listAll(team, admin)).map((row) => [row.name, row]));
        assert.isNull(rows.get("Member Slack")?.match);
        assert.deepStrictEqual(rows.get("Other Slack")?.match, {
          userId: member,
          name: "Member",
          how: "admin",
        });
        assert.strictEqual(rows.get("Hand Slack")?.match?.how, "admin");
        assert.isNull(rows.get("Hand Account")?.match);

        // The admin can still correct it: undoing the hand match lets the
        // account match in at the next first page.
        yield* matchSlackPerson(adminOf, {
          personId: ids.get("Hand Slack") ?? "",
          choice: { kind: "notInZeke" },
        });
        const corrected = new Map((yield* listAll(team, admin)).map((row) => [row.name, row]));
        assert.deepStrictEqual(corrected.get("Hand Account")?.match, {
          userId: handMatched,
          name: "Hand",
          how: "account",
        });
      }),
    ),
  );
});

describe("the People tab's pages", () => {
  it.live("pages by name, searches names, and refuses guests", () =>
    atLocalDatabase(
      Effect.gen(function* () {
        const team = yield* makeTeam;
        const guest = yield* team.add("Guest", "guest");
        const member = yield* team.add("Member", "member");
        const teamId = newTeamId();
        yield* connect(team, team.owner, {
          purpose: "workspace",
          teamId,
          slackUserId: "U0000OWN01",
        });
        const names = ["delta", "Alpha", "charlie", "Bravo", "echo_x", "Echo 100%"];
        yield* readPages(team.workspaceId, [
          names.map((name, index) =>
            person(`U0000P${index}0001`, {
              name: `${name} Full`,
              displayName: name,
            }),
          ),
          [person("U0000GON01", { name: "Gone Example", deleted: true })],
        ]);
        const viewer = yield* team.memberOf(member);
        const first = yield* listSlackPeople(viewer, { query: "", after: null, limit: 4 });
        assert.deepStrictEqual(
          first.people.map((row) => row.name),
          ["Alpha", "Bravo", "charlie", "delta"],
        );
        assert.isNotNull(first.next);
        const second = yield* listSlackPeople(viewer, { query: "", after: first.next, limit: 4 });
        assert.deepStrictEqual(
          second.people.map((row) => row.name),
          ["Echo 100%", "echo_x"],
        );
        assert.isNull(second.next);

        const search = yield* listSlackPeople(viewer, { query: "ECHO", after: null, limit: 10 });
        assert.deepStrictEqual(
          search.people.map((row) => row.name),
          ["Echo 100%", "echo_x"],
        );
        // The pattern's own characters are searched as text.
        const percent = yield* listSlackPeople(viewer, { query: "0%", after: null, limit: 10 });
        assert.deepStrictEqual(
          percent.people.map((row) => row.name),
          ["Echo 100%"],
        );
        const underscore = yield* listSlackPeople(viewer, { query: "o_", after: null, limit: 10 });
        assert.deepStrictEqual(
          underscore.people.map((row) => row.name),
          ["echo_x"],
        );
        const byFullName = yield* listSlackPeople(viewer, {
          query: "alpha full",
          after: null,
          limit: 10,
        });
        assert.deepStrictEqual(
          byFullName.people.map((row) => row.name),
          ["Alpha"],
        );

        const refused = yield* listSlackPeople(yield* team.memberOf(guest), {
          query: "",
          after: null,
          limit: 10,
        }).pipe(Effect.flip);
        assert.instanceOf(refused, WorkspaceRoleNotAllowed);
        const guestSummary = yield* findSlackPeopleSummary(yield* team.memberOf(guest));
        assert.isNull(guestSummary.count);
        assert.strictEqual(
          (yield* findSlackPeopleSummary(viewer)).count,
          names.length,
          "a deleted person is not counted",
        );
      }),
    ),
  );
});

describe("Slack's people events", () => {
  it.live("saves a person for the connected team only, and says when the tab changes", () =>
    atLocalDatabase(
      Effect.gen(function* () {
        const team = yield* makeTeam;
        const member = yield* team.add("Member", "member");
        const teamId = newTeamId();
        const ada = person("U0000ADA01", { name: "Ada Example", email: yield* emailOf(member) });
        assert.isUndefined(yield* saveSlackPersonFromEvent({ teamId, person: ada }));
        yield* connect(team, team.owner, {
          purpose: "workspace",
          teamId,
          slackUserId: "U0000OWN01",
        });

        assert.deepStrictEqual(yield* saveSlackPersonFromEvent({ teamId, person: ada }), {
          workspaceId: team.workspaceId,
          shownChanged: true,
          authorsDue: true,
        });
        // The same person again writes nothing.
        assert.deepStrictEqual(yield* saveSlackPersonFromEvent({ teamId, person: ada }), {
          workspaceId: team.workspaceId,
          shownChanged: false,
          authorsDue: false,
        });
        // A new name changes the row but not what makes the apps reload; their
        // messages are stamped again by the authors' pass.
        assert.deepStrictEqual(
          yield* saveSlackPersonFromEvent({
            teamId,
            person: { ...ada, displayName: "Ada" },
          }),
          { workspaceId: team.workspaceId, shownChanged: false, authorsDue: true },
        );
        const rows = yield* listAll(team, team.owner);
        assert.deepStrictEqual(
          rows.map((row) => [row.name, row.match?.userId]),
          [["Ada", member]],
        );
        // A new email ends the email match.
        assert.deepStrictEqual(
          yield* saveSlackPersonFromEvent({
            teamId,
            person: { ...ada, displayName: "Ada", email: "elsewhere@test.invalid" },
          }),
          { workspaceId: team.workspaceId, shownChanged: true, authorsDue: true },
        );
        assert.isNull((yield* listAll(team, team.owner))[0]?.match);
      }),
    ),
  );
});

describe("a workspace connected to another Slack workspace", () => {
  it.live("deletes the old Slack workspace's people, matches and read state", () =>
    atLocalDatabase(
      Effect.gen(function* () {
        const team = yield* makeTeam;
        const member = yield* team.add("Member", "member");
        const firstTeam = newTeamId();
        yield* connect(team, team.owner, {
          purpose: "workspace",
          teamId: firstTeam,
          slackUserId: "U0000OWN01",
        });
        yield* readPages(team.workspaceId, [
          [person("U0000OLD01", { name: "Old Example", email: yield* emailOf(member) })],
        ]);
        assert.strictEqual((yield* listAll(team, team.owner))[0]?.match?.userId, member);

        yield* disconnectSlackWorkspace(yield* team.memberOf(team.owner));
        // The same Slack workspace again keeps its people.
        yield* connect(team, team.owner, {
          purpose: "workspace",
          teamId: firstTeam,
          slackUserId: "U0000OWN01",
        });
        assert.lengthOf(yield* listAll(team, team.owner), 1);

        yield* disconnectSlackWorkspace(yield* team.memberOf(team.owner));
        yield* connect(team, team.owner, {
          purpose: "workspace",
          teamId: newTeamId(),
          slackUserId: "U0000OWN02",
        });
        assert.deepStrictEqual(yield* listAll(team, team.owner), []);
        const summary = yield* findSlackPeopleSummary(yield* team.memberOf(member));
        assert.deepStrictEqual(summary, { readAt: null, count: 0, ownPersonFound: false });
        // The new one's read starts from its first page, and its person
        // with the member's email is matched to them.
        const lease = yield* claimSlackPeopleRead({ workspaceId: team.workspaceId, seconds: 60 });
        assert.isNull(lease?.cursor);
        if (lease === undefined) return;
        yield* saveSlackPeoplePage({
          lease,
          people: [person("U0000NEW01", { name: "New Example", email: yield* emailOf(member) })],
          nextCursor: null,
        });
        const rows = yield* listAll(team, team.owner);
        assert.deepStrictEqual(
          rows.map((row) => [row.name, row.match?.userId]),
          [["New Example", member]],
        );
      }),
    ),
  );
});

describe("the tokens a read calls Slack with", () => {
  it.live("leave out a guest whose access ended", () =>
    atLocalDatabase(
      Effect.gen(function* () {
        const team = yield* makeTeam;
        const guest = yield* team.add("Guest", "guest");
        const teamId = newTeamId();
        yield* connect(team, team.owner, {
          purpose: "workspace",
          teamId,
          slackUserId: "U0000OWN01",
        });
        yield* connect(team, guest, { purpose: "own", teamId, slackUserId: "U0000GST01" });
        const before = yield* listSlackReadTokens(team.workspaceId);
        assert.deepStrictEqual(
          before.map((token) => token.userId),
          [team.owner, guest],
        );
        yield* drizzleOf(yield* Database)
          .update(workspaceMembers)
          .set({ accessEndsAt: sql`now() - interval '1 day'` })
          .where(eq(workspaceMembers.userId, guest));
        const after = yield* listSlackReadTokens(team.workspaceId);
        assert.deepStrictEqual(
          after.map((token) => token.userId),
          [team.owner],
        );
      }),
    ),
  );
});

describe("a person Slack says is deleted", () => {
  it.live("is matched to nobody, by email, account or hand, and cannot be matched", () =>
    atLocalDatabase(
      Effect.gen(function* () {
        const team = yield* makeTeam;
        const byEmail = yield* team.add("Email Member", "member");
        const byHand = yield* team.add("Hand Member", "member");
        const teamId = newTeamId();
        yield* connect(team, team.owner, {
          purpose: "workspace",
          teamId,
          slackUserId: "U0000OWN01",
        });
        const emailPerson = person("U0000EML01", {
          name: "Email Example",
          email: yield* emailOf(byEmail),
        });
        const handPerson = person("U0000HND01", { name: "Hand Example" });
        const ownerPerson = person("U0000OWN01", { name: "Owner Example" });
        yield* readPages(team.workspaceId, [[emailPerson, handPerson, ownerPerson]]);
        const ids = new Map((yield* listAll(team, team.owner)).map((row) => [row.name, row]));
        assert.strictEqual(ids.get("Owner Example")?.match?.how, "account");
        assert.strictEqual(ids.get("Email Example")?.match?.how, "email");
        yield* matchSlackPerson(yield* team.memberOf(team.owner), {
          personId: ids.get("Hand Example")?.id ?? "",
          choice: { kind: "member", userId: byHand },
        });

        // A read says two of them are deleted: their matches end with the page.
        yield* requestSlackPeopleRefresh(yield* team.memberOf(team.owner));
        yield* readPages(team.workspaceId, [
          [{ ...emailPerson, deleted: true }, { ...handPerson, deleted: true }, ownerPerson],
        ]);
        assert.isFalse(
          (yield* findSlackPeopleSummary(yield* team.memberOf(byEmail))).ownPersonFound,
        );
        assert.isFalse(
          (yield* findSlackPeopleSummary(yield* team.memberOf(byHand))).ownPersonFound,
        );
        const refused = yield* matchSlackPerson(yield* team.memberOf(team.owner), {
          personId: ids.get("Hand Example")?.id ?? "",
          choice: { kind: "member", userId: byHand },
        }).pipe(Effect.flip);
        assert.instanceOf(refused, SlackPersonMissing);

        // A row already deleted with its match kept (saved before this rule)
        // loses it at the next rematch.
        yield* drizzleOf(yield* Database).execute(
          sql`update slack_people set deleted = true where workspace_id = ${team.workspaceId}::uuid and slack_user_id = 'U0000OWN01'`,
        );
        yield* listAll(team, team.owner);
        assert.isFalse(
          (yield* findSlackPeopleSummary(yield* team.memberOf(team.owner))).ownPersonFound,
        );
      }),
    ),
  );
});

describe("the People tab's rematch", () => {
  it.live("runs for a first page without a search, once a minute at most", () =>
    atLocalDatabase(
      Effect.gen(function* () {
        const team = yield* makeTeam;
        const joiner = yield* insertUser("Joiner");
        const teamId = newTeamId();
        yield* connect(team, team.owner, {
          purpose: "workspace",
          teamId,
          slackUserId: "U0000OWN01",
        });
        yield* readPages(team.workspaceId, [
          [person("U0000JNR01", { name: "Joiner Example", email: yield* emailOf(joiner) })],
        ]);
        const viewer = yield* team.memberOf(team.owner);
        const firstPage = (query: string) =>
          listSlackPeople(viewer, { query, after: null, limit: 10 }).pipe(
            Effect.map((page) => page.people[0]?.match?.userId ?? null),
          );
        assert.isNull(yield* firstPage(""));
        yield* addWorkspaceMemberForTests({
          workspaceId: team.workspaceId,
          userId: joiner,
          role: "member",
        });
        // Within the minute, and for a search, nothing is worked out again.
        assert.isNull(yield* firstPage(""));
        yield* allowSlackRematchForTests(team.workspaceId);
        assert.isNull(yield* firstPage("joiner"));
        // Once the minute is over, the first page matches them.
        assert.strictEqual(yield* firstPage(""), joiner);
      }),
    ),
  );
});

/** Who `slackUserId`'s person is matched to now, read straight from the row. */
const storedMatch = (workspaceId: string, slackUserId: string) =>
  Effect.gen(function* () {
    const result = yield* drizzleOf(yield* Database).execute<{
      readonly matched_user_id: string | null;
      readonly match: string;
      readonly email: string | null;
    }>(
      sql`select matched_user_id, match, email from slack_people
        where workspace_id = ${workspaceId}::uuid and slack_user_id = ${slackUserId}`,
    );
    const row = result.rows[0];
    return { userId: row?.matched_user_id ?? null, how: row?.match, email: row?.email ?? null };
  });

describe("what an email match needs", () => {
  it.live("matches only a member whose sign-in email is verified, and ends when it is not", () =>
    atLocalDatabase(
      Effect.gen(function* () {
        const team = yield* makeTeam;
        const unverified = yield* insertUser("Unverified", { emailVerified: false });
        yield* addWorkspaceMemberForTests({
          workspaceId: team.workspaceId,
          userId: unverified,
          role: "member",
        });
        const teamId = newTeamId();
        yield* connect(team, team.owner, {
          purpose: "workspace",
          teamId,
          slackUserId: "U0000OWN01",
        });
        yield* readPages(team.workspaceId, [
          [person("U0000UNV01", { name: "Unverified Example", email: yield* emailOf(unverified) })],
        ]);
        assert.isNull((yield* storedMatch(team.workspaceId, "U0000UNV01")).userId);

        const drizzle = drizzleOf(yield* Database);
        yield* drizzle.update(users).set({ emailVerified: true }).where(eq(users.id, unverified));
        yield* listAll(team, team.owner);
        assert.strictEqual((yield* storedMatch(team.workspaceId, "U0000UNV01")).userId, unverified);

        yield* drizzle.update(users).set({ emailVerified: false }).where(eq(users.id, unverified));
        yield* listAll(team, team.owner);
        assert.isNull((yield* storedMatch(team.workspaceId, "U0000UNV01")).userId);
      }),
    ),
  );

  it.live("keeps a stored email and its match through a read that does not say emails", () =>
    atLocalDatabase(
      Effect.gen(function* () {
        const team = yield* makeTeam;
        const member = yield* team.add("Member", "member");
        const teamId = newTeamId();
        yield* connect(team, team.owner, {
          purpose: "workspace",
          teamId,
          slackUserId: "U0000OWN01",
        });
        const email = yield* emailOf(member);
        yield* readPages(team.workspaceId, [
          [person("U0000MEM01", { name: "Member Example", email })],
        ]);
        assert.strictEqual((yield* storedMatch(team.workspaceId, "U0000MEM01")).userId, member);

        // A token without `users:read.email`: no email, not told. Nothing ends.
        yield* requestSlackPeopleRefresh(yield* team.memberOf(team.owner));
        yield* readPages(team.workspaceId, [
          [person("U0000MEM01", { name: "Member Renamed", email: null, emailTold: false })],
        ]);
        const kept = yield* storedMatch(team.workspaceId, "U0000MEM01");
        assert.strictEqual(kept.userId, member);
        assert.strictEqual(kept.email, email.toLowerCase());
        const rows = yield* listAll(team, team.owner);
        assert.strictEqual(rows.find((row) => row.name === "Member Renamed")?.match?.how, "email");

        // A read that says the person has no email (or an unconfirmed one) ends it.
        yield* requestSlackPeopleRefresh(yield* team.memberOf(team.owner));
        yield* readPages(team.workspaceId, [
          [person("U0000MEM01", { name: "Member Renamed", email: null, emailTold: true })],
        ]);
        const ended = yield* storedMatch(team.workspaceId, "U0000MEM01");
        assert.isNull(ended.userId);
        assert.isNull(ended.email);
      }),
    ),
  );
  it.live("ends an email match in the write that stores another email, before the read ends", () =>
    atLocalDatabase(
      Effect.gen(function* () {
        const team = yield* makeTeam;
        const member = yield* team.add("Member", "member");
        const teamId = newTeamId();
        yield* connect(team, team.owner, {
          purpose: "workspace",
          teamId,
          slackUserId: "U0000OWN01",
        });
        const email = yield* emailOf(member);
        yield* readPages(team.workspaceId, [
          [person("U0000MEM01", { name: "Member Example", email })],
        ]);
        assert.strictEqual((yield* storedMatch(team.workspaceId, "U0000MEM01")).how, "email");

        // The first of two pages tells another email: no rematch has run yet.
        yield* requestSlackPeopleRefresh(yield* team.memberOf(team.owner));
        const lease = yield* claimSlackPeopleRead({ workspaceId: team.workspaceId, seconds: 60 });
        if (lease === undefined) throw new Error("The read is due.");
        const saved = yield* saveSlackPeoplePage({
          lease,
          people: [person("U0000MEM01", { name: "Member Example", email: "else@example.invalid" })],
          nextCursor: "cursor-1",
        });
        assert.deepStrictEqual(saved, { saved: true, ended: false });
        const ended = yield* storedMatch(team.workspaceId, "U0000MEM01");
        assert.isNull(ended.userId);
        assert.strictEqual(ended.how, "none");
        assert.strictEqual(ended.email, "else@example.invalid");
      }),
    ),
  );
});

describe("how a match ends", () => {
  it.live("connecting another Slack user's account ends the account match, even unmatched", () =>
    atLocalDatabase(
      Effect.gen(function* () {
        const team = yield* makeTeam;
        const admin = yield* team.add("Admin", "admin");
        const member = yield* team.add("Member", "member");
        const teamId = newTeamId();
        yield* connect(team, team.owner, {
          purpose: "workspace",
          teamId,
          slackUserId: "U0000OWN01",
        });
        yield* readPages(team.workspaceId, [
          [
            person("U0000MEM01", { name: "First Account" }),
            person("U0000MEM02", { name: "Second Account" }),
          ],
        ]);
        yield* connect(team, member, { purpose: "own", teamId, slackUserId: "U0000MEM01" });
        assert.strictEqual((yield* storedMatch(team.workspaceId, "U0000MEM01")).how, "account");

        // The second person is "Not in Zeke" by an admin's hand: connecting
        // it matches nobody, and the first person's match still ends.
        const ids = new Map((yield* listAll(team, admin)).map((row) => [row.name, row.id]));
        yield* matchSlackPerson(yield* team.memberOf(admin), {
          personId: ids.get("Second Account") ?? "",
          choice: { kind: "notInZeke" },
        });
        yield* connect(team, member, { purpose: "own", teamId, slackUserId: "U0000MEM02" });
        assert.isNull((yield* storedMatch(team.workspaceId, "U0000MEM01")).userId);
        assert.isNull((yield* storedMatch(team.workspaceId, "U0000MEM02")).userId);
        assert.isFalse(
          (yield* findSlackPeopleSummary(yield* team.memberOf(member))).ownPersonFound,
        );
      }),
    ),
  );

  it.live("leaving ends every match at once, an admin's too, and an inactive member's", () =>
    atLocalDatabase(
      Effect.gen(function* () {
        const team = yield* makeTeam;
        const leaver = yield* team.add("Leaver", "member");
        const guest = yield* team.add("Guest", "guest");
        const teamId = newTeamId();
        yield* connect(team, team.owner, {
          purpose: "workspace",
          teamId,
          slackUserId: "U0000OWN01",
        });
        yield* readPages(team.workspaceId, [
          [
            person("U0000LEV01", { name: "Leaver Example" }),
            person("U0000GST01", { name: "Guest Example" }),
          ],
        ]);
        const ids = new Map((yield* listAll(team, team.owner)).map((row) => [row.name, row.id]));
        const ownerOf = yield* team.memberOf(team.owner);
        yield* matchSlackPerson(ownerOf, {
          personId: ids.get("Leaver Example") ?? "",
          choice: { kind: "member", userId: leaver },
        });
        yield* matchSlackPerson(ownerOf, {
          personId: ids.get("Guest Example") ?? "",
          choice: { kind: "member", userId: guest },
        });

        yield* removeWorkspaceMember(ownerOf, leaver);
        // No rematch ran: the removal itself ended it.
        assert.isNull((yield* storedMatch(team.workspaceId, "U0000LEV01")).userId);

        // A guest whose end date passed loses an admin's match at the next rematch.
        yield* drizzleOf(yield* Database)
          .update(workspaceMembers)
          .set({ accessEndsAt: sql`now() - interval '1 day'` })
          .where(eq(workspaceMembers.userId, guest));
        yield* listAll(team, team.owner);
        assert.isNull((yield* storedMatch(team.workspaceId, "U0000GST01")).userId);
      }),
    ),
  );
});

describe("an admin's choice", () => {
  it.live(
    "writes nothing for a choice that changes nothing, and Match automatically undoes one",
    () =>
      atLocalDatabase(
        Effect.gen(function* () {
          const team = yield* makeTeam;
          const member = yield* team.add("Member", "member");
          const teamId = newTeamId();
          yield* connect(team, team.owner, {
            purpose: "workspace",
            teamId,
            slackUserId: "U0000OWN01",
          });
          yield* readPages(team.workspaceId, [
            [person("U0000MEM01", { name: "Member Example", email: yield* emailOf(member) })],
          ]);
          const [row] = yield* listAll(team, team.owner);
          const personId = row?.id ?? "";
          const ownerOf = yield* team.memberOf(team.owner);
          const choose = (choice: Parameters<typeof matchSlackPerson>[1]["choice"]) =>
            matchSlackPerson(ownerOf, { personId, choice });

          // The member they are matched to by email: kept as "email".
          const same = yield* choose({ kind: "member", userId: member });
          assert.isFalse(same.changed);
          assert.strictEqual(same.person.match?.how, "email");
          // Nobody set them: Match automatically changes nothing.
          assert.isFalse((yield* choose({ kind: "automatic" })).changed);

          const pinned = yield* choose({ kind: "notInZeke" });
          assert.isTrue(pinned.changed);
          assert.isTrue(pinned.person.pinned);
          assert.isNull(pinned.person.match);
          assert.isFalse((yield* choose({ kind: "notInZeke" })).changed);

          // Match automatically takes the pin away, and the email matches again.
          const automatic = yield* choose({ kind: "automatic" });
          assert.isTrue(automatic.changed);
          assert.isFalse(automatic.person.pinned);
          assert.strictEqual(automatic.person.match?.how, "email");
          assert.strictEqual(automatic.person.match?.userId, member);
        }),
      ),
  );

  it.live("matches the member an admin's match is taken from by their account or email", () =>
    atLocalDatabase(
      Effect.gen(function* () {
        const team = yield* makeTeam;
        const byEmail = yield* team.add("By Email", "member");
        const byAccount = yield* team.add("By Account", "member");
        const teamId = newTeamId();
        yield* connect(team, team.owner, {
          purpose: "workspace",
          teamId,
          slackUserId: "U0000OWN01",
        });
        // Connected before Zeke read their person: no account match yet.
        yield* connect(team, byAccount, { purpose: "own", teamId, slackUserId: "U0000ACC01" });
        yield* readPages(team.workspaceId, [
          [
            person("U0000XEM01", { name: "Wrong One" }),
            person("U0000XAC01", { name: "Wrong Two" }),
          ],
        ]);
        const ids = new Map((yield* listAll(team, team.owner)).map((row) => [row.name, row.id]));
        const ownerOf = yield* team.memberOf(team.owner);
        yield* matchSlackPerson(ownerOf, {
          personId: ids.get("Wrong One") ?? "",
          choice: { kind: "member", userId: byEmail },
        });
        yield* matchSlackPerson(ownerOf, {
          personId: ids.get("Wrong Two") ?? "",
          choice: { kind: "member", userId: byAccount },
        });
        // Their real people arrive; an admin's hand keeps both members away.
        yield* requestSlackPeopleRefresh(ownerOf);
        yield* readPages(team.workspaceId, [
          [
            person("U0000XEM01", { name: "Wrong One" }),
            person("U0000XAC01", { name: "Wrong Two" }),
            person("U0000EML01", { name: "Real Email", email: yield* emailOf(byEmail) }),
            person("U0000ACC01", { name: "Real Account" }),
          ],
        ]);
        assert.isNull((yield* storedMatch(team.workspaceId, "U0000EML01")).userId);
        assert.isNull((yield* storedMatch(team.workspaceId, "U0000ACC01")).userId);

        // Match automatically on the wrong people: each member finds their own at once.
        yield* matchSlackPerson(ownerOf, {
          personId: ids.get("Wrong One") ?? "",
          choice: { kind: "automatic" },
        });
        yield* matchSlackPerson(ownerOf, {
          personId: ids.get("Wrong Two") ?? "",
          choice: { kind: "automatic" },
        });
        assert.deepInclude(yield* storedMatch(team.workspaceId, "U0000EML01"), {
          userId: byEmail,
          how: "email",
        });
        assert.deepInclude(yield* storedMatch(team.workspaceId, "U0000ACC01"), {
          userId: byAccount,
          how: "account",
        });
        assert.isNull((yield* storedMatch(team.workspaceId, "U0000XEM01")).userId);
        assert.isNull((yield* storedMatch(team.workspaceId, "U0000XAC01")).userId);
      }),
    ),
  );

  it.live("refuses a member no longer active, even the one already matched", () =>
    atLocalDatabase(
      Effect.gen(function* () {
        const team = yield* makeTeam;
        const guest = yield* team.add("Guest", "guest");
        const teamId = newTeamId();
        yield* connect(team, team.owner, {
          purpose: "workspace",
          teamId,
          slackUserId: "U0000OWN01",
        });
        yield* readPages(team.workspaceId, [
          [person("U0000GST01", { name: "Guest Example", email: yield* emailOf(guest) })],
        ]);
        assert.strictEqual((yield* storedMatch(team.workspaceId, "U0000GST01")).userId, guest);
        const [row] = yield* listAll(team, team.owner);
        // The end date passes with no write, so the stored match is still there.
        yield* drizzleOf(yield* Database)
          .update(workspaceMembers)
          .set({ accessEndsAt: sql`now() - interval '1 day'` })
          .where(eq(workspaceMembers.userId, guest));
        const refused = yield* matchSlackPerson(yield* team.memberOf(team.owner), {
          personId: row?.id ?? "",
          choice: { kind: "member", userId: guest },
        }).pipe(Effect.flip);
        assert.instanceOf(refused, SlackMatchMemberMissing);
      }),
    ),
  );
});

describe("a match that ended with a member's access", () => {
  it.live("an admin's choice waits for a removal of its member and is refused after it", () =>
    atLocalDatabase(
      Effect.gen(function* () {
        const team = yield* makeTeam;
        const removed = yield* team.add("Removed", "member");
        const teamId = newTeamId();
        yield* connect(team, team.owner, {
          purpose: "workspace",
          teamId,
          slackUserId: "U0000OWN01",
        });
        yield* readPages(team.workspaceId, [[person("U0000RMV01", { name: "Removed Example" })]]);
        const [row] = yield* listAll(team, team.owner);
        const ownerOf = yield* team.memberOf(team.owner);
        const drizzle = drizzleOf(yield* Database);
        const removing = yield* Deferred.make<void>();
        // Another admin's removal of the member, as `removeWorkspaceMember`
        // does it: their row locked, their matches ended, the row deleted,
        // and the commit still to come while the choice runs.
        const removal = yield* Effect.forkChild(
          inTransaction(drizzle, (tx) =>
            Effect.gen(function* () {
              yield* tx.execute(
                sql`select 1 from workspace_members
                  where workspace_id = ${team.workspaceId}::uuid and user_id = ${removed}
                  for update`,
              );
              yield* endSlackMatchesOf(tx, team.workspaceId, removed);
              yield* tx.execute(
                sql`delete from workspace_members
                  where workspace_id = ${team.workspaceId}::uuid and user_id = ${removed}`,
              );
              yield* Deferred.succeed(removing, undefined);
              yield* Effect.sleep("300 millis");
            }),
          ),
        );
        yield* Deferred.await(removing);
        const refused = yield* matchSlackPerson(ownerOf, {
          personId: row?.id ?? "",
          choice: { kind: "member", userId: removed },
        }).pipe(Effect.flip);
        yield* Fiber.join(removal);
        assert.instanceOf(refused, SlackMatchMemberMissing);

        // Invited back later: nobody's hand matches them.
        yield* addWorkspaceMemberForTests({
          workspaceId: team.workspaceId,
          userId: removed,
          role: "member",
        });
        assert.isNull((yield* storedMatch(team.workspaceId, "U0000RMV01")).userId);
      }),
    ),
  );

  it.live("never comes back when a lapsed guest is extended, given a role or let in again", () =>
    atLocalDatabase(
      Effect.gen(function* () {
        const team = yield* makeTeam;
        const extended = yield* team.add("Extended", "guest");
        const promoted = yield* team.add("Promoted", "guest");
        const invited = yield* team.add("Invited", "guest");
        const withAccount = yield* team.add("With Account", "guest");
        const stillActive = yield* team.add("Still Active", "guest");
        const teamId = newTeamId();
        yield* connect(team, team.owner, {
          purpose: "workspace",
          teamId,
          slackUserId: "U0000OWN01",
        });
        yield* readPages(team.workspaceId, [
          [
            person("U0000EXT01", { name: "Extended Example" }),
            person("U0000PRO01", { name: "Promoted Example" }),
            person("U0000INV01", { name: "Invited Example" }),
            person("U0000ACC01", { name: "Account Example" }),
            person("U0000ACT01", { name: "Active Example" }),
          ],
        ]);
        yield* connect(team, withAccount, { purpose: "own", teamId, slackUserId: "U0000ACC01" });
        const ids = new Map((yield* listAll(team, team.owner)).map((row) => [row.name, row.id]));
        const ownerOf = yield* team.memberOf(team.owner);
        const byHand: ReadonlyArray<readonly [string, string]> = [
          ["Extended Example", extended],
          ["Promoted Example", promoted],
          ["Invited Example", invited],
          ["Active Example", stillActive],
        ];
        for (const [name, userId] of byHand) {
          yield* matchSlackPerson(ownerOf, {
            personId: ids.get(name) ?? "",
            choice: { kind: "member", userId },
          });
        }
        assert.strictEqual((yield* storedMatch(team.workspaceId, "U0000ACC01")).how, "account");

        // Their end dates pass with no write, and no rematch runs meanwhile.
        const drizzle = drizzleOf(yield* Database);
        for (const userId of [extended, promoted, invited, withAccount]) {
          yield* drizzle
            .update(workspaceMembers)
            .set({ accessEndsAt: sql`now() - interval '1 day'` })
            .where(eq(workspaceMembers.userId, userId));
        }
        const nextWeek = new Date(Date.now() + 7 * 24 * 60 * 60 * 1000);
        yield* setGuestAccessEnd(ownerOf, extended, nextWeek);
        yield* setGuestAccessEnd(ownerOf, withAccount, null);
        yield* changeMemberRole(ownerOf, promoted, "member");
        const codeHash = `test-hash-${crypto.randomUUID()}`;
        yield* createWorkspaceInvite(ownerOf, {
          role: "member",
          codeHash,
          guestAccessEndsAt: null,
        });
        assert.isFalse((yield* acceptInvite({ codeHash, userId: invited })).alreadyMember);

        // Each write ended the match that lapsed; an active guest's new
        // date keeps theirs.
        for (const slackUserId of ["U0000EXT01", "U0000PRO01", "U0000INV01", "U0000ACC01"]) {
          assert.deepInclude(yield* storedMatch(team.workspaceId, slackUserId), {
            userId: null,
            how: "none",
          });
        }
        yield* setGuestAccessEnd(ownerOf, stillActive, nextWeek);
        assert.deepInclude(yield* storedMatch(team.workspaceId, "U0000ACT01"), {
          userId: stillActive,
          how: "admin",
        });

        // The next rematch brings back only what is true now: the account
        // match, from the account row; nobody's hand.
        yield* listAll(team, team.owner);
        for (const slackUserId of ["U0000EXT01", "U0000PRO01", "U0000INV01"]) {
          assert.isNull((yield* storedMatch(team.workspaceId, slackUserId)).userId);
        }
        assert.deepInclude(yield* storedMatch(team.workspaceId, "U0000ACC01"), {
          userId: withAccount,
          how: "account",
        });
      }),
    ),
  );
});

describe("Slack's people events, racing a switch of Slack workspace", () => {
  it.live("drops an event whose team the workspace left while it waited for the lock", () =>
    atLocalDatabase(
      Effect.gen(function* () {
        const team = yield* makeTeam;
        const member = yield* team.add("Member", "member");
        const teamId = newTeamId();
        yield* connect(team, team.owner, {
          purpose: "workspace",
          teamId,
          slackUserId: "U0000OWN01",
        });
        const drizzle = drizzleOf(yield* Database);
        const locked = yield* Deferred.make<void>();
        // Another Slack write holds the workspace's lock and moves it to
        // another Slack workspace while the event waits.
        const holder = yield* Effect.forkChild(
          inTransaction(drizzle, (tx) =>
            Effect.gen(function* () {
              yield* lockSlackOf(tx, team.workspaceId);
              yield* Deferred.succeed(locked, undefined);
              yield* Effect.sleep("300 millis");
              yield* tx.execute(
                sql`update slack_workspaces set slack_team_id = ${newTeamId()}
                  where workspace_id = ${team.workspaceId}::uuid`,
              );
            }),
          ),
        );
        yield* Deferred.await(locked);
        const saved = yield* saveSlackPersonFromEvent({
          teamId,
          person: person("U0000MEM01", { name: "Member Example", email: yield* emailOf(member) }),
        });
        yield* Fiber.join(holder);
        assert.isUndefined(saved);
        assert.isUndefined((yield* storedMatch(team.workspaceId, "U0000MEM01")).how);
      }),
    ),
  );
});

describe("the People tab's matched members", () => {
  it.live(
    "are read through slack_people_matched_idx",
    () =>
      atPlanDatabase(
        Effect.gen(function* () {
          const team = yield* makeTeam;
          const drizzle = drizzleOf(yield* Database);
          // Many members matched in other workspaces, none here, so the
          // planner's choice does not hang on a tie in a table near empty:
          // the matched members' own index (matched_user_id first) would walk
          // every workspace's matches.
          const matched: Array<string> = [];
          for (let index = 0; index < 40; index += 1) {
            matched.push(yield* insertUser(`Matched ${index}`));
          }
          for (let workspace = 0; workspace < 25; workspace += 1) {
            const other = yield* createWorkspace({
              name: `Other ${workspace}`,
              userId: team.owner,
            });
            yield* drizzle.execute(
              sql`insert into slack_people (workspace_id, slack_user_id, name, sort_key, kind,
                is_external, deleted, matched_user_id, match, admin_unmatched)
              select ${other.id}::uuid, 'U0000PLAN' || n, 'Plan Example', 'plan example',
                'person', false, false, ${JSON.stringify(matched)}::jsonb ->> (n - 1), 'admin', false
              from generate_series(1, ${matched.length}) as n`,
            );
          }
          yield* analyzePlanDatabase;
          const plan = yield* inTransaction(drizzle, (tx) =>
            Effect.gen(function* () {
              yield* tx.execute(sql`set local enable_seqscan = off`);
              yield* tx.execute(sql`set local enable_bitmapscan = off`);
              const result = yield* tx.execute(
                sql`explain (format json) ${matchedUserIdsQuery(tx, team.workspaceId).getSQL()}`,
              );
              return JSON.stringify(result.rows);
            }),
          );
          assert.include(plan, `"Index Name":"slack_people_matched_idx"`);
        }),
      ),
    planTestTimeout,
  );
});

describe("a Slack person's picture for a guest", () => {
  it.live(
    "walks a bounded number of the person's messages and reactions, never all of them",
    () =>
      atPlanDatabase(
        Effect.gen(function* () {
          const team = yield* makeTeam;
          const guest = yield* team.add("Guest", "guest");
          const plan = yield* drizzleOf(yield* Database).execute<{
            readonly "QUERY PLAN": unknown;
          }>(
            sql`explain (format json) ${slackPictureStatement(
              yield* team.memberOf(guest),
              crypto.randomUUID(),
            )}`,
          );
          const text = JSON.stringify(plan.rows);
          // One limit over the person's messages, one over their reactions.
          assert.strictEqual(text.split('"Node Type":"Limit"').length - 1, 2);
        }),
      ),
    planTestTimeout,
  );
});
