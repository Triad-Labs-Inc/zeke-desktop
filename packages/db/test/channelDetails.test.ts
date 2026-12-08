import { assert, describe, it } from "@effect/vitest";
import { channelDescriptionMaxLength } from "@zeke/shared/channelNames";
import { eq } from "drizzle-orm";
import { Effect, Exit } from "effect";
import { drizzleOf } from "../src/Database.ts";
import {
  createChannel,
  createWorkspace,
  Database,
  findChannelAccess,
  findWorkspaceMember,
  joinChannel,
  listChannelsOf,
  listPublicChannels,
  NoChannelAccess,
  renameChannel,
  WorkspaceRoleNotAllowed,
} from "../src/index.ts";
import { channels, users, type WorkspaceRole } from "../src/schema.ts";
import { addWorkspaceMemberForTests, setChannelArchivedForTests } from "../src/testing.ts";
import { atLocalDatabase, insertUser, timeout } from "./testDatabase.ts";

/**
 * A channel's details beside its name: its description, when it was
 * created and by whom, and whether it is archived, against the real local
 * Postgres. These tests set `archived_at` straight in the table, to pin
 * the date; `channelMutations.test.ts` archives through the operation.
 */

const makeTeam = Effect.gen(function* () {
  const owner = yield* insertUser("Owner");
  const workspace = yield* createWorkspace({ name: "Team", userId: owner });
  const add = (name: string, role: WorkspaceRole) =>
    Effect.gen(function* () {
      const userId = yield* insertUser(name);
      yield* addWorkspaceMemberForTests({ workspaceId: workspace.id, userId, role });
      return userId;
    });
  const member = yield* add("Grace", "member");
  const otherMember = yield* add("Alan", "member");
  const guest = yield* add("Guest", "guest");
  const memberOf = (userId: string) => findWorkspaceMember({ workspaceId: workspace.id, userId });
  const accessOf = (userId: string, channelId: string) =>
    Effect.flatMap(memberOf(userId), (workspaceMember) =>
      findChannelAccess(workspaceMember, channelId),
    );
  return { workspaceId: workspace.id, owner, member, otherMember, guest, memberOf, accessOf };
});

/** Sets a channel's `archived_at` straight in the table. */
const archive = (workspaceId: string, channelId: string, at: Date | null = new Date()) =>
  setChannelArchivedForTests({ workspaceId, channelId, archivedAt: at });

describe("a channel's description", () => {
  it.live(
    "is saved trimmed, blank as none, and read back by every list",
    () =>
      atLocalDatabase(
        Effect.gen(function* () {
          const team = yield* makeTeam;
          const grace = yield* team.memberOf(team.member);
          const described = yield* createChannel(grace, {
            name: "design",
            visibility: "public",
            description: "  Specs, reviews and critiques  ",
          });
          assert.strictEqual(described.description, "Specs, reviews and critiques");
          const blank = yield* createChannel(grace, {
            name: "blank",
            visibility: "public",
            description: "   ",
          });
          assert.strictEqual(blank.description, null);
          const without = yield* createChannel(grace, { name: "plain", visibility: "public" });
          assert.strictEqual(without.description, null);

          const browsed = yield* listPublicChannels(yield* team.memberOf(team.otherMember));
          assert.strictEqual(
            browsed.find((channel) => channel.id === described.id)?.description,
            "Specs, reviews and critiques",
          );
          const renamed = yield* renameChannel(
            yield* team.accessOf(team.member, described.id),
            "design-team",
          );
          assert.strictEqual(renamed.description, "Specs, reviews and critiques");
        }),
      ),
    timeout,
  );

  it.live(
    "is held to its length by the table, and only on a channel",
    () =>
      atLocalDatabase(
        Effect.gen(function* () {
          const team = yield* makeTeam;
          const grace = yield* team.memberOf(team.member);
          const longest = "x".repeat(channelDescriptionMaxLength);
          const atLimit = yield* createChannel(grace, {
            name: "longest",
            visibility: "public",
            description: longest,
          });
          assert.strictEqual(atLimit.description, longest);
          const tooLong = yield* Effect.exit(
            createChannel(grace, {
              name: "too-long",
              visibility: "public",
              description: `${longest}x`,
            }),
          );
          assert.isTrue(Exit.isFailure(tooLong));
          assert.isFalse(
            (yield* listChannelsOf(grace)).some((channel) => channel.name === "too-long"),
          );
          // The table refuses a description on a conversation, and an untrimmed one.
          const drizzle = drizzleOf(yield* Database);
          const untrimmed = yield* Effect.exit(
            drizzle
              .update(channels)
              .set({ description: " padded " })
              .where(eq(channels.id, atLimit.id)),
          );
          assert.isTrue(Exit.isFailure(untrimmed));
        }),
      ),
    timeout,
  );
});

describe("who created a channel, and when", () => {
  it.live(
    "is the creator's name, never their id, and none once their account is gone",
    () =>
      atLocalDatabase(
        Effect.gen(function* () {
          const team = yield* makeTeam;
          const before = new Date(Date.now() - 1_000);
          const created = yield* createChannel(yield* team.memberOf(team.member), {
            name: "design",
            visibility: "public",
          });
          assert.strictEqual(created.createdByName, "Grace");
          assert.isTrue(created.createdAt >= before);
          assert.isFalse(JSON.stringify(created).includes(team.member));

          const drizzle = drizzleOf(yield* Database);
          yield* drizzle.delete(users).where(eq(users.id, team.member));
          const browsed = yield* listPublicChannels(yield* team.memberOf(team.otherMember));
          const orphan = browsed.find((channel) => channel.id === created.id);
          assert.strictEqual(orphan?.createdByName, null);
          assert.isFalse(orphan?.isCreator);
        }),
      ),
    timeout,
  );
});

describe("an archived channel", () => {
  it.live(
    "stays listed for whoever is in it and in Browse, and nobody joins it",
    () =>
      atLocalDatabase(
        Effect.gen(function* () {
          const team = yield* makeTeam;
          const grace = yield* team.memberOf(team.member);
          const old = yield* createChannel(grace, { name: "old-project", visibility: "public" });
          const archivedAt = new Date("2026-11-30T09:00:00.000Z");
          yield* archive(team.workspaceId, old.id, archivedAt);

          const own = (yield* listChannelsOf(grace)).find((channel) => channel.id === old.id);
          assert.deepStrictEqual(own?.archivedAt, archivedAt);
          const browsed = (yield* listPublicChannels(yield* team.memberOf(team.otherMember))).find(
            (channel) => channel.id === old.id,
          );
          assert.deepStrictEqual(browsed?.archivedAt, archivedAt);
          assert.isFalse(browsed?.isInChannel);

          const refused = yield* Effect.flip(
            joinChannel(yield* team.accessOf(team.otherMember, old.id)),
          );
          assert.instanceOf(refused, WorkspaceRoleNotAllowed);
          assert.isFalse(
            (yield* listChannelsOf(yield* team.memberOf(team.otherMember))).some(
              (channel) => channel.id === old.id,
            ),
          );
          // Someone already in it is told so, as for any second join.
          yield* joinChannel(yield* team.accessOf(team.member, old.id));

          // Active again, it can be joined.
          yield* archive(team.workspaceId, old.id, null);
          yield* joinChannel(yield* team.accessOf(team.otherMember, old.id));
        }),
      ),
    timeout,
  );

  it.live(
    "is never general, and never a channel a guest or a non-member of a private one sees",
    () =>
      atLocalDatabase(
        Effect.gen(function* () {
          const team = yield* makeTeam;
          const owner = yield* team.memberOf(team.owner);
          const general = (yield* listChannelsOf(owner)).find((channel) => channel.isGeneral);
          assert.isDefined(general);
          assert.isTrue(Exit.isFailure(yield* Effect.exit(archive(team.workspaceId, general.id))));

          const secret = yield* createChannel(yield* team.memberOf(team.member), {
            name: "secret",
            visibility: "private",
            description: "Only for some",
          });
          yield* archive(team.workspaceId, secret.id);
          const browsed = yield* listPublicChannels(yield* team.memberOf(team.otherMember));
          assert.isFalse(browsed.some((channel) => channel.id === secret.id));
          assert.isFalse(JSON.stringify(browsed).includes("Only for some"));
          const peek = yield* Effect.flip(team.accessOf(team.otherMember, secret.id));
          assert.instanceOf(peek, NoChannelAccess);

          const guestBrowse = yield* Effect.flip(
            listPublicChannels(yield* team.memberOf(team.guest)),
          );
          assert.instanceOf(guestBrowse, WorkspaceRoleNotAllowed);
        }),
      ),
    timeout,
  );
});
