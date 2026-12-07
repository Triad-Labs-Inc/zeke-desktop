import { assert, describe, it } from "@effect/vitest";
import { Effect } from "effect";
import {
  addChannelMember,
  ChannelArchived,
  createChannel,
  createWorkspace,
  editMessage,
  findChannelAccess,
  findWorkspaceMember,
  joinChannel,
  leaveChannel,
  listChannelsOf,
  renameChannel,
  sendMessage,
  setChannelArchived,
  setChannelDescription,
  setReaction,
  WorkspaceRoleNotAllowed,
} from "../src/index.ts";
import type { WorkspaceRole } from "../src/schema.ts";
import { addWorkspaceMemberForTests } from "../src/testing.ts";
import { atLocalDatabase, insertUser, timeout } from "./testDatabase.ts";

/**
 * Editing a channel's description and archiving it (`channelMutations.ts`),
 * and what an archived channel refuses, against the real local Postgres.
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
  const admin = yield* add("Ada", "admin");
  const creator = yield* add("Grace", "member");
  const member = yield* add("Alan", "member");
  const guest = yield* add("Guest", "guest");
  // Adds the guest to a channel and leaves it: only an owner or admin in a channel adds a guest.
  const helper = yield* add("Helper", "admin");
  const memberOf = (userId: string) => findWorkspaceMember({ workspaceId: workspace.id, userId });
  const accessOf = (userId: string, channelId: string) =>
    Effect.flatMap(memberOf(userId), (workspaceMember) =>
      findChannelAccess(workspaceMember, channelId),
    );
  /** A channel Grace created, with Alan and the guest in it. */
  const makeChannel = (name: string, visibility: "public" | "private" = "public") =>
    Effect.gen(function* () {
      const channel = yield* createChannel(yield* memberOf(creator), { name, visibility });
      const graceAccess = yield* accessOf(creator, channel.id);
      yield* addChannelMember(graceAccess, member);
      yield* addChannelMember(graceAccess, helper);
      yield* addChannelMember(yield* accessOf(helper, channel.id), guest);
      yield* leaveChannel(yield* accessOf(helper, channel.id));
      return channel;
    });
  return {
    workspaceId: workspace.id,
    owner,
    admin,
    creator,
    member,
    guest,
    memberOf,
    accessOf,
    makeChannel,
  };
});

const send = (access: Parameters<typeof sendMessage>[0], text: string) =>
  sendMessage(access, { clientMessageId: crypto.randomUUID(), text, reply: null });

describe("setChannelDescription", () => {
  it.live(
    "saves it trimmed, blank as none, for the creator, owners and admins, general included",
    () =>
      atLocalDatabase(
        Effect.gen(function* () {
          const team = yield* makeTeam;
          const channel = yield* team.makeChannel("design");

          const set = yield* setChannelDescription(
            yield* team.accessOf(team.creator, channel.id),
            "  Specs and reviews  ",
          );
          assert.strictEqual(set.channel.description, "Specs and reviews");
          assert.isTrue(set.changed);

          const again = yield* setChannelDescription(
            yield* team.accessOf(team.creator, channel.id),
            "Specs and reviews",
          );
          assert.isFalse(again.changed);

          const cleared = yield* setChannelDescription(
            yield* team.accessOf(team.creator, channel.id),
            "   ",
          );
          assert.strictEqual(cleared.channel.description, null);
          assert.isTrue(cleared.changed);

          const general = (yield* listChannelsOf(yield* team.memberOf(team.owner))).find(
            (each) => each.isGeneral,
          );
          assert.isDefined(general);
          const describedGeneral = yield* setChannelDescription(
            yield* team.accessOf(team.admin, general.id),
            "Everyone",
          );
          assert.strictEqual(describedGeneral.channel.description, "Everyone");
        }),
      ),
    timeout,
  );

  it.live(
    "refuses a plain member, a guest, someone not in it, and an archived channel",
    () =>
      atLocalDatabase(
        Effect.gen(function* () {
          const team = yield* makeTeam;
          const channel = yield* team.makeChannel("design");
          for (const userId of [team.member, team.guest]) {
            const refused = yield* Effect.flip(
              setChannelDescription(yield* team.accessOf(userId, channel.id), "Mine"),
            );
            assert.instanceOf(refused, WorkspaceRoleNotAllowed);
          }
          // The admin sees the public channel without being in it.
          const outside = yield* Effect.flip(
            setChannelDescription(yield* team.accessOf(team.admin, channel.id), "Mine"),
          );
          assert.instanceOf(outside, WorkspaceRoleNotAllowed);

          yield* setChannelArchived(yield* team.accessOf(team.creator, channel.id), true);
          const archived = yield* Effect.flip(
            setChannelDescription(yield* team.accessOf(team.creator, channel.id), "Late"),
          );
          assert.instanceOf(archived, WorkspaceRoleNotAllowed);
        }),
      ),
    timeout,
  );
});

describe("setChannelArchived", () => {
  it.live(
    "archives and unarchives by Postgres' clock, and a repeat changes nothing",
    () =>
      atLocalDatabase(
        Effect.gen(function* () {
          const team = yield* makeTeam;
          const channel = yield* team.makeChannel("old-project");
          const access = yield* team.accessOf(team.creator, channel.id);

          const archived = yield* setChannelArchived(access, true);
          assert.isTrue(archived.changed);
          assert.instanceOf(archived.channel.archivedAt, Date);
          // The people stay in it.
          assert.isTrue(archived.channel.isInChannel);
          assert.strictEqual(archived.channel.memberCount, channel.memberCount + 2);

          const repeat = yield* setChannelArchived(access, true);
          assert.isFalse(repeat.changed);
          assert.deepStrictEqual(repeat.channel.archivedAt, archived.channel.archivedAt);

          const back = yield* setChannelArchived(access, false);
          assert.isTrue(back.changed);
          assert.isNull(back.channel.archivedAt);
          assert.isFalse((yield* setChannelArchived(access, false)).changed);
        }),
      ),
    timeout,
  );

  it.live(
    "is for whoever runs the channel, never general, a member or a guest",
    () =>
      atLocalDatabase(
        Effect.gen(function* () {
          const team = yield* makeTeam;
          const channel = yield* team.makeChannel("design");
          for (const userId of [team.member, team.guest, team.admin]) {
            const refused = yield* Effect.flip(
              setChannelArchived(yield* team.accessOf(userId, channel.id), true),
            );
            assert.instanceOf(refused, WorkspaceRoleNotAllowed, userId);
          }
          const general = (yield* listChannelsOf(yield* team.memberOf(team.owner))).find(
            (each) => each.isGeneral,
          );
          assert.isDefined(general);
          const generalId: string = general.id;
          for (const userId of [team.owner, team.admin]) {
            const generalRefusal: unknown = yield* Effect.flip(
              setChannelArchived(yield* team.accessOf(userId, generalId), true),
            );
            assert.instanceOf(generalRefusal, WorkspaceRoleNotAllowed);
          }
          // The owner, in the channel, may.
          yield* addChannelMember(yield* team.accessOf(team.creator, channel.id), team.owner);
          yield* setChannelArchived(yield* team.accessOf(team.owner, channel.id), true);
          // An admin not in a public archived channel may bring it back; a member may not.
          const memberBack = yield* Effect.flip(
            setChannelArchived(yield* team.accessOf(team.member, channel.id), false),
          );
          assert.instanceOf(memberBack, WorkspaceRoleNotAllowed);
          const back = yield* setChannelArchived(
            yield* team.accessOf(team.admin, channel.id),
            false,
          );
          assert.isNull(back.channel.archivedAt);
        }),
      ),
    timeout,
  );

  it.live(
    "makes it read-only: no post, edit, reaction, rename, add or join, but leaving works",
    () =>
      atLocalDatabase(
        Effect.gen(function* () {
          const team = yield* makeTeam;
          const channel = yield* team.makeChannel("design");
          const creatorAccess = yield* team.accessOf(team.creator, channel.id);
          const sent = yield* send(creatorAccess, "Before");
          yield* setChannelArchived(creatorAccess, true);
          const access = yield* team.accessOf(team.creator, channel.id);
          assert.isTrue(access.isArchived);

          // A message write says why: the channel is archived.
          const writes = [
            yield* Effect.flip(send(access, "After")),
            yield* Effect.flip(
              editMessage(access, { messageId: sent.message.id, text: "Changed" }),
            ),
            yield* Effect.flip(
              setReaction(access, { messageId: sent.message.id, emoji: "👍", on: true }),
            ),
          ];
          for (const refusal of writes) {
            assert.instanceOf(refusal, ChannelArchived);
          }
          const refusals = [
            yield* Effect.flip(renameChannel(access, "design-old")),
            yield* Effect.flip(addChannelMember(access, team.admin)),
            yield* Effect.flip(joinChannel(yield* team.accessOf(team.admin, channel.id))),
          ];
          for (const refusal of refusals) {
            assert.instanceOf(refusal, WorkspaceRoleNotAllowed);
          }
          yield* leaveChannel(yield* team.accessOf(team.member, channel.id));
          // Back again, it takes posts.
          yield* setChannelArchived(access, false);
          yield* send(yield* team.accessOf(team.creator, channel.id), "After");
        }),
      ),
    timeout,
  );
});
