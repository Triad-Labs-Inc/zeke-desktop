import { readdir, readFile } from "node:fs/promises";
import { assert, describe, it } from "@effect/vitest";
import { and, eq, sql } from "drizzle-orm";
import { Effect, Exit } from "effect";
import { drizzleOf } from "../src/Database.ts";
import {
  acceptInvite,
  addChannelMember,
  changeMemberRole,
  ChannelMemberNotFound,
  ChannelNameInUse,
  createChannel,
  createWorkspace,
  createWorkspaceInvite,
  Database,
  findChannelAccess,
  findChannelAccessForUser,
  findWorkspaceMember,
  joinChannel,
  leaveChannel,
  leaveWorkspace,
  listChannelMembers,
  listChannelsOf,
  listPublicChannels,
  NoChannelAccess,
  NotAWorkspaceMember,
  removeChannelMember,
  removeWorkspaceMember,
  renameChannel,
  setGuestAccessEnd,
  WorkspaceMemberNotFound,
  WorkspaceRoleNotAllowed,
} from "../src/index.ts";
import { channelMembers, channels, type WorkspaceRole, workspaceMembers } from "../src/schema.ts";
import { addWorkspaceMemberForTests, deleteGeneralChannelForTests } from "../src/testing.ts";
import { atLocalDatabase, insertUser, timeout } from "./testDatabase.ts";

/**
 * The channel check and the channel operations against the real local
 * Postgres, with several people of every role. Like the member operations,
 * every write re-reads the rows it depends on, so these tests also hand an
 * operation a stale `WorkspaceMember` or `ChannelAccess` and expect the
 * current rows to win.
 */

const inAnHour = () => new Date(Date.now() + 60 * 60_000);
const aMinuteAgo = () => new Date(Date.now() - 60_000);

/**
 * A workspace owned by a new user, with two admins, two members, a guest
 * and an expired guest. Returns everyone's user id and helpers.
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
  const otherMember = yield* add("OtherMember", "member");
  const guest = yield* add("Guest", "guest");
  const expiredGuest = yield* add("Expired", "guest", aMinuteAgo());
  const memberOf = (userId: string) => findWorkspaceMember({ workspaceId: workspace.id, userId });
  const accessOf = (userId: string, channelId: string) =>
    Effect.flatMap(memberOf(userId), (workspaceMember) =>
      findChannelAccess(workspaceMember, channelId),
    );
  /** Creates a channel as `userId` and returns its id. */
  const channel = (userId: string, name: string, visibility: "public" | "private") =>
    Effect.gen(function* () {
      const created = yield* createChannel(yield* memberOf(userId), { name, visibility });
      return created.id;
    });
  const generalId = (yield* listChannelsOf(yield* memberOf(owner)))[0]?.id ?? "";
  return {
    workspaceId: workspace.id,
    owner,
    admin,
    otherAdmin,
    member,
    otherMember,
    guest,
    expiredGuest,
    generalId,
    add,
    memberOf,
    accessOf,
    channel,
  };
});

/**
 * The ids of the channels `userId` has rows in, read straight from the
 * table. Channels of the kind `channel` only: their notes and other
 * conversations are tested in `conversations.test.ts`.
 */
const storedChannelIds = (workspaceId: string, userId: string) =>
  Effect.gen(function* () {
    const drizzle = drizzleOf(yield* Database);
    const rows = yield* drizzle
      .select({ channelId: channelMembers.channelId })
      .from(channelMembers)
      .innerJoin(channels, eq(channels.id, channelMembers.channelId))
      .where(
        and(
          eq(channelMembers.workspaceId, workspaceId),
          eq(channelMembers.userId, userId),
          eq(channels.kind, "channel"),
        ),
      );
    return rows.map((row) => row.channelId).toSorted();
  });

/** Sets a member row's role and end date straight in the table, as if changed meanwhile. */
const setStoredRow = (
  workspaceId: string,
  userId: string,
  values: { readonly role?: WorkspaceRole; readonly accessEndsAt?: Date | null },
) =>
  Effect.gen(function* () {
    const drizzle = drizzleOf(yield* Database);
    yield* drizzle
      .update(workspaceMembers)
      .set(values)
      .where(
        and(eq(workspaceMembers.workspaceId, workspaceId), eq(workspaceMembers.userId, userId)),
      );
  });

/** Asserts that `effect` fails with `NoChannelAccess`, holding only its tag. */
const expectNoAccess = <A, E, R>(effect: Effect.Effect<A, E, R>, label?: string) =>
  Effect.gen(function* () {
    const error = yield* Effect.flip(effect);
    assert.instanceOf(error, NoChannelAccess, label);
    assert.deepStrictEqual(Object.keys(error as object), ["_tag"], label);
  });

describe("general", () => {
  it.live(
    "is created with the workspace, public, with the owner in it",
    () =>
      atLocalDatabase(
        Effect.gen(function* () {
          const ada = yield* insertUser("Ada");
          const created = yield* createWorkspace({ name: "Engines", userId: ada });
          const member = yield* findWorkspaceMember({ workspaceId: created.id, userId: ada });
          const listed = yield* listChannelsOf(member);
          assert.strictEqual(listed.length, 1);
          assert.deepStrictEqual(listed[0], {
            id: listed[0]?.id ?? "",
            name: "general",
            visibility: "public",
            isGeneral: true,
            isInChannel: true,
            isCreator: true,
            memberCount: 1,
            isFavorite: false,
            slack: null,
            messageRetention: { own: null, keep: "forever" },
            description: null,
            archivedAt: null,
            createdAt: listed[0]?.createdAt ?? new Date(0),
            createdByName: "Ada",
          });
        }),
      ),
    timeout,
  );

  it.live(
    "has every owner, admin and member in it, and no guest",
    () =>
      atLocalDatabase(
        Effect.gen(function* () {
          const team = yield* makeTeam;
          for (const userId of [team.owner, team.admin, team.member]) {
            const access = yield* team.accessOf(userId, team.generalId);
            assert.isTrue(access.isInChannel);
            assert.isTrue(access.isGeneral);
          }
          yield* expectNoAccess(team.accessOf(team.guest, team.generalId));
          const members = yield* listChannelMembers(
            yield* team.accessOf(team.owner, team.generalId),
          );
          assert.deepStrictEqual(
            members.map((row) => row.userId).toSorted(),
            [team.owner, team.admin, team.otherAdmin, team.member, team.otherMember].toSorted(),
          );
        }),
      ),
    timeout,
  );

  it.live(
    "is joined through an invite by owners' admins and members, but not by guests",
    () =>
      atLocalDatabase(
        Effect.gen(function* () {
          const team = yield* makeTeam;
          const owner = yield* team.memberOf(team.owner);
          for (const role of ["member", "admin", "guest"] as const) {
            const codeHash = `test-hash-${crypto.randomUUID()}`;
            yield* createWorkspaceInvite(owner, { role, codeHash, guestAccessEndsAt: null });
            const joiner = yield* insertUser(`Joiner-${role}`);
            yield* acceptInvite({ codeHash, userId: joiner });
            assert.deepStrictEqual(
              yield* storedChannelIds(team.workspaceId, joiner),
              role === "guest" ? [] : [team.generalId],
              role,
            );
          }
        }),
      ),
    timeout,
  );

  it.live(
    "is joined by a guest made a member, and kept by a member made a guest",
    () =>
      atLocalDatabase(
        Effect.gen(function* () {
          const team = yield* makeTeam;
          const admin = yield* team.memberOf(team.admin);
          const designId = yield* team.channel(team.member, "design", "private");

          yield* changeMemberRole(admin, team.guest, "member");
          assert.deepStrictEqual(yield* storedChannelIds(team.workspaceId, team.guest), [
            team.generalId,
          ]);

          yield* changeMemberRole(admin, team.member, "guest");
          assert.deepStrictEqual(
            yield* storedChannelIds(team.workspaceId, team.member),
            [team.generalId, designId].toSorted(),
          );
          // As a guest they still see both, and are in both.
          for (const channelId of [team.generalId, designId]) {
            assert.isTrue((yield* team.accessOf(team.member, channelId)).isInChannel);
          }
        }),
      ),
    timeout,
  );

  it.live(
    "cannot be left, renamed or recreated, and only a guest can be removed from it",
    () =>
      atLocalDatabase(
        Effect.gen(function* () {
          const team = yield* makeTeam;
          const ownerAccess = yield* team.accessOf(team.owner, team.generalId);
          yield* addChannelMember(ownerAccess, team.guest);

          for (const userId of [team.owner, team.admin, team.member, team.guest]) {
            const access = yield* team.accessOf(userId, team.generalId);
            assert.instanceOf(yield* Effect.flip(leaveChannel(access)), WorkspaceRoleNotAllowed);
            assert.instanceOf(
              yield* Effect.flip(renameChannel(access, "everyone")),
              WorkspaceRoleNotAllowed,
            );
          }
          const taken = yield* Effect.flip(
            createChannel(yield* team.memberOf(team.member), {
              name: "general",
              visibility: "public",
            }),
          );
          assert.instanceOf(taken, ChannelNameInUse);

          for (const target of [team.admin, team.member]) {
            const error = yield* Effect.flip(removeChannelMember(ownerAccess, target));
            assert.instanceOf(error, WorkspaceRoleNotAllowed);
          }
          yield* removeChannelMember(ownerAccess, team.guest);
          yield* expectNoAccess(team.accessOf(team.guest, team.generalId));
        }),
      ),
    timeout,
  );
});

describe("findChannelAccess", () => {
  it.live(
    "says whether the person is in a public channel or only sees it",
    () =>
      atLocalDatabase(
        Effect.gen(function* () {
          const team = yield* makeTeam;
          const publicId = yield* team.channel(team.member, "news", "public");
          const creator = yield* team.accessOf(team.member, publicId);
          assert.deepStrictEqual(
            {
              workspaceId: creator.workspaceId,
              channelId: creator.channelId,
              userId: creator.userId,
              role: creator.role,
              visibility: creator.visibility,
              isGeneral: creator.isGeneral,
              isCreator: creator.isCreator,
              isInChannel: creator.isInChannel,
            },
            {
              workspaceId: team.workspaceId,
              channelId: publicId,
              userId: team.member,
              role: "member",
              visibility: "public",
              isGeneral: false,
              isCreator: true,
              isInChannel: true,
            },
          );
          for (const userId of [team.owner, team.admin, team.otherMember]) {
            const access = yield* team.accessOf(userId, publicId);
            assert.isFalse(access.isInChannel);
            assert.isFalse(access.isCreator);
          }
          // A guest who was not added does not see a public channel at all.
          yield* expectNoAccess(team.accessOf(team.guest, publicId));
          yield* addChannelMember(creator, team.otherMember);
          const admin = yield* team.accessOf(team.admin, publicId);
          // An admin not in the channel adds nobody; join first.
          yield* joinChannel(admin);
          yield* addChannelMember(yield* team.accessOf(team.admin, publicId), team.guest);
          assert.isTrue((yield* team.accessOf(team.guest, publicId)).isInChannel);
        }),
      ),
    timeout,
  );

  it.live(
    "refuses a private channel to everyone not in it, owners and admins too, like a channel that does not exist",
    () =>
      atLocalDatabase(
        Effect.gen(function* () {
          const team = yield* makeTeam;
          const privateId = yield* team.channel(team.member, "secret", "private");
          assert.isTrue((yield* team.accessOf(team.member, privateId)).isInChannel);
          for (const userId of [team.owner, team.admin, team.otherMember, team.guest]) {
            for (const channelId of [privateId, crypto.randomUUID(), "not-a-uuid", ""]) {
              yield* expectNoAccess(team.accessOf(userId, channelId), `${userId} ${channelId}`);
            }
          }
          // The id in upper case is the same channel to Postgres.
          assert.isTrue((yield* team.accessOf(team.member, privateId.toUpperCase())).isInChannel);
        }),
      ),
    timeout,
  );

  it.live(
    "never reaches another workspace's channel, even for its owner with the real id",
    () =>
      atLocalDatabase(
        Effect.gen(function* () {
          const team = yield* makeTeam;
          const publicId = yield* team.channel(team.member, "news", "public");
          const grace = yield* insertUser("Grace");
          const graces = yield* createWorkspace({ name: "Grace's", userId: grace });
          const graceOwner = yield* findWorkspaceMember({ workspaceId: graces.id, userId: grace });
          for (const channelId of [publicId, team.generalId]) {
            yield* expectNoAccess(findChannelAccess(graceOwner, channelId));
          }
          // And a person outside the workspace never gets a WorkspaceMember to ask with.
          const outside = yield* Effect.flip(
            findWorkspaceMember({ workspaceId: team.workspaceId, userId: grace }),
          );
          assert.instanceOf(outside, NotAWorkspaceMember);
        }),
      ),
    timeout,
  );

  it.live(
    "refuses a guest whose end date passed, and gives their channels back when it is extended",
    () =>
      atLocalDatabase(
        Effect.gen(function* () {
          const team = yield* makeTeam;
          const ownerAccess = yield* team.accessOf(team.owner, team.generalId);
          yield* addChannelMember(ownerAccess, team.guest);
          const staleGuest = yield* team.memberOf(team.guest);
          const staleAccess = yield* findChannelAccess(staleGuest, team.generalId);

          yield* setStoredRow(team.workspaceId, team.guest, { accessEndsAt: aMinuteAgo() });
          const refused = yield* Effect.flip(findChannelAccess(staleGuest, team.generalId));
          assert.instanceOf(refused, NotAWorkspaceMember);
          assert.deepStrictEqual(yield* listChannelsOf(staleGuest), []);
          assert.instanceOf(yield* Effect.flip(leaveChannel(staleAccess)), NotAWorkspaceMember);
          // Not counted and not listed while expired, but their row is kept.
          const general = yield* listChannelMembers(ownerAccess);
          assert.notInclude(
            general.map((row) => row.userId),
            team.guest,
          );
          assert.deepStrictEqual(yield* storedChannelIds(team.workspaceId, team.guest), [
            team.generalId,
          ]);

          yield* setGuestAccessEnd(yield* team.memberOf(team.admin), team.guest, inAnHour());
          const back = yield* listChannelsOf(yield* team.memberOf(team.guest));
          assert.deepStrictEqual(
            back.map((channel) => channel.id),
            [team.generalId],
          );
        }),
      ),
    timeout,
  );

  it.live(
    "refuses a person removed from the workspace or who left it, and their channel rows are gone",
    () =>
      atLocalDatabase(
        Effect.gen(function* () {
          const team = yield* makeTeam;
          const publicId = yield* team.channel(team.member, "news", "public");
          const privateId = yield* team.channel(team.otherMember, "secret", "private");
          const otherAccess = yield* team.accessOf(team.otherMember, privateId);
          yield* addChannelMember(otherAccess, team.member);

          const staleMember = yield* team.memberOf(team.member);
          const staleAccess = yield* findChannelAccess(staleMember, privateId);
          yield* removeWorkspaceMember(yield* team.memberOf(team.admin), team.member);
          for (const channelId of [publicId, privateId, team.generalId]) {
            const error = yield* Effect.flip(findChannelAccess(staleMember, channelId));
            assert.instanceOf(error, NotAWorkspaceMember);
          }
          assert.instanceOf(
            yield* Effect.flip(addChannelMember(staleAccess, team.admin)),
            NotAWorkspaceMember,
          );
          assert.deepStrictEqual(yield* listChannelsOf(staleMember), []);
          assert.deepStrictEqual(yield* storedChannelIds(team.workspaceId, team.member), []);
          // The channel they created stays, with nobody in it.
          const listed = yield* listPublicChannels(yield* team.memberOf(team.owner));
          assert.strictEqual(listed.find((channel) => channel.id === publicId)?.memberCount, 0);

          const staleOther = yield* team.memberOf(team.otherMember);
          yield* leaveWorkspace(staleOther);
          assert.instanceOf(
            yield* Effect.flip(findChannelAccess(staleOther, privateId)),
            NotAWorkspaceMember,
          );
          assert.deepStrictEqual(yield* storedChannelIds(team.workspaceId, team.otherMember), []);
        }),
      ),
    timeout,
  );
});

describe("listChannelsOf and listPublicChannels", () => {
  it.live(
    "list the person's channels general first, then by name, and every public channel to browse",
    () =>
      atLocalDatabase(
        Effect.gen(function* () {
          const team = yield* makeTeam;
          const zebraId = yield* team.channel(team.member, "zebra", "public");
          const alphaId = yield* team.channel(team.member, "alpha", "private");
          const newsId = yield* team.channel(team.admin, "news", "public");
          // Guests are added by an owner or admin in the channel.
          yield* addChannelMember(yield* team.accessOf(team.member, alphaId), team.admin);
          const lateGuest = yield* team.add("LateGuest", "guest");
          for (const userId of [team.guest, lateGuest]) {
            yield* addChannelMember(yield* team.accessOf(team.admin, alphaId), userId);
          }
          yield* setStoredRow(team.workspaceId, lateGuest, { accessEndsAt: aMinuteAgo() });

          const mine = yield* listChannelsOf(yield* team.memberOf(team.member));
          assert.deepStrictEqual(
            mine.map((channel) => [channel.name, channel.isCreator, channel.memberCount]),
            [
              ["general", false, 5],
              // The guest whose end date passed is in it, but not counted.
              ["alpha", true, 3],
              ["zebra", true, 1],
            ],
          );
          assert.isTrue(mine.every((channel) => channel.isInChannel));

          const browsed = yield* listPublicChannels(yield* team.memberOf(team.owner));
          assert.deepStrictEqual(
            browsed.map((channel) => [channel.id, channel.isInChannel]),
            [
              [team.generalId, true],
              [newsId, false],
              [zebraId, false],
            ],
          );

          const guest = yield* team.memberOf(team.guest);
          assert.deepStrictEqual(
            (yield* listChannelsOf(guest)).map((channel) => channel.id),
            [alphaId],
          );
          assert.instanceOf(yield* Effect.flip(listPublicChannels(guest)), WorkspaceRoleNotAllowed);
        }),
      ),
    timeout,
  );
});

describe("createChannel", () => {
  it.live(
    "creates a channel with its creator in it, for anyone but a guest",
    () =>
      atLocalDatabase(
        Effect.gen(function* () {
          const team = yield* makeTeam;
          for (const [userId, name] of [
            [team.owner, "by-owner"],
            [team.admin, "by-admin"],
            [team.member, "by-member"],
          ] as const) {
            const created = yield* createChannel(yield* team.memberOf(userId), {
              name,
              visibility: "private",
            });
            // `channelDetails.test.ts` checks when and by whom.
            const { createdAt: _at, createdByName: _by, ...rest } = created;
            assert.deepStrictEqual(
              { ...rest, id: "" },
              {
                id: "",
                name,
                visibility: "private",
                isGeneral: false,
                isInChannel: true,
                isCreator: true,
                memberCount: 1,
                isFavorite: false,
                slack: null,
                messageRetention: { own: null, keep: "forever" },
                description: null,
                archivedAt: null,
              },
            );
          }
          const byGuest = yield* Effect.flip(
            createChannel(yield* team.memberOf(team.guest), { name: "mine", visibility: "public" }),
          );
          assert.instanceOf(byGuest, WorkspaceRoleNotAllowed);

          // A member made a guest after their WorkspaceMember was read.
          const stale = yield* team.memberOf(team.otherMember);
          yield* setStoredRow(team.workspaceId, team.otherMember, { role: "guest" });
          const demoted = yield* Effect.flip(
            createChannel(stale, { name: "late", visibility: "public" }),
          );
          assert.instanceOf(demoted, WorkspaceRoleNotAllowed);
        }),
      ),
    timeout,
  );

  it.live(
    "refuses a name in use in the workspace, a private channel's included, and allows it in another",
    () =>
      atLocalDatabase(
        Effect.gen(function* () {
          const team = yield* makeTeam;
          yield* team.channel(team.member, "secret", "private");
          const owner = yield* team.memberOf(team.owner);
          for (const visibility of ["public", "private"] as const) {
            const error = yield* Effect.flip(createChannel(owner, { name: "secret", visibility }));
            assert.instanceOf(error, ChannelNameInUse);
          }
          const grace = yield* insertUser("Grace");
          const graces = yield* createWorkspace({ name: "Grace's", userId: grace });
          const graceOwner = yield* findWorkspaceMember({ workspaceId: graces.id, userId: grace });
          const elsewhere = yield* createChannel(graceOwner, {
            name: "secret",
            visibility: "public",
          });
          assert.strictEqual(elsewhere.name, "secret");
        }),
      ),
    timeout,
  );
});

describe("renameChannel", () => {
  it.live(
    "lets the creator, and owners and admins in the channel, rename it",
    () =>
      atLocalDatabase(
        Effect.gen(function* () {
          const team = yield* makeTeam;
          const channelId = yield* team.channel(team.member, "old", "public");
          const renamed = yield* renameChannel(yield* team.accessOf(team.member, channelId), "new");
          assert.strictEqual(renamed.name, "new");
          // The same name again changes nothing.
          yield* renameChannel(yield* team.accessOf(team.member, channelId), "new");

          // Not in it yet: an admin and a plain member are refused.
          for (const userId of [team.admin, team.otherMember]) {
            const error = yield* Effect.flip(
              renameChannel(yield* team.accessOf(userId, channelId), "taken-over"),
            );
            assert.instanceOf(error, WorkspaceRoleNotAllowed);
          }
          for (const userId of [team.admin, team.otherMember]) {
            yield* joinChannel(yield* team.accessOf(userId, channelId));
          }
          const byAdmin = yield* renameChannel(
            yield* team.accessOf(team.admin, channelId),
            "admins",
          );
          assert.strictEqual(byAdmin.name, "admins");
          assert.isFalse(byAdmin.isCreator);
          const byMember = yield* Effect.flip(
            renameChannel(yield* team.accessOf(team.otherMember, channelId), "members"),
          );
          assert.instanceOf(byMember, WorkspaceRoleNotAllowed);

          // A taken name, and a creator made a guest meanwhile.
          yield* team.channel(team.owner, "taken", "private");
          const taken = yield* Effect.flip(
            renameChannel(yield* team.accessOf(team.member, channelId), "taken"),
          );
          assert.instanceOf(taken, ChannelNameInUse);
          const staleCreator = yield* team.accessOf(team.member, channelId);
          yield* setStoredRow(team.workspaceId, team.member, { role: "guest" });
          const demoted = yield* Effect.flip(renameChannel(staleCreator, "guests"));
          assert.instanceOf(demoted, WorkspaceRoleNotAllowed);
        }),
      ),
    timeout,
  );
});

describe("joinChannel and leaveChannel", () => {
  it.live(
    "let a non-guest join a public channel once, and anyone leave a channel but general",
    () =>
      atLocalDatabase(
        Effect.gen(function* () {
          const team = yield* makeTeam;
          const publicId = yield* team.channel(team.member, "news", "public");
          const access = yield* team.accessOf(team.otherMember, publicId);
          yield* joinChannel(access);
          yield* joinChannel(access);
          assert.isTrue((yield* team.accessOf(team.otherMember, publicId)).isInChannel);

          yield* leaveChannel(access);
          assert.isFalse((yield* team.accessOf(team.otherMember, publicId)).isInChannel);
          // Leaving again, not in it, changes nothing.
          yield* leaveChannel(access);

          // A guest added to a public channel can leave, but not come back alone.
          yield* addChannelMember(yield* team.accessOf(team.owner, team.generalId), team.guest);
          yield* joinChannel(yield* team.accessOf(team.owner, publicId));
          yield* addChannelMember(yield* team.accessOf(team.owner, publicId), team.guest);
          const guestAccess = yield* team.accessOf(team.guest, publicId);
          yield* leaveChannel(guestAccess);
          yield* expectNoAccess(team.accessOf(team.guest, publicId));
          assert.instanceOf(yield* Effect.flip(joinChannel(guestAccess)), NoChannelAccess);
        }),
      ),
    timeout,
  );

  it.live(
    "let the last person leave a private channel, which nobody can then see or join",
    () =>
      atLocalDatabase(
        Effect.gen(function* () {
          const team = yield* makeTeam;
          const privateId = yield* team.channel(team.member, "secret", "private");
          const access = yield* team.accessOf(team.member, privateId);
          yield* leaveChannel(access);
          for (const userId of [team.member, team.owner, team.admin]) {
            yield* expectNoAccess(team.accessOf(userId, privateId));
          }
          // The access read before leaving no longer works either.
          assert.instanceOf(yield* Effect.flip(joinChannel(access)), NoChannelAccess);
          assert.instanceOf(
            yield* Effect.flip(addChannelMember(access, team.admin)),
            NoChannelAccess,
          );
        }),
      ),
    timeout,
  );
});

describe("addChannelMember", () => {
  it.live(
    "lets people in a channel add others, keeps guests to owners and admins, and needs an active member",
    () =>
      atLocalDatabase(
        Effect.gen(function* () {
          const team = yield* makeTeam;
          const privateId = yield* team.channel(team.member, "secret", "private");
          const creator = yield* team.accessOf(team.member, privateId);
          yield* addChannelMember(creator, team.otherMember);
          yield* addChannelMember(creator, team.otherMember);
          assert.instanceOf(
            yield* Effect.flip(addChannelMember(creator, team.guest)),
            WorkspaceRoleNotAllowed,
          );

          yield* addChannelMember(creator, team.admin);
          const admin = yield* team.accessOf(team.admin, privateId);
          yield* addChannelMember(admin, team.guest);
          const guest = yield* team.accessOf(team.guest, privateId);
          assert.isTrue(guest.isInChannel);
          // A guest adds nobody, not even a member.
          assert.instanceOf(
            yield* Effect.flip(addChannelMember(guest, team.otherAdmin)),
            WorkspaceRoleNotAllowed,
          );

          const stranger = yield* insertUser("Stranger");
          for (const target of [team.expiredGuest, stranger, "no-such-user", "a\u0000b"]) {
            const error = yield* Effect.flip(addChannelMember(admin, target));
            assert.instanceOf(error, WorkspaceMemberNotFound, target);
          }

          // Someone who only sees a public channel adds nobody.
          const publicId = yield* team.channel(team.member, "news", "public");
          const onlySees = yield* team.accessOf(team.owner, publicId);
          assert.instanceOf(
            yield* Effect.flip(addChannelMember(onlySees, team.admin)),
            WorkspaceRoleNotAllowed,
          );

          const members = yield* listChannelMembers(admin);
          assert.deepStrictEqual(
            members.map((row) => [row.userId, row.role]),
            [
              [team.member, "member"],
              [team.otherMember, "member"],
              [team.admin, "admin"],
              [team.guest, "guest"],
            ],
          );
          assert.instanceOf(members[0]?.joinedAt, Date);
        }),
      ),
    timeout,
  );
});

describe("removeChannelMember", () => {
  it.live(
    "lets the creator, and owners and admins in the channel, remove anyone else",
    () =>
      atLocalDatabase(
        Effect.gen(function* () {
          const team = yield* makeTeam;
          const channelId = yield* team.channel(team.member, "secret", "private");
          const creator = yield* team.accessOf(team.member, channelId);
          for (const userId of [team.admin, team.otherMember, team.otherAdmin]) {
            yield* addChannelMember(creator, userId);
          }
          const plain = yield* team.accessOf(team.otherMember, channelId);
          assert.instanceOf(
            yield* Effect.flip(removeChannelMember(plain, team.admin)),
            WorkspaceRoleNotAllowed,
          );
          assert.instanceOf(
            yield* Effect.flip(removeChannelMember(creator, team.member)),
            WorkspaceRoleNotAllowed,
          );
          yield* removeChannelMember(yield* team.accessOf(team.admin, channelId), team.otherAdmin);
          yield* removeChannelMember(creator, team.admin);
          yield* expectNoAccess(team.accessOf(team.admin, channelId));

          for (const target of [team.admin, team.owner, "no-such-user", "a\u0000b"]) {
            const error = yield* Effect.flip(removeChannelMember(creator, target));
            assert.instanceOf(error, ChannelMemberNotFound, target);
          }
          assert.deepStrictEqual(
            (yield* listChannelMembers(creator)).map((row) => row.userId),
            [team.member, team.otherMember],
          );
        }),
      ),
    timeout,
  );
});

describe("acceptInvite for a guest whose end date passed", () => {
  it.live(
    "starts them afresh: their old channels do not come back",
    () =>
      atLocalDatabase(
        Effect.gen(function* () {
          const team = yield* makeTeam;
          const owner = yield* team.memberOf(team.owner);
          const privateId = yield* team.channel(team.owner, "secret", "private");
          yield* addChannelMember(yield* team.accessOf(team.owner, privateId), team.guest);
          yield* addChannelMember(yield* team.accessOf(team.owner, team.generalId), team.guest);

          for (const role of ["guest", "member"] as const) {
            yield* setStoredRow(team.workspaceId, team.guest, {
              role: "guest",
              accessEndsAt: aMinuteAgo(),
            });
            const codeHash = `test-hash-${crypto.randomUUID()}`;
            yield* createWorkspaceInvite(owner, { role, codeHash, guestAccessEndsAt: null });
            const accepted = yield* acceptInvite({ codeHash, userId: team.guest });
            assert.isFalse(accepted.alreadyMember);
            assert.deepStrictEqual(
              yield* storedChannelIds(team.workspaceId, team.guest),
              role === "guest" ? [] : [team.generalId],
              role,
            );
            yield* expectNoAccess(team.accessOf(team.guest, privateId));
          }
        }),
      ),
    timeout,
  );
});

describe("the channel tables", () => {
  it.live(
    "refuse a second general, a private or renamed general, and a channel row for a non-member",
    () =>
      atLocalDatabase(
        Effect.gen(function* () {
          const team = yield* makeTeam;
          const stranger = yield* insertUser("Stranger");
          const drizzle = drizzleOf(yield* Database);
          const attempts = [
            [
              sql`insert into channels (workspace_id, name, visibility, is_general) values (${team.workspaceId}, 'general-2', 'public', true)`,
              "channels_general_check",
            ],
            [
              sql`update channels set visibility = 'private' where id = ${team.generalId}`,
              "channels_general_check",
            ],
            [
              sql`update channels set name = 'everyone' where id = ${team.generalId}`,
              "channels_general_check",
            ],
            [
              sql`insert into channels (workspace_id, name, visibility) values (${team.workspaceId}, 'x', 'secret')`,
              "channels_visibility_check",
            ],
            [
              sql`insert into channel_members (channel_id, workspace_id, user_id) values (${team.generalId}, ${team.workspaceId}, ${stranger})`,
              "channel_members_workspace_member_fkey",
            ],
          ] as const;
          for (const [statement, constraint] of attempts) {
            const exit = yield* Effect.exit(drizzle.execute(statement));
            assert.isTrue(Exit.isFailure(exit), constraint);
            assert.include(String(exit), constraint);
          }
          // A second general, whatever its name, breaks the one-general index first.
          const second = yield* Effect.exit(
            drizzle.execute(
              sql`insert into channels (workspace_id, name, visibility, is_general) values (${team.workspaceId}, 'general', 'public', true)`,
            ),
          );
          assert.isTrue(Exit.isFailure(second));
          // A channel row of another workspace's member, through this channel.
          const grace = yield* insertUser("Grace");
          const graces = yield* createWorkspace({ name: "Grace's", userId: grace });
          const crossed = yield* Effect.exit(
            drizzle.execute(
              sql`insert into channel_members (channel_id, workspace_id, user_id) values (${team.generalId}, ${graces.id}, ${grace})`,
            ),
          );
          assert.isTrue(Exit.isFailure(crossed));
          assert.include(String(crossed), "channel_members_channel_fkey");
        }),
      ),
    timeout,
  );
});

describe("the backfill migration", () => {
  /** The SQL of the custom migration that gives older workspaces their general channel. */
  const backfillStatements = Effect.promise(async () => {
    const migrations = new URL("../migrations/", import.meta.url);
    const folders = await readdir(migrations);
    const folder = folders.find((name) => name.endsWith("_backfill_general_channels"));
    if (folder === undefined) {
      throw new Error("The backfill migration is missing.");
    }
    const text = await readFile(new URL(`${folder}/migration.sql`, migrations), "utf8");
    return text
      .split("--> statement-breakpoint")
      .map((statement) => statement.trim())
      .filter((statement) => statement.length > 0);
  });

  it.live(
    "gives a workspace without general one, with its owner, admins and members, once",
    () =>
      atLocalDatabase(
        Effect.gen(function* () {
          const team = yield* makeTeam;
          const privateId = yield* team.channel(team.member, "secret", "private");
          yield* deleteGeneralChannelForTests(team.workspaceId);
          assert.deepStrictEqual(yield* storedChannelIds(team.workspaceId, team.owner), []);

          const drizzle = drizzleOf(yield* Database);
          for (let run = 0; run < 2; run += 1) {
            for (const statement of yield* backfillStatements) {
              yield* drizzle.execute(sql.raw(statement));
            }
          }

          const generals = yield* drizzle
            .select({
              id: channels.id,
              name: channels.name,
              visibility: channels.visibility,
              createdBy: channels.createdBy,
            })
            .from(channels)
            .where(and(eq(channels.workspaceId, team.workspaceId), eq(channels.isGeneral, true)));
          assert.strictEqual(generals.length, 1);
          const general = generals[0];
          assert.deepStrictEqual(
            { ...general, id: "" },
            { id: "", name: "general", visibility: "public", createdBy: team.owner },
          );
          for (const userId of [team.owner, team.admin, team.otherAdmin, team.otherMember]) {
            assert.deepStrictEqual(yield* storedChannelIds(team.workspaceId, userId), [
              general?.id,
            ]);
          }
          assert.deepStrictEqual(
            yield* storedChannelIds(team.workspaceId, team.member),
            [general?.id ?? "", privateId].toSorted(),
          );
          for (const userId of [team.guest, team.expiredGuest]) {
            assert.deepStrictEqual(yield* storedChannelIds(team.workspaceId, userId), []);
          }
        }),
      ),
    timeout,
  );
});

/**
 * Runs both effects at once. Each is a transaction, and the pool hands each
 * its own connection, so they really reach Postgres at the same moment and
 * wait on each other's locks.
 */
const bothAtOnce = <A, B, E1, E2, R1, R2>(
  first: Effect.Effect<A, E1, R1>,
  second: Effect.Effect<B, E2, R2>,
) => Effect.all([Effect.exit(first), Effect.exit(second)], { concurrency: "unbounded" });

describe("removeWorkspaceMember and addChannelMember at the same moment", () => {
  const rounds = 20;

  it.live(
    "never deadlock, and never leave a channel row for someone outside the workspace",
    () =>
      atLocalDatabase(
        Effect.gen(function* () {
          const team = yield* makeTeam;
          const channelId = yield* team.channel(team.admin, "secret", "private");
          const admin = yield* team.accessOf(team.admin, channelId);
          const owner = yield* team.memberOf(team.owner);
          for (let round = 0; round < rounds; round += 1) {
            const newcomer = yield* team.add(`Newcomer${round}`, "member");
            const remove = removeWorkspaceMember(owner, newcomer);
            const add = addChannelMember(admin, newcomer);
            const [removed, added] =
              round % 2 === 0
                ? yield* bothAtOnce(remove, add)
                : yield* bothAtOnce(add, remove).pipe(
                    Effect.map(([addExit, removeExit]) => [removeExit, addExit] as const),
                  );

            // The removal always succeeds, so it was never aborted as a deadlock.
            assert.deepStrictEqual(removed, Exit.succeed([]), `round ${round}`);
            // The add either ran first or found the newcomer gone.
            if (Exit.isFailure(added)) {
              assert.include(String(added), "WorkspaceMemberNotFound", `round ${round}`);
            }
            assert.deepStrictEqual(yield* storedChannelIds(team.workspaceId, newcomer), []);
          }
        }),
      ),
    // A deadlock costs Postgres' `deadlock_timeout` (one second) per round.
    rounds * 2_000,
  );
});

describe("findChannelAccessForUser", () => {
  it.live(
    "verifies workspace membership and channel access in one query with NotAWorkspaceMember before NoChannelAccess",
    () =>
      atLocalDatabase(
        Effect.gen(function* () {
          const team = yield* makeTeam;
          const stranger = yield* insertUser("Stranger");
          const secretId = yield* team.channel(team.owner, "secret", "private");

          // Valid member + visible channel returns canonical stored UUIDs even when requested in uppercase.
          const found = yield* findChannelAccessForUser({
            workspaceId: team.workspaceId.toUpperCase(),
            userId: team.owner,
            channelId: secretId.toUpperCase(),
          });
          assert.strictEqual(found.member.workspaceId, team.workspaceId);
          assert.strictEqual(found.member.userId, team.owner);
          assert.strictEqual(found.member.role, "owner");
          assert.strictEqual(found.access.workspaceId, team.workspaceId);
          assert.strictEqual(found.access.channelId, secretId);
          assert.isTrue(found.access.isInChannel);

          // Invalid workspace id or non-member fails with NotAWorkspaceMember even when channelId is not a uuid.
          const badWorkspace = yield* Effect.flip(
            findChannelAccessForUser({
              workspaceId: "not-a-uuid",
              userId: team.owner,
              channelId: "not-a-uuid",
            }),
          );
          assert.instanceOf(badWorkspace, NotAWorkspaceMember);

          const nonMember = yield* Effect.flip(
            findChannelAccessForUser({
              workspaceId: team.workspaceId,
              userId: stranger,
              channelId: "not-a-uuid",
            }),
          );
          assert.instanceOf(nonMember, NotAWorkspaceMember);

          // Active member with invalid channelId or private channel they are not in fails with NoChannelAccess.
          const badChannel = yield* Effect.flip(
            findChannelAccessForUser({
              workspaceId: team.workspaceId,
              userId: team.member,
              channelId: "not-a-uuid",
            }),
          );
          assert.instanceOf(badChannel, NoChannelAccess);

          const hiddenPrivate = yield* Effect.flip(
            findChannelAccessForUser({
              workspaceId: team.workspaceId,
              userId: team.member,
              channelId: secretId,
            }),
          );
          assert.instanceOf(hiddenPrivate, NoChannelAccess);
        }),
      ),
    timeout,
  );
});
