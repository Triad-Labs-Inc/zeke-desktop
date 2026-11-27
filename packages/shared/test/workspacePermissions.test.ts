import { assert, describe, it } from "@effect/vitest";
import { Schema } from "effect";
import {
  canAddAgents,
  canChangeMemberRole,
  canCreateInvite,
  canLeaveWorkspace,
  canManageInvites,
  canManageMembers,
  canRemoveMember,
  canRenameWorkspace,
  canSeeMembers,
  canSetGuestAccessEnd,
  GrantableRole,
  isSingleUseInvite,
  type WorkspaceRole,
} from "../src/index.ts";

/**
 * Every cell of the permission table. Each expected table is written out in
 * full, so a change to a rule shows up here as a changed line.
 */

const roles: ReadonlyArray<WorkspaceRole> = ["owner", "admin", "member", "guest"];

/** One role's answer per role, in the order of `roles`. */
type ByRole = Readonly<Record<WorkspaceRole, boolean>>;

/** `check`'s answer for each role, to compare with a whole expected row. */
const answers = (check: (role: WorkspaceRole) => boolean): ByRole => ({
  owner: check("owner"),
  admin: check("admin"),
  member: check("member"),
  guest: check("guest"),
});

const actor = (role: WorkspaceRole) => ({ userId: "actor", role });
const target = (role: WorkspaceRole) => ({ userId: "target", role });

describe("the one-role permissions", () => {
  it("rename: the owner only", () => {
    assert.deepStrictEqual(answers(canRenameWorkspace), {
      owner: true,
      admin: false,
      member: false,
      guest: false,
    });
  });

  it("see the members list: everyone", () => {
    assert.deepStrictEqual(answers(canSeeMembers), {
      owner: true,
      admin: true,
      member: true,
      guest: true,
    });
  });

  it("manage members, and see and revoke invites: the owner and admins", () => {
    const expected = { owner: true, admin: true, member: false, guest: false };
    assert.deepStrictEqual(answers(canManageMembers), expected);
    assert.deepStrictEqual(answers(canManageInvites), expected);
  });

  it("leave: anyone but the owner", () => {
    assert.deepStrictEqual(answers(canLeaveWorkspace), {
      owner: false,
      admin: true,
      member: true,
      guest: true,
    });
  });

  it("add agents: anyone but a guest", () => {
    assert.deepStrictEqual(answers(canAddAgents), {
      owner: true,
      admin: true,
      member: true,
      guest: false,
    });
  });
});

describe("canCreateInvite", () => {
  // Rows: who creates. Columns: the role the link gives, which is never
  // `owner`: the type leaves it out.
  const expected: Readonly<Record<WorkspaceRole, Readonly<Record<GrantableRole, boolean>>>> = {
    owner: { admin: true, member: true, guest: true },
    admin: { admin: false, member: true, guest: true },
    member: { admin: false, member: false, guest: false },
    guest: { admin: false, member: false, guest: false },
  };
  it("lets the owner create admin links, and the owner and admins member and guest links", () => {
    for (const creator of roles) {
      assert.deepStrictEqual(
        {
          admin: canCreateInvite(creator, "admin"),
          member: canCreateInvite(creator, "member"),
          guest: canCreateInvite(creator, "guest"),
        },
        expected[creator],
        creator,
      );
    }
  });

  it("has no way to ask for an owner link: the role Schema refuses it", () => {
    assert.isFalse(Schema.is(GrantableRole)("owner"));
  });
});

describe("isSingleUseInvite", () => {
  it("spends admin and guest links on their first use, never member links", () => {
    assert.isTrue(isSingleUseInvite("admin"));
    assert.isFalse(isSingleUseInvite("member"));
    assert.isTrue(isSingleUseInvite("guest"));
  });
});

describe("canChangeMemberRole", () => {
  // For each acting role: the target's current role, then the new role.
  const expected: Readonly<Record<WorkspaceRole, Readonly<Record<WorkspaceRole, ByRole>>>> = {
    owner: {
      owner: { owner: false, admin: false, member: false, guest: false },
      admin: { owner: false, admin: true, member: true, guest: true },
      member: { owner: false, admin: true, member: true, guest: true },
      guest: { owner: false, admin: true, member: true, guest: true },
    },
    admin: {
      owner: { owner: false, admin: false, member: false, guest: false },
      admin: { owner: false, admin: false, member: false, guest: false },
      member: { owner: false, admin: false, member: true, guest: true },
      guest: { owner: false, admin: false, member: true, guest: true },
    },
    member: {
      owner: { owner: false, admin: false, member: false, guest: false },
      admin: { owner: false, admin: false, member: false, guest: false },
      member: { owner: false, admin: false, member: false, guest: false },
      guest: { owner: false, admin: false, member: false, guest: false },
    },
    guest: {
      owner: { owner: false, admin: false, member: false, guest: false },
      admin: { owner: false, admin: false, member: false, guest: false },
      member: { owner: false, admin: false, member: false, guest: false },
      guest: { owner: false, admin: false, member: false, guest: false },
    },
  };

  it("follows the table for someone else", () => {
    for (const actorRole of roles) {
      for (const targetRole of roles) {
        assert.deepStrictEqual(
          answers((newRole) =>
            canChangeMemberRole({ actor: actor(actorRole), target: target(targetRole), newRole }),
          ),
          expected[actorRole][targetRole],
          `${actorRole} changing ${targetRole}`,
        );
      }
    }
  });

  it("never lets anyone change their own role", () => {
    for (const role of roles) {
      for (const newRole of roles) {
        const self = { userId: "same", role };
        assert.isFalse(canChangeMemberRole({ actor: self, target: self, newRole }));
      }
    }
  });
});

describe("canRemoveMember", () => {
  // Rows: who removes. Columns: the role of who is removed.
  const expected: Readonly<Record<WorkspaceRole, ByRole>> = {
    owner: { owner: false, admin: true, member: true, guest: true },
    admin: { owner: false, admin: false, member: true, guest: true },
    member: { owner: false, admin: false, member: false, guest: false },
    guest: { owner: false, admin: false, member: false, guest: false },
  };

  it("follows the table for someone else", () => {
    for (const actorRole of roles) {
      assert.deepStrictEqual(
        answers((targetRole) =>
          canRemoveMember({ actor: actor(actorRole), target: target(targetRole) }),
        ),
        expected[actorRole],
        actorRole,
      );
    }
  });

  it("never lets anyone remove themselves", () => {
    for (const role of roles) {
      const self = { userId: "same", role };
      assert.isFalse(canRemoveMember({ actor: self, target: self }));
    }
  });
});

describe("canSetGuestAccessEnd", () => {
  // Rows: who sets it. Columns: the role of whose date it is.
  const expected: Readonly<Record<WorkspaceRole, ByRole>> = {
    owner: { owner: false, admin: false, member: false, guest: true },
    admin: { owner: false, admin: false, member: false, guest: true },
    member: { owner: false, admin: false, member: false, guest: false },
    guest: { owner: false, admin: false, member: false, guest: false },
  };

  it("lets the owner and admins set a guest's date, and nobody anyone else's", () => {
    for (const actorRole of roles) {
      assert.deepStrictEqual(
        answers((targetRole) =>
          canSetGuestAccessEnd({ actor: actor(actorRole), target: target(targetRole) }),
        ),
        expected[actorRole],
        actorRole,
      );
    }
  });

  it("never lets anyone set their own", () => {
    for (const role of roles) {
      const self = { userId: "same", role };
      assert.isFalse(canSetGuestAccessEnd({ actor: self, target: self }));
    }
  });
});
