import { assert, describe, it } from "@effect/vitest";
import type { GrantableRole } from "@zeke/shared";
import { emailInvitesPerUserWindow } from "@zeke/shared/inviteEmails";
import { inviteLifetimeDays } from "@zeke/shared/desktopInvites";
import { and, eq, sql } from "drizzle-orm";
import { Effect, Exit } from "effect";
import { drizzleOf } from "../src/Database.ts";
import {
  acceptInvite,
  createWorkspace,
  createWorkspaceEmailInvites,
  createWorkspaceInvite,
  Database,
  EmailInviteLimitReached,
  findInviteByCodeHash,
  findWorkspaceMember,
  InvalidGuestAccessEnd,
  InviteNotValid,
  listLiveWorkspaceInvites,
  listWorkspacesOf,
  NotAWorkspaceMember,
  regenerateWorkspaceInvite,
  removeWorkspaceMember,
  resendWorkspaceInvite,
  revokeFailedEmailInvites,
  revokeWorkspaceInvite,
  WorkspaceInviteNotFound,
  WorkspaceRoleNotAllowed,
} from "../src/index.ts";
import { users, workspaceInvites, workspaceMembers } from "../src/schema.ts";
import {
  addWorkspaceMemberForTests,
  endGuestAccessForTests,
  expireWorkspaceInvitesForTests,
} from "../src/testing.ts";
import { atLocalDatabase, insertUser, timeout } from "./testDatabase.ts";

/**
 * The invite operations against the real local Postgres, including several
 * people accepting one link at the same moment. The server hashes real
 * codes; here any unique string stands in for a hash.
 */

const newCodeHash = () => `test-hash-${crypto.randomUUID()}`;
const inAnHour = () => new Date(Date.now() + 60 * 60_000);
const aMinuteAgo = () => new Date(Date.now() - 60_000);

/** A workspace owned by a new user, with an admin, a member and a guest. */
const makeTeam = Effect.gen(function* () {
  const owner = yield* insertUser("Owner");
  const workspace = yield* createWorkspace({ name: "Team", userId: owner });
  const people: Record<string, string> = { owner };
  for (const role of ["admin", "member", "guest"] as const) {
    const userId = yield* insertUser(role);
    yield* addWorkspaceMemberForTests({ workspaceId: workspace.id, userId, role });
    people[role] = userId;
  }
  const memberOf = (userId: string) => findWorkspaceMember({ workspaceId: workspace.id, userId });
  return {
    workspaceId: workspace.id,
    owner,
    admin: people.admin ?? "",
    member: people.member ?? "",
    guest: people.guest ?? "",
    memberOf,
  };
});

/** Creates an invite as the workspace's owner and returns its code hash and id. */
const inviteAsOwner = (
  team: Effect.Success<typeof makeTeam>,
  role: "admin" | "member" | "guest",
  guestAccessEndsAt: Date | null = null,
) =>
  Effect.gen(function* () {
    const codeHash = newCodeHash();
    const owner = yield* team.memberOf(team.owner);
    const invite = yield* createWorkspaceInvite(owner, { role, codeHash, guestAccessEndsAt });
    return { codeHash, id: invite.id };
  });

/** How many member rows a workspace has for `userId`, straight from the table. */
const memberRows = (workspaceId: string, userId: string) =>
  Effect.gen(function* () {
    const drizzle = drizzleOf(yield* Database);
    return yield* drizzle
      .select({ role: workspaceMembers.role, accessEndsAt: workspaceMembers.accessEndsAt })
      .from(workspaceMembers)
      .where(
        and(eq(workspaceMembers.workspaceId, workspaceId), eq(workspaceMembers.userId, userId)),
      );
  });

describe("createWorkspaceInvite and listLiveWorkspaceInvites", () => {
  it.live(
    "create a link that expires inviteLifetimeDays after it is made, and list it for the owner and admins",
    () =>
      atLocalDatabase(
        Effect.gen(function* () {
          const team = yield* makeTeam;
          const admin = yield* team.memberOf(team.admin);
          const endsAt = inAnHour();
          const created = yield* createWorkspaceInvite(admin, {
            role: "guest",
            codeHash: newCodeHash(),
            guestAccessEndsAt: endsAt,
          });
          assert.strictEqual(created.role, "guest");
          assert.strictEqual(created.createdByName, "admin");
          assert.strictEqual(created.guestAccessEndsAt?.getTime(), endsAt.getTime());
          const lifetime = created.expiresAt.getTime() - created.createdAt.getTime();
          assert.strictEqual(lifetime, inviteLifetimeDays * 24 * 60 * 60 * 1000);

          for (const viewer of [team.owner, team.admin]) {
            const listed = yield* listLiveWorkspaceInvites(yield* team.memberOf(viewer));
            assert.deepStrictEqual(listed, [created]);
          }
          for (const viewer of [team.member, team.guest]) {
            const error = yield* Effect.flip(
              listLiveWorkspaceInvites(yield* team.memberOf(viewer)),
            );
            assert.instanceOf(error, WorkspaceRoleNotAllowed);
          }
        }),
      ),
    timeout,
  );

  it.live(
    "keep admin links to the owner and refuse members and guests any link",
    () =>
      atLocalDatabase(
        Effect.gen(function* () {
          const team = yield* makeTeam;
          const allowed: ReadonlyArray<readonly [string, "admin" | "member" | "guest"]> = [
            [team.owner, "admin"],
            [team.owner, "member"],
            [team.owner, "guest"],
            [team.admin, "member"],
            [team.admin, "guest"],
          ];
          for (const [actor, role] of allowed) {
            const member = yield* team.memberOf(actor);
            yield* createWorkspaceInvite(member, {
              role,
              codeHash: newCodeHash(),
              guestAccessEndsAt: null,
            });
          }
          // An `owner` invite does not type-check, and the shared
          // permission tests cover `canCreateInvite` for it.
          const refused: ReadonlyArray<readonly [string, GrantableRole]> = [
            [team.admin, "admin"],
            [team.member, "member"],
            [team.member, "guest"],
            [team.guest, "guest"],
          ];
          for (const [actor, role] of refused) {
            const member = yield* team.memberOf(actor);
            const error = yield* Effect.flip(
              createWorkspaceInvite(member, {
                role,
                codeHash: newCodeHash(),
                guestAccessEndsAt: null,
              }),
            );
            assert.instanceOf(error, WorkspaceRoleNotAllowed, `${role} by ${actor}`);
          }

          // A demoted admin holding a stale WorkspaceMember is refused.
          const staleAdmin = yield* team.memberOf(team.admin);
          const drizzle = drizzleOf(yield* Database);
          yield* drizzle
            .update(workspaceMembers)
            .set({ role: "member" })
            .where(eq(workspaceMembers.userId, team.admin));
          const demoted = yield* Effect.flip(
            createWorkspaceInvite(staleAdmin, {
              role: "member",
              codeHash: newCodeHash(),
              guestAccessEndsAt: null,
            }),
          );
          assert.instanceOf(demoted, WorkspaceRoleNotAllowed);

          // Once removed, the same stale admin is not a member at all.
          const owner = yield* team.memberOf(team.owner);
          yield* removeWorkspaceMember(owner, team.admin);
          const removed = yield* Effect.flip(
            createWorkspaceInvite(staleAdmin, {
              role: "member",
              codeHash: newCodeHash(),
              guestAccessEndsAt: null,
            }),
          );
          assert.instanceOf(removed, NotAWorkspaceMember);

          for (const [role, endsAt] of [
            ["member", inAnHour()],
            ["admin", inAnHour()],
            ["guest", aMinuteAgo()],
          ] as const) {
            const error = yield* Effect.flip(
              createWorkspaceInvite(owner, {
                role,
                codeHash: newCodeHash(),
                guestAccessEndsAt: endsAt,
              }),
            );
            assert.instanceOf(error, InvalidGuestAccessEnd, role);
          }
        }),
      ),
    timeout,
  );
});

describe("acceptInvite", () => {
  it.live(
    "lets many people join through one member link, which stays live",
    () =>
      atLocalDatabase(
        Effect.gen(function* () {
          const team = yield* makeTeam;
          const { codeHash } = yield* inviteAsOwner(team, "member");
          assert.deepStrictEqual(yield* findInviteByCodeHash(codeHash), {
            workspaceName: "Team",
            role: "member",
          });

          const joiners = [yield* insertUser("Ada"), yield* insertUser("Grace")];
          for (const userId of joiners) {
            const result = yield* acceptInvite({ codeHash, userId });
            assert.deepStrictEqual(result, {
              workspace: {
                id: team.workspaceId,
                name: "Team",
                role: "member",
                linkPreviews: true,
                messageRetention: "forever",
                publicDocLinksEnabled: true,
                iconVersion: null,
              },
              alreadyMember: false,
              slackPersonId: null,
            });
            assert.deepStrictEqual(yield* listWorkspacesOf(userId), [result.workspace]);
          }
          const live = yield* listLiveWorkspaceInvites(yield* team.memberOf(team.owner));
          assert.strictEqual(live.length, 1);
        }),
      ),
    timeout,
  );

  it.live(
    "spends a guest link on its first use, and gives the guest its end date",
    () =>
      atLocalDatabase(
        Effect.gen(function* () {
          const team = yield* makeTeam;
          const endsAt = inAnHour();
          const { codeHash } = yield* inviteAsOwner(team, "guest", endsAt);
          const ada = yield* insertUser("Ada");
          const grace = yield* insertUser("Grace");

          const joined = yield* acceptInvite({ codeHash, userId: ada });
          assert.strictEqual(joined.workspace.role, "guest");
          const rows = yield* memberRows(team.workspaceId, ada);
          assert.strictEqual(rows[0]?.accessEndsAt?.getTime(), endsAt.getTime());

          const second = yield* Effect.flip(acceptInvite({ codeHash, userId: grace }));
          assert.instanceOf(second, InviteNotValid);
          assert.deepStrictEqual(yield* memberRows(team.workspaceId, grace), []);
          const live = yield* listLiveWorkspaceInvites(yield* team.memberOf(team.owner));
          assert.deepStrictEqual(live, []);

          // Ada again, as after a lost answer: she is in, and nothing changes.
          const retry = yield* acceptInvite({ codeHash, userId: ada });
          assert.deepStrictEqual(retry, {
            workspace: joined.workspace,
            alreadyMember: true,
            slackPersonId: null,
          });
          assert.deepStrictEqual(yield* memberRows(team.workspaceId, ada), rows);
        }),
      ),
    timeout,
  );

  it.live(
    "leaves a member's role alone and does not spend a single-use link on them",
    () =>
      atLocalDatabase(
        Effect.gen(function* () {
          const team = yield* makeTeam;
          const { codeHash } = yield* inviteAsOwner(team, "admin");
          const result = yield* acceptInvite({ codeHash, userId: team.guest });
          assert.deepStrictEqual(result, {
            workspace: {
              id: team.workspaceId,
              name: "Team",
              role: "guest",
              linkPreviews: true,
              messageRetention: "forever",
              publicDocLinksEnabled: true,
              iconVersion: null,
            },
            alreadyMember: true,
            slackPersonId: null,
          });
          assert.strictEqual((yield* memberRows(team.workspaceId, team.guest))[0]?.role, "guest");
          // The link still works for the person it was meant for.
          assert.deepStrictEqual(yield* findInviteByCodeHash(codeHash), {
            workspaceName: "Team",
            role: "admin",
          });
        }),
      ),
    timeout,
  );

  it.live(
    "replaces the row of a guest whose end date has passed",
    () =>
      atLocalDatabase(
        Effect.gen(function* () {
          const team = yield* makeTeam;
          const ada = yield* insertUser("Ada");
          yield* addWorkspaceMemberForTests({
            workspaceId: team.workspaceId,
            userId: ada,
            role: "guest",
            accessEndsAt: aMinuteAgo(),
          });
          const { codeHash } = yield* inviteAsOwner(team, "member");
          const result = yield* acceptInvite({ codeHash, userId: ada });
          assert.deepStrictEqual(result, {
            workspace: {
              id: team.workspaceId,
              name: "Team",
              role: "member",
              linkPreviews: true,
              messageRetention: "forever",
              publicDocLinksEnabled: true,
              iconVersion: null,
            },
            alreadyMember: false,
            slackPersonId: null,
          });
          assert.deepStrictEqual(yield* memberRows(team.workspaceId, ada), [
            { role: "member", accessEndsAt: null },
          ]);
        }),
      ),
    timeout,
  );

  it.live(
    "refuses unknown, revoked, expired, used-up and past-end-date links with one error",
    () =>
      atLocalDatabase(
        Effect.gen(function* () {
          const team = yield* makeTeam;
          const ada = yield* insertUser("Ada");
          const grace = yield* insertUser("Grace");
          const owner = yield* team.memberOf(team.owner);

          const revoked = yield* inviteAsOwner(team, "member");
          yield* revokeWorkspaceInvite(owner, revoked.id);
          const usedUp = yield* inviteAsOwner(team, "guest");
          yield* acceptInvite({ codeHash: usedUp.codeHash, userId: grace });
          const pastEnd = yield* inviteAsOwner(team, "guest", inAnHour());
          const drizzle = drizzleOf(yield* Database);
          yield* drizzle
            .update(workspaceInvites)
            .set({ guestAccessEndsAt: sql`now() - interval '1 second'` })
            .where(eq(workspaceInvites.id, pastEnd.id));

          // The expired link is made last: expiring moves every link of the
          // workspace, which the cases above no longer mind.
          const expired = yield* inviteAsOwner(team, "member");
          yield* expireWorkspaceInvitesForTests(team.workspaceId);

          // A member of another workspace, and a guest of this one whose end
          // date has passed: neither is a member here.
          const outsider = yield* insertUser("Outsider");
          yield* createWorkspace({ name: "Elsewhere", userId: outsider });
          const expiredGuest = yield* insertUser("Expired");
          yield* addWorkspaceMemberForTests({
            workspaceId: team.workspaceId,
            userId: expiredGuest,
            role: "guest",
            accessEndsAt: aMinuteAgo(),
          });

          const deadCodes = [revoked.codeHash, usedUp.codeHash, pastEnd.codeHash, expired.codeHash];
          for (const codeHash of [newCodeHash(), ...deadCodes]) {
            for (const error of [
              yield* Effect.flip(acceptInvite({ codeHash, userId: ada })),
              yield* Effect.flip(acceptInvite({ codeHash, userId: outsider })),
              yield* Effect.flip(acceptInvite({ codeHash, userId: expiredGuest })),
              // Previewing a dead code is refused for everyone.
              yield* Effect.flip(findInviteByCodeHash(codeHash)),
            ]) {
              assert.instanceOf(error, InviteNotValid);
              assert.deepStrictEqual(Object.keys(error), ["_tag"]);
            }
          }
          assert.deepStrictEqual(yield* listWorkspacesOf(ada), []);
          // The expired guest's row is still theirs: a dead link replaced nothing.
          const [expiredRow] = yield* memberRows(team.workspaceId, expiredGuest);
          assert.strictEqual(expiredRow?.role, "guest");
          assert.isBelow(expiredRow?.accessEndsAt?.getTime() ?? Infinity, Date.now());

          // An active member of this workspace is told they are in already,
          // with their row unchanged, whatever state the link is in.
          for (const codeHash of deadCodes) {
            assert.deepStrictEqual(yield* acceptInvite({ codeHash, userId: team.member }), {
              workspace: {
                id: team.workspaceId,
                name: "Team",
                role: "member",
                linkPreviews: true,
                messageRetention: "forever",
                publicDocLinksEnabled: true,
                iconVersion: null,
              },
              alreadyMember: true,
              slackPersonId: null,
            });
          }
          assert.deepStrictEqual(yield* memberRows(team.workspaceId, team.member), [
            { role: "member", accessEndsAt: null },
          ]);
        }),
      ),
    timeout,
  );
});

describe("revokeWorkspaceInvite", () => {
  it.live(
    "lets an admin revoke any link, the owner's admin link included, once",
    () =>
      atLocalDatabase(
        Effect.gen(function* () {
          const team = yield* makeTeam;
          const adminLink = yield* inviteAsOwner(team, "admin");
          const admin = yield* team.memberOf(team.admin);
          yield* revokeWorkspaceInvite(admin, adminLink.id);
          const again = yield* Effect.flip(revokeWorkspaceInvite(admin, adminLink.id));
          assert.instanceOf(again, WorkspaceInviteNotFound);
          for (const id of [crypto.randomUUID(), "not-a-uuid"]) {
            const error = yield* Effect.flip(revokeWorkspaceInvite(admin, id));
            assert.instanceOf(error, WorkspaceInviteNotFound);
          }

          const memberLink = yield* inviteAsOwner(team, "member");
          for (const actor of [team.member, team.guest]) {
            const error = yield* Effect.flip(
              revokeWorkspaceInvite(yield* team.memberOf(actor), memberLink.id),
            );
            assert.instanceOf(error, WorkspaceRoleNotAllowed);
          }
          assert.deepStrictEqual(yield* findInviteByCodeHash(memberLink.codeHash), {
            workspaceName: "Team",
            role: "member",
          });
        }),
      ),
    timeout,
  );
});

/** Whether the invite row was revoked, straight from the table. */
const isRevoked = (inviteId: string) =>
  Effect.gen(function* () {
    const drizzle = drizzleOf(yield* Database);
    const [row] = yield* drizzle
      .select({ revokedAt: workspaceInvites.revokedAt })
      .from(workspaceInvites)
      .where(eq(workspaceInvites.id, inviteId));
    return row?.revokedAt !== null;
  });

describe("regenerateWorkspaceInvite", () => {
  it.live(
    "swaps a live link for one with the same role and end date, in one write",
    () =>
      atLocalDatabase(
        Effect.gen(function* () {
          const team = yield* makeTeam;
          const admin = yield* team.memberOf(team.admin);
          const endsAt = inAnHour();
          const old = yield* inviteAsOwner(team, "guest", endsAt);

          const codeHash = newCodeHash();
          const fresh = yield* regenerateWorkspaceInvite(admin, { inviteId: old.id, codeHash });
          assert.notStrictEqual(fresh.id, old.id);
          assert.strictEqual(fresh.role, "guest");
          assert.strictEqual(fresh.guestAccessEndsAt?.getTime(), endsAt.getTime());
          assert.strictEqual(fresh.email, null);
          assert.strictEqual(fresh.slackPersonId, null);
          assert.strictEqual(fresh.createdByName, "admin");

          // The old code stops working at once; the new one works.
          assert.instanceOf(yield* Effect.flip(findInviteByCodeHash(old.codeHash)), InviteNotValid);
          assert.strictEqual((yield* findInviteByCodeHash(codeHash)).role, "guest");
          const live = yield* listLiveWorkspaceInvites(admin);
          assert.deepStrictEqual(
            live.map((invite) => invite.id),
            [fresh.id],
          );

          // Regenerating the old link again finds nothing to swap.
          assert.instanceOf(
            yield* Effect.flip(
              regenerateWorkspaceInvite(admin, { inviteId: old.id, codeHash: newCodeHash() }),
            ),
            WorkspaceInviteNotFound,
          );
        }),
      ),
    timeout,
  );

  it.live(
    "follows canCreateInvite: an admin cannot regenerate the owner's admin link",
    () =>
      atLocalDatabase(
        Effect.gen(function* () {
          const team = yield* makeTeam;
          const adminLink = yield* inviteAsOwner(team, "admin");
          const memberLink = yield* inviteAsOwner(team, "member");
          const admin = yield* team.memberOf(team.admin);
          assert.instanceOf(
            yield* Effect.flip(
              regenerateWorkspaceInvite(admin, { inviteId: adminLink.id, codeHash: newCodeHash() }),
            ),
            WorkspaceRoleNotAllowed,
          );
          for (const actor of [team.member, team.guest]) {
            assert.instanceOf(
              yield* Effect.flip(
                regenerateWorkspaceInvite(yield* team.memberOf(actor), {
                  inviteId: memberLink.id,
                  codeHash: newCodeHash(),
                }),
              ),
              WorkspaceRoleNotAllowed,
            );
          }
          assert.isFalse(yield* isRevoked(adminLink.id));
          assert.isFalse(yield* isRevoked(memberLink.id));

          const owner = yield* team.memberOf(team.owner);
          const fresh = yield* regenerateWorkspaceInvite(owner, {
            inviteId: adminLink.id,
            codeHash: newCodeHash(),
          });
          assert.strictEqual(fresh.role, "admin");
        }),
      ),
    timeout,
  );

  it.live(
    "refuses email invites, Slack-person links and dead links without revoking anything",
    () =>
      atLocalDatabase(
        Effect.gen(function* () {
          const team = yield* makeTeam;
          const owner = yield* team.memberOf(team.owner);
          const drizzle = drizzleOf(yield* Database);

          const emailed = yield* createWorkspaceEmailInvites(owner, {
            role: "member",
            guestAccessEndsAt: null,
            recipients: [{ email: "someone@example.com", codeHash: newCodeHash() }],
          });
          const [emailInvite] = emailed.created;
          assert.isDefined(emailInvite);

          const forSlack = yield* inviteAsOwner(team, "member");
          yield* drizzle
            .update(workspaceInvites)
            .set({ slackPersonId: crypto.randomUUID() })
            .where(eq(workspaceInvites.id, forSlack.id));

          // A guest link whose end date passed after it was made.
          const pastEnd = yield* inviteAsOwner(team, "guest", inAnHour());
          yield* drizzle
            .update(workspaceInvites)
            .set({ guestAccessEndsAt: aMinuteAgo() })
            .where(eq(workspaceInvites.id, pastEnd.id));

          const revoked = yield* inviteAsOwner(team, "member");
          yield* revokeWorkspaceInvite(owner, revoked.id);

          for (const inviteId of [
            emailInvite.id,
            forSlack.id,
            pastEnd.id,
            crypto.randomUUID(),
            "not-a-uuid",
          ]) {
            assert.instanceOf(
              yield* Effect.flip(
                regenerateWorkspaceInvite(owner, { inviteId, codeHash: newCodeHash() }),
              ),
              WorkspaceInviteNotFound,
              inviteId,
            );
          }
          assert.instanceOf(
            yield* Effect.flip(
              regenerateWorkspaceInvite(owner, { inviteId: revoked.id, codeHash: newCodeHash() }),
            ),
            WorkspaceInviteNotFound,
          );
          for (const inviteId of [emailInvite.id, forSlack.id, pastEnd.id]) {
            assert.isFalse(yield* isRevoked(inviteId), inviteId);
          }
          assert.strictEqual((yield* listLiveWorkspaceInvites(owner)).length, 2);
        }),
      ),
    timeout,
  );
});

describe("the invite operations across workspaces", () => {
  it.live(
    "never list or revoke another workspace's links, even with their real ids",
    () =>
      atLocalDatabase(
        Effect.gen(function* () {
          const team = yield* makeTeam;
          const link = yield* inviteAsOwner(team, "member");
          const grace = yield* insertUser("Grace");
          const graces = yield* createWorkspace({ name: "Grace's", userId: grace });
          const graceOwner = yield* findWorkspaceMember({ workspaceId: graces.id, userId: grace });

          assert.deepStrictEqual(yield* listLiveWorkspaceInvites(graceOwner), []);
          const error = yield* Effect.flip(revokeWorkspaceInvite(graceOwner, link.id));
          assert.instanceOf(error, WorkspaceInviteNotFound);
          assert.deepStrictEqual(yield* findInviteByCodeHash(link.codeHash), {
            workspaceName: "Team",
            role: "member",
          });
        }),
      ),
    timeout,
  );
});

/**
 * Runs every effect at once. Each `acceptInvite` is a transaction, and the
 * pool hands each its own connection, so they really reach Postgres at the
 * same moment and wait on each other's locks.
 */
const allAtOnce = <A, E, R>(effects: ReadonlyArray<Effect.Effect<A, E, R>>) =>
  Effect.forEach(effects, Effect.exit, { concurrency: "unbounded" });

describe("acceptInvite at the same moment", () => {
  const people = 8;

  it.live(
    "lets exactly one of many people through one single-use link",
    () =>
      atLocalDatabase(
        Effect.gen(function* () {
          const team = yield* makeTeam;
          const everyJoiner: Array<string> = [];
          for (const role of ["guest", "admin"] as const) {
            const { codeHash } = yield* inviteAsOwner(team, role);
            const joiners: Array<string> = [];
            for (let index = 0; index < people; index += 1) {
              joiners.push(yield* insertUser(`Joiner${index}`));
            }
            const exits = yield* allAtOnce(
              joiners.map((userId) => acceptInvite({ codeHash, userId })),
            );
            const joined = exits.filter(Exit.isSuccess);
            assert.strictEqual(joined.length, 1, role);
            for (const exit of exits.filter(Exit.isFailure)) {
              assert.include(String(exit), "InviteNotValid");
            }
            let rows = 0;
            for (const userId of joiners) {
              rows += (yield* memberRows(team.workspaceId, userId)).length;
            }
            assert.strictEqual(rows, 1, role);
            everyJoiner.push(...joiners);
          }
        }),
      ),
    timeout,
  );

  it.live(
    "writes one row when the same person accepts twice",
    () =>
      atLocalDatabase(
        Effect.gen(function* () {
          const team = yield* makeTeam;
          const ada = yield* insertUser("Ada");
          const grace = yield* insertUser("Grace");
          const linus = yield* insertUser("Linus");

          // A member link: both succeed, one of them as already a member.
          const memberLink = yield* inviteAsOwner(team, "member");
          const twice = yield* allAtOnce([
            acceptInvite({ codeHash: memberLink.codeHash, userId: ada }),
            acceptInvite({ codeHash: memberLink.codeHash, userId: ada }),
          ]);
          const results = twice.filter(Exit.isSuccess).map((exit) => exit.value.alreadyMember);
          assert.deepStrictEqual(
            results.toSorted((a, b) => Number(a) - Number(b)),
            [false, true],
          );
          assert.strictEqual((yield* memberRows(team.workspaceId, ada)).length, 1);

          // A single-use link: the first spends it, and the second, which
          // finds it spent, finds Grace already in.
          const guestLink = yield* inviteAsOwner(team, "guest");
          const guestTwice = yield* allAtOnce([
            acceptInvite({ codeHash: guestLink.codeHash, userId: grace }),
            acceptInvite({ codeHash: guestLink.codeHash, userId: grace }),
          ]);
          const guestResults = guestTwice
            .filter(Exit.isSuccess)
            .map((exit) => exit.value.alreadyMember);
          assert.deepStrictEqual(
            guestResults.toSorted((a, b) => Number(a) - Number(b)),
            [false, true],
          );
          assert.strictEqual((yield* memberRows(team.workspaceId, grace)).length, 1);

          // Two different links at once: one row, and both answer success.
          const first = yield* inviteAsOwner(team, "member");
          const second = yield* inviteAsOwner(team, "member");
          const twoLinks = yield* allAtOnce([
            acceptInvite({ codeHash: first.codeHash, userId: linus }),
            acceptInvite({ codeHash: second.codeHash, userId: linus }),
          ]);
          assert.strictEqual(twoLinks.filter(Exit.isSuccess).length, 2);
          assert.strictEqual((yield* memberRows(team.workspaceId, linus)).length, 1);
        }),
      ),
    timeout,
  );

  it.live(
    "lets everyone through a member link",
    () =>
      atLocalDatabase(
        Effect.gen(function* () {
          const team = yield* makeTeam;
          const { codeHash } = yield* inviteAsOwner(team, "member");
          const joiners: Array<string> = [];
          for (let index = 0; index < people; index += 1) {
            joiners.push(yield* insertUser(`Joiner${index}`));
          }
          const exits = yield* allAtOnce(
            joiners.map((userId) => acceptInvite({ codeHash, userId })),
          );
          assert.strictEqual(exits.filter(Exit.isSuccess).length, people);
          for (const userId of joiners) {
            assert.deepStrictEqual(yield* memberRows(team.workspaceId, userId), [
              { role: "member", accessEndsAt: null },
            ]);
          }
        }),
      ),
    timeout,
  );
});

describe("revokeWorkspaceInvite and acceptInvite at the same moment", () => {
  const rounds = 20;

  it.live(
    "never deadlock when the admin revoking a link accepts it too, and the link admits nobody new",
    () =>
      atLocalDatabase(
        Effect.gen(function* () {
          const team = yield* makeTeam;
          const admin = yield* team.memberOf(team.admin);
          for (let round = 0; round < rounds; round += 1) {
            // Member and guest links, each started first in turn.
            const link = yield* inviteAsOwner(team, round % 4 < 2 ? "member" : "guest");
            const revoke = Effect.exit(revokeWorkspaceInvite(admin, link.id));
            const accept = Effect.exit(
              acceptInvite({ codeHash: link.codeHash, userId: team.admin }),
            );
            const [revoked, accepted] =
              round % 2 === 0
                ? yield* Effect.all([revoke, accept], { concurrency: "unbounded" })
                : yield* Effect.all([accept, revoke], { concurrency: "unbounded" }).pipe(
                    Effect.map(([acceptExit, revokeExit]) => [revokeExit, acceptExit] as const),
                  );

            // Neither fails, so neither was aborted as a deadlock.
            assert.deepStrictEqual(
              revoked,
              Exit.succeed({ slackPersonId: null }),
              `round ${round}`,
            );
            assert.deepStrictEqual(accepted, Exit.succeed(alreadyAdmin(team.workspaceId)));
            const newcomer = yield* insertUser("Newcomer");
            const refused = yield* Effect.flip(
              acceptInvite({ codeHash: link.codeHash, userId: newcomer }),
            );
            assert.instanceOf(refused, InviteNotValid);
            assert.deepStrictEqual(yield* memberRows(team.workspaceId, newcomer), []);
          }
        }),
      ),
    // A deadlock costs Postgres' `deadlock_timeout` (one second) per round.
    rounds * 2_000,
  );
});

/** What the admin of `makeTeam` gets for accepting a link to their own workspace. */
const alreadyAdmin = (workspaceId: string) => ({
  workspace: {
    id: workspaceId,
    name: "Team",
    role: "admin" as const,
    linkPreviews: true,
    messageRetention: "forever" as const,
    publicDocLinksEnabled: true,
    iconVersion: null,
  },
  alreadyMember: true,
  slackPersonId: null,
});

describe("email invites", () => {
  it.live(
    "create single-use invites, skip active members case-insensitively, and allow expired guests",
    () =>
      atLocalDatabase(
        Effect.gen(function* () {
          const team = yield* makeTeam;
          const drizzle = drizzleOf(yield* Database);
          const [memberUser] = yield* drizzle
            .select({ email: users.email })
            .from(users)
            .where(eq(users.id, team.member));
          const [guestUser] = yield* drizzle
            .select({ email: users.email })
            .from(users)
            .where(eq(users.id, team.guest));
          assert.isDefined(memberUser);
          assert.isDefined(guestUser);

          // Expire the guest so they are no longer an active member.
          yield* endGuestAccessForTests({
            workspaceId: team.workspaceId,
            userId: team.guest,
          });

          const admin = yield* team.memberOf(team.admin);
          const newHash1 = newCodeHash();
          const newHash2 = newCodeHash();
          const result = yield* createWorkspaceEmailInvites(admin, {
            role: "member",
            guestAccessEndsAt: null,
            recipients: [
              { email: memberUser.email.toLowerCase(), codeHash: newCodeHash() },
              { email: "fresh-person@example.com", codeHash: newHash1 },
              { email: guestUser.email.toLowerCase(), codeHash: newHash2 },
            ],
          });

          assert.strictEqual(result.workspaceName, "Team");
          assert.strictEqual(result.inviterName, "admin");
          assert.deepStrictEqual(result.alreadyMembers, [memberUser.email.toLowerCase()]);
          assert.deepStrictEqual(
            result.created.map((invite) => invite.email),
            ["fresh-person@example.com", guestUser.email.toLowerCase()],
          );

          // Email member invites are single-use even when the acceptor uses a different Google email.
          const firstJoiner = yield* insertUser("FirstJoiner");
          const secondJoiner = yield* insertUser("SecondJoiner");
          const accepted = yield* acceptInvite({ codeHash: newHash1, userId: firstJoiner });
          assert.isFalse(accepted.alreadyMember);
          assert.strictEqual(accepted.workspace.role, "member");
          const secondError = yield* Effect.flip(
            acceptInvite({ codeHash: newHash1, userId: secondJoiner }),
          );
          assert.instanceOf(secondError, InviteNotValid);
        }),
      ),
    timeout,
  );

  it.live(
    "resendWorkspaceInvite replaces a live email invite, revokes the old one, and enforces roles",
    () =>
      atLocalDatabase(
        Effect.gen(function* () {
          const team = yield* makeTeam;
          const owner = yield* team.memberOf(team.owner);
          const admin = yield* team.memberOf(team.admin);
          const member = yield* team.memberOf(team.member);

          const endsAt = inAnHour();
          const firstCodeHash = newCodeHash();
          const created = yield* createWorkspaceEmailInvites(admin, {
            role: "guest",
            guestAccessEndsAt: endsAt,
            recipients: [{ email: "guest-invitee@example.com", codeHash: firstCodeHash }],
          });
          const [oldInvite] = created.created;
          assert.isDefined(oldInvite);

          // Resending revokes the old invite and creates a fresh 7-day invite with the same fields.
          const secondCodeHash = newCodeHash();
          const resent = yield* resendWorkspaceInvite(admin, {
            inviteId: oldInvite.id,
            codeHash: secondCodeHash,
          });
          assert.notStrictEqual(resent.invite.id, oldInvite.id);
          assert.strictEqual(resent.invite.email, "guest-invitee@example.com");
          assert.strictEqual(resent.invite.role, "guest");
          assert.strictEqual(resent.invite.guestAccessEndsAt?.getTime(), endsAt.getTime());
          assert.strictEqual(resent.workspaceName, "Team");

          // Old code immediately stops working; new code works.
          const outsider = yield* insertUser("Outsider");
          const oldError = yield* Effect.flip(
            acceptInvite({ codeHash: firstCodeHash, userId: outsider }),
          );
          assert.instanceOf(oldError, InviteNotValid);
          const preview = yield* findInviteByCodeHash(secondCodeHash);
          assert.strictEqual(preview.role, "guest");

          // Resending the old (now revoked) invite fails with WorkspaceInviteNotFound.
          const resendAgain = yield* Effect.flip(
            resendWorkspaceInvite(admin, { inviteId: oldInvite.id, codeHash: newCodeHash() }),
          );
          assert.instanceOf(resendAgain, WorkspaceInviteNotFound);

          // Copyable links (email === null) cannot be resent.
          const copyLink = yield* createWorkspaceInvite(owner, {
            role: "member",
            codeHash: newCodeHash(),
            guestAccessEndsAt: null,
          });
          const copyResend = yield* Effect.flip(
            resendWorkspaceInvite(owner, { inviteId: copyLink.id, codeHash: newCodeHash() }),
          );
          assert.instanceOf(copyResend, WorkspaceInviteNotFound);

          // Admin cannot resend an admin email invite created by the owner; member cannot resend any.
          const adminEmail = yield* createWorkspaceEmailInvites(owner, {
            role: "admin",
            guestAccessEndsAt: null,
            recipients: [{ email: "future-admin@example.com", codeHash: newCodeHash() }],
          });
          const [adminInvite] = adminEmail.created;
          assert.isDefined(adminInvite);
          assert.instanceOf(
            yield* Effect.flip(
              resendWorkspaceInvite(admin, { inviteId: adminInvite.id, codeHash: newCodeHash() }),
            ),
            WorkspaceRoleNotAllowed,
          );
          assert.instanceOf(
            yield* Effect.flip(
              resendWorkspaceInvite(member, {
                inviteId: resent.invite.id,
                codeHash: newCodeHash(),
              }),
            ),
            WorkspaceRoleNotAllowed,
          );

          // Concurrent resends on the same live invite serialize: exactly one succeeds, one gets WorkspaceInviteNotFound.
          const [firstExit, secondExit] = yield* Effect.all(
            [
              Effect.exit(
                resendWorkspaceInvite(owner, {
                  inviteId: adminInvite.id,
                  codeHash: newCodeHash(),
                }),
              ),
              Effect.exit(
                resendWorkspaceInvite(owner, {
                  inviteId: adminInvite.id,
                  codeHash: newCodeHash(),
                }),
              ),
            ],
            { concurrency: "unbounded" },
          );
          const succeeded = [firstExit, secondExit].filter(Exit.isSuccess);
          const failed = [firstExit, secondExit].filter(Exit.isFailure);
          assert.strictEqual(succeeded.length, 1);
          assert.strictEqual(failed.length, 1);
        }),
      ),
    timeout,
  );

  it.live(
    "revokeFailedEmailInvites cleans up only the named email invites of that workspace",
    () =>
      atLocalDatabase(
        Effect.gen(function* () {
          const team = yield* makeTeam;
          const owner = yield* team.memberOf(team.owner);
          const copyLink = yield* createWorkspaceInvite(owner, {
            role: "member",
            codeHash: newCodeHash(),
            guestAccessEndsAt: null,
          });
          const batch = yield* createWorkspaceEmailInvites(owner, {
            role: "member",
            guestAccessEndsAt: null,
            recipients: [
              { email: "kept@example.com", codeHash: newCodeHash() },
              { email: "failed@example.com", codeHash: newCodeHash() },
            ],
          });
          const [kept, failed] = batch.created;
          assert.isDefined(kept);
          assert.isDefined(failed);

          yield* revokeFailedEmailInvites(owner, [failed.id, copyLink.id, "not-a-uuid"]);
          const live = yield* listLiveWorkspaceInvites(owner);
          assert.deepStrictEqual(
            live.map((invite) => invite.id).toSorted(),
            [copyLink.id, kept.id].toSorted(),
          );
        }),
      ),
    timeout,
  );

  it.live(
    "enforces the durable cross-workspace per-user hourly cap across workspaces",
    () =>
      atLocalDatabase(
        Effect.gen(function* () {
          const team = yield* makeTeam;
          const ownerInFirst = yield* team.memberOf(team.owner);
          const second = yield* createWorkspace({ name: "Second", userId: team.owner });
          const ownerInSecond = yield* findWorkspaceMember({
            workspaceId: second.id,
            userId: team.owner,
          });

          // Fill the per-user hourly cap across two workspaces.
          const firstBatch = Array.from({ length: 100 }, (_, i) => ({
            email: `w1-${i}@example.com`,
            codeHash: newCodeHash(),
          }));
          yield* createWorkspaceEmailInvites(ownerInFirst, {
            role: "member",
            guestAccessEndsAt: null,
            recipients: firstBatch,
          });
          const remaining = emailInvitesPerUserWindow - firstBatch.length;
          const secondBatch = Array.from({ length: remaining }, (_, i) => ({
            email: `w2-${i}@example.com`,
            codeHash: newCodeHash(),
          }));
          yield* createWorkspaceEmailInvites(ownerInSecond, {
            role: "member",
            guestAccessEndsAt: null,
            recipients: secondBatch,
          });

          // One more email invite in either workspace is refused with EmailInviteLimitReached.
          const capped = yield* Effect.flip(
            createWorkspaceEmailInvites(ownerInSecond, {
              role: "member",
              guestAccessEndsAt: null,
              recipients: [{ email: "one-too-many@example.com", codeHash: newCodeHash() }],
            }),
          );
          assert.instanceOf(capped, EmailInviteLimitReached);
        }),
      ),
    timeout,
  );
});

describe("the workspace_invites table", () => {
  it.live(
    "refuses an invite that gives the owner role, whatever the code asks",
    () =>
      atLocalDatabase(
        Effect.gen(function* () {
          const team = yield* makeTeam;
          const drizzle = drizzleOf(yield* Database);
          const insert = drizzle.execute(
            sql`insert into workspace_invites (workspace_id, role, code_hash) values (${team.workspaceId}, 'owner', ${newCodeHash()})`,
          );
          const exit = yield* Effect.exit(insert);
          assert.isTrue(Exit.isFailure(exit));
          assert.include(String(exit), "workspace_invites_role_check");
        }),
      ),
    timeout,
  );
});
