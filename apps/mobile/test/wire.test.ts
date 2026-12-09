import {
  AcceptedInvite as SharedAcceptedInvite,
  acceptInvitePath,
  Channel as SharedChannel,
  ChannelFavoriteSaved as SharedChannelFavoriteSaved,
  channelFavoritePath,
  ChannelList as SharedChannelList,
  ChannelSequences as SharedChannelSequences,
  channelSequencesPath,
  Conversation as SharedConversation,
  ConversationCandidateList as SharedConversationCandidateList,
  conversationCandidatesPath,
  conversationsPath,
  CurrentUser as SharedCurrentUser,
  currentUserPath,
  findConversationPath,
  FoundConversation as SharedFoundConversation,
  hideConversationPath,
  InvitePreview as SharedInvitePreview,
  invitePreviewPath,
  liveCheckIntervalSeconds as sharedLiveCheckIntervalSeconds,
  liveCheckPath,
  liveCloseCodes as sharedLiveCloseCodes,
  liveHeartbeatSeconds as sharedLiveHeartbeatSeconds,
  LiveNotice as SharedLiveNotice,
  livePing as sharedLivePing,
  livePong as sharedLivePong,
  liveSocketPath,
  liveSocketUrl as sharedLiveSocketUrl,
  liveTypingExpirySeconds as sharedLiveTypingExpirySeconds,
  MemberList as SharedMemberList,
  OpenedConversation as SharedOpenedConversation,
  readLiveNotice as sharedReadLiveNotice,
  Workspace as SharedWorkspace,
  WorkspaceList as SharedWorkspaceList,
  workspaceChannelsPath,
  workspaceMembersPath,
  WorkspaceName,
  workspacesPath,
  writeLiveNotice,
  Message as SharedMessage,
  MessagePage as SharedMessagePage,
  ThreadPage as SharedThreadPage,
  MessageChanges as SharedMessageChanges,
  MessageSent as SharedMessageSent,
  MessageEdited as SharedMessageEdited,
  MessageReactionChanged as SharedMessageReactionChanged,
  MessageDeleted as SharedMessageDeleted,
  SlackSyncRetried as SharedSlackSyncRetried,
  ChannelReadPosition as SharedChannelReadPosition,
  ChannelUnreadPosition as SharedChannelUnreadPosition,
  ThreadReadPosition as SharedThreadReadPosition,
  ThreadFollowState as SharedThreadFollowState,
  FollowedThreadList as SharedFollowedThreadList,
  ChannelMemberList as SharedChannelMemberList,
  ChannelSlackPeopleList as SharedChannelSlackPeopleList,
  PublicChannelList as SharedPublicChannelList,
  type LiveClientMessage as SharedLiveClientMessage,
  liveStateChangeIntervalSeconds as sharedLiveStateChangeIntervalSeconds,
  liveTypingRepeatSeconds as sharedLiveTypingRepeatSeconds,
  readLiveClientMessage,
  messagesByPositionPath,
  messagesChangedAfterPath,
  sendMessagePath,
  messagePath,
  messageReactionPath,
  messageSlackRetryPath,
  threadRepliesPath,
  threadReadPath,
  channelReadPath,
  channelUnreadPath,
  threadFollowPath,
  workspaceThreadsPath,
  joinChannelPath,
  channelMembersPath,
  channelSlackPeoplePath,
  publicChannelsPath,
  SendMessageRequest,
  EditMessageRequest,
  MarkChannelReadRequest,
  MarkChannelUnreadRequest,
  MarkThreadReadRequest,
  SetThreadFollowRequest,
  InboxPage as SharedInboxPage,
  InboxItem as SharedInboxItem,
  InboxItemRead as SharedInboxItemRead,
  InboxMarkedAllRead as SharedInboxMarkedAllRead,
  MarkInboxItemReadRequest as SharedMarkInboxItemReadRequest,
  workspaceInboxPath,
  workspaceInboxReadPath,
  workspaceInboxMarkAllReadPath,
  NotificationSettings as SharedNotificationSettings,
  SaveNotificationSettingsRequest as SharedSaveNotificationSettingsRequest,
  notificationSettingsPath,
  channelNotifyPath,
  SetChannelNotifyRequest,
  ChannelNotifySaved as SharedChannelNotifySaved,
  pushDevicesPath,
  RegisterPushDeviceRequest as SharedRegisterPushDeviceRequest,
  UnregisterPushDeviceRequest as SharedUnregisterPushDeviceRequest,
  PushDeviceRegistered as SharedPushDeviceRegistered,
  PushDeviceUnregistered as SharedPushDeviceUnregistered,
} from "@zeke/shared";
import { isReactionEmoji } from "@zeke/shared/reactionEmoji";
import { Option, Schema } from "effect";
import { describe, expect, expectTypeOf, it } from "vitest";
import {
  apiPaths,
  apnsDeviceTokenPattern,
  createApiClient,
  liveSocketUrl,
} from "../src/lib/apiClient.ts";
import { inboxReadRequestOf } from "../src/lib/inboxModel.ts";
import { quickReactions } from "../src/lib/messageModel.ts";
import {
  liveCheckIntervalSeconds,
  liveCloseCodes,
  liveHeartbeatSeconds,
  type LiveClientMessage,
  type LiveNotice,
  livePing,
  livePong,
  liveStateChangeIntervalSeconds,
  liveTypingExpirySeconds,
  liveTypingRepeatSeconds,
  readLiveNotice,
  writeLiveClientMessage,
} from "../src/lib/liveNotices.ts";
import {
  type AcceptedInvite,
  type Channel,
  type ChannelFavoriteSaved,
  type ChannelList,
  type ChannelSequences,
  type Conversation,
  type ConversationCandidateList,
  type CurrentUser,
  type FoundConversation,
  type InvitePreview,
  type MemberList,
  type OpenedConversation,
  readAcceptedInvite,
  readChannel,
  readChannelFavoriteSaved,
  readChannelList,
  readChannelSequences,
  readConversation,
  readConversationCandidateList,
  readCurrentUser,
  readFoundConversation,
  readInvitePreview,
  readMemberList,
  readOpenedConversation,
  readWorkspace,
  readWorkspaceList,
  type Workspace,
  type WorkspaceList,
  type ChannelMemberList,
  type ChannelReadPosition,
  type ChannelSlackPeopleList,
  type ChannelUnreadPosition,
  type FollowedThreadList,
  isRecord,
  type Message,
  type MessageAnswer,
  type MessageChanges,
  type MessageDeleted,
  type MessagePage,
  type MessageSent,
  type PublicChannelList,
  readChannelMemberList,
  readChannelReadPosition,
  readChannelSlackPeopleList,
  readChannelUnreadPosition,
  readFollowedThreadList,
  readMessage,
  readMessageAnswer,
  readMessageChanges,
  readMessageDeleted,
  readMessagePage,
  readMessageSent,
  readPublicChannelList,
  readSlackSyncRetried,
  readThreadFollowState,
  readThreadPage,
  readThreadReadPosition,
  type SlackSyncRetried,
  type ThreadFollowState,
  type ThreadPage,
  type ThreadReadPosition,
  type ChannelNotifySaved,
  type InboxItem,
  type InboxItemRead,
  type InboxMarkedAllRead,
  type InboxPage,
  type MarkInboxItemReadRequest,
  type NotificationSettings,
  type RegisterPushDeviceRequest,
  type SaveNotificationSettingsRequest,
  type TagOnly,
  type UnregisterPushDeviceRequest,
  readChannelNotifySaved,
  readInboxItem,
  readInboxItemRead,
  readInboxMarkedAllRead,
  readInboxPage,
  readNotificationSettings,
  readTagOnly,
} from "../src/lib/wire.ts";
import { workspaceNameProblem } from "../src/lib/workspaceName.ts";
import { messageBody } from "./chatSamples.ts";
import { acmeWorkspace, fakeFetch, json } from "./fakes.ts";
import { inboxPage, mentionItem, reactionItem, threadItem } from "./inboxSamples.ts";
import { generalChannel, groupConversation, slackDm } from "./shellSamples.ts";

/**
 * The app reads the server's answers without bundling Effect, so its types
 * and checks are written out (`src/lib/wire.ts`). These tests hold them to
 * the shared Schemas: the types at `pnpm typecheck`, the checks here.
 */
describe("wire contracts", () => {
  it("has types every server answer fits, and that fit the server's types", () => {
    expectTypeOf<SharedCurrentUser>().toExtend<CurrentUser>();
    expectTypeOf<CurrentUser>().toExtend<SharedCurrentUser>();
    expectTypeOf<SharedWorkspace>().toExtend<Workspace>();
    expectTypeOf<Workspace>().toExtend<SharedWorkspace>();
    expectTypeOf<SharedWorkspaceList>().toExtend<WorkspaceList>();
    expectTypeOf<SharedInvitePreview>().toExtend<InvitePreview>();
    expectTypeOf<InvitePreview>().toExtend<SharedInvitePreview>();
    expectTypeOf<SharedAcceptedInvite>().toExtend<AcceptedInvite>();
  });

  it("calls the shared paths", () => {
    expect(apiPaths.currentUser).toBe(currentUserPath);
    expect(apiPaths.workspaces).toBe(workspacesPath);
    expect(apiPaths.invitePreview).toBe(invitePreviewPath);
    expect(apiPaths.acceptInvite).toBe(acceptInvitePath);
  });

  it("accepts what the shared Schemas encode, ignoring fields it does not use", () => {
    const workspace = Schema.encodeSync(SharedWorkspace)({
      ...acmeWorkspace,
      linkPreviews: false,
      messageRetention: "forever",
      iconVersion: 2,
    });
    expect(readWorkspace(workspace)).toEqual({ ...acmeWorkspace, iconVersion: 2 });
    const list = Schema.encodeSync(SharedWorkspaceList)({
      _tag: "WorkspaceList",
      workspaces: [acmeWorkspace],
    });
    expect(readWorkspaceList(list)?.workspaces).toEqual([acmeWorkspace]);
    const accepted = Schema.encodeSync(SharedAcceptedInvite)({
      _tag: "AcceptedInvite",
      workspace: acmeWorkspace,
      alreadyMember: false,
    });
    expect(readAcceptedInvite(accepted)).toEqual(accepted);
    const preview = Schema.encodeSync(SharedInvitePreview)({
      _tag: "InvitePreview",
      workspaceName: "Acme",
      role: "guest",
    });
    expect(readInvitePreview(preview)).toEqual(preview);
  });

  it("refuses what the shared Schemas refuse", () => {
    const samples: ReadonlyArray<unknown> = [
      { ...acmeWorkspace, role: "superuser" },
      { ...acmeWorkspace, id: "not-a-uuid" },
      { ...acmeWorkspace, iconVersion: 0 },
      { ...acmeWorkspace, iconVersion: 1.5 },
      { ...acmeWorkspace, _tag: "Channel" },
      { ...acmeWorkspace, name: 7 },
      null,
      [acmeWorkspace],
    ];
    const sharedAccepts = Schema.is(SharedWorkspace);
    for (const sample of samples) {
      expect({ sample, shared: sharedAccepts(sample), app: readWorkspace(sample) }).toEqual({
        sample,
        shared: false,
        app: undefined,
      });
    }
    expect(
      readInvitePreview({ _tag: "InvitePreview", workspaceName: "Acme", role: "owner" }),
    ).toBeUndefined();
    expect(readCurrentUser({ _tag: "CurrentUser", id: "a", name: "Ada" })).toBeUndefined();
  });

  it("checks workspace names exactly as the server's WorkspaceName does", () => {
    const decodes = Schema.is(Schema.toType(WorkspaceName));
    const samples = [
      "Acme",
      "  Acme  ",
      "",
      "   ",
      "a".repeat(80),
      "a".repeat(81),
      "Ünïcödé 名前",
      "👩‍💻 team",
      "evil\u202Ename",
      "tab\there",
      "line\u2028break",
      "\u200B",
      "!!!",
    ];
    for (const sample of samples) {
      const trimmed = sample.trim();
      expect({ sample, app: workspaceNameProblem(sample) === undefined }).toEqual({
        sample,
        app: decodes(trimmed),
      });
    }
  });
});

/** Whether the shared Schema decodes `encoded`, as the server's JSON. */
const sharedDecodes = (schema: Schema.Decoder<unknown>, encoded: unknown) =>
  Option.isSome(Schema.decodeUnknownOption(schema)(encoded));

describe("workspace shell wire contracts", () => {
  it("has types every server answer fits", () => {
    expectTypeOf<typeof SharedChannel.Encoded>().toExtend<Channel>();
    expectTypeOf<typeof SharedConversation.Encoded>().toExtend<Conversation>();
    expectTypeOf<typeof SharedChannelList.Encoded>().toExtend<ChannelList>();
    expectTypeOf<typeof SharedChannelSequences.Encoded>().toExtend<ChannelSequences>();
    expectTypeOf<typeof SharedMemberList.Encoded>().toExtend<MemberList>();
    expectTypeOf<
      typeof SharedConversationCandidateList.Encoded
    >().toExtend<ConversationCandidateList>();
    expectTypeOf<typeof SharedOpenedConversation.Encoded>().toExtend<OpenedConversation>();
    expectTypeOf<typeof SharedFoundConversation.Encoded>().toExtend<FoundConversation>();
    expectTypeOf<typeof SharedChannelFavoriteSaved.Encoded>().toExtend<ChannelFavoriteSaved>();
    expectTypeOf<typeof SharedLiveNotice.Encoded>().toExtend<LiveNotice>();
  });

  it("calls the shared paths and live values", () => {
    const workspaceId = acmeWorkspace.id;
    const channelId = generalChannel.id;
    expect(apiPaths.channels(workspaceId)).toBe(workspaceChannelsPath(workspaceId));
    expect(apiPaths.channelSequences(workspaceId)).toBe(channelSequencesPath(workspaceId));
    expect(apiPaths.channelFavorite(workspaceId, channelId)).toBe(
      channelFavoritePath(workspaceId, channelId),
    );
    expect(apiPaths.members(workspaceId)).toBe(workspaceMembersPath(workspaceId));
    expect(apiPaths.conversationCandidates(workspaceId)).toBe(
      conversationCandidatesPath(workspaceId),
    );
    expect(apiPaths.conversations(workspaceId)).toBe(conversationsPath(workspaceId));
    expect(apiPaths.findConversation(workspaceId)).toBe(findConversationPath(workspaceId));
    expect(apiPaths.hideConversation(workspaceId, channelId)).toBe(
      hideConversationPath(workspaceId, channelId),
    );
    expect(apiPaths.liveSocket(workspaceId)).toBe(liveSocketPath(workspaceId));
    expect(apiPaths.liveCheck(workspaceId)).toBe(liveCheckPath(workspaceId));
    for (const origin of ["https://work.zeke.so", "http://localhost:1337"]) {
      expect(liveSocketUrl(origin, workspaceId)).toBe(sharedLiveSocketUrl(origin, workspaceId));
    }
    expect({
      liveCloseCodes,
      liveHeartbeatSeconds,
      liveCheckIntervalSeconds,
      liveTypingExpirySeconds,
      livePing,
      livePong,
    }).toEqual({
      liveCloseCodes: sharedLiveCloseCodes,
      liveHeartbeatSeconds: sharedLiveHeartbeatSeconds,
      liveCheckIntervalSeconds: sharedLiveCheckIntervalSeconds,
      liveTypingExpirySeconds: sharedLiveTypingExpirySeconds,
      livePing: sharedLivePing,
      livePong: sharedLivePong,
    });
  });

  it("reads what the server writes, ignoring fields it does not use", () => {
    const list = {
      _tag: "ChannelList",
      channels: [
        {
          ...generalChannel,
          isCreator: false,
          isInChannel: true,
          createdAt: "2026-01-02T03:04:05.000Z",
          messageRetention: { own: null, keep: "forever" },
        },
      ],
      conversations: [groupConversation],
      unlistedConversationIds: [slackDm.id],
      hiddenConversations: [slackDm],
    };
    expect(sharedDecodes(SharedChannelList, list)).toBe(true);
    expect(readChannelList(list)).toEqual({
      _tag: "ChannelList",
      channels: [{ ...generalChannel, isInChannel: true }],
      conversations: [groupConversation],
      unlistedConversationIds: [slackDm.id],
      hiddenConversations: [
        {
          ...slackDm,
          slack: {
            kind: slackDm.slack.kind,
            external: slackDm.slack.external,
            linkedAt: slackDm.slack.linkedAt,
          },
        },
      ],
    });
    const sequences = {
      _tag: "ChannelSequences",
      channels: [
        {
          channelId: generalChannel.id,
          latestSequence: 9,
          lastReadSequence: 4,
          unreadCount: 3,
          mentionCount: 1,
          notifySetting: "usual",
          latestChange: 2,
        },
        { channelId: slackDm.id, latestSequence: 0 },
      ],
      unlistedConversationIds: [],
    };
    expect(sharedDecodes(SharedChannelSequences, sequences)).toBe(true);
    expect(readChannelSequences(sequences)?.channels).toEqual([
      {
        channelId: generalChannel.id,
        latestSequence: 9,
        lastReadSequence: 4,
        unreadCount: 3,
        mentionCount: 1,
        notifySetting: "usual",
      },
      { channelId: slackDm.id, latestSequence: 0 },
    ]);
    const grace = {
      userId: "graceUser03",
      name: "Grace",
      email: "grace@acme.example",
      image: null,
      role: "guest",
    } as const;
    const members = {
      _tag: "MemberList",
      members: [
        {
          _tag: "Member",
          ...grace,
          accessEndsAt: "2027-01-01T00:00:00.000Z",
          joinedAt: "2026-01-01T00:00:00.000Z",
        },
      ],
    };
    expect(sharedDecodes(SharedMemberList, members)).toBe(true);
    expect(readMemberList(members)).toEqual(members);
    const candidates = {
      _tag: "ConversationCandidateList",
      people: [{ _tag: "ConversationCandidate", ...grace }],
    };
    expect(sharedDecodes(SharedConversationCandidateList, candidates)).toBe(true);
    expect(readConversationCandidateList(candidates)).toEqual(candidates);
    const opened = { _tag: "OpenedConversation", conversation: groupConversation, created: true };
    expect(sharedDecodes(SharedOpenedConversation, opened)).toBe(true);
    expect(readOpenedConversation(opened)).toEqual(opened);
    const notFound = { _tag: "FoundConversation", conversation: null };
    expect(sharedDecodes(SharedFoundConversation, notFound)).toBe(true);
    expect(readFoundConversation(notFound)).toEqual(notFound);
    const saved = { _tag: "ChannelFavoriteSaved", channelId: generalChannel.id, favorite: true };
    expect(sharedDecodes(SharedChannelFavoriteSaved, saved)).toBe(true);
    expect(readChannelFavoriteSaved(saved)).toEqual(saved);
  });

  it("refuses what the shared Schemas refuse", () => {
    const channels: ReadonlyArray<unknown> = [
      { ...generalChannel, id: "not-a-uuid" },
      { ...generalChannel, visibility: "secret" },
      { ...generalChannel, memberCount: 1.5 },
      { ...generalChannel, isFavorite: "yes" },
      { ...generalChannel, slack: { shared: true } },
      { ...generalChannel, _tag: "Conversation" },
    ];
    for (const sample of channels) {
      expect({
        sample,
        shared: sharedDecodes(SharedChannel, sample),
        app: readChannel(sample),
      }).toEqual({ sample, shared: false, app: undefined });
    }
    const conversations: ReadonlyArray<unknown> = [
      { ...groupConversation, lastEntryAt: "yesterday" },
      { ...groupConversation, people: [{ userId: "a", name: "Ada" }] },
      { ...groupConversation, slack: { kind: "channel", external: false } },
      {
        ...groupConversation,
        lastEntryPreview: { kind: "image", text: "", authorName: null, isSelf: false },
      },
      { ...groupConversation, isNotes: undefined },
    ];
    for (const sample of conversations) {
      expect({
        sample,
        shared: sharedDecodes(SharedConversation, sample),
        app: readConversation(sample),
      }).toEqual({ sample, shared: false, app: undefined });
    }
    const sequences = {
      _tag: "ChannelSequences",
      channels: [{ channelId: generalChannel.id, latestSequence: 1, unreadCount: 101 }],
      unlistedConversationIds: [],
    };
    expect(sharedDecodes(SharedChannelSequences, sequences)).toBe(false);
    expect(readChannelSequences(sequences)).toBeUndefined();
  });

  it("reads every live notice the room writes, as the shared reader does", () => {
    const channelId = generalChannel.id;
    const messageId = "5b0c2f1e-9d8a-4c7b-8e6f-1a2b3c4d5e6f";
    const notices: ReadonlyArray<SharedLiveNotice> = [
      {
        _tag: "Hello",
        protocolVersion: 1,
        people: [{ userId: "graceUser03", presence: "away" }],
      },
      {
        _tag: "ChannelMessage",
        channelId,
        sequence: 4,
        position: 4,
        authorUserId: "graceUser03",
        inMainList: true,
        isReply: false,
        mentions: { userIds: ["adaUser01"], channel: false, here: true },
      },
      { _tag: "ChannelMessage", channelId, sequence: 5 },
      {
        _tag: "MessagesChanged",
        channelId,
        change: 2,
        countsChanged: true,
        deletedSequence: 3,
        reactionOnly: false,
      },
      {
        _tag: "MessageReacted",
        channelId,
        messageId,
        sequence: 3,
        emoji: "👍",
        reactorUserId: "graceUser03",
        change: 4,
      },
      { _tag: "ChannelRead", channelId, lastReadSequence: 4 },
      {
        _tag: "ChannelUnread",
        channelId,
        markId: messageId,
        lastReadSequence: 1,
        latestSequence: 4,
        unreadCount: 3,
        mentionCount: 0,
      },
      { _tag: "ThreadRead", channelId, parentMessageId: messageId, lastSeenSequence: 2 },
      {
        _tag: "ThreadFollow",
        channelId,
        parentMessageId: messageId,
        following: true,
        lastSeenSequence: 2,
      },
      { _tag: "ChannelNotifyChanged", channelId, setting: "mentions" },
      { _tag: "NotificationSettingsChanged" },
      { _tag: "InboxChanged" },
      { _tag: "ChannelsChanged" },
      { _tag: "MembersChanged" },
      { _tag: "SlackChanged", linksChanged: false },
      { _tag: "SlackChanged" },
      { _tag: "CustomEmojiChanged" },
      { _tag: "Presence", userId: "graceUser03", presence: "hidden" },
      { _tag: "Typing", channelId, userId: "graceUser03", typing: true },
      {
        _tag: "ThreadTyping",
        channelId,
        parentMessageId: messageId,
        userId: "graceUser03",
        typing: false,
      },
    ];
    for (const notice of notices) {
      const text = writeLiveNotice(notice);
      const read = readLiveNotice(text);
      expect({ tag: notice["_tag"], read: read?.["_tag"] }).toEqual({
        tag: notice["_tag"],
        read: notice["_tag"],
      });
      // Every field the app reads is the one the room wrote.
      expect(sharedReadLiveNotice(text)).toMatchObject(read ?? {});
    }
  });

  it("ignores what the shared reader ignores", () => {
    const channelId = generalChannel.id;
    const texts = [
      livePong,
      "not json",
      "[]",
      JSON.stringify({ _tag: "SomethingNew", channelId }),
      JSON.stringify({ _tag: "ChannelMessage", channelId, sequence: 0 }),
      JSON.stringify({ _tag: "ChannelMessage", channelId: "nope", sequence: 1 }),
      JSON.stringify({ _tag: "ChannelRead", channelId, lastReadSequence: -1 }),
      JSON.stringify({ _tag: "Presence", userId: "a", presence: "busy" }),
      JSON.stringify({ _tag: "Typing", channelId, userId: "a" }),
      JSON.stringify({ _tag: "SlackChanged", linksChanged: "yes" }),
      JSON.stringify({ _tag: "Hello", protocolVersion: 1, people: [{ userId: "a" }] }),
      JSON.stringify({ _tag: "ChannelNotifyChanged", channelId, setting: "loud" }),
    ];
    for (const text of texts) {
      expect({ text, shared: sharedReadLiveNotice(text), app: readLiveNotice(text) }).toEqual({
        text,
        shared: undefined,
        app: undefined,
      });
    }
  });
});

describe("message and thread wire contracts", () => {
  const workspaceId = acmeWorkspace.id;
  const channelId = generalChannel.id;
  const messageId = messageBody(1).id;

  it("has types every server answer fits", () => {
    expectTypeOf<typeof SharedMessage.Encoded>().toExtend<Message>();
    expectTypeOf<typeof SharedMessagePage.Encoded>().toExtend<MessagePage>();
    expectTypeOf<typeof SharedThreadPage.Encoded>().toExtend<ThreadPage>();
    expectTypeOf<typeof SharedMessageChanges.Encoded>().toExtend<MessageChanges>();
    expectTypeOf<typeof SharedMessageSent.Encoded>().toExtend<MessageSent>();
    expectTypeOf<typeof SharedMessageEdited.Encoded>().toExtend<MessageAnswer<"MessageEdited">>();
    expectTypeOf<typeof SharedMessageReactionChanged.Encoded>().toExtend<
      MessageAnswer<"MessageReactionChanged">
    >();
    expectTypeOf<typeof SharedMessageDeleted.Encoded>().toExtend<MessageDeleted>();
    expectTypeOf<typeof SharedSlackSyncRetried.Encoded>().toExtend<SlackSyncRetried>();
    expectTypeOf<typeof SharedChannelReadPosition.Encoded>().toExtend<ChannelReadPosition>();
    expectTypeOf<typeof SharedChannelUnreadPosition.Encoded>().toExtend<ChannelUnreadPosition>();
    expectTypeOf<typeof SharedThreadReadPosition.Encoded>().toExtend<ThreadReadPosition>();
    expectTypeOf<typeof SharedThreadFollowState.Encoded>().toExtend<ThreadFollowState>();
    expectTypeOf<typeof SharedFollowedThreadList.Encoded>().toExtend<FollowedThreadList>();
    expectTypeOf<typeof SharedChannelMemberList.Encoded>().toExtend<ChannelMemberList>();
    expectTypeOf<typeof SharedChannelSlackPeopleList.Encoded>().toExtend<ChannelSlackPeopleList>();
    expectTypeOf<typeof SharedPublicChannelList.Encoded>().toExtend<PublicChannelList>();
    expectTypeOf<LiveClientMessage>().toExtend<SharedLiveClientMessage>();
  });

  it("calls the shared paths", () => {
    const pages = [{}, { beforePosition: 41, limit: 50 }, { afterPosition: 0 }] as const;
    for (const page of pages) {
      expect(apiPaths.messagesByPosition(workspaceId, channelId, page)).toBe(
        messagesByPositionPath(workspaceId, channelId, page),
      );
    }
    expect(apiPaths.messagesChangedAfter(workspaceId, channelId, 7)).toBe(
      messagesChangedAfterPath(workspaceId, channelId, { changedAfter: 7, positions: true }),
    );
    expect(apiPaths.sendMessage(workspaceId, channelId)).toBe(
      sendMessagePath(workspaceId, channelId, { positions: true }),
    );
    expect(apiPaths.message(workspaceId, channelId, messageId)).toBe(
      messagePath(workspaceId, channelId, messageId, { positions: true }),
    );
    for (const emoji of quickReactions) {
      expect(apiPaths.messageReaction(workspaceId, channelId, messageId, emoji)).toBe(
        messageReactionPath(workspaceId, channelId, messageId, emoji, { positions: true }),
      );
    }
    expect(apiPaths.messageSlackRetry(workspaceId, channelId, messageId)).toBe(
      messageSlackRetryPath(workspaceId, channelId, messageId),
    );
    expect(apiPaths.threadReplies(workspaceId, channelId, messageId)).toBe(
      threadRepliesPath(workspaceId, channelId, messageId, { positions: true }),
    );
    expect(apiPaths.threadReplies(workspaceId, channelId, messageId, { before: 9 })).toBe(
      threadRepliesPath(workspaceId, channelId, messageId, { positions: true, before: 9 }),
    );
    expect(apiPaths.threadRead(workspaceId, channelId, messageId)).toBe(
      threadReadPath(workspaceId, channelId, messageId),
    );
    expect(apiPaths.channelRead(workspaceId, channelId)).toBe(
      channelReadPath(workspaceId, channelId),
    );
    expect(apiPaths.channelUnread(workspaceId, channelId)).toBe(
      channelUnreadPath(workspaceId, channelId),
    );
    expect(apiPaths.threadFollow(workspaceId, channelId, messageId)).toBe(
      threadFollowPath(workspaceId, channelId, messageId),
    );
    const before = { lastReplyAt: "2026-12-09T10:00:00.123456Z", parentMessageId: messageId };
    for (const options of [{}, { unreadsOnly: true }, { unreadsOnly: true, before }]) {
      expect(apiPaths.workspaceThreads(workspaceId, options)).toBe(
        workspaceThreadsPath(workspaceId, options),
      );
    }
    expect(apiPaths.joinChannel(workspaceId, channelId)).toBe(
      joinChannelPath(workspaceId, channelId),
    );
    expect(apiPaths.channelMembers(workspaceId, channelId)).toBe(
      channelMembersPath(workspaceId, channelId),
    );
    expect(apiPaths.channelSlackPeople(workspaceId, channelId, "Lin & co")).toBe(
      channelSlackPeoplePath(workspaceId, channelId, "Lin & co"),
    );
    expect(apiPaths.publicChannels(workspaceId)).toBe(publicChannelsPath(workspaceId));
  });

  it("sends bodies the shared request Schemas accept", async () => {
    const bodies: Array<{ readonly url: string; readonly body: unknown }> = [];
    const { fetch } = fakeFetch((request) => {
      bodies.push({
        url: request.url,
        body: request.body === undefined ? undefined : JSON.parse(request.body),
      });
      return json(500, {});
    });
    const api = createApiClient({
      serverOrigin: "https://work.zeke.so",
      scheme: "zeke-mobile",
      fetch,
      getRetries: 0,
    });
    const send = { clientMessageId: messageBody(9).id, text: "Hi", alsoInChannel: true };
    await api.sendMessage("t", workspaceId, channelId, { ...send, parentMessageId: null });
    await api.sendMessage("t", workspaceId, channelId, { ...send, parentMessageId: messageId });
    await api.editMessage("t", workspaceId, channelId, messageId, {
      text: "Edited",
      editId: messageBody(10).id,
    });
    await api.markChannelRead("t", workspaceId, channelId, 4);
    await api.markChannelUnread("t", workspaceId, channelId, {
      messageId,
      markId: messageBody(11).id,
    });
    await api.markThreadRead("t", workspaceId, channelId, messageId, 3);
    await api.setThreadFollow("t", workspaceId, channelId, messageId, true);
    const schemas = [
      SendMessageRequest,
      SendMessageRequest,
      EditMessageRequest,
      MarkChannelReadRequest,
      MarkChannelUnreadRequest,
      MarkThreadReadRequest,
      SetThreadFollowRequest,
    ] as const;
    expect(bodies).toHaveLength(schemas.length);
    for (const [index, schema] of schemas.entries()) {
      expect({ index, accepted: sharedDecodes(schema, bodies[index]?.body) }).toEqual({
        index,
        accepted: true,
      });
    }
    // A message, not a reply, never says `alsoInChannel`, which the server refuses alone.
    expect(bodies[0]?.body).toEqual({ clientMessageId: send.clientMessageId, text: "Hi" });
  });

  it("reads every answer the server writes, as the shared Schemas decode it", () => {
    const parent = messageBody(1, {
      thread: {
        replyCount: 1,
        lastReplyAt: "2026-12-09T10:00:00.000Z",
        lastReplySequence: 2,
        recentRepliers: [{ userId: "slack:S1", name: "Lin", hasPicture: true }],
        following: true,
        lastSeenSequence: 1,
      },
      mentions: {
        people: [
          { userId: "adaUser01", name: "Ada" },
          { userId: "S1", name: "Lin", slack: true },
        ],
        channel: true,
        here: false,
      },
      mentionsReader: true,
      reactions: [
        { emoji: "👍", count: 2, reacted: true, people: [{ userId: "b", name: "Bram" }] },
      ],
      linkPreviews: [
        {
          position: 0,
          url: "https://zeke.so/",
          state: "ready",
          source: "page",
          siteName: "Zeke",
          title: "Zeke",
          hasImage: false,
          hasIcon: true,
        },
      ],
      files: [
        {
          id: messageBody(5).id,
          name: "plan.pdf",
          size: 10,
          kind: null,
          width: null,
          height: null,
          hasPreview: false,
        },
      ],
      slackAuthor: null,
      fromSlack: true,
      slackNotSent: true,
      slackNotSentReason: "unavailable",
      slackHistory: true,
      editedAt: "2026-12-09T11:00:00.000Z",
      change: 3,
    });
    const reply = messageBody(2, {
      author: null,
      slackAuthor: {
        slackPersonId: "S1",
        name: "Lin",
        kind: "person",
        company: "Globex",
        hasPicture: false,
      },
      reply: {
        parentMessageId: parent.id,
        parentSequence: 1,
        parentPosition: 1,
        parentExcerpt: "Message 1",
        parentExcerptCut: false,
        alsoInChannel: true,
        thread: { replyCount: 1, lastReplyAt: "2026-12-09T10:00:00.000Z", lastReplySequence: 2 },
      },
    });
    const event = messageBody(3, {
      text: "",
      event: { _tag: "SlackLinked", slackChannelName: "general", automatic: true },
    });
    const samples: ReadonlyArray<
      readonly [Schema.Decoder<unknown>, unknown, (body: unknown) => unknown]
    > = [
      [SharedMessage, parent, readMessage],
      [SharedMessage, reply, readMessage],
      [SharedMessage, event, readMessage],
      [
        SharedMessagePage,
        {
          _tag: "MessagePage",
          messages: [parent, reply, event],
          latestSequence: 3,
          latestChange: 3,
          latestPosition: 5,
          hasMore: false,
        },
        readMessagePage,
      ],
      [
        SharedThreadPage,
        {
          _tag: "ThreadPage",
          parent,
          replies: [reply],
          latestSequence: 3,
          latestChange: 3,
          latestPosition: 5,
          hasMore: false,
        },
        readThreadPage,
      ],
      [
        SharedMessageChanges,
        { _tag: "MessageChanges", messages: [parent], latestChange: 3, hasMore: false },
        readMessageChanges,
      ],
      [
        SharedMessageSent,
        { _tag: "MessageSent", message: parent, latestSequence: 3, latestPosition: 5 },
        readMessageSent,
      ],
      [
        SharedMessageEdited,
        { _tag: "MessageEdited", message: parent },
        readMessageAnswer("MessageEdited"),
      ],
      [
        SharedMessageReactionChanged,
        { _tag: "MessageReactionChanged", message: parent },
        readMessageAnswer("MessageReactionChanged"),
      ],
      [
        SharedMessageDeleted,
        { _tag: "MessageDeleted", messages: [parent], change: 4 },
        readMessageDeleted,
      ],
      [SharedSlackSyncRetried, { _tag: "SlackSyncRetried", queued: 1 }, readSlackSyncRetried],
      [
        SharedChannelReadPosition,
        { _tag: "ChannelReadPosition", channelId, lastReadSequence: 3 },
        readChannelReadPosition,
      ],
      [
        SharedChannelUnreadPosition,
        {
          _tag: "ChannelUnreadPosition",
          channelId,
          markId: messageId,
          lastReadSequence: 1,
          latestSequence: 3,
          unreadCount: 2,
          mentionCount: 0,
        },
        readChannelUnreadPosition,
      ],
      [
        SharedThreadReadPosition,
        { _tag: "ThreadReadPosition", channelId, parentMessageId: messageId, lastSeenSequence: 2 },
        readThreadReadPosition,
      ],
      [
        SharedThreadFollowState,
        {
          _tag: "ThreadFollowState",
          channelId,
          parentMessageId: messageId,
          following: false,
          lastSeenSequence: 0,
        },
        readThreadFollowState,
      ],
      [
        SharedChannelMemberList,
        {
          _tag: "ChannelMemberList",
          members: [
            {
              _tag: "ChannelMember",
              userId: "graceUser03",
              name: "Grace",
              email: "grace@acme.example",
              image: null,
              role: "guest",
              joinedAt: "2026-01-01T00:00:00.000Z",
            },
          ],
          slackPeople: [
            {
              id: "S1",
              name: "Lin",
              external: true,
              company: "Globex",
              hasPicture: true,
              inChannel: true,
            },
            {
              id: "S2",
              name: "Old",
              external: false,
              company: null,
              inactive: true,
              inChannel: false,
            },
          ],
          slackPeopleHasMore: true,
        },
        readChannelMemberList,
      ],
      [
        SharedChannelSlackPeopleList,
        {
          _tag: "ChannelSlackPeopleList",
          slackPeople: [
            { id: "S3", name: "Kai", external: false, company: null, inChannel: false },
          ],
        },
        readChannelSlackPeopleList,
      ],
      [
        SharedPublicChannelList,
        {
          _tag: "PublicChannelList",
          channels: [{ ...generalChannel, isInChannel: false, isCreator: false }],
        },
        readPublicChannelList,
      ],
      [
        SharedFollowedThreadList,
        {
          _tag: "FollowedThreadList",
          threads: [
            {
              channelId,
              channelKind: "channel",
              channelName: "general",
              channelVisibility: "public",
              people: [],
              slackPeople: [],
              parentMessageId: parent.id,
              parentSequence: 1,
              parentAuthor: parent["author"],
              parentSlackAuthor: null,
              parentExcerpt: "Message 1",
              parentExcerptCut: false,
              parentCreatedAt: "2026-12-09T09:00:00.000Z",
              parentFileCount: 0,
              replyCount: 1,
              lastReplyAt: "2026-12-09T10:00:00.000Z",
              lastReplySequence: 2,
              lastSeenSequence: 1,
              recentRepliers: [{ userId: "bramUser02", name: "Bram" }],
              latestReply: {
                messageId: reply.id,
                sequence: 2,
                author: null,
                slackAuthor: reply["slackAuthor"],
                excerpt: "Sure",
                excerptCut: false,
                createdAt: "2026-12-09T10:00:00.000Z",
                fileCount: 0,
              },
              following: true,
              hasNew: true,
            },
          ],
          hasMore: true,
          hasUnread: true,
          nextBefore: { lastReplyAt: "2026-12-09 10:00:00.123456+00", parentMessageId: parent.id },
        },
        readFollowedThreadList,
      ],
    ];
    for (const [schema, sample, read] of samples) {
      const tag = isRecord(sample) ? sample["_tag"] : undefined;
      expect({
        tag,
        shared: sharedDecodes(schema, sample),
        app: read(sample) !== undefined,
      }).toEqual({
        tag,
        shared: true,
        app: true,
      });
    }
    const decodedParent = readMessage(parent);
    expect(decodedParent).toMatchObject({
      position: 1,
      mentions: { channel: true, people: [{ userId: "adaUser01" }, { userId: "S1", slack: true }] },
      files: [{ name: "plan.pdf" }],
      linkPreviews: [{ title: "Zeke", siteName: "Zeke", hasImage: false, hasIcon: true }],
      slackNotSentReason: "unavailable",
    });
    // Cached SQLite rows store JSON.stringify(decoded): every decoded message must re-read cleanly.
    for (const decoded of [decodedParent, readMessage(reply), readMessage(event)]) {
      expect(decoded).toBeDefined();
      expect(readMessage(JSON.parse(JSON.stringify(decoded)))).toEqual(decoded);
    }
    expect(readMessage(reply)?.slackAuthor).toMatchObject({ company: "Globex" });
  });

  it("refuses what the shared Schemas refuse", () => {
    const samples: ReadonlyArray<unknown> = [
      messageBody(1, { id: "not-a-uuid" }),
      messageBody(1, { sequence: 0 }),
      messageBody(1, { position: 0 }),
      messageBody(1, { createdAt: "yesterday" }),
      messageBody(1, { author: { userId: "a", name: "Ada", image: null } }),
      messageBody(1, { event: { _tag: "SomethingNew" } }),
      messageBody(1, { reactions: [{ emoji: "", count: 1, reacted: true, people: [] }] }),
      messageBody(1, {
        linkPreviews: [
          { position: 0, url: "x", state: "odd", source: "page", hasImage: false, hasIcon: false },
        ],
      }),
      messageBody(1, {
        thread: { replyCount: 0, lastReplyAt: "2026-12-09T10:00:00.000Z", lastReplySequence: 1 },
      }),
      messageBody(1, {
        mentions: {
          people: [{ userId: "a", name: "Ada", slack: false }],
          channel: false,
          here: false,
        },
      }),
      messageBody(1, { change: 0 }),
    ];
    for (const sample of samples) {
      expect({
        sample,
        shared: sharedDecodes(SharedMessage, sample),
        app: readMessage(sample),
      }).toEqual({
        sample,
        shared: false,
        app: undefined,
      });
    }
  });

  it("writes client messages the room reads, and keeps the room's timings", () => {
    const messages: ReadonlyArray<LiveClientMessage> = [
      { _tag: "Viewing", channelId },
      { _tag: "Viewing", channelId: null },
      { _tag: "Typing", channelId, typing: true },
      { _tag: "ThreadTyping", channelId, parentMessageId: messageId, typing: false },
    ];
    for (const message of messages) {
      expect(readLiveClientMessage(writeLiveClientMessage(message))).toEqual(message);
    }
    expect({ liveStateChangeIntervalSeconds, liveTypingRepeatSeconds }).toEqual({
      liveStateChangeIntervalSeconds: sharedLiveStateChangeIntervalSeconds,
      liveTypingRepeatSeconds: sharedLiveTypingRepeatSeconds,
    });
  });

  it("keeps each quick reaction in the form the server stores", () => {
    for (const emoji of quickReactions) {
      expect({ emoji, canonical: isReactionEmoji(emoji) }).toEqual({ emoji, canonical: true });
    }
  });
});

describe("inbox, notification and push wire contracts", () => {
  const workspaceId = acmeWorkspace.id;
  const channelId = generalChannel.id;
  const apnsToken = "ab".repeat(32);

  it("has types every server answer fits, and request bodies the server's types take", () => {
    expectTypeOf<typeof SharedInboxPage.Encoded>().toExtend<InboxPage>();
    expectTypeOf<typeof SharedInboxItem.Encoded>().toExtend<InboxItem>();
    expectTypeOf<typeof SharedInboxItemRead.Encoded>().toExtend<InboxItemRead>();
    expectTypeOf<typeof SharedInboxMarkedAllRead.Encoded>().toExtend<InboxMarkedAllRead>();
    expectTypeOf<typeof SharedNotificationSettings.Encoded>().toExtend<NotificationSettings>();
    expectTypeOf<typeof SharedChannelNotifySaved.Encoded>().toExtend<ChannelNotifySaved>();
    expectTypeOf<typeof SharedPushDeviceRegistered.Encoded>().toExtend<
      TagOnly<"PushDeviceRegistered">
    >();
    expectTypeOf<typeof SharedPushDeviceUnregistered.Encoded>().toExtend<
      TagOnly<"PushDeviceUnregistered">
    >();
    expectTypeOf<MarkInboxItemReadRequest>().toExtend<
      typeof SharedMarkInboxItemReadRequest.Encoded
    >();
    expectTypeOf<SaveNotificationSettingsRequest>().toExtend<
      typeof SharedSaveNotificationSettingsRequest.Encoded
    >();
    expectTypeOf<RegisterPushDeviceRequest>().toExtend<
      typeof SharedRegisterPushDeviceRequest.Encoded
    >();
    expectTypeOf<UnregisterPushDeviceRequest>().toExtend<
      typeof SharedUnregisterPushDeviceRequest.Encoded
    >();
  });

  it("calls the shared paths", () => {
    const before = { activityAt: "2026-12-09T10:00:00.123456Z", itemKey: "mention:a b" };
    for (const options of [
      {},
      { filter: "all" },
      { filter: "mentions" },
      { filter: "reactions", unreadsOnly: true },
      { filter: "threads", unreadsOnly: false, limit: 30, before },
    ] as const) {
      expect(apiPaths.inbox(workspaceId, options)).toBe(workspaceInboxPath(workspaceId, options));
    }
    expect(apiPaths.inboxRead(workspaceId)).toBe(workspaceInboxReadPath(workspaceId));
    expect(apiPaths.inboxMarkAllRead(workspaceId)).toBe(workspaceInboxMarkAllReadPath(workspaceId));
    expect(apiPaths.channelNotify(workspaceId, channelId)).toBe(
      channelNotifyPath(workspaceId, channelId),
    );
    expect(apiPaths.notificationSettings).toBe(notificationSettingsPath);
    expect(apiPaths.pushDevices).toBe(pushDevicesPath);
  });

  it("sends bodies the shared request Schemas accept", async () => {
    const sent: Array<{ readonly method: string; readonly url: string; readonly body: unknown }> =
      [];
    const { fetch } = fakeFetch((request) => {
      sent.push({
        method: request.method,
        url: request.url,
        body: request.body === undefined ? undefined : JSON.parse(request.body),
      });
      return json(500, {});
    });
    const api = createApiClient({
      serverOrigin: "https://work.zeke.so",
      scheme: "zeke-mobile",
      fetch,
      getRetries: 0,
    });
    for (const sample of [mentionItem(1), threadItem(2), reactionItem(3)]) {
      const item = readInboxItem(sample);
      if (item !== undefined) {
        await api.markInboxItemRead("t", workspaceId, inboxReadRequestOf(item));
      }
    }
    await api.markAllInboxRead("t", workspaceId);
    await api.setChannelNotify("t", workspaceId, channelId, "nothing");
    const base = { notifyAbout: "all", showMessage: false, playSound: true } as const;
    await api.saveNotificationSettings("t", base);
    await api.saveNotificationSettings("t", { ...base, notifyReactions: false, pausedUntil: null });
    await api.saveNotificationSettings("t", {
      ...base,
      pausedUntil: "2026-12-10T09:00:00.000Z",
    });
    await api.registerPushDevice("t", { token: apnsToken, environment: "sandbox" });
    await api.unregisterPushDevice("t", { token: apnsToken, environment: "production" });
    // Never sent: not an APNs token.
    await api.registerPushDevice("t", { token: "ExponentPushToken[x]", environment: "sandbox" });
    await api.unregisterPushDevice("t", { token: "abc", environment: "sandbox" });
    const schemas: ReadonlyArray<Schema.Decoder<unknown> | null> = [
      SharedMarkInboxItemReadRequest,
      SharedMarkInboxItemReadRequest,
      SharedMarkInboxItemReadRequest,
      null,
      SetChannelNotifyRequest,
      SharedSaveNotificationSettingsRequest,
      SharedSaveNotificationSettingsRequest,
      SharedSaveNotificationSettingsRequest,
      SharedRegisterPushDeviceRequest,
      SharedUnregisterPushDeviceRequest,
    ];
    expect(sent).toHaveLength(schemas.length);
    for (const [index, schema] of schemas.entries()) {
      const body = sent[index]?.body;
      expect({
        index,
        accepted: schema === null ? body === undefined : sharedDecodes(schema, body),
      }).toEqual({ index, accepted: true });
    }
    expect(sent[1]?.body).toEqual({
      kind: "thread",
      channelId,
      messageId: readInboxItem(threadItem(2))?.parentMessageId,
      lastReplySequence: 9,
    });
    expect(sent[3]?.method).toBe("POST");
    expect(sent[3]?.url).toMatch(/mark-all-read$/);
    // An older server's fields stay out unless the app has them.
    expect(sent[5]?.body).toEqual(base);
    expect(sent[6]?.body).toEqual({ ...base, notifyReactions: false, pausedUntil: null });
    expect(sent[8]).toMatchObject({
      method: "POST",
      body: {
        platform: "ios",
        token: apnsToken,
        environment: "sandbox",
        bundleId: "so.zeke.mobile",
      },
    });
    expect(sent[9]).toMatchObject({ method: "DELETE" });
  });

  it("checks APNs tokens as the server does", () => {
    for (const token of [
      apnsToken,
      "AB".repeat(32),
      "a".repeat(200),
      "a".repeat(63),
      "g".repeat(64),
    ]) {
      expect({
        token,
        app: apnsDeviceTokenPattern.test(token),
        shared: sharedDecodes(SharedUnregisterPushDeviceRequest, {
          platform: "ios",
          token,
          environment: "sandbox",
        }),
      }).toEqual({
        token,
        app: apnsDeviceTokenPattern.test(token),
        shared: apnsDeviceTokenPattern.test(token),
      });
    }
  });

  it("reads every answer the server writes, as the shared Schemas decode it", () => {
    const answers: ReadonlyArray<
      readonly [Schema.Decoder<unknown>, unknown, (body: unknown) => unknown]
    > = [
      [
        SharedInboxPage,
        inboxPage([mentionItem(3), threadItem(2), reactionItem(1)], 3, {
          activityAt: "2026-12-09T10:01:00.123456Z",
          itemKey: "reaction:x",
        }),
        readInboxPage,
      ],
      [
        SharedInboxPage,
        inboxPage(
          [
            mentionItem(4, {
              mentionKind: "channel",
              author: null,
              slackAuthor: {
                slackPersonId: "U1",
                name: "Lin",
                kind: "person",
                company: "Partner Co",
                hasPicture: false,
              },
              parentMessageId: threadItem(2)["parentMessageId"],
              fileCount: 2,
              excerptCut: true,
            }),
            threadItem(5, { latestReply: null, recentRepliers: [] }),
            reactionItem(6, { reactors: [], totalReactorCount: 9 }),
          ],
          0,
        ),
        readInboxPage,
      ],
      [
        SharedInboxItemRead,
        { _tag: "InboxItemRead", kind: "mention", channelId, messageId: channelId, unreadCount: 2 },
        readInboxItemRead,
      ],
      [
        SharedInboxMarkedAllRead,
        {
          _tag: "InboxMarkedAllRead",
          markedAllReadAt: "2026-12-09T12:00:00.123456Z",
          unreadCount: 0,
        },
        readInboxMarkedAllRead,
      ],
      [
        SharedNotificationSettings,
        {
          _tag: "NotificationSettings",
          notifyAbout: "nothing",
          showMessage: true,
          playSound: false,
        },
        readNotificationSettings,
      ],
      [
        SharedNotificationSettings,
        {
          _tag: "NotificationSettings",
          notifyAbout: "all",
          showMessage: false,
          playSound: true,
          notifyReactions: false,
          pausedUntil: "2026-12-10T09:00:00.000000Z",
        },
        readNotificationSettings,
      ],
      [
        SharedChannelNotifySaved,
        { _tag: "ChannelNotifySaved", channelId, setting: "mentions" },
        readChannelNotifySaved,
      ],
      [
        SharedPushDeviceRegistered,
        { _tag: "PushDeviceRegistered" },
        readTagOnly("PushDeviceRegistered"),
      ],
      [
        SharedPushDeviceUnregistered,
        { _tag: "PushDeviceUnregistered" },
        readTagOnly("PushDeviceUnregistered"),
      ],
    ];
    for (const [index, [schema, body, read]] of answers.entries()) {
      expect({ index, shared: sharedDecodes(schema, body) }).toEqual({ index, shared: true });
      expect({ index, read: read(body) }).toEqual({ index, read: body });
    }
  });

  it("refuses what the shared Schemas refuse", () => {
    const samples: ReadonlyArray<
      readonly [Schema.Decoder<unknown>, unknown, (body: unknown) => unknown]
    > = [
      [SharedInboxItem, mentionItem(1, { messageId: "nope" }), readInboxItem],
      [SharedInboxItem, mentionItem(1, { mentionKind: "everyone" }), readInboxItem],
      [SharedInboxItem, mentionItem(1, { activityAt: "yesterday" }), readInboxItem],
      [SharedInboxItem, mentionItem(1, { isUnread: "yes" }), readInboxItem],
      [SharedInboxItem, mentionItem(1, { sequence: 0 }), readInboxItem],
      [SharedInboxItem, threadItem(1, { replyCount: 0 }), readInboxItem],
      [SharedInboxItem, threadItem(1, { channelKind: "dm" }), readInboxItem],
      [SharedInboxItem, reactionItem(1, { totalReactorCount: 0 }), readInboxItem],
      [SharedInboxItem, reactionItem(1, { emojis: [{ emoji: "🎉", count: 0 }] }), readInboxItem],
      [
        SharedInboxItem,
        reactionItem(1, {
          reactors: Array.from({ length: 6 }, (_, n) => ({ userId: `u${n}`, name: "Ada" })),
        }),
        readInboxItem,
      ],
      [SharedInboxItem, { ...mentionItem(1), _tag: "InboxSomethingNew" }, readInboxItem],
      [SharedInboxPage, { ...inboxPage([], 0), unreadCount: -1 }, readInboxPage],
      [SharedInboxPage, { ...inboxPage([], 0), nextBefore: { activityAt: 1 } }, readInboxPage],
      [
        SharedInboxItemRead,
        { _tag: "InboxItemRead", kind: "star", channelId, messageId: channelId, unreadCount: 0 },
        readInboxItemRead,
      ],
      [
        SharedNotificationSettings,
        { _tag: "NotificationSettings", notifyAbout: "some", showMessage: true, playSound: true },
        readNotificationSettings,
      ],
      [
        SharedNotificationSettings,
        {
          _tag: "NotificationSettings",
          notifyAbout: "all",
          showMessage: true,
          playSound: true,
          pausedUntil: "2026-12-10T09:00:00+01:00",
        },
        readNotificationSettings,
      ],
      [
        SharedNotificationSettings,
        {
          _tag: "NotificationSettings",
          notifyAbout: "all",
          showMessage: true,
          playSound: true,
          pausedUntil: "2026-02-30T09:00:00Z",
        },
        readNotificationSettings,
      ],
      [
        SharedChannelNotifySaved,
        { _tag: "ChannelNotifySaved", channelId, setting: "loud" },
        readChannelNotifySaved,
      ],
    ];
    for (const [index, [schema, sample, read]] of samples.entries()) {
      expect({ index, shared: sharedDecodes(schema, sample), app: read(sample) }).toEqual({
        index,
        shared: false,
        app: undefined,
      });
    }
  });
});
