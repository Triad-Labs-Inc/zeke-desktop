import { assert, describe, it } from "@effect/vitest";
import { Schema } from "effect";
import {
  canAddAgents,
  canAddPeopleToConversation,
  canAddToChannel,
  archiveActionOf,
  canArchiveChannel,
  canBrowseChannels,
  canChangeMemberRole,
  canCreateChannels,
  canConverse,
  canCreateInvite,
  canInvitePeople,
  canHideConversation,
  canJoinChannel,
  canLeaveChannel,
  canChangeLinkPreviews,
  canManagePublicDocLinks,
  canChangeMessageRetention,
  canDeleteMessage,
  canDeleteWorkspace,
  canRemoveLinkPreview,
  deleteAsOf,
  canEditChannelDescription,
  canEditMessage,
  canLeaveWorkspace,
  canManageInvites,
  canManageSlack,
  canMatchSlackPeople,
  canSeeSlackPeople,
  canManageMembers,
  canPostInChannel,
  canPostInConversation,
  canReadChannel,
  canRemoveFromChannel,
  canRemoveMember,
  canRenameChannel,
  canRenameWorkspace,
  canSeeChannel,
  canSeeMembers,
  canShareDocWithPerson,
  canSetGuestAccessEnd,
  canTransferWorkspaceOwnership,
  canUnarchiveChannel,
  conversationPeopleLimit,
  GrantableRole,
  type ChannelVisibility,
  isAlwaysInGeneral,
  isSingleUseInvite,
  slackMessageRefusal,
  type PersonForConversation,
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

  it("delete workspace: the owner and admins", () => {
    assert.deepStrictEqual(answers(canDeleteWorkspace), {
      owner: true,
      admin: true,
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

  it("connect and disconnect Slack: the owner and admins", () => {
    assert.deepStrictEqual(answers(canManageSlack), {
      owner: true,
      admin: true,
      member: false,
      guest: false,
    });
  });

  it("see the people read from Slack: everyone but guests", () => {
    assert.deepStrictEqual(answers(canSeeSlackPeople), {
      owner: true,
      admin: true,
      member: true,
      guest: false,
    });
  });

  it("choose how long messages are kept: the owner and admins", () => {
    assert.deepStrictEqual(answers(canChangeMessageRetention), {
      owner: true,
      admin: true,
      member: false,
      guest: false,
    });
  });

  it("match Slack people by hand: the owner and admins", () => {
    assert.deepStrictEqual(answers(canMatchSlackPeople), {
      owner: true,
      admin: true,
      member: false,
      guest: false,
    });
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

describe("canInvitePeople", () => {
  it("lets only the owner and admins invite anyone", () => {
    assert.deepStrictEqual(Object.fromEntries(roles.map((role) => [role, canInvitePeople(role)])), {
      owner: true,
      admin: true,
      member: false,
      guest: false,
    });
  });
});

describe("isSingleUseInvite", () => {
  it("spends admin, guest, Slack-person and email invites on their first use", () => {
    assert.isTrue(isSingleUseInvite("admin"));
    assert.isFalse(isSingleUseInvite("member"));
    assert.isTrue(isSingleUseInvite("guest"));
    assert.isTrue(isSingleUseInvite("member", true));
    assert.isTrue(isSingleUseInvite("member", false, true));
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

describe("the one-role channel permissions", () => {
  it("always in general: anyone but a guest", () => {
    assert.deepStrictEqual(answers(isAlwaysInGeneral), {
      owner: true,
      admin: true,
      member: true,
      guest: false,
    });
  });

  it("create channels and browse the public ones: anyone but a guest", () => {
    const expected = { owner: true, admin: true, member: true, guest: false };
    assert.deepStrictEqual(answers(canCreateChannels), expected);
    assert.deepStrictEqual(answers(canBrowseChannels), expected);
  });
});

const visibilities: ReadonlyArray<ChannelVisibility> = ["public", "private"];

describe("canSeeChannel", () => {
  // For each visibility, then whether the person is in the channel.
  const expected: Readonly<
    Record<ChannelVisibility, Readonly<Record<"inChannel" | "notInChannel", ByRole>>>
  > = {
    public: {
      inChannel: { owner: true, admin: true, member: true, guest: true },
      notInChannel: { owner: true, admin: true, member: true, guest: false },
    },
    private: {
      inChannel: { owner: true, admin: true, member: true, guest: true },
      notInChannel: { owner: false, admin: false, member: false, guest: false },
    },
  };

  it("shows a channel to the people in it, and a public one to anyone but a guest", () => {
    for (const visibility of visibilities) {
      for (const isInChannel of [true, false]) {
        assert.deepStrictEqual(
          answers((role) => canSeeChannel({ role, visibility, isInChannel })),
          expected[visibility][isInChannel ? "inChannel" : "notInChannel"],
          `${visibility}, in it: ${isInChannel}`,
        );
      }
    }
  });
});

describe("canJoinChannel", () => {
  it("lets anyone but a guest join a public channel, and nobody a private one", () => {
    assert.deepStrictEqual(
      answers((role) =>
        canJoinChannel({ kind: "channel", role, visibility: "public", isArchived: false }),
      ),
      { owner: true, admin: true, member: true, guest: false },
    );
    assert.deepStrictEqual(
      answers((role) =>
        canJoinChannel({ kind: "channel", role, visibility: "private", isArchived: false }),
      ),
      { owner: false, admin: false, member: false, guest: false },
    );
  });

  it("lets nobody join an archived channel", () => {
    assert.deepStrictEqual(
      answers((role) =>
        canJoinChannel({ kind: "channel", role, visibility: "public", isArchived: true }),
      ),
      { owner: false, admin: false, member: false, guest: false },
    );
    assert.deepStrictEqual(
      answers((role) =>
        canJoinChannel({ kind: "channel", role, visibility: "public", isArchived: false }),
      ),
      { owner: true, admin: true, member: true, guest: false },
    );
  });
});

describe("canAddToChannel", () => {
  // Rows: who adds, while in the channel. Columns: the role of who is added.
  const expected: Readonly<Record<WorkspaceRole, ByRole>> = {
    owner: { owner: true, admin: true, member: true, guest: true },
    admin: { owner: true, admin: true, member: true, guest: true },
    member: { owner: true, admin: true, member: true, guest: false },
    guest: { owner: false, admin: false, member: false, guest: false },
  };

  it("follows the table for someone in the channel", () => {
    for (const actorRole of roles) {
      assert.deepStrictEqual(
        answers((targetRole) =>
          canAddToChannel({
            kind: "channel",
            actor: { role: actorRole, isInChannel: true },
            targetRole,
            isArchived: false,
          }),
        ),
        expected[actorRole],
        actorRole,
      );
    }
  });

  it("lets nobody add people to a channel they are not in", () => {
    for (const actorRole of roles) {
      for (const targetRole of roles) {
        assert.isFalse(
          canAddToChannel({
            kind: "channel",
            actor: { role: actorRole, isInChannel: false },
            targetRole,
            isArchived: false,
          }),
        );
      }
    }
  });

  it("lets nobody add people to an archived channel", () => {
    for (const actorRole of roles) {
      for (const targetRole of roles) {
        assert.isFalse(
          canAddToChannel({
            kind: "channel",
            actor: { role: actorRole, isInChannel: true },
            targetRole,
            isArchived: true,
          }),
        );
      }
    }
  });
});

describe("canLeaveChannel", () => {
  it("lets anyone leave any channel but general", () => {
    assert.isTrue(canLeaveChannel({ kind: "channel", isGeneral: false }));
    assert.isFalse(canLeaveChannel({ kind: "channel", isGeneral: true }));
  });
});

/** A person acting on a channel: in it or not, its creator or not. */
const inChannel = (role: WorkspaceRole, isInChannel: boolean, isCreator: boolean) => ({
  userId: "actor",
  role,
  isInChannel,
  isCreator,
});

/** Each way of being related to a channel, named for the failure messages. */
const relations = [
  { name: "creator in it", isInChannel: true, isCreator: true },
  { name: "in it", isInChannel: true, isCreator: false },
  { name: "creator not in it", isInChannel: false, isCreator: true },
  { name: "not in it", isInChannel: false, isCreator: false },
] as const;

type Relation = (typeof relations)[number]["name"];

describe("canRenameChannel", () => {
  // Rows: how the actor relates to the channel. Columns: their workspace role.
  const expected: Readonly<Record<Relation, ByRole>> = {
    "creator in it": { owner: true, admin: true, member: true, guest: false },
    "in it": { owner: true, admin: true, member: false, guest: false },
    "creator not in it": { owner: false, admin: false, member: false, guest: false },
    "not in it": { owner: false, admin: false, member: false, guest: false },
  };

  it("lets the creator, owners and admins in the channel rename it, but no guest", () => {
    for (const relation of relations) {
      assert.deepStrictEqual(
        answers((role) =>
          canRenameChannel({
            kind: "channel",
            actor: inChannel(role, relation.isInChannel, relation.isCreator),
            isGeneral: false,
            isArchived: false,
          }),
        ),
        expected[relation.name],
        relation.name,
      );
    }
  });

  it("lets nobody rename general or an archived channel", () => {
    for (const role of roles) {
      for (const relation of relations) {
        const person = inChannel(role, relation.isInChannel, relation.isCreator);
        assert.isFalse(
          canRenameChannel({ kind: "channel", actor: person, isGeneral: true, isArchived: false }),
        );
        assert.isFalse(
          canRenameChannel({ kind: "channel", actor: person, isGeneral: false, isArchived: true }),
        );
      }
    }
  });
});

/** Who runs a channel: the creator in it, and owners and admins in it, never a guest. */
const runsChannelTable: Readonly<Record<Relation, ByRole>> = {
  "creator in it": { owner: true, admin: true, member: true, guest: false },
  "in it": { owner: true, admin: true, member: false, guest: false },
  "creator not in it": { owner: false, admin: false, member: false, guest: false },
  "not in it": { owner: false, admin: false, member: false, guest: false },
};

describe("canEditChannelDescription", () => {
  it("lets whoever runs the channel edit its description, general included", () => {
    // The rule takes no `isGeneral`: owners and admins describe general too.
    for (const relation of relations) {
      assert.deepStrictEqual(
        answers((role) =>
          canEditChannelDescription({
            kind: "channel",
            actor: inChannel(role, relation.isInChannel, relation.isCreator),
            isArchived: false,
          }),
        ),
        runsChannelTable[relation.name],
        relation.name,
      );
    }
  });

  it("lets nobody edit the description of an archived channel or a conversation", () => {
    for (const role of roles) {
      for (const relation of relations) {
        const person = inChannel(role, relation.isInChannel, relation.isCreator);
        assert.isFalse(
          canEditChannelDescription({ kind: "channel", actor: person, isArchived: true }),
        );
        assert.isFalse(
          canEditChannelDescription({ kind: "conversation", actor: person, isArchived: false }),
        );
      }
    }
  });
});

describe("canArchiveChannel", () => {
  it("lets whoever runs the channel archive it", () => {
    for (const relation of relations) {
      assert.deepStrictEqual(
        answers((role) =>
          canArchiveChannel({
            kind: "channel",
            actor: inChannel(role, relation.isInChannel, relation.isCreator),
            isGeneral: false,
            isArchived: false,
            isSyncedWithSlack: false,
          }),
        ),
        runsChannelTable[relation.name],
        relation.name,
      );
    }
  });

  it("never archives a channel synced with Slack", () => {
    for (const role of roles) {
      for (const relation of relations) {
        assert.isFalse(
          canArchiveChannel({
            kind: "channel",
            actor: inChannel(role, relation.isInChannel, relation.isCreator),
            isGeneral: false,
            isArchived: false,
            isSyncedWithSlack: true,
          }),
        );
      }
    }
  });

  it("never archives general, an archived channel, or a conversation", () => {
    for (const role of roles) {
      for (const relation of relations) {
        const person = inChannel(role, relation.isInChannel, relation.isCreator);
        assert.isFalse(
          canArchiveChannel({
            kind: "channel",
            actor: person,
            isGeneral: true,
            isArchived: false,
            isSyncedWithSlack: false,
          }),
        );
        assert.isFalse(
          canArchiveChannel({
            kind: "channel",
            actor: person,
            isGeneral: false,
            isArchived: true,
            isSyncedWithSlack: false,
          }),
        );
        assert.isFalse(
          canArchiveChannel({
            kind: "conversation",
            actor: person,
            isGeneral: false,
            isArchived: false,
            isSyncedWithSlack: false,
          }),
        );
      }
    }
  });
});

describe("canUnarchiveChannel", () => {
  it("lets whoever runs a private archived channel unarchive it", () => {
    for (const relation of relations) {
      assert.deepStrictEqual(
        answers((role) =>
          canUnarchiveChannel({
            kind: "channel",
            actor: inChannel(role, relation.isInChannel, relation.isCreator),
            visibility: "private",
            isGeneral: false,
            isArchived: true,
          }),
        ),
        runsChannelTable[relation.name],
        relation.name,
      );
    }
  });

  it("also lets owners and admins who are not in a public archived channel unarchive it", () => {
    const expected: Readonly<Record<Relation, ByRole>> = {
      "creator in it": { owner: true, admin: true, member: true, guest: false },
      "in it": { owner: true, admin: true, member: false, guest: false },
      "creator not in it": { owner: true, admin: true, member: false, guest: false },
      "not in it": { owner: true, admin: true, member: false, guest: false },
    };
    for (const relation of relations) {
      assert.deepStrictEqual(
        answers((role) =>
          canUnarchiveChannel({
            kind: "channel",
            actor: inChannel(role, relation.isInChannel, relation.isCreator),
            visibility: "public",
            isGeneral: false,
            isArchived: true,
          }),
        ),
        expected[relation.name],
        relation.name,
      );
    }
  });

  it("never unarchives an active channel, general, or a conversation", () => {
    for (const role of roles) {
      const person = inChannel(role, true, true);
      for (const visibility of ["public", "private"] as const) {
        assert.isFalse(
          canUnarchiveChannel({
            kind: "channel",
            actor: person,
            visibility,
            isGeneral: false,
            isArchived: false,
          }),
        );
        assert.isFalse(
          canUnarchiveChannel({
            kind: "channel",
            actor: person,
            visibility,
            isGeneral: true,
            isArchived: true,
          }),
        );
        assert.isFalse(
          canUnarchiveChannel({
            kind: "conversation",
            actor: person,
            visibility,
            isGeneral: false,
            isArchived: true,
          }),
        );
      }
    }
  });
});

describe("archiveActionOf", () => {
  const owner = inChannel("owner", true, false);
  const rule = {
    kind: "channel",
    actor: owner,
    visibility: "public",
    isGeneral: false,
    isArchived: false,
    isSyncedWithSlack: false,
  } as const;

  it("archives an active channel and unarchives an archived one", () => {
    assert.strictEqual(archiveActionOf(rule), "archive");
    assert.strictEqual(archiveActionOf({ ...rule, isArchived: true }), "unarchive");
  });

  it("offers nothing for a synced active channel, general, or someone who does not run it", () => {
    assert.isNull(archiveActionOf({ ...rule, isSyncedWithSlack: true }));
    assert.isNull(archiveActionOf({ ...rule, isGeneral: true }));
    assert.isNull(archiveActionOf({ ...rule, actor: inChannel("member", true, false) }));
  });

  it("still unarchives an archived channel whatever its Slack state says", () => {
    assert.strictEqual(
      archiveActionOf({ ...rule, isArchived: true, isSyncedWithSlack: true }),
      "unarchive",
    );
  });
});

describe("canRemoveFromChannel", () => {
  // Rows: how the actor relates to the channel. Columns: their workspace
  // role. The target's role does not matter outside general.
  const expected: Readonly<Record<Relation, ByRole>> = {
    "creator in it": { owner: true, admin: true, member: true, guest: false },
    "in it": { owner: true, admin: true, member: false, guest: false },
    "creator not in it": { owner: false, admin: false, member: false, guest: false },
    "not in it": { owner: false, admin: false, member: false, guest: false },
  };

  it("lets the creator, owners and admins in the channel remove anyone else", () => {
    for (const relation of relations) {
      for (const targetRole of roles) {
        assert.deepStrictEqual(
          answers((role) =>
            canRemoveFromChannel({
              kind: "channel",
              actor: inChannel(role, relation.isInChannel, relation.isCreator),
              target: target(targetRole),
              isGeneral: false,
            }),
          ),
          expected[relation.name],
          `${relation.name}, removing a ${targetRole}`,
        );
      }
    }
  });

  it("removes only guests from general", () => {
    // An owner in general, which the owner always is.
    const owner = inChannel("owner", true, true);
    assert.deepStrictEqual(
      answers((targetRole) =>
        canRemoveFromChannel({
          kind: "channel",
          actor: owner,
          target: target(targetRole),
          isGeneral: true,
        }),
      ),
      { owner: false, admin: false, member: false, guest: true },
    );
  });

  it("never lets anyone remove themselves", () => {
    for (const role of roles) {
      for (const isGeneral of [true, false]) {
        const self = { userId: "same", role, isInChannel: true, isCreator: true };
        assert.isFalse(
          canRemoveFromChannel({
            kind: "channel",
            actor: self,
            target: { userId: "same", role },
            isGeneral,
          }),
        );
      }
    }
  });
});

describe("canReadChannel", () => {
  // For each visibility, then whether the person is in the channel.
  const expected: Readonly<
    Record<ChannelVisibility, Readonly<Record<"inChannel" | "notInChannel", ByRole>>>
  > = {
    public: {
      inChannel: { owner: true, admin: true, member: true, guest: true },
      notInChannel: { owner: true, admin: true, member: true, guest: false },
    },
    private: {
      inChannel: { owner: true, admin: true, member: true, guest: true },
      notInChannel: { owner: false, admin: false, member: false, guest: false },
    },
  };

  it("lets the people in a channel read it, and anyone but a guest read a public one", () => {
    for (const visibility of visibilities) {
      for (const isInChannel of [true, false]) {
        assert.deepStrictEqual(
          answers((role) => canReadChannel({ role, visibility, isInChannel })),
          expected[visibility][isInChannel ? "inChannel" : "notInChannel"],
          `${visibility}, in it: ${isInChannel}`,
        );
      }
    }
  });
});

describe("canPostInChannel", () => {
  it("lets whoever is in a channel post, and nobody else", () => {
    assert.isTrue(canPostInChannel({ isInChannel: true, isArchived: false }));
    assert.isFalse(canPostInChannel({ isInChannel: false, isArchived: false }));
  });

  it("lets nobody post in an archived channel", () => {
    assert.isFalse(canPostInChannel({ isInChannel: true, isArchived: true }));
    assert.isFalse(canPostInChannel({ isInChannel: false, isArchived: true }));
  });
});

describe("canEditMessage", () => {
  it("lets only the author edit, and only while they are in the channel, whatever their role", () => {
    assert.isTrue(canEditMessage({ isAuthor: true, isInChannel: true, isArchived: false }));
    assert.isFalse(canEditMessage({ isAuthor: true, isInChannel: false, isArchived: false }));
    assert.isFalse(canEditMessage({ isAuthor: false, isInChannel: true, isArchived: false }));
    assert.isFalse(canEditMessage({ isAuthor: false, isInChannel: false, isArchived: false }));
    assert.isFalse(canEditMessage({ isAuthor: true, isInChannel: true, isArchived: true }));
  });
});

describe("canDeleteMessage", () => {
  it("lets the author delete, whatever their role or the place", () => {
    for (const role of roles) {
      for (const kind of ["channel", "conversation"] as const) {
        assert.isTrue(canDeleteMessage({ isAuthor: true, role, kind }), `${role} ${kind}`);
      }
    }
  });

  it("lets owners and admins delete anyone's message in a channel, never in a conversation", () => {
    assert.isTrue(canDeleteMessage({ isAuthor: false, role: "owner", kind: "channel" }));
    assert.isTrue(canDeleteMessage({ isAuthor: false, role: "admin", kind: "channel" }));
    assert.isFalse(canDeleteMessage({ isAuthor: false, role: "member", kind: "channel" }));
    assert.isFalse(canDeleteMessage({ isAuthor: false, role: "guest", kind: "channel" }));
    for (const role of roles) {
      assert.isFalse(canDeleteMessage({ isAuthor: false, role, kind: "conversation" }), role);
    }
  });
});

describe("canRemoveLinkPreview", () => {
  it("lets only the author who may still post there remove a preview, never of a message from Slack", () => {
    assert.isTrue(
      canRemoveLinkPreview({
        isAuthor: true,
        isInChannel: true,
        isArchived: false,
        fromSlack: false,
      }),
    );
    assert.isFalse(
      canRemoveLinkPreview({
        isAuthor: true,
        isInChannel: false,
        isArchived: false,
        fromSlack: false,
      }),
    );
    assert.isFalse(
      canRemoveLinkPreview({
        isAuthor: false,
        isInChannel: true,
        isArchived: false,
        fromSlack: false,
      }),
    );
    assert.isFalse(
      canRemoveLinkPreview({
        isAuthor: true,
        isInChannel: true,
        isArchived: false,
        fromSlack: true,
      }),
    );
    assert.isFalse(
      canRemoveLinkPreview({
        isAuthor: false,
        isInChannel: false,
        isArchived: false,
        fromSlack: true,
      }),
    );
  });
});

describe("canChangeLinkPreviews", () => {
  it("lets owners and admins turn the workspace's previews on or off", () => {
    assert.deepStrictEqual(
      roles.map((role) => [role, canChangeLinkPreviews(role)]),
      [
        ["owner", true],
        ["admin", true],
        ["member", false],
        ["guest", false],
      ],
    );
  });
});

describe("canManagePublicDocLinks", () => {
  it("lets owners and admins see and turn off the workspace's public doc links", () => {
    assert.deepStrictEqual(
      roles.map((role) => [role, canManagePublicDocLinks(role)]),
      [
        ["owner", true],
        ["admin", true],
        ["member", false],
        ["guest", false],
      ],
    );
  });
});

describe("deleteAsOf", () => {
  const written = { canEdit: false, deleted: false, event: null };
  it("is own for a message the person may edit, whether or not they moderate", () => {
    assert.strictEqual(deleteAsOf({ ...written, canEdit: true }, false), "own");
    assert.strictEqual(deleteAsOf({ ...written, canEdit: true }, true), "own");
  });

  it("is moderator for someone else's written message only where the person moderates", () => {
    assert.strictEqual(deleteAsOf(written, true), "moderator");
    assert.isNull(deleteAsOf(written, false));
    assert.isNull(deleteAsOf({ ...written, deleted: true }, true));
    assert.isNull(deleteAsOf({ ...written, event: { people: [] } }, true));
  });

  it("is only its own Slack author's for a message from Slack, never a moderator's", () => {
    assert.isNull(deleteAsOf({ ...written, fromSlack: true }, true));
    assert.strictEqual(deleteAsOf({ ...written, canEdit: true, fromSlack: true }, true), "own");
  });
});

describe("slackMessageRefusal", () => {
  it("names no one change, since it refuses edits, deletes and reactions alike", () => {
    assert.strictEqual(slackMessageRefusal, "This message came from Slack. Change it in Slack.");
  });
});

describe("the channel actions on a conversation", () => {
  it("are refused to everyone, whatever their role or relation", () => {
    for (const role of roles) {
      assert.isFalse(
        canJoinChannel({ kind: "conversation", role, visibility: "private", isArchived: false }),
      );
      assert.isFalse(canLeaveChannel({ kind: "conversation", isGeneral: false }));
      for (const relation of relations) {
        const inIt = inChannel(role, relation.isInChannel, relation.isCreator);
        assert.isFalse(
          canRenameChannel({
            kind: "conversation",
            actor: inIt,
            isGeneral: false,
            isArchived: false,
          }),
        );
        for (const targetRole of roles) {
          assert.isFalse(
            canAddToChannel({ kind: "conversation", actor: inIt, targetRole, isArchived: false }),
          );
          assert.isFalse(
            canRemoveFromChannel({
              kind: "conversation",
              actor: inIt,
              target: target(targetRole),
              isGeneral: false,
            }),
          );
        }
      }
    }
  });
});

/** A person for `canConverse`, in the channels named. */
const person = (
  userId: string,
  role: WorkspaceRole,
  channelIds: ReadonlyArray<string> = [],
): PersonForConversation => ({ userId, role, channelIds });

describe("canConverse", () => {
  it("lets any two non-guests converse, whatever their channels", () => {
    for (const first of ["owner", "admin", "member"] as const) {
      for (const second of ["owner", "admin", "member"] as const) {
        assert.isTrue(
          canConverse([person("a", first), person("b", second)]),
          `${first}, ${second}`,
        );
      }
    }
  });

  it("lets a guest converse only with people who share a channel with them, whoever starts it", () => {
    for (const role of roles) {
      const sharing = [person("guest", "guest", ["c1"]), person("other", role, ["c1", "c2"])];
      assert.isTrue(canConverse(sharing), role);
      assert.isTrue(canConverse(sharing.toReversed()), role);
      const apart = [person("guest", "guest", ["c1"]), person("other", role, ["c2"])];
      assert.isFalse(canConverse(apart), role);
      assert.isFalse(canConverse(apart.toReversed()), role);
    }
  });

  it("refuses a group with one guest pair that shares nothing", () => {
    assert.isTrue(
      canConverse([
        person("guest", "guest", ["c1", "c2"]),
        person("a", "member", ["c1"]),
        person("b", "member", ["c2"]),
      ]),
    );
    // The two members share nothing, which is fine: neither is a guest.
    assert.isFalse(
      canConverse([
        person("guest", "guest", ["c1"]),
        person("a", "member", ["c1"]),
        person("b", "member", ["c2"]),
      ]),
    );
    assert.isFalse(
      canConverse([
        person("g1", "guest", ["c1"]),
        person("g2", "guest", ["c1", "c2"]),
        person("g3", "guest", ["c2"]),
      ]),
    );
  });

  it("allows one to nine people: notes, for a guest too, and no empty or larger set", () => {
    assert.isTrue(canConverse([person("guest", "guest")]));
    assert.isFalse(canConverse([]));
    const crowd = (size: number) =>
      Array.from({ length: size }, (_, index) => person(`p${index}`, "member"));
    assert.strictEqual(conversationPeopleLimit, 9);
    assert.isTrue(canConverse(crowd(9)));
    assert.isFalse(canConverse(crowd(10)));
  });
});

describe("the rules of one conversation", () => {
  it("add people and hide: anyone in it, never in one's notes or conversations with Slack-only people", () => {
    assert.deepStrictEqual(
      [true, false].map((isNotes) => canAddPeopleToConversation({ isNotes })),
      [false, true],
    );
    assert.isFalse(canAddPeopleToConversation({ isNotes: false, slackPeople: [{ id: "sp-1" }] }));
    assert.isTrue(canAddPeopleToConversation({ isNotes: false, slackPeople: [] }));
    assert.deepStrictEqual(
      [true, false].map((isNotes) => canHideConversation({ isNotes })),
      [false, true],
    );
  });

  it("post: always, but in a plain one-to-one whose other person left the workspace", () => {
    const inWorkspace = { isInWorkspace: true };
    const gone = { isInWorkspace: false };
    assert.isTrue(canPostInConversation({ people: [inWorkspace] }));
    assert.isTrue(canPostInConversation({ people: [inWorkspace, inWorkspace] }));
    assert.isFalse(canPostInConversation({ people: [inWorkspace, gone] }));
    assert.isTrue(canPostInConversation({ people: [inWorkspace, gone], slack: { kind: "im" } }));
    assert.isTrue(
      canPostInConversation({ people: [inWorkspace, gone], slackPeople: [{ id: "sp-1" }] }),
    );
    assert.isTrue(canPostInConversation({ people: [inWorkspace, gone, inWorkspace] }));
    assert.isTrue(canPostInConversation({ people: [inWorkspace, gone, gone] }));
  });
});

describe("canShareDocWithPerson", () => {
  it("lets an owner or admin share with anyone, guests included", () => {
    for (const actorRole of ["owner", "admin"] as const) {
      for (const targetRole of roles) {
        assert.isTrue(
          canShareDocWithPerson({ actorRole, targetRole, shareAChannel: false }),
          `${actorRole}, ${targetRole}`,
        );
      }
    }
  });

  it("lets a member share with any non-guest, and with a guest only through a shared channel", () => {
    for (const targetRole of ["owner", "admin", "member"] as const) {
      assert.isTrue(
        canShareDocWithPerson({ actorRole: "member", targetRole, shareAChannel: false }),
      );
    }
    assert.isFalse(
      canShareDocWithPerson({ actorRole: "member", targetRole: "guest", shareAChannel: false }),
    );
    assert.isTrue(
      canShareDocWithPerson({ actorRole: "member", targetRole: "guest", shareAChannel: true }),
    );
  });

  it("lets a guest share only with people who share a channel with them", () => {
    for (const targetRole of roles) {
      assert.isFalse(
        canShareDocWithPerson({ actorRole: "guest", targetRole, shareAChannel: false }),
        targetRole,
      );
      assert.isTrue(
        canShareDocWithPerson({ actorRole: "guest", targetRole, shareAChannel: true }),
        targetRole,
      );
    }
  });
});

describe("transferring workspace ownership", () => {
  it("allows only the current owner to transfer to another active admin or member", () => {
    assert.isTrue(
      canTransferWorkspaceOwnership({
        actor: actor("owner"),
        target: { ...target("admin"), isActive: true },
      }),
    );
    assert.isTrue(
      canTransferWorkspaceOwnership({
        actor: actor("owner"),
        target: { ...target("member"), isActive: true },
      }),
    );
    assert.isFalse(
      canTransferWorkspaceOwnership({
        actor: actor("owner"),
        target: { ...target("guest"), isActive: true },
      }),
    );
    assert.isFalse(
      canTransferWorkspaceOwnership({
        actor: actor("owner"),
        target: { ...target("admin"), isActive: false },
      }),
    );
    assert.isFalse(
      canTransferWorkspaceOwnership({
        actor: actor("owner"),
        target: { userId: "actor", role: "owner", isActive: true },
      }),
    );
  });

  it("refuses non-owners from transferring ownership", () => {
    for (const actorRole of ["admin", "member", "guest"] as const) {
      for (const targetRole of roles) {
        assert.isFalse(
          canTransferWorkspaceOwnership({
            actor: actor(actorRole),
            target: { ...target(targetRole), isActive: true },
          }),
          `${actorRole} -> ${targetRole}`,
        );
      }
    }
  });
});
