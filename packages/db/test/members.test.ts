import { assert, describe, it } from "@effect/vitest";
import { and, eq } from "drizzle-orm";
import { Effect } from "effect";
import { drizzleOf } from "../src/Database.ts";
import {
  changeMemberRole,
  createWorkspace,
  Database,
  findWorkspaceMember,
  InvalidGuestAccessEnd,
  leaveWorkspace,
  listWorkspaceMembers,
  NotAWorkspaceMember,
  removeWorkspaceMember,
  setGuestAccessEnd,
  type WorkspaceMember,
  WorkspaceMemberNotFound,
  WorkspaceRoleNotAllowed,
} from "../src/index.ts";
import { type WorkspaceRole, workspaceMembers } from "../src/schema.ts";
import { addWorkspaceMemberForTests } from "../src/testing.ts";
import { atLocalDatabase, insertUser, timeout } from "./testDatabase.ts";

/**
 * The member operations against the real local Postgres. Each permission is
 * checked inside the write, so these tests also hand an operation a stale
 * `WorkspaceMember` and expect the current row to win.
 */

const inAnHour = () => new Date(Date.now() + 60 * 60_000);
const aMinuteAgo = () => new Date(Date.now() - 60_000);

/**
 * A workspace owned by Ada, with one person of each other role, plus an
 * expired guest. Returns everyone's user id.
 */
const makeTeam = Effect.gen(function* () {
  const owner = yield* insertUser("Owner");
  const workspace = yield* createWorkspace({ name: "Team", userId: owner });
  const add = (name: string, role: WorkspaceRole, accessEndsAt?: Date) =>
    Effect.gen(function* () {
      const userId = yield* insertUser(name);
      yield* addWorkspaceMemberForTests({
        workspaceId: workspace.id,
        userId,
        role,
        ...(accessEndsAt === undefined ? {} : { accessEndsAt }),
      });
      return userId;
    });
  const admin = yield* add("Admin", "admin");
  const otherAdmin = yield* add("OtherAdmin", "admin");
  const member = yield* add("Member", "member");
  const guest = yield* add("Guest", "guest");
  const expiredGuest = yield* add("Expired", "guest", aMinuteAgo());
  const memberOf = (userId: string) => findWorkspaceMember({ workspaceId: workspace.id, userId });
  return {
    workspaceId: workspace.id,
    owner,
    admin,
    otherAdmin,
    member,
    guest,
    expiredGuest,
    memberOf,
  };
});

/** A person's stored role and end date, read straight from the table. */
const storedRow = (workspaceId: string, userId: string) =>
  Effect.gen(function* () {
    const drizzle = drizzleOf(yield* Database);
    const [row] = yield* drizzle
      .select({ role: workspaceMembers.role, accessEndsAt: workspaceMembers.accessEndsAt })
      .from(workspaceMembers)
      .where(
        and(eq(workspaceMembers.workspaceId, workspaceId), eq(workspaceMembers.userId, userId)),
      );
    return row;
  });

/** Sets a role straight in the table, as if someone changed it meanwhile. */
const setStoredRole = (workspaceId: string, userId: string, role: WorkspaceRole) =>
  Effect.gen(function* () {
    const drizzle = drizzleOf(yield* Database);
    yield* drizzle
      .update(workspaceMembers)
      .set({ role })
      .where(
        and(eq(workspaceMembers.workspaceId, workspaceId), eq(workspaceMembers.userId, userId)),
      );
  });

describe("listWorkspaceMembers", () => {
  it.live(
    "lists everyone, expired guests included, owner first, then admins, members and guests",
    () =>
      atLocalDatabase(
        Effect.gen(function* () {
          const team = yield* makeTeam;
          const outsider = yield* insertUser("Outsider");
          yield* createWorkspace({ name: "Elsewhere", userId: outsider });

          for (const viewer of [team.owner, team.member, team.guest]) {
            const members = yield* listWorkspaceMembers(yield* team.memberOf(viewer));
            assert.deepStrictEqual(
              members.map((row) => row.userId),
              [team.owner, team.admin, team.otherAdmin, team.member, team.guest, team.expiredGuest],
            );
            const expired = members.find((row) => row.userId === team.expiredGuest);
            assert.isTrue((expired?.accessEndsAt?.getTime() ?? Infinity) < Date.now());
            assert.strictEqual(expired?.name, "Expired");
            assert.include(expired?.email ?? "", "@test.invalid");
            assert.instanceOf(expired?.joinedAt, Date);
            assert.isNull(members[0]?.accessEndsAt);
          }
        }),
      ),
    timeout,
  );
});

describe("changeMemberRole", () => {
  it.live(
    "lets an admin move people between member and guest, and clears the end date",
    () =>
      atLocalDatabase(
        Effect.gen(function* () {
          const team = yield* makeTeam;
          const admin = yield* team.memberOf(team.admin);
          yield* setGuestAccessEnd(admin, team.guest, inAnHour());

          const promoted = yield* changeMemberRole(admin, team.guest, "member");
          assert.strictEqual(promoted.role, "member");
          assert.isNull(promoted.accessEndsAt);
          assert.deepStrictEqual(yield* storedRow(team.workspaceId, team.guest), {
            role: "member",
            accessEndsAt: null,
          });

          const demoted = yield* changeMemberRole(admin, team.member, "guest");
          assert.strictEqual(demoted.role, "guest");

          // An expired guest can be made a member again.
          const revived = yield* changeMemberRole(admin, team.expiredGuest, "member");
          assert.deepStrictEqual(
            { role: revived.role, accessEndsAt: revived.accessEndsAt },
            { role: "member", accessEndsAt: null },
          );
        }),
      ),
    timeout,
  );

  it.live(
    "keeps admins to the owner, and refuses an admin everything about admins and the owner",
    () =>
      atLocalDatabase(
        Effect.gen(function* () {
          const team = yield* makeTeam;
          const admin = yield* team.memberOf(team.admin);
          const refusedForAdmin: ReadonlyArray<readonly [string, WorkspaceRole]> = [
            [team.member, "admin"],
            [team.otherAdmin, "member"],
            [team.otherAdmin, "guest"],
            [team.owner, "member"],
            [team.member, "owner"],
            // Their own role.
            [team.admin, "member"],
          ];
          for (const [target, role] of refusedForAdmin) {
            const error = yield* Effect.flip(changeMemberRole(admin, target, role));
            assert.instanceOf(error, WorkspaceRoleNotAllowed, `${target} to ${role}`);
          }

          const owner = yield* team.memberOf(team.owner);
          assert.strictEqual((yield* changeMemberRole(owner, team.member, "admin")).role, "admin");
          assert.strictEqual(
            (yield* changeMemberRole(owner, team.otherAdmin, "guest")).role,
            "guest",
          );
          for (const [target, role] of [
            [team.admin, "owner"],
            [team.owner, "admin"],
          ] as const) {
            const error = yield* Effect.flip(changeMemberRole(owner, target, role));
            assert.instanceOf(error, WorkspaceRoleNotAllowed);
          }
          assert.strictEqual((yield* storedRow(team.workspaceId, team.owner))?.role, "owner");
        }),
      ),
    timeout,
  );

  it.live(
    "refuses members and guests before looking for the target, and reports a missing target to admins",
    () =>
      atLocalDatabase(
        Effect.gen(function* () {
          const team = yield* makeTeam;
          const stranger = yield* insertUser("Stranger");
          for (const actor of [team.member, team.guest]) {
            const member = yield* team.memberOf(actor);
            for (const target of [team.guest, team.member, stranger, "no-such-user"]) {
              const error = yield* Effect.flip(changeMemberRole(member, target, "member"));
              assert.instanceOf(error, WorkspaceRoleNotAllowed);
            }
          }
          const admin = yield* team.memberOf(team.admin);
          for (const target of [stranger, "no-such-user"]) {
            const error = yield* Effect.flip(changeMemberRole(admin, target, "member"));
            assert.instanceOf(error, WorkspaceMemberNotFound);
          }
        }),
      ),
    timeout,
  );

  it.live(
    "uses the actor's role as it is now, not as their WorkspaceMember says",
    () =>
      atLocalDatabase(
        Effect.gen(function* () {
          const team = yield* makeTeam;
          const staleAdmin = yield* team.memberOf(team.admin);
          yield* setStoredRole(team.workspaceId, team.admin, "member");
          const demoted = yield* Effect.flip(changeMemberRole(staleAdmin, team.guest, "member"));
          assert.instanceOf(demoted, WorkspaceRoleNotAllowed);

          const staleOther = yield* team.memberOf(team.otherAdmin);
          yield* removeWorkspaceMember(yield* team.memberOf(team.owner), team.otherAdmin);
          const removed = yield* Effect.flip(changeMemberRole(staleOther, team.guest, "member"));
          assert.instanceOf(removed, NotAWorkspaceMember);

          assert.strictEqual((yield* storedRow(team.workspaceId, team.guest))?.role, "guest");
        }),
      ),
    timeout,
  );
});

describe("setGuestAccessEnd", () => {
  it.live(
    "sets and clears a guest's end date, and refuses a past date or a non-guest",
    () =>
      atLocalDatabase(
        Effect.gen(function* () {
          const team = yield* makeTeam;
          for (const actor of [team.owner, team.admin]) {
            const member = yield* team.memberOf(actor);
            const endsAt = inAnHour();
            const set = yield* setGuestAccessEnd(member, team.guest, endsAt);
            assert.strictEqual(set.accessEndsAt?.getTime(), endsAt.getTime());
            const cleared = yield* setGuestAccessEnd(member, team.guest, null);
            assert.isNull(cleared.accessEndsAt);
          }

          const admin = yield* team.memberOf(team.admin);
          // Extending an expired guest brings them back.
          yield* setGuestAccessEnd(admin, team.expiredGuest, inAnHour());
          assert.strictEqual((yield* team.memberOf(team.expiredGuest)).role, "guest");

          const past = yield* Effect.flip(setGuestAccessEnd(admin, team.guest, aMinuteAgo()));
          assert.instanceOf(past, InvalidGuestAccessEnd);
          for (const target of [team.member, team.otherAdmin, team.owner, team.admin]) {
            const error = yield* Effect.flip(setGuestAccessEnd(admin, target, inAnHour()));
            assert.instanceOf(error, InvalidGuestAccessEnd);
          }
          for (const actor of [team.member, team.guest]) {
            const member = yield* team.memberOf(actor);
            const error = yield* Effect.flip(setGuestAccessEnd(member, team.guest, inAnHour()));
            assert.instanceOf(error, WorkspaceRoleNotAllowed);
          }
          assert.isNull((yield* storedRow(team.workspaceId, team.guest))?.accessEndsAt);
        }),
      ),
    timeout,
  );
});

describe("removeWorkspaceMember", () => {
  it.live(
    "lets admins remove members and guests, and only the owner remove admins",
    () =>
      atLocalDatabase(
        Effect.gen(function* () {
          const team = yield* makeTeam;
          const admin = yield* team.memberOf(team.admin);
          for (const target of [team.otherAdmin, team.owner, team.admin]) {
            const error = yield* Effect.flip(removeWorkspaceMember(admin, target));
            assert.instanceOf(error, WorkspaceRoleNotAllowed);
          }
          yield* removeWorkspaceMember(admin, team.member);
          yield* removeWorkspaceMember(admin, team.expiredGuest);
          assert.isUndefined(yield* storedRow(team.workspaceId, team.member));
          const again = yield* Effect.flip(removeWorkspaceMember(admin, team.member));
          assert.instanceOf(again, WorkspaceMemberNotFound);

          const guest = yield* team.memberOf(team.guest);
          const byGuest = yield* Effect.flip(removeWorkspaceMember(guest, team.admin));
          assert.instanceOf(byGuest, WorkspaceRoleNotAllowed);

          const owner = yield* team.memberOf(team.owner);
          yield* removeWorkspaceMember(owner, team.otherAdmin);
          const self = yield* Effect.flip(removeWorkspaceMember(owner, team.owner));
          assert.instanceOf(self, WorkspaceRoleNotAllowed);
          assert.strictEqual((yield* storedRow(team.workspaceId, team.owner))?.role, "owner");
        }),
      ),
    timeout,
  );
});

describe("leaveWorkspace", () => {
  it.live(
    "lets anyone but the owner leave, and refuses an expired guest as not a member",
    () =>
      atLocalDatabase(
        Effect.gen(function* () {
          const team = yield* makeTeam;
          for (const userId of [team.admin, team.member, team.guest]) {
            yield* leaveWorkspace(yield* team.memberOf(userId));
            assert.isUndefined(yield* storedRow(team.workspaceId, userId));
          }
          const owner = yield* Effect.flip(leaveWorkspace(yield* team.memberOf(team.owner)));
          assert.instanceOf(owner, WorkspaceRoleNotAllowed);

          // A guest who held a WorkspaceMember when their date passed.
          const staleGuest = yield* team.memberOf(team.otherAdmin);
          yield* setStoredRole(team.workspaceId, team.otherAdmin, "guest");
          const drizzle = drizzleOf(yield* Database);
          yield* drizzle
            .update(workspaceMembers)
            .set({ accessEndsAt: aMinuteAgo() })
            .where(eq(workspaceMembers.userId, team.otherAdmin));
          const expired = yield* Effect.flip(leaveWorkspace(staleGuest));
          assert.instanceOf(expired, NotAWorkspaceMember);
        }),
      ),
    timeout,
  );
});

describe("the member operations across workspaces", () => {
  it.live(
    "never reach another workspace's members, even with their real user ids",
    () =>
      atLocalDatabase(
        Effect.gen(function* () {
          const team = yield* makeTeam;
          const grace = yield* insertUser("Grace");
          const graces = yield* createWorkspace({ name: "Grace's", userId: grace });
          const graceOwner = yield* findWorkspaceMember({ workspaceId: graces.id, userId: grace });

          for (const target of [team.admin, team.member, team.guest, team.owner]) {
            const errors = [
              yield* Effect.flip(changeMemberRole(graceOwner, target, "guest")),
              yield* Effect.flip(setGuestAccessEnd(graceOwner, target, null)),
              yield* Effect.flip(removeWorkspaceMember(graceOwner, target)),
            ];
            for (const error of errors) {
              assert.instanceOf(error, WorkspaceMemberNotFound);
            }
          }
          const listed = yield* listWorkspaceMembers(graceOwner);
          assert.deepStrictEqual(
            listed.map((row) => row.userId),
            [grace],
          );
          assert.strictEqual((yield* storedRow(team.workspaceId, team.member))?.role, "member");
          assert.strictEqual((yield* storedRow(team.workspaceId, team.admin))?.role, "admin");
        }),
      ),
    timeout,
  );
});

/** Every change to another person, by `actor` to `target`. */
const everyChange = (actor: WorkspaceMember, target: string) => [
  changeMemberRole(actor, target, "guest").pipe(Effect.asVoid),
  setGuestAccessEnd(actor, target, null).pipe(Effect.asVoid),
  removeWorkspaceMember(actor, target).pipe(Effect.asVoid),
];

describe("a target user id Postgres cannot hold", () => {
  it.live(
    "matches nobody, like an unknown id, without failing the query",
    () =>
      atLocalDatabase(
        Effect.gen(function* () {
          const team = yield* makeTeam;
          for (const target of ["\u0000", "a\u0000b", `${team.member}\u0000`]) {
            for (const userId of [team.member, team.guest]) {
              for (const change of everyChange(yield* team.memberOf(userId), target)) {
                assert.instanceOf(yield* Effect.flip(change), WorkspaceRoleNotAllowed);
              }
            }
            for (const change of everyChange(yield* team.memberOf(team.owner), target)) {
              assert.instanceOf(yield* Effect.flip(change), WorkspaceMemberNotFound);
            }
          }

          // An acting person removed meanwhile is still refused first.
          const staleAdmin = yield* team.memberOf(team.admin);
          yield* removeWorkspaceMember(yield* team.memberOf(team.owner), team.admin);
          for (const change of everyChange(staleAdmin, "a\u0000b")) {
            assert.instanceOf(yield* Effect.flip(change), NotAWorkspaceMember);
          }
          assert.strictEqual((yield* storedRow(team.workspaceId, team.member))?.role, "member");
        }),
      ),
    timeout,
  );
});
