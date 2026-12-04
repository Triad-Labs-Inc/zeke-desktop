import { assert, describe, it } from "@effect/vitest";
import { ChannelNameTaken, ChannelNotFound, ConversationPersonGone } from "../src/Channels.ts";
import {
  CustomEmojiImageRefused,
  CustomEmojiLimitReached,
  CustomEmojiNameTaken,
  CustomEmojiNotFound,
  SlackEmojiScopeMissing,
  SlackEmojiTryLater,
} from "../src/CustomEmoji.ts";
import {
  EmailInvitesDisabled,
  EmailInviteSendFailed,
  InviteNotFound,
  TooManyEmailInvites,
} from "../src/Invites.ts";
import {
  DownloadingTooFast,
  FileNotFound,
  FileNotReady,
  FileTypeBlocked,
  SlackFileTryLater,
  SlackFileUnreachable,
  TooManyFileWrites,
  StoragePoolFull,
  TooManyOpenUploads,
  TooManyUploads,
} from "../src/MessageFiles.ts";
import {
  MessageNotFound,
  ReactingTooFast,
  ReplyNotAllowed,
  SlackAccountNeeded,
  SlackTextTooLong,
  TooManyReactions,
} from "../src/Messages.ts";
import { refusalStatuses } from "../src/refusalStatuses.ts";
import {
  SlackAlreadyConnected,
  SlackAutoSyncKept,
  SlackAutoSyncNotFound,
  SlackChannelNotFound,
  SlackConnectNotFound,
  SlackLinkNotFound,
  SlackLinkNotPrivate,
  SlackLinkNotPublic,
  SlackLinkTaken,
  SlackLinkWidensAccess,
  SlackMatchTaken,
  SlackNotConnected,
  SlackNotSetUp,
  SlackOtherTeam,
  SlackPersonNotFound,
  SlackTeamTaken,
  SlackTooManyAttempts,
} from "../src/Slack.ts";
import { MemberNotFound } from "../src/WorkspaceMembers.ts";
import {
  InvalidWorkspaceRequest,
  WorkspaceActionNotAllowed,
  WorkspaceNotFound,
} from "../src/Workspaces.ts";

describe("refusalStatuses", () => {
  it("names each refusal by the tag its error carries, and nothing else", () => {
    const tags = [
      new InvalidWorkspaceRequest({ message: "" }),
      new WorkspaceActionNotAllowed({ message: "" }),
      new WorkspaceNotFound({ message: "" }),
      new MemberNotFound({ message: "" }),
      new InviteNotFound({ message: "" }),
      new EmailInvitesDisabled({ message: "" }),
      new TooManyEmailInvites({ message: "" }),
      new EmailInviteSendFailed({ message: "" }),
      new ChannelNotFound({ message: "" }),
      new ChannelNameTaken({ message: "" }),
      new ConversationPersonGone({ message: "" }),
      new MessageNotFound({ message: "" }),
      new ReplyNotAllowed({ message: "" }),
      new TooManyReactions({ message: "" }),
      new ReactingTooFast({ message: "" }),
      new FileNotFound({ message: "" }),
      new FileNotReady({ message: "" }),
      new SlackFileUnreachable({ message: "" }),
      new SlackFileTryLater({ message: "", retryAfterSeconds: 0 }),
      new DownloadingTooFast({ message: "" }),
      new TooManyUploads({ message: "" }),
      new TooManyOpenUploads({ message: "" }),
      new StoragePoolFull({ message: "" }),
      new TooManyFileWrites({ message: "" }),
      new FileTypeBlocked({ message: "" }),
      new SlackNotSetUp({ message: "" }),
      new SlackConnectNotFound({ message: "" }),
      new SlackTeamTaken({ message: "" }),
      new SlackAlreadyConnected({ message: "" }),
      new SlackTooManyAttempts({ message: "" }),
      new SlackNotConnected({ message: "" }),
      new SlackOtherTeam({ message: "" }),
      new SlackPersonNotFound({ message: "" }),
      new SlackMatchTaken({ message: "" }),
      new SlackChannelNotFound({ message: "" }),
      new SlackLinkTaken({ message: "" }),
      new SlackLinkNotPrivate({ message: "" }),
      new SlackLinkNotFound({ message: "" }),
      new SlackLinkNotPublic({ message: "" }),
      new SlackAutoSyncNotFound({ message: "" }),
      new SlackAutoSyncKept({ message: "" }),
      new SlackLinkWidensAccess({ message: "", count: 1 }),
      new SlackAccountNeeded({ message: "" }),
      new SlackTextTooLong({ message: "" }),
      new CustomEmojiNotFound({ message: "" }),
      new CustomEmojiNameTaken({ message: "" }),
      new CustomEmojiLimitReached({ message: "" }),
      new CustomEmojiImageRefused({ message: "", reason: "too-large" }),
      new SlackEmojiScopeMissing({ message: "", reason: "scope" }),
      new SlackEmojiTryLater({ message: "", retryAfterSeconds: 0 }),
    ].map(({ _tag: tag }) => tag);
    assert.deepStrictEqual(Object.keys(refusalStatuses).toSorted(), tags.toSorted());
  });
});
