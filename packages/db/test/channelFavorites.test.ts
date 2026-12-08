import { assert, describe, it } from "@effect/vitest";
import { Effect } from "effect";
import {
  addChannelMember,
  createChannel,
  createWorkspace,
  findChannelAccess,
  findWorkspaceMember,
  joinChannel,
  leaveChannel,
  listChannelsOf,
  listConversationsOf,
  NoChannelAccess,
  NotAWorkspaceMember,
  removeWorkspaceMember,
  setChannelFavorite,
  startConversation,
  WorkspaceRoleNotAllowed,
} from "../src/index.ts";
import type { WorkspaceRole } from "../src/schema.ts";
import {
  addWorkspaceMemberForTests,
  deleteGeneralChannelForTests,
  endGuestAccessForTests,
} from "../src/testing.ts";
import { atLocalDatabase, insertUser, timeout } from "./testDatabase.ts";

/**
 * Favorites against the real local Postgres: starring and unstarring,
 * `isFavorite` on both lists, one person's rows only, who is refused, and
 * the rows going with the person's place in the channel.
 */

const makeTeam = Effect.gen(function* () {
  const owner = yield* insertUser("Owner");
  const workspace = yield* createWorkspace({ name: "Team", userId: owner });
  const add = (name: string, role: WorkspaceRole = "member") =>
    Effect.gen(function* () {
      const userId = yield* insertUser(name);
      yield* addWorkspaceMemberForTests({ workspaceId: workspace.id, userId, role });
      return userId;
    });
  const memberOf = (userId: string) => findWorkspaceMember({ workspaceId: workspace.id, userId });
  const accessOf = (userId: string, channelId: string) =>
    Effect.flatMap(memberOf(userId), (member) => findChannelAccess(member, channelId));
  const favoriteChannelIds = (userId: string) =>
    Effect.gen(function* () {
      const listed = yield* listChannelsOf(yield* memberOf(userId));
      return listed.filter((channel) => channel.isFavorite).map((channel) => channel.id);
    });
  const favoriteConversationIds = (userId: string) =>
    Effect.gen(function* () {
      const listed = yield* listConversationsOf(yield* memberOf(userId));
      return listed.filter((entry) => entry.isFavorite).map((entry) => entry.id);
    });
  const generalId = (yield* listChannelsOf(yield* memberOf(owner)))[0]?.id ?? "";
  return {
    workspaceId: workspace.id,
    owner,
    add,
    memberOf,
    accessOf,
    favoriteChannelIds,
    favoriteConversationIds,
    generalId,
  };
});

describe("favorites", () => {
  it.live(
    "star and unstar a channel or a conversation, idempotently, for the person only",
    () =>
      atLocalDatabase(
        Effect.gen(function* () {
          const team = yield* makeTeam;
          const member = yield* team.add("Member");
          assert.deepStrictEqual(yield* team.favoriteChannelIds(member), []);

          const access = yield* team.accessOf(member, team.generalId);
          assert.isTrue(yield* setChannelFavorite(access, true));
          assert.isTrue(yield* setChannelFavorite(access, true));
          assert.deepStrictEqual(yield* team.favoriteChannelIds(member), [team.generalId]);
          // The owner's own list is untouched.
          assert.deepStrictEqual(yield* team.favoriteChannelIds(team.owner), []);

          const pair = (yield* startConversation(yield* team.memberOf(team.owner), [member]))
            .conversation.id;
          assert.isTrue(yield* setChannelFavorite(yield* team.accessOf(team.owner, pair), true));
          assert.deepStrictEqual(yield* team.favoriteConversationIds(team.owner), [pair]);

          assert.isFalse(yield* setChannelFavorite(access, false));
          assert.isFalse(yield* setChannelFavorite(access, false));
          assert.deepStrictEqual(yield* team.favoriteChannelIds(member), []);
        }),
      ),
    timeout,
  );

  it.live(
    "are refused to someone only viewing a public channel, someone removed, and a guest whose end date passed",
    () =>
      atLocalDatabase(
        Effect.gen(function* () {
          const team = yield* makeTeam;
          const member = yield* team.add("Member");
          const news = (yield* createChannel(yield* team.memberOf(team.owner), {
            name: "news",
            visibility: "public",
          })).id;
          const viewing = yield* setChannelFavorite(yield* team.accessOf(member, news), true).pipe(
            Effect.flip,
          );
          assert.instanceOf(viewing, WorkspaceRoleNotAllowed);

          const guest = yield* team.add("Guest", "guest");
          yield* addChannelMember(yield* team.accessOf(team.owner, news), guest);
          const guestAccess = yield* team.accessOf(guest, news);
          assert.isTrue(yield* setChannelFavorite(guestAccess, true));
          // Access read before the end date passed; the write checks again.
          yield* endGuestAccessForTests({ workspaceId: team.workspaceId, userId: guest });
          const expired = yield* setChannelFavorite(guestAccess, false).pipe(Effect.flip);
          assert.instanceOf(expired, WorkspaceRoleNotAllowed);
          const expiredLookup = yield* team.accessOf(guest, news).pipe(Effect.flip);
          assert.instanceOf(expiredLookup, NotAWorkspaceMember);

          const before = yield* team.accessOf(member, team.generalId);
          yield* removeWorkspaceMember(yield* team.memberOf(team.owner), member);
          const removed = yield* setChannelFavorite(before, true).pipe(Effect.flip);
          assert.instanceOf(removed, WorkspaceRoleNotAllowed);
        }),
      ),
    timeout,
  );

  it.live(
    "never reach a channel of another workspace",
    () =>
      atLocalDatabase(
        Effect.gen(function* () {
          const team = yield* makeTeam;
          const other = yield* makeTeam;
          const crossed = yield* findChannelAccess(
            yield* other.memberOf(other.owner),
            team.generalId,
          ).pipe(Effect.flip);
          assert.instanceOf(crossed, NoChannelAccess);
        }),
      ),
    timeout,
  );

  it.live(
    "go when the person leaves the channel or the workspace, or the channel goes",
    () =>
      atLocalDatabase(
        Effect.gen(function* () {
          const team = yield* makeTeam;
          const member = yield* team.add("Member");
          const news = (yield* createChannel(yield* team.memberOf(team.owner), {
            name: "news",
            visibility: "public",
          })).id;
          yield* joinChannel(yield* team.accessOf(member, news));
          yield* setChannelFavorite(yield* team.accessOf(member, news), true);
          yield* leaveChannel(yield* team.accessOf(member, news));
          yield* joinChannel(yield* team.accessOf(member, news));
          assert.deepStrictEqual(yield* team.favoriteChannelIds(member), []);

          yield* setChannelFavorite(yield* team.accessOf(member, team.generalId), true);
          yield* removeWorkspaceMember(yield* team.memberOf(team.owner), member);
          yield* addWorkspaceMemberForTests({
            workspaceId: team.workspaceId,
            userId: member,
            role: "member",
          });
          assert.notInclude(yield* team.favoriteChannelIds(member), team.generalId);

          yield* setChannelFavorite(yield* team.accessOf(team.owner, team.generalId), true);
          yield* deleteGeneralChannelForTests(team.workspaceId);
          assert.deepStrictEqual(yield* team.favoriteChannelIds(team.owner), []);
        }),
      ),
    timeout,
  );
});
