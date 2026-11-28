import { assert, describe, it } from "@effect/vitest";
import * as publicApi from "../src/index.ts";
import * as testingApi from "../src/testing.ts";

describe("@zeke/db exports", () => {
  // Tables, the Drizzle clients and the `pg` pool stay inside the package
  // (AGENTS.md design decision 1). Exporting one, even by accident, changes
  // this list and fails here: decide on purpose, then update it.
  it("exports exactly the intended operations and nothing else", () => {
    assert.deepStrictEqual(Object.keys(publicApi).toSorted(), [
      "ChannelMemberNotFound",
      "ChannelNameInUse",
      "Database",
      "DatabaseError",
      "InvalidGuestAccessEnd",
      "InviteNotValid",
      "NoChannelAccess",
      "NotAWorkspaceMember",
      "WorkspaceInviteNotFound",
      "WorkspaceMemberNotFound",
      "WorkspaceRoleNotAllowed",
      "acceptInvite",
      "addChannelMember",
      "changeMemberRole",
      "checkDatabase",
      "createChannel",
      "createWorkspace",
      "createWorkspaceInvite",
      "findChannelAccess",
      "findInviteByCodeHash",
      "findRoutingNote",
      "findWorkspaceMember",
      "joinChannel",
      "leaveChannel",
      "leaveWorkspace",
      "listChannelMembers",
      "listChannelSequences",
      "listChannelsOf",
      "listLiveWorkspaceInvites",
      "listMessagesAfter",
      "listMessagesBefore",
      "listPublicChannels",
      "listRoutingNotes",
      "listWorkspaceMembers",
      "listWorkspacesOf",
      "localDatabase",
      "localDatabaseUrl",
      "makeAuthDatabase",
      "makeDatabase",
      "removeChannelMember",
      "removeWorkspaceMember",
      "renameChannel",
      "renameWorkspace",
      "revokeWorkspaceInvite",
      "sendMessage",
      "setGuestAccessEnd",
    ]);
  });

  // `@zeke/db/testing` writes what no shipped operation writes. Keep it to
  // the few helpers tests need.
  it("exports exactly the intended test helpers from @zeke/db/testing", () => {
    assert.deepStrictEqual(Object.keys(testingApi).toSorted(), [
      "addWorkspaceMemberForTests",
      "deleteGeneralChannelForTests",
      "deleteWorkspacesOfUserForTests",
      "expireWorkspaceInvitesForTests",
    ]);
  });
});
