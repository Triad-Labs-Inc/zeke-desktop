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
      "ConversationHistoryTooLong",
      "ConversationNotAllowed",
      "ConversationPersonGone",
      "ConversationTooLarge",
      "Database",
      "DatabaseError",
      "DeletedMessageNotFound",
      "EditedMessageNotFound",
      "InvalidGuestAccessEnd",
      "InviteNotValid",
      "MessageNotDeletable",
      "MessageNotEditable",
      "NoChannelAccess",
      "NotAWorkspaceMember",
      "ParentMessageNotFound",
      "ReplyNotAllowed",
      "TooManyMentions",
      "WorkspaceInviteNotFound",
      "WorkspaceMemberNotFound",
      "WorkspaceRoleNotAllowed",
      "acceptInvite",
      "addChannelMember",
      "addConversationPeople",
      "changeMemberRole",
      "checkDatabase",
      "createChannel",
      "createWorkspace",
      "createWorkspaceInvite",
      "deleteMessage",
      "editMessage",
      "findChannelAccess",
      "findConversation",
      "findInviteByCodeHash",
      "findNotificationSettings",
      "findRoutingNote",
      "findWorkspaceMember",
      "hideConversation",
      "joinChannel",
      "leaveChannel",
      "leaveWorkspace",
      "listChannelMembers",
      "listChannelSequences",
      "listChannelsOf",
      "listConversationCandidates",
      "listConversationsOf",
      "listLiveWorkspaceInvites",
      "listMessagesAfter",
      "listMessagesBefore",
      "listMessagesChangedAfter",
      "listPublicChannels",
      "listRoutingNotes",
      "listRoutingNotesOfChannel",
      "listThreadReplies",
      "listUnlistedConversationIds",
      "listWorkspaceMembers",
      "listWorkspacesOf",
      "localDatabase",
      "localDatabaseUrl",
      "makeAuthDatabase",
      "makeDatabase",
      "markChannelRead",
      "markThreadRead",
      "removeChannelMember",
      "removeWorkspaceMember",
      "renameChannel",
      "renameWorkspace",
      "revokeWorkspaceInvite",
      "saveNotificationSettings",
      "sendMessage",
      "setChannelNotify",
      "setGuestAccessEnd",
      "startConversation",
    ]);
  });

  // `@zeke/db/testing` writes what no shipped operation writes. Keep it to
  // the few helpers tests need.
  it("exports exactly the intended test helpers from @zeke/db/testing", () => {
    assert.deepStrictEqual(Object.keys(testingApi).toSorted(), [
      "addWorkspaceMemberForTests",
      "deleteGeneralChannelForTests",
      "deleteNotesForTests",
      "deleteWorkspacesOfUserForTests",
      "expireWorkspaceInvitesForTests",
      "insertMessagesForTests",
      "removeConversationReachForTests",
    ]);
  });
});
