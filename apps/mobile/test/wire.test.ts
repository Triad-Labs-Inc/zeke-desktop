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
  messagesAfterPath,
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
  InboxItemRead as SharedInboxItemRead,
  InboxMarkedAllRead as SharedInboxMarkedAllRead,
  MarkInboxItemReadRequest,
  workspaceInboxPath,
  workspaceInboxReadPath,
  workspaceInboxMarkAllReadPath,
  NotificationSettings as SharedNotificationSettings,
  SaveNotificationSettingsRequest,
  ChannelNotifySaved as SharedChannelNotifySaved,
  SetChannelNotifyRequest,
  channelNotifyPath,
  notificationSettingsPath,
  AnalyticsPreference as SharedAnalyticsPreference,
  SaveAnalyticsPreferenceRequest,
  analyticsPreferencePath,
  PushDeviceRegistered as SharedPushDeviceRegistered,
  PushDeviceUnregistered as SharedPushDeviceUnregistered,
  RegisterPushDeviceRequest,
  UnregisterPushDeviceRequest,
  pushDevicesPath,
  mobileBundleIds,
  SearchResults as SharedSearchResults,
  WorkspaceSearchOptions as SharedWorkspaceSearchOptions,
  workspaceSearchPath,
  channelFilePath,
  channelFilesPath,
  fileCompletePath,
  fileMediaQuery,
  filePiecePath,
  filePreviewPath,
  FilePieceStored as SharedFilePieceStored,
  FilePreviewStored as SharedFilePreviewStored,
  FileUploadCompleted as SharedFileUploadCompleted,
  FileUploadRemoved as SharedFileUploadRemoved,
  FileUploadStarted as SharedFileUploadStarted,
  fileTypeBlockedSentence as sharedFileTypeBlockedSentence,
  MessageFile as SharedMessageFile,
  maxKeptUploads as sharedMaxKeptUploads,
  RemoveUnsentUploadsRequest,
  SlackFile as SharedSlackFile,
  StartFileUploadRequest,
  UnsentUploadsRemoved as SharedUnsentUploadsRemoved,
  unsentUploadsRemovePath,
  AddChannelMemberRequest,
  channelArchivePath,
  channelDescriptionPath,
  channelMemberPath,
  channelPath,
  CreateChannelRequest,
  CreatedInvite as SharedCreatedInvite,
  CreateInviteRequest,
  EmailInvitesSent as SharedEmailInvitesSent,
  Invite as SharedInvite,
  InviteList as SharedInviteList,
  InviteResent as SharedInviteResent,
  leaveChannelPath,
  RenameChannelRequest,
  SendEmailInvitesRequest,
  SetChannelArchivedRequest,
  SetChannelDescriptionRequest,
  workspaceEmailInvitesPath,
  workspaceInvitePath,
  workspaceInviteRegeneratePath,
  workspaceInviteResendPath,
  workspaceInvitesPath,
  DisconnectOwnSlackRequest,
  FinishSlackConnectRequest,
  LinkSlackChannelRequest,
  SlackChannel as SharedSlackChannel,
  SlackChannelLinked as SharedSlackChannelLinked,
  SlackChannelsPage as SharedSlackChannelsPage,
  SlackChannelUnlinked as SharedSlackChannelUnlinked,
  SlackConnection as SharedSlackConnection,
  SlackConnectFinished as SharedSlackConnectFinished,
  SlackConnectStarted as SharedSlackConnectStarted,
  SlackHistory as SharedSlackHistory,
  SlackLinkChoices as SharedSlackLinkChoices,
  SlackSharedInvite as SharedSlackSharedInvite,
  StartSlackConnectRequest,
  StopSlackDmSyncRequest,
  slackConnectFinishPath,
  workspaceSlackAccountDisconnectPath,
  workspaceSlackChannelsPath,
  workspaceSlackConnectPath,
  workspaceSlackDmsStartPath,
  workspaceSlackDmsStopPath,
  workspaceSlackLinkChoicesPath,
  workspaceSlackLinkPath,
  workspaceSlackLinksPath,
  workspaceSlackPath,
  workspaceSlackRefreshPath,
  ChangeMemberRequest,
  channelMessageRetentionPath,
  leaveWorkspacePath,
  Member as SharedMember,
  RenameWorkspaceRequest,
  SetChannelMessageRetentionRequest,
  SetWorkspaceLinkPreviewsRequest,
  SetWorkspaceMessageRetentionRequest,
  workspaceLinkPreviewsPath,
  workspaceMemberPath,
  workspaceMessageRetentionPath,
  workspacePath,
  WorkspaceStorage as SharedWorkspaceStorage,
  workspaceStoragePath,
  CreateDocCommentReplyRequest,
  CreateDocCommentRequest,
  CreateDocFolderRequest,
  CreateDocRequest,
  Doc as SharedDoc,
  DocComment as SharedDocComment,
  DocCommentList as SharedDocCommentList,
  DocCommentReply as SharedDocCommentReply,
  docCommentRepliesPath,
  docCommentResolvePath,
  docCommentsPath,
  DocDeleted as SharedDocDeleted,
  DocDetails as SharedDocDetails,
  DocFolder as SharedDocFolder,
  DocFolderDeleted as SharedDocFolderDeleted,
  docFolderPath,
  docFolderPlacePath,
  DocList as SharedDocList,
  docLiveCheckPath,
  DocLiveChecked as SharedDocLiveChecked,
  docMakePrivatePath,
  docPath,
  docPublicLinkPath,
  DocSharedCard as SharedDocSharedCard,
  docSharePath,
  docUnsharePath,
  docVersionCopyPath,
  DocVersionDetail as SharedDocVersionDetail,
  DocVersionList as SharedDocVersionList,
  docVersionPath,
  docVersionsPath,
  DocVersionSummary as SharedDocVersionSummary,
  MoveDocRequest,
  RenameDocFolderRequest,
  RenameDocRequest,
  ResolveDocCommentRequest,
  SetDocPublicLinkRequest,
  SetWorkspacePublicDocLinksRequest,
  ShareDocRequest,
  SlackPeoplePage as SharedSlackPeoplePage,
  UnshareDocRequest,
  workspaceDocFoldersPath,
  workspaceDocsPath,
  WorkspacePublicDocLinks as SharedWorkspacePublicDocLinks,
  workspacePublicDocLinkPath,
  workspacePublicDocLinksPath,
  workspaceSlackPeoplePath,
} from "@zeke/shared";
import { refusalStatuses } from "@zeke/shared/refusalStatuses";
import { retentionChoices } from "@zeke/shared/messageRetention";
import { isReactionEmoji } from "@zeke/shared/reactionEmoji";
import type { DocKind } from "@zeke/shared/docRules";
import { Option, Schema } from "effect";
import { describe, expect, expectTypeOf, it } from "vitest";
import {
  apiPaths,
  createApiClient,
  liveSocketUrl,
  type WorkspaceSearchOptions,
} from "../src/lib/apiClient.ts";
import { withDocKindsOnDocRoutes } from "../src/lib/docKindsRoutes.ts";
import { quickReactions } from "../src/lib/messageModel.ts";
import { saveRequestOf } from "../src/lib/notificationSettingsModel.ts";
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
  type InboxItemRead,
  type InboxMarkedAllRead,
  type InboxPage,
  type NotificationSettings,
  readChannelNotifySaved,
  readInboxItemRead,
  readInboxMarkedAllRead,
  readInboxPage,
  readNotificationSettings,
  readAnalyticsPreference,
  readServerNotificationSettings,
  readTagOnly,
  type TagOnly,
  readSearchResults,
  type SearchResults,
  type FilePieceStored,
  type FilePreviewStored,
  type FileUploadCompleted,
  type FileUploadRemoved,
  type FileUploadStarted,
  type MessageFile,
  readFilePieceStored,
  readFilePreviewStored,
  readFileUploadCompleted,
  readFileUploadRemoved,
  readFileUploadStarted,
  readMessageFile,
  readUnsentUploadsRemoved,
  type SlackFile,
  type UnsentUploadsRemoved,
  type CreatedInvite,
  type EmailInvitesSent,
  type Invite,
  type InviteList,
  type InviteResent,
  readCreatedInvite,
  readEmailInvitesSent,
  readInvite,
  readInviteList,
  readInviteResent,
  readSlackChannel,
  readSlackChannelLinked,
  readSlackChannelsPage,
  readSlackChannelUnlinked,
  readSlackConnectFinished,
  readSlackConnection,
  readSlackConnectStarted,
  readSlackDmLinkUpdated,
  readSlackHistory,
  readSlackLinkChoices,
  readSlackSharedInvite,
  type SlackChannel,
  type SlackChannelLinked,
  type SlackChannelsPage,
  type SlackChannelUnlinked,
  type SlackConnectFinished,
  type SlackConnection,
  type SlackConnectStarted,
  type SlackHistory,
  type SlackLinkChoices,
  type SlackSharedInvite,
  type Member,
  readMember,
  readWorkspaceStorage,
  type WorkspaceStorage,
  type Doc,
  type DocComment,
  type DocCommentList,
  type DocCommentReply,
  type DocDeleted,
  type DocDetails,
  type DocFolder,
  type DocFolderDeleted,
  type DocList,
  type DocLiveChecked,
  type DocSharedCard,
  type DocVersionDetail,
  type DocVersionList,
  type DocVersionSummary,
  readDoc,
  readDocComment,
  readDocCommentList,
  readDocCommentReply,
  readDocDeleted,
  readDocDetails,
  readDocFolder,
  readDocFolderDeleted,
  readDocList,
  readDocLiveChecked,
  readDocVersionDetail,
  readDocVersionList,
  readDocVersionSummary,
  readSlackPeoplePage,
  readWorkspacePublicDocLinks,
  type SlackPeoplePage,
  type WorkspacePublicDocLinks,
} from "../src/lib/wire.ts";
import { fileTypeBlockedSentence } from "../src/lib/failureCopy.ts";
import { maxKeptUploads } from "../src/state/uploadController.ts";
import { workspaceNameProblem } from "../src/lib/workspaceName.ts";
import { messageBody, uuidOf } from "./chatSamples.ts";
import {
  acmeWorkspace,
  designWorkspace,
  fakeFetch,
  json,
  noWait,
  testFcmDeviceToken,
} from "./fakes.ts";
import { generalChannel, groupConversation, slackDm } from "./shellSamples.ts";
import { searchPlanOf } from "../src/lib/searchModel.ts";
import { parseSearchQuery } from "@zeke/shared/searchQuery";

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
    expect(readWorkspace(workspace)).toEqual({
      ...acmeWorkspace,
      linkPreviews: false,
      messageRetention: "forever",
      iconVersion: 2,
    });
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
      channels: [
        {
          ...generalChannel,
          isInChannel: true,
          isCreator: false,
          createdAt: "2026-01-02T03:04:05.000Z",
          messageRetention: { own: null, keep: "forever" },
        },
      ],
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
    // Whether they can be added to a Space, which an older server leaves out.
    for (const [canShareWith, accepted] of [
      [true, true],
      [false, true],
      ["no", false],
    ] as const) {
      const said = { ...candidates, people: [{ ...candidates.people[0], canShareWith }] };
      expect(sharedDecodes(SharedConversationCandidateList, said)).toBe(accepted);
      expect(readConversationCandidateList(said)).toEqual(accepted ? said : undefined);
    }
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
        slack: {
          kind: "im",
          external: false,
          linkedAt: "2026-12-03T10:00:00.000Z",
          outbound: "yes",
        },
      },
      {
        ...groupConversation,
        slack: {
          kind: "im",
          external: false,
          linkedAt: "2026-12-03T10:00:00.000Z",
          canStop: false,
        },
      },
      { ...groupConversation, slackStopped: false },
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

    const perDmControl = {
      ...groupConversation,
      slack: {
        kind: "im" as const,
        external: false,
        broughtInByUserId: null,
        broughtInByName: null,
        linkedAt: "2026-12-03T10:00:00.000Z",
        outbound: false,
        canStop: true as const,
      },
      slackStopped: true as const,
    };
    expect(sharedDecodes(SharedConversation, perDmControl)).toBe(true);
    expect(readConversation(perDmControl)).toEqual({
      ...groupConversation,
      slack: {
        kind: "im",
        external: false,
        linkedAt: "2026-12-03T10:00:00.000Z",
        outbound: false,
        canStop: true,
      },
      slackStopped: true,
    });
    expect(readSlackDmLinkUpdated({ _tag: "SlackDmLinkUpdated", changed: true })).toEqual({
      _tag: "SlackDmLinkUpdated",
      changed: true,
    });
    expect(readSlackDmLinkUpdated({ _tag: "SlackDmLinkUpdated", changed: "yes" })).toBeUndefined();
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

  it("reads how many people have a Space's documents open", () => {
    const count = { spaceId: acmeWorkspace.id, docId: generalChannel.id, count: 2 };
    expect(readLiveNotice(writeLiveNotice({ _tag: "SpaceDocHereNow", ...count }))).toEqual({
      _tag: "SpaceDocHereNow",
      ...count,
    });
    const hello = { _tag: "Hello", protocolVersion: 1, people: [] } as const;
    expect(readLiveNotice(writeLiveNotice({ ...hello, hereNow: [count] }))).toEqual({
      ...hello,
      hereNow: [count],
    });
    // An older server says no counts.
    expect(readLiveNotice(writeLiveNotice(hello))).toEqual(hello);
    for (const text of [
      JSON.stringify({ _tag: "SpaceDocHereNow", ...count, count: 1.5 }),
      JSON.stringify({ ...hello, hereNow: [{ ...count, docId: 3 }] }),
    ]) {
      expect([sharedReadLiveNotice(text), readLiveNotice(text)]).toEqual([undefined, undefined]);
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
    expect(apiPaths.messagesAfter(workspaceId, channelId, 7, 20)).toBe(
      messagesAfterPath(workspaceId, channelId, { after: 7, limit: 20 }),
    );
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

describe("inbox, notification settings and push device wire contracts", () => {
  const workspaceId = acmeWorkspace.id;
  const channelId = generalChannel.id;
  const messageId = messageBody(1).id;
  const parentMessageId = messageBody(2).id;
  const author = { _tag: "Person", userId: "bramUser02", name: "Bram", image: null };
  const place = {
    channelId,
    channelKind: "channel",
    channelName: "general",
    channelVisibility: "public",
    people: [],
    slackPeople: [],
  };
  const mention = {
    _tag: "InboxMention",
    itemKey: `mention:${messageId}`,
    activityAt: "2026-12-09T10:00:00.123Z",
    isUnread: true,
    ...place,
    messageId,
    sequence: 4,
    parentMessageId: null,
    mentionKind: "direct",
    author,
    slackAuthor: null,
    excerpt: "Hey <@adaUser01>",
    excerptCut: false,
    createdAt: "2026-12-09T10:00:00.123Z",
    fileCount: 0,
  };
  const thread = {
    _tag: "InboxThread",
    itemKey: `thread:${parentMessageId}`,
    activityAt: "2026-12-09T09:00:00.000Z",
    isUnread: false,
    ...place,
    channelKind: "conversation",
    channelName: null,
    channelVisibility: "private",
    people: [{ userId: "bramUser02", name: "Bram", image: null, isInWorkspace: true }],
    parentMessageId,
    parentSequence: 2,
    parentAuthor: null,
    parentSlackAuthor: {
      slackPersonId: "S1",
      name: "Lin",
      kind: "person",
      company: null,
      hasPicture: false,
    },
    parentExcerpt: "Plan",
    parentExcerptCut: true,
    parentCreatedAt: "2026-12-09T08:00:00.000Z",
    parentFileCount: 1,
    replyCount: 3,
    lastReplyAt: "2026-12-09T09:00:00.000Z",
    lastReplySequence: 7,
    lastSeenSequence: 5,
    recentRepliers: [{ userId: "slack:S1", name: "Lin" }],
    latestReply: {
      messageId: messageBody(7).id,
      sequence: 7,
      author,
      slackAuthor: null,
      excerpt: "Done",
      excerptCut: false,
      createdAt: "2026-12-09T09:00:00.000Z",
      fileCount: 0,
    },
  };
  const reaction = {
    _tag: "InboxReaction",
    itemKey: `reaction:${messageId}`,
    activityAt: "2026-12-09T08:30:00.000Z",
    isUnread: true,
    ...place,
    messageId,
    messageSequence: 4,
    parentMessageId,
    messageExcerpt: "Ship it",
    messageExcerptCut: false,
    messageFileCount: 0,
    emojis: [
      { emoji: "👍", count: 2 },
      { emoji: "🎉", count: 1 },
    ],
    reactors: [
      { userId: "bramUser02", name: "Bram" },
      { userId: "slack:S1", name: "Lin" },
    ],
    totalReactorCount: 2,
    lastReactedAt: "2026-12-09T08:30:00.000Z",
  };
  const docId = uuidOf(1, 8);
  const commentId = uuidOf(2, 8);
  const docComment = {
    _tag: "InboxDocComment",
    itemKey: `doc_comment:${commentId}`,
    activityAt: "2026-12-09T08:00:00.000Z",
    isUnread: true,
    docId,
    docTitle: "Board update",
    commentId,
    reason: "mention",
    author: { _tag: "Person", userId: "bramUser02", name: "Bram", image: null },
    quote: "Beta activation",
    excerpt: "Is this the 7-day number?",
    excerptCut: false,
    replyCount: 1,
  };
  const docPublicLink = {
    _tag: "InboxDocPublicLink",
    itemKey: `doc_public_link:${docId}`,
    activityAt: "2026-12-09T08:10:00.000Z",
    isUnread: true,
    docId,
    docTitle: "Board update",
    enabledBy: { _tag: "Person", userId: "bramUser02", name: "Bram", image: null },
  };
  const savedReminder = {
    _tag: "InboxSavedReminder",
    itemKey: `saved_reminder:${messageId}`,
    activityAt: "2026-12-09T11:00:00.000Z",
    isUnread: true,
    ...place,
    savedItemId: uuidOf(3, 8),
    messageId,
    sequence: 4,
    parentMessageId: null,
    author,
    slackAuthor: null,
    excerpt: "Check the pricing page",
    excerptCut: false,
    createdAt: "2026-12-04T10:00:00.000Z",
    fileCount: 0,
    docShared: null,
  };
  const inboxPage = {
    _tag: "InboxPage",
    items: [mention, thread, reaction],
    hasMore: true,
    nextBefore: { activityAt: "2026-12-09 08:30:00.123456+00", itemKey: `reaction:${messageId}` },
    unreadCount: 2,
  };
  const settings = {
    _tag: "NotificationSettings",
    notifyAbout: "all",
    showMessage: false,
    playSound: true,
    notifyReactions: false,
    pausedUntil: "2026-12-10T09:00:00.000Z",
  };

  it("has types every server answer fits", () => {
    expectTypeOf<typeof SharedInboxPage.Encoded>().toExtend<InboxPage>();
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
  });

  it("calls the shared paths", () => {
    const before = { activityAt: "2026-12-09 08:30:00.123456+00", itemKey: `mention:${messageId}` };
    for (const options of [
      {},
      { filter: "all" },
      { filter: "mentions" },
      { filter: "reactions", unreadsOnly: true },
      { filter: "threads", unreadsOnly: true, before },
      { unreadsOnly: false, before },
      { includeDocs: true },
      { filter: "mentions", unreadsOnly: true, includeDocs: true, before },
      { includeDocs: true, includePublicDocLinks: true },
      { includePublicDocLinks: true },
      { includeDocs: true, includePublicDocLinks: true, includeSavedReminders: true },
    ] as const) {
      expect(apiPaths.inbox(workspaceId, options)).toBe(workspaceInboxPath(workspaceId, options));
    }
    expect(apiPaths.inboxRead(workspaceId)).toBe(workspaceInboxReadPath(workspaceId));
    expect(apiPaths.inboxMarkAllRead(workspaceId)).toBe(workspaceInboxMarkAllReadPath(workspaceId));
    for (const options of [
      { includeDocs: true },
      { includePublicDocLinks: true },
      { includeDocs: true, includePublicDocLinks: true },
      { includeDocs: true, includePublicDocLinks: true, includeSavedReminders: true },
    ] as const) {
      expect(apiPaths.inboxMarkAllRead(workspaceId, options)).toBe(
        workspaceInboxMarkAllReadPath(workspaceId, options),
      );
    }
    expect(apiPaths.channelNotify(workspaceId, channelId)).toBe(
      channelNotifyPath(workspaceId, channelId),
    );
    expect(apiPaths.notificationSettings).toBe(notificationSettingsPath);
    expect(apiPaths.analyticsPreference).toBe(analyticsPreferencePath);
    expect(apiPaths.pushDevices).toBe(pushDevicesPath);
  });

  it("sends bodies the shared request Schemas accept", async () => {
    const bodies: Array<unknown> = [];
    const { fetch } = fakeFetch((request) => {
      bodies.push(request.body === undefined ? undefined : JSON.parse(request.body));
      return json(500, {});
    });
    const api = createApiClient({
      serverOrigin: "https://work.zeke.so",
      scheme: "zeke-mobile",
      fetch,
      getRetries: 0,
    });
    const server = readServerNotificationSettings({ ...settings, futureField: 1 });
    if (server === undefined) {
      throw new Error("Settings expected.");
    }
    const iosDevice = { platform: "ios", token: "ab".repeat(32), environment: "sandbox" } as const;
    const androidDevice = {
      platform: "android",
      token: testFcmDeviceToken,
      environment: "production",
    } as const;
    await api.markInboxItemRead("t", workspaceId, { kind: "mention", channelId, messageId });
    await api.markInboxItemRead("t", workspaceId, {
      kind: "thread",
      channelId,
      messageId: parentMessageId,
      lastReplySequence: 7,
    });
    await api.markInboxItemRead("t", workspaceId, { kind: "doc_comment", docId, commentId });
    await api.markInboxItemRead("t", workspaceId, { kind: "doc_public_link", docId });
    await api.setChannelNotify("t", workspaceId, channelId, "nothing");
    await api.saveNotificationSettings("t", saveRequestOf(server, { pausedUntil: null }));
    for (const bundleId of mobileBundleIds) {
      await api.registerPushDevice("t", { ...iosDevice, bundleId });
      await api.registerPushDevice("t", { ...androidDevice, bundleId });
    }
    await api.unregisterPushDevice("t", iosDevice);
    await api.unregisterPushDevice("t", androidDevice);
    await api.saveAnalyticsPreference("t", false);
    const schemas = [
      MarkInboxItemReadRequest,
      MarkInboxItemReadRequest,
      MarkInboxItemReadRequest,
      MarkInboxItemReadRequest,
      SetChannelNotifyRequest,
      SaveNotificationSettingsRequest,
      RegisterPushDeviceRequest,
      RegisterPushDeviceRequest,
      RegisterPushDeviceRequest,
      RegisterPushDeviceRequest,
      UnregisterPushDeviceRequest,
      UnregisterPushDeviceRequest,
      SaveAnalyticsPreferenceRequest,
    ] as const;
    expect(bodies).toHaveLength(schemas.length);
    for (const [index, schema] of schemas.entries()) {
      expect({ index, accepted: sharedDecodes(schema, bodies[index]) }).toEqual({
        index,
        accepted: true,
      });
    }
    // This app shows doc comments and doc public links, so the unread count answered counts them.
    expect(bodies[0]).toEqual({
      kind: "mention",
      channelId,
      messageId,
      includeDocs: true,
      includePublicDocLinks: true,
      includeSavedReminders: true,
    });
    expect(bodies[1]).toEqual({
      kind: "thread",
      channelId,
      messageId: parentMessageId,
      lastReplySequence: 7,
      includeDocs: true,
      includePublicDocLinks: true,
      includeSavedReminders: true,
    });
    expect(bodies[2]).toEqual({
      kind: "doc_comment",
      docId,
      commentId,
      includePublicDocLinks: true,
      includeSavedReminders: true,
    });
    expect(bodies[3]).toEqual({
      kind: "doc_public_link",
      docId,
      includeDocs: true,
      includeSavedReminders: true,
    });
    expect(bodies[5]).toMatchObject({ futureField: 1, pausedUntil: null });
  });

  it("reads the account's analytics choice, and refuses anything else", () => {
    const encode = Schema.encodeSync(SharedAnalyticsPreference);
    for (const enabled of [true, false]) {
      expect(readAnalyticsPreference(encode({ _tag: "AnalyticsPreference", enabled }))).toBe(
        enabled,
      );
    }
    for (const body of [null, {}, { enabled: true }, { _tag: "AnalyticsPreference", enabled: 1 }]) {
      expect(readAnalyticsPreference(body)).toBeUndefined();
    }
  });

  it("asks an older server again without saved reminders, which refuses to be asked for them", async () => {
    const { fetch, requests } = fakeFetch((request) =>
      request.url.includes("includeSavedReminders")
        ? json(400, { _tag: "InvalidWorkspaceRequest", message: "No." })
        : request.method === "GET"
          ? json(200, inboxPage)
          : json(200, {
              _tag: "InboxMarkedAllRead",
              markedAllReadAt: "2026-12-09T10:00:00.000Z",
              unreadCount: 0,
            }),
    );
    const api = createApiClient({
      serverOrigin: "https://work.zeke.so",
      scheme: "zeke-mobile",
      fetch,
      getRetries: 0,
    });
    expect(await api.listInbox("t", workspaceId)).toMatchObject({ ok: true });
    expect(await api.markAllInboxRead("t", workspaceId)).toMatchObject({ ok: true });
    expect(requests).toHaveLength(4);
  });

  it("says a refusal of the Inbox that has another reason", async () => {
    const { fetch } = fakeFetch(() =>
      json(400, { _tag: "InvalidWorkspaceRequest", message: "No." }),
    );
    const api = createApiClient({
      serverOrigin: "https://work.zeke.so",
      scheme: "zeke-mobile",
      fetch,
      getRetries: 0,
    });
    const refused = { ok: false, error: { kind: "refused", tag: "InvalidWorkspaceRequest" } };
    expect(await api.listInbox("t", workspaceId)).toMatchObject(refused);
    expect(await api.markAllInboxRead("t", workspaceId)).toMatchObject(refused);
  });

  it("asks for doc comment and doc public link items, and counts them when marking read", async () => {
    const { fetch, requests } = fakeFetch((request) =>
      request.method === "GET"
        ? json(200, inboxPage)
        : json(200, {
            _tag: "InboxMarkedAllRead",
            markedAllReadAt: "2026-12-09T10:00:00.000Z",
            unreadCount: 0,
          }),
    );
    const api = createApiClient({
      serverOrigin: "https://work.zeke.so",
      scheme: "zeke-mobile",
      fetch,
      getRetries: 0,
    });
    await api.listInbox("t", workspaceId, { filter: "mentions" });
    await api.markAllInboxRead("t", workspaceId);
    expect(requests.map((request) => request.url)).toEqual([
      `https://work.zeke.so${withDocKindsOnDocRoutes(workspaceInboxPath(workspaceId, { filter: "mentions", includeDocs: true, includePublicDocLinks: true, includeSavedReminders: true }))}`,
      `https://work.zeke.so${withDocKindsOnDocRoutes(workspaceInboxMarkAllReadPath(workspaceId, { includeDocs: true, includePublicDocLinks: true, includeSavedReminders: true }))}`,
    ]);
  });

  it("reads every answer the server writes, as the shared Schemas decode it, and again from the cache", () => {
    const samples: ReadonlyArray<
      readonly [Schema.Decoder<unknown>, unknown, (body: unknown) => unknown]
    > = [
      [SharedInboxPage, inboxPage, readInboxPage],
      [
        SharedInboxPage,
        { ...inboxPage, items: [], hasMore: false, nextBefore: null },
        readInboxPage,
      ],
      [
        SharedInboxPage,
        { ...inboxPage, items: [docComment, { ...docComment, docTitle: "", reason: "reply" }] },
        readInboxPage,
      ],
      [
        SharedInboxPage,
        {
          ...inboxPage,
          items: [
            savedReminder,
            {
              ...savedReminder,
              excerpt: "",
              docShared: { docId, title: "Launch plan", role: "view" },
            },
          ],
        },
        readInboxPage,
      ],
      [
        SharedInboxItemRead,
        { _tag: "InboxItemRead", kind: "saved_reminder", channelId, messageId, unreadCount: 1 },
        readInboxItemRead,
      ],
      [
        SharedInboxItemRead,
        { _tag: "InboxItemRead", kind: "thread", channelId, messageId, unreadCount: 0 },
        readInboxItemRead,
      ],
      [
        SharedInboxItemRead,
        { _tag: "InboxItemRead", kind: "doc_comment", docId, commentId, unreadCount: 3 },
        readInboxItemRead,
      ],
      [
        SharedInboxMarkedAllRead,
        { _tag: "InboxMarkedAllRead", markedAllReadAt: "2026-12-09T10:00:00.000Z", unreadCount: 1 },
        readInboxMarkedAllRead,
      ],
      [SharedNotificationSettings, settings, readNotificationSettings],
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
    for (const [schema, sample, read] of samples) {
      const tag = isRecord(sample) ? sample["_tag"] : undefined;
      const value = read(sample);
      expect({ tag, shared: sharedDecodes(schema, sample), app: value !== undefined }).toEqual({
        tag,
        shared: true,
        app: true,
      });
      // What the app keeps reads back the same after a JSON round trip.
      expect(read(JSON.parse(JSON.stringify(value)))).toEqual(value);
    }
    const page = readInboxPage(inboxPage);
    expect(page?.items.map((item) => item["_tag"])).toEqual([
      "InboxMention",
      "InboxThread",
      "InboxReaction",
    ]);
    expect(page?.nextBefore?.activityAt).toBe("2026-12-09 08:30:00.123456+00");
    expect(page?.items[1]).toMatchObject({
      lastReplySequence: 7,
      parentSlackAuthor: { name: "Lin" },
    });
    expect(page?.items[1]).not.toHaveProperty("following");
    expect(readInboxPage({ ...inboxPage, items: [docComment] })?.items[0]).toEqual({
      ...docComment,
      author: { _tag: "Person", userId: "bramUser02", name: "Bram", image: null },
    });
    expect(
      readInboxItemRead({
        _tag: "InboxItemRead",
        kind: "doc_comment",
        docId,
        commentId,
        unreadCount: 3,
      }),
    ).toEqual({ _tag: "InboxItemRead", kind: "doc_comment", docId, commentId, unreadCount: 3 });
    expect(readInboxPage({ ...inboxPage, items: [docPublicLink] })?.items[0]).toEqual(
      docPublicLink,
    );
    expect(sharedDecodes(SharedInboxPage, { ...inboxPage, items: [docPublicLink] })).toBe(true);
    expect(
      readInboxItemRead({
        _tag: "InboxItemRead",
        kind: "doc_public_link",
        docId,
        unreadCount: 2,
      }),
    ).toEqual({ _tag: "InboxItemRead", kind: "doc_public_link", docId, unreadCount: 2 });
  });

  it("refuses what the shared Schemas refuse", () => {
    const samples: ReadonlyArray<
      readonly [Schema.Decoder<unknown>, unknown, (body: unknown) => unknown]
    > = [
      [SharedInboxPage, { ...inboxPage, unreadCount: -1 }, readInboxPage],
      [
        SharedInboxPage,
        { ...inboxPage, items: [{ ...mention, mentionKind: "everyone" }] },
        readInboxPage,
      ],
      [SharedInboxPage, { ...inboxPage, items: [{ ...mention, sequence: 0 }] }, readInboxPage],
      [SharedInboxPage, { ...inboxPage, items: [{ ...thread, replyCount: 0 }] }, readInboxPage],
      [
        SharedInboxPage,
        { ...inboxPage, items: [{ ...reaction, totalReactorCount: 0 }] },
        readInboxPage,
      ],
      [
        SharedInboxPage,
        {
          ...inboxPage,
          items: [
            {
              ...reaction,
              reactors: Array.from({ length: 6 }, (_, n) => ({ userId: `u${n}`, name: "X" })),
            },
          ],
        },
        readInboxPage,
      ],
      [
        SharedInboxPage,
        { ...inboxPage, items: [{ ...mention, _tag: "InboxSomethingNew" }] },
        readInboxPage,
      ],
      [
        SharedInboxItemRead,
        { _tag: "InboxItemRead", kind: "file", channelId, messageId, unreadCount: 0 },
        readInboxItemRead,
      ],
      [SharedInboxPage, { ...inboxPage, items: [{ ...docComment, docId: "d-1" }] }, readInboxPage],
      [
        SharedInboxPage,
        { ...inboxPage, items: [{ ...docComment, reason: "resolve" }] },
        readInboxPage,
      ],
      [SharedInboxPage, { ...inboxPage, items: [{ ...docComment, author: null }] }, readInboxPage],
      [
        SharedInboxPage,
        { ...inboxPage, items: [{ ...docComment, replyCount: -1 }] },
        readInboxPage,
      ],
      [
        SharedInboxItemRead,
        { _tag: "InboxItemRead", kind: "doc_comment", docId, commentId: "c-1", unreadCount: 0 },
        readInboxItemRead,
      ],
      [
        SharedInboxItemRead,
        { _tag: "InboxItemRead", kind: "doc_comment", channelId, messageId, unreadCount: 0 },
        readInboxItemRead,
      ],
      [
        SharedInboxPage,
        { ...inboxPage, items: [{ ...docPublicLink, docId: "d-1" }] },
        readInboxPage,
      ],
      [
        SharedInboxPage,
        { ...inboxPage, items: [{ ...docPublicLink, enabledBy: null }] },
        readInboxPage,
      ],
      [
        SharedInboxItemRead,
        { _tag: "InboxItemRead", kind: "doc_public_link", docId: "d-1", unreadCount: 0 },
        readInboxItemRead,
      ],
      [
        SharedNotificationSettings,
        { ...settings, notifyAbout: "everything" },
        readNotificationSettings,
      ],
      [
        SharedNotificationSettings,
        { ...settings, pausedUntil: "tomorrow" },
        readNotificationSettings,
      ],
      [
        SharedNotificationSettings,
        { ...settings, pausedUntil: "2026-12-10T09:00:00+01:00" },
        readNotificationSettings,
      ],
      [
        SharedChannelNotifySaved,
        { _tag: "ChannelNotifySaved", channelId, setting: "sometimes" },
        readChannelNotifySaved,
      ],
    ];
    for (const [schema, sample, read] of samples) {
      expect({ sample, shared: sharedDecodes(schema, sample), app: read(sample) }).toEqual({
        sample,
        shared: false,
        app: undefined,
      });
    }
  });

  it("refuses a push device of a foreign bundle, as the server does", () => {
    const devices = [
      { platform: "ios", token: "ab".repeat(32), environment: "production" },
      {
        platform: "android",
        token: testFcmDeviceToken,
        environment: "production",
      },
    ];
    for (const device of devices) {
      for (const bundleId of mobileBundleIds) {
        expect(sharedDecodes(RegisterPushDeviceRequest, { ...device, bundleId })).toBe(true);
      }
      expect(
        sharedDecodes(RegisterPushDeviceRequest, { ...device, bundleId: "com.example.app" }),
      ).toBe(false);
    }
  });

  it("reads a channel's new setting from the room's notice", () => {
    const text = writeLiveNotice({ _tag: "ChannelNotifyChanged", channelId, setting: "nothing" });
    expect(readLiveNotice(text)).toEqual({
      _tag: "ChannelNotifyChanged",
      channelId,
      setting: "nothing",
    });
    expect(
      readLiveNotice(JSON.stringify({ _tag: "ChannelNotifyChanged", channelId, setting: "loud" })),
    ).toBeUndefined();
  });
});

describe("workspace search wire contracts", () => {
  const workspaceId = acmeWorkspace.id;
  const channelId = generalChannel.id;
  const messageId = messageBody(1).id;
  const parentMessageId = messageBody(2).id;
  const fileId = uuidOf(1, 7);
  const author = { _tag: "Person", userId: "bramUser02", name: "Bram", image: null };
  const slackAuthor = {
    slackPersonId: "S1",
    name: "Lin",
    kind: "person",
    company: "Globex",
    hasPicture: true,
  };
  const channelPlace = {
    channelId,
    channelKind: "channel",
    channelName: "general",
    channelVisibility: "public",
    people: [],
    slackPeople: [],
  };
  const conversationPlace = {
    channelId: groupConversation.id,
    channelKind: "conversation",
    channelName: null,
    channelVisibility: "private",
    people: [
      { userId: "adaUser01", name: "Ada", image: null, isInWorkspace: true },
      {
        userId: "bramUser02",
        name: "Bram",
        image: "https://work.zeke.so/a.png",
        isInWorkspace: false,
      },
    ],
    slackPeople: [{ id: "U123", name: "Lin", external: true, company: "Globex" }],
  };
  const messageHit = {
    _tag: "SearchMessageHit",
    messageId,
    sequence: 4,
    parentMessageId: null,
    ...channelPlace,
    author,
    slackAuthor: null,
    excerpt: "Deploy <@adaUser01> at ten",
    excerptCutBefore: true,
    excerptCut: false,
    createdAt: "2026-12-09T10:00:00.123Z",
    replyCount: 2,
    fileCount: 0,
    hasLink: true,
  };
  const replyHit = {
    ...messageHit,
    messageId: messageBody(3).id,
    parentMessageId,
    ...conversationPlace,
    author: null,
    slackAuthor,
    excerptCutBefore: false,
    excerptCut: true,
    replyCount: 0,
    fileCount: 3,
    hasLink: false,
  };
  const fileHit = {
    _tag: "SearchFileHit",
    fileId,
    messageId,
    sequence: 4,
    parentMessageId,
    ...channelPlace,
    name: "deploy plan.pdf",
    kind: null,
    media: "pdf",
    fileType: "pdf",
    size: 2048,
    hasPreview: true,
    author,
    slackAuthor: null,
    createdAt: "2026-12-09T10:00:00.000Z",
  };
  const imageHit = {
    ...fileHit,
    fileId: uuidOf(2, 7),
    name: "screen.png",
    kind: "png",
    media: null,
    fileType: "image",
    size: 1,
    hasPreview: false,
    author: null,
    slackAuthor,
  };
  const channelHit = {
    _tag: "SearchChannelHit",
    channelId,
    name: "general",
    visibility: "public",
    isGeneral: true,
    isMember: false,
    memberCount: 0,
    createdAt: "2026-11-01T00:00:00.000Z",
  };
  const personHit = {
    _tag: "SearchPersonHit",
    userId: "adaUser01",
    name: "Ada",
    image: null,
    role: "guest",
    isSelf: true,
  };
  const docHit = {
    _tag: "SearchDocHit",
    docId: uuidOf(3, 8),
    kind: "doc",
    spaceId: null,
    title: "Board update",
    ownerId: "graceUser03",
    ownerName: "Grace",
    isOwner: false,
    isShared: true,
    role: "comment",
    sharedChannelNames: ["design", "general"],
    excerpt: "We will deploy in March",
    excerptCutBefore: false,
    excerptCut: true,
    editedAt: "2026-12-09T10:00:00.000Z",
    updatedAt: "2026-12-09T10:00:00.123Z",
  };
  const results = (hits: ReadonlyArray<unknown>, change: Record<string, unknown> = {}) => ({
    _tag: "SearchResults",
    tab: "messages",
    hits,
    nextCursor: { key: "2026-12-09 10:00:00.123456+00", id: messageId, rank: "0.0607927" },
    ...change,
  });

  it("has types every server answer and query fits, both ways", () => {
    // A server from before kinds leaves a doc hit's `kind` and `spaceId` out; the app reads `doc` and `null`.
    type EncodedHit = (typeof SharedSearchResults.Encoded)["hits"][number];
    type WithKinds<Hit> = Hit extends { readonly _tag: "SearchDocHit" }
      ? Omit<Hit, "kind" | "spaceId"> & { kind: DocKind; spaceId: string | null }
      : Hit;
    expectTypeOf<
      Omit<typeof SharedSearchResults.Encoded, "hits"> & {
        hits: ReadonlyArray<WithKinds<EncodedHit>>;
      }
    >().toExtend<SearchResults>();
    expectTypeOf<typeof SharedWorkspaceSearchOptions.Encoded>().toExtend<WorkspaceSearchOptions>();
    expectTypeOf<WorkspaceSearchOptions>().toExtend<typeof SharedWorkspaceSearchOptions.Encoded>();
  });

  it("calls the shared path for every query the server reads", () => {
    const cursor = { key: "general", id: channelId, rank: null };
    for (const options of [
      {},
      { q: "" },
      { q: 'deploy "release notes" ✓&=?' },
      { tab: "messages" },
      { tab: "files", fileType: "all" },
      { tab: "files", fileType: "pdf", sort: "relevant" },
      { tab: "channels", q: "gen", limit: 50 },
      { tab: "people", cursor },
      { channelId, authorUserId: "adaUser01", hasFile: true, hasLink: true },
      { hasFile: false, hasLink: false, sort: "newest", limit: 1 },
      { sort: "relevant", cursor: { key: "2026-12-09 10:00:00+00", id: messageId, rank: "0.5" } },
    ] as const) {
      expect(apiPaths.search(workspaceId, options)).toBe(workspaceSearchPath(workspaceId, options));
    }
    expect(apiPaths.search(workspaceId)).toBe(workspaceSearchPath(workspaceId));
  });

  it("asks only what the shared options Schema accepts", () => {
    const resolved = { status: "resolved", id: channelId } as const;
    const person = { status: "resolved", id: "adaUser01" } as const;
    const none = { status: "none" } as const;
    for (const [text, tab, sort, fileType] of [
      ["in:#general from:@ada has:file has:link deploy", "messages", "relevant", "all"],
      ["deploy", "files", "newest", "video"],
      ["", "channels", "newest", "all"],
      ["", "people", "relevant", "pdf"],
    ] as const) {
      const query = parseSearchQuery(text);
      const plan = searchPlanOf(
        query,
        { tab, sort, fileType },
        query.inChannel === null ? none : resolved,
        query.fromPerson === null ? none : person,
      );
      const options = plan.kind === "search" ? plan.options : undefined;
      expect({
        text,
        kind: plan.kind,
        accepted: sharedDecodes(SharedWorkspaceSearchOptions, options),
      }).toEqual({ text, kind: "search", accepted: true });
    }
  });

  it("sends a bearer GET to the search path, and stops when asked to", async () => {
    const { fetch, requests } = fakeFetch(() => json(200, results([])));
    const api = createApiClient({
      serverOrigin: "https://work.zeke.so",
      scheme: "zeke-mobile",
      fetch,
      getRetries: 0,
    });
    const answer = await api.searchWorkspace("t", workspaceId, { q: "deploy", tab: "files" });
    expect(answer).toEqual({ ok: true, value: readSearchResults(results([])) });
    expect(requests[0]).toMatchObject({
      method: "GET",
      url: `https://work.zeke.so${withDocKindsOnDocRoutes(workspaceSearchPath(workspaceId, { q: "deploy", tab: "files" }))}`,
      body: undefined,
    });
    expect(requests[0]?.headers["authorization"]).toBe("Bearer t");

    const aborted = new AbortController();
    aborted.abort();
    const hanging = fakeFetch(
      (request) =>
        new Promise<Response>((_, reject) => {
          if (request.url.includes("search")) {
            reject(new TypeError("aborted"));
          }
        }),
    );
    const stopped = createApiClient({
      serverOrigin: "https://work.zeke.so",
      scheme: "zeke-mobile",
      fetch: hanging.fetch,
      getRetries: 2,
      sleep: noWait,
    });
    expect(await stopped.searchWorkspace("t", workspaceId, {}, { signal: aborted.signal })).toEqual(
      { ok: false, error: { kind: "offline", reason: "network" } },
    );
    // An aborted search is never tried again.
    expect(hanging.requests).toHaveLength(1);
  });

  it("reads every answer the server writes, as the shared Schema decodes it, and again after JSON", () => {
    const samples: ReadonlyArray<unknown> = [
      results([messageHit, replyHit]),
      results([], { nextCursor: null }),
      results([fileHit, imageHit], { tab: "files" }),
      results([channelHit], {
        tab: "channels",
        nextCursor: { key: "general", id: channelId, rank: null },
      }),
      results([personHit], { tab: "people", nextCursor: null }),
      results([docHit, { ...docHit, title: "", role: "edit", sharedChannelNames: [] }], {
        tab: "docs",
      }),
      // The union is per hit, not per tab, as the Schema reads it.
      results([messageHit, fileHit, channelHit, personHit]),
      // Fields of a newer server are ignored.
      results([{ ...messageHit, futureField: 1 }], { futureField: true }),
    ];
    for (const sample of samples) {
      const value = readSearchResults(sample);
      expect({
        sample,
        shared: sharedDecodes(SharedSearchResults, sample),
        app: value !== undefined,
      }).toEqual({
        sample,
        shared: true,
        app: true,
      });
      expect(readSearchResults(JSON.parse(JSON.stringify(value)))).toEqual(value);
    }
    const page = readSearchResults(results([messageHit, replyHit]));
    expect(page?.nextCursor).toEqual({
      key: "2026-12-09 10:00:00.123456+00",
      id: messageId,
      rank: "0.0607927",
    });
    expect(page?.hits[1]).toMatchObject({
      _tag: "SearchMessageHit",
      parentMessageId,
      author: null,
      slackAuthor: { name: "Lin", company: "Globex" },
      people: [{ name: "Ada" }, { name: "Bram", isInWorkspace: false }],
      slackPeople: [{ id: "U123", external: true }],
    });
    expect(page?.hits[0]).not.toHaveProperty("futureField");
    expect(readSearchResults(results([docHit], { tab: "docs" }))?.hits).toEqual([docHit]);
    expect(readSearchResults(results([fileHit, imageHit]))?.hits).toMatchObject([
      { kind: null, media: "pdf", fileType: "pdf", size: 2048 },
      { kind: "png", media: null, fileType: "image", size: 1 },
    ]);
  });

  it("refuses what the shared Schema refuses", () => {
    const { excerptCutBefore: _cut, ...withoutCutBefore } = messageHit;
    const { people: _people, ...withoutPeople } = fileHit;
    const samples: ReadonlyArray<unknown> = [
      results([{ ...messageHit, sequence: 0 }]),
      results([{ ...messageHit, messageId: "not-a-uuid" }]),
      results([{ ...messageHit, parentMessageId: "nope" }]),
      results([withoutCutBefore]),
      results([{ ...messageHit, replyCount: -1 }]),
      results([{ ...messageHit, fileCount: 1.5 }]),
      results([{ ...messageHit, hasLink: "yes" }]),
      results([{ ...messageHit, createdAt: "yesterday" }]),
      results([{ ...messageHit, channelKind: "room" }]),
      results([{ ...messageHit, author: { ...author, _tag: "Bot" } }]),
      results([{ ...replyHit, slackAuthor: { ...slackAuthor, kind: "robot" } }]),
      results([{ ...fileHit, fileType: "spreadsheet" }]),
      results([{ ...fileHit, kind: "bmp" }]),
      results([{ ...fileHit, size: 0 }]),
      results([{ ...fileHit, fileId: 7 }]),
      results([withoutPeople]),
      results([{ ...channelHit, visibility: "secret" }]),
      results([{ ...channelHit, memberCount: -1 }]),
      results([{ ...personHit, role: "boss" }]),
      results([{ ...personHit, isSelf: null }]),
      results([{ ...personHit, _tag: "SearchSomethingNew" }]),
      results([{ ...docHit, docId: "d-1" }], { tab: "docs" }),
      results([{ ...docHit, role: "owner" }], { tab: "docs" }),
      results([{ ...docHit, sharedChannelNames: [1] }], { tab: "docs" }),
      results([{ ...docHit, editedAt: "yesterday" }], { tab: "docs" }),
      results([{ ...docHit, excerptCutBefore: null }], { tab: "docs" }),
      results([messageHit], { tab: "everything" }),
      results([messageHit], { nextCursor: { key: "k", id: "i", rank: 1 } }),
      results([messageHit], { nextCursor: { key: "k" } }),
      { ...results([]), hits: { 0: messageHit } },
      { ...results([]), _tag: "InboxPage" },
    ];
    for (const sample of samples) {
      expect({
        sample,
        shared: sharedDecodes(SharedSearchResults, sample),
        app: readSearchResults(sample),
      }).toEqual({
        sample,
        shared: false,
        app: undefined,
      });
    }
  });
});

describe("message file wire contracts", () => {
  const workspaceId = acmeWorkspace.id;
  const channelId = generalChannel.id;
  const fileId = uuidOf(40, 7);
  const imageFile = {
    id: fileId,
    name: "photo.jpg",
    size: 2400,
    kind: "jpeg",
    width: 4032,
    height: 3024,
    hasPreview: true,
  } as const;
  const pdfFile = {
    id: uuidOf(41, 7),
    name: "plan.pdf",
    size: 10,
    kind: null,
    width: null,
    height: null,
    hasPreview: true,
    media: { kind: "pdf", pages: 12 },
  } as const;

  it("has types every server answer fits, and that fit the server's types", () => {
    expectTypeOf<typeof SharedMessageFile.Encoded>().toExtend<MessageFile>();
    expectTypeOf<MessageFile>().toExtend<typeof SharedMessageFile.Encoded>();
    expectTypeOf<typeof SharedSlackFile.Encoded>().toExtend<SlackFile>();
    expectTypeOf<SlackFile>().toExtend<typeof SharedSlackFile.Encoded>();
    expectTypeOf<typeof SharedFileUploadStarted.Encoded>().toExtend<FileUploadStarted>();
    expectTypeOf<FileUploadStarted>().toExtend<typeof SharedFileUploadStarted.Encoded>();
    expectTypeOf<typeof SharedFilePieceStored.Encoded>().toExtend<FilePieceStored>();
    expectTypeOf<FilePieceStored>().toExtend<typeof SharedFilePieceStored.Encoded>();
    expectTypeOf<typeof SharedFilePreviewStored.Encoded>().toExtend<FilePreviewStored>();
    expectTypeOf<FilePreviewStored>().toExtend<typeof SharedFilePreviewStored.Encoded>();
    expectTypeOf<typeof SharedFileUploadCompleted.Encoded>().toExtend<FileUploadCompleted>();
    expectTypeOf<FileUploadCompleted>().toExtend<typeof SharedFileUploadCompleted.Encoded>();
    expectTypeOf<typeof SharedFileUploadRemoved.Encoded>().toExtend<FileUploadRemoved>();
    expectTypeOf<FileUploadRemoved>().toExtend<typeof SharedFileUploadRemoved.Encoded>();
    expectTypeOf<typeof SharedUnsentUploadsRemoved.Encoded>().toExtend<UnsentUploadsRemoved>();
    expectTypeOf<UnsentUploadsRemoved>().toExtend<typeof SharedUnsentUploadsRemoved.Encoded>();
  });

  it("calls the shared paths and keeps the shared words and limits", () => {
    expect(apiPaths.channelFiles(workspaceId, channelId)).toBe(
      channelFilesPath(workspaceId, channelId),
    );
    expect(apiPaths.channelFile(workspaceId, channelId, fileId)).toBe(
      channelFilePath(workspaceId, channelId, fileId),
    );
    expect(apiPaths.fileContent(workspaceId, channelId, fileId)).toBe(
      `${channelFilePath(workspaceId, channelId, fileId)}?${fileMediaQuery}`,
    );
    for (const piece of [1, 2, 128]) {
      expect(apiPaths.filePiece(workspaceId, channelId, fileId, piece)).toBe(
        filePiecePath(workspaceId, channelId, fileId, piece),
      );
    }
    expect(apiPaths.fileComplete(workspaceId, channelId, fileId)).toBe(
      fileCompletePath(workspaceId, channelId, fileId),
    );
    expect(apiPaths.filePreview(workspaceId, channelId, fileId)).toBe(
      filePreviewPath(workspaceId, channelId, fileId),
    );
    expect(apiPaths.unsentUploadsRemove).toBe(unsentUploadsRemovePath);
    expect(fileTypeBlockedSentence).toBe(sharedFileTypeBlockedSentence);
    expect(maxKeptUploads).toBe(sharedMaxKeptUploads);
  });

  it("sends bodies the shared request Schemas accept, a message of files alone included", async () => {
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
    const installationId = uuidOf(50, 7);
    await api.startFileUpload("t", workspaceId, channelId, {
      name: "photo.jpg",
      size: 2400,
      width: 4032,
      height: 3024,
      installationId,
    });
    await api.startFileUpload("t", workspaceId, channelId, {
      name: "notes.txt",
      size: 1,
      installationId,
    });
    await api.removeUnsentUploads("t", installationId, [fileId]);
    await api.sendMessage("t", workspaceId, channelId, {
      clientMessageId: messageBody(9).id,
      text: "",
      parentMessageId: null,
      alsoInChannel: false,
      fileIds: [fileId, pdfFile.id],
    });
    const schemas = [
      StartFileUploadRequest,
      StartFileUploadRequest,
      RemoveUnsentUploadsRequest,
      SendMessageRequest,
    ] as const;
    expect(bodies).toHaveLength(schemas.length);
    for (const [index, schema] of schemas.entries()) {
      expect({ index, accepted: sharedDecodes(schema, bodies[index]?.body) }).toEqual({
        index,
        accepted: true,
      });
    }
    expect(bodies[1]?.body).toEqual({ name: "notes.txt", size: 1, installationId });
    // A message with an empty text and no file is still refused, as the server refuses it.
    expect(
      sharedDecodes(SendMessageRequest, { clientMessageId: messageBody(9).id, text: "" }),
    ).toBe(false);
  });

  it("reads every upload answer the server writes, as the shared Schemas decode it", () => {
    const samples: ReadonlyArray<
      readonly [Schema.Decoder<unknown>, unknown, (body: unknown) => unknown]
    > = [
      [SharedMessageFile, imageFile, readMessageFile],
      [SharedMessageFile, pdfFile, readMessageFile],
      [
        SharedFileUploadStarted,
        { _tag: "FileUploadStarted", fileId, pieceSize: 8 * 1024 * 1024, pieces: 3 },
        readFileUploadStarted,
      ],
      [
        SharedFilePieceStored,
        { _tag: "FilePieceStored", piece: 1, kind: "jpeg", media: null },
        readFilePieceStored,
      ],
      [
        SharedFilePieceStored,
        { _tag: "FilePieceStored", piece: 2, kind: null, media: "mp4" },
        readFilePieceStored,
      ],
      [
        SharedFilePieceStored,
        { _tag: "FilePieceStored", piece: 3, kind: null },
        readFilePieceStored,
      ],
      [SharedFilePreviewStored, { _tag: "FilePreviewStored", fileId }, readFilePreviewStored],
      [
        SharedFileUploadCompleted,
        { _tag: "FileUploadCompleted", file: pdfFile },
        readFileUploadCompleted,
      ],
      [SharedFileUploadRemoved, { _tag: "FileUploadRemoved", fileId }, readFileUploadRemoved],
      [
        SharedUnsentUploadsRemoved,
        { _tag: "UnsentUploadsRemoved", removed: 2, remaining: 0 },
        readUnsentUploadsRemoved,
      ],
      [
        SharedMessage,
        messageBody(4, {
          text: "",
          files: [imageFile, pdfFile],
          slackFiles: [
            { position: 0, name: "deck.key", size: 900, state: "copying", link: null },
            {
              position: 2,
              name: "big.mov",
              size: null,
              state: "in-slack",
              link: "https://acme.slack.com/files/U1/F1",
              downloadable: false,
              reason: "too-large",
            },
          ],
        }),
        readMessage,
      ],
    ];
    for (const [schema, sample, read] of samples) {
      expect({
        sample,
        shared: sharedDecodes(schema, sample),
        app: read(sample) !== undefined,
      }).toEqual({ sample, shared: true, app: true });
    }
    expect(readMessageFile(pdfFile)).toEqual(pdfFile);
    const message = readMessage(messageBody(4, { files: [imageFile, pdfFile] }));
    expect(message?.files).toEqual([imageFile, pdfFile]);
    // Cached rows are JSON.stringify(decoded): a message with files re-reads the same.
    expect(readMessage(JSON.parse(JSON.stringify(message)))).toEqual(message);
  });

  it("refuses what the shared Schemas refuse", () => {
    const fileSamples: ReadonlyArray<unknown> = [
      { ...imageFile, id: "not-a-uuid" },
      { ...imageFile, size: 0 },
      { ...imageFile, kind: "svg" },
      { ...imageFile, width: 1.5 },
      { ...imageFile, hasPreview: "yes" },
      { ...imageFile, media: { kind: 7 } },
      { ...imageFile, media: { kind: "mp4", durationMillis: 1.5 } },
      { ...imageFile, name: undefined },
    ];
    for (const sample of fileSamples) {
      expect({
        sample,
        shared: sharedDecodes(SharedMessageFile, sample),
        app: readMessageFile(sample),
      }).toEqual({ sample, shared: false, app: undefined });
    }
    const messageSamples: ReadonlyArray<unknown> = [
      messageBody(1, {
        files: Array.from({ length: 11 }, (_, index) => ({
          ...imageFile,
          id: uuidOf(60 + index, 7),
        })),
      }),
      messageBody(1, { files: [{ ...imageFile, kind: "svg" }] }),
      messageBody(1, {
        slackFiles: [{ position: 0, name: "a", size: 1, state: "lost", link: null }],
      }),
      messageBody(1, {
        slackFiles: [{ position: 10, name: "a", size: 1, state: "copying", link: null }],
      }),
    ];
    for (const sample of messageSamples) {
      expect({
        shared: sharedDecodes(SharedMessage, sample),
        app: readMessage(sample),
      }).toEqual({ shared: false, app: undefined });
    }
    const answerSamples: ReadonlyArray<
      readonly [Schema.Decoder<unknown>, unknown, (body: unknown) => unknown]
    > = [
      [
        SharedFileUploadStarted,
        { _tag: "FileUploadStarted", fileId, pieceSize: 0, pieces: 1 },
        readFileUploadStarted,
      ],
      [
        SharedFileUploadStarted,
        { _tag: "FileUploadStarted", fileId: "x", pieceSize: 1, pieces: 1 },
        readFileUploadStarted,
      ],
      [
        SharedFilePieceStored,
        { _tag: "FilePieceStored", piece: 0, kind: null },
        readFilePieceStored,
      ],
      [
        SharedFilePieceStored,
        { _tag: "FilePieceStored", piece: 1, kind: "bmp" },
        readFilePieceStored,
      ],
      [
        SharedFilePieceStored,
        { _tag: "FilePieceStored", piece: 1, kind: null, media: 3 },
        readFilePieceStored,
      ],
      [
        SharedFileUploadCompleted,
        { _tag: "FileUploadCompleted", file: { ...pdfFile, size: -1 } },
        readFileUploadCompleted,
      ],
      [
        SharedUnsentUploadsRemoved,
        { _tag: "UnsentUploadsRemoved", removed: -1, remaining: 0 },
        readUnsentUploadsRemoved,
      ],
      [SharedFileUploadRemoved, { _tag: "FilePreviewStored", fileId }, readFileUploadRemoved],
    ];
    for (const [schema, sample, read] of answerSamples) {
      expect({ sample, shared: sharedDecodes(schema, sample), app: read(sample) }).toEqual({
        sample,
        shared: false,
        app: undefined,
      });
    }
  });
});

describe("channel management and invite wire contracts", () => {
  const workspaceId = acmeWorkspace.id;
  const channelId = generalChannel.id;
  const inviteId = "3d8e9f0a-1b2c-4d3e-8f4a-7b8c9d0e1f2a";

  const runChannel = {
    ...generalChannel,
    id: "4e9f0a1b-2c3d-4e4f-9a5b-8c9d0e1f2a3b",
    name: "launch",
    isGeneral: false,
    isInChannel: true,
    isCreator: true,
    archivedAt: "2026-12-01T10:00:00.000Z",
    createdAt: "2026-11-01T09:00:00.000Z",
    createdByName: "Ada",
    messageRetention: { own: "90d", keep: "90d" },
  } as const;

  const memberLink = {
    _tag: "Invite",
    id: inviteId,
    role: "member",
    createdAt: "2026-12-01T00:00:00.000Z",
    expiresAt: "2026-12-08T00:00:00.000Z",
    guestAccessEndsAt: null,
    createdByName: "Ada",
  } as const;

  const guestEmail = {
    ...memberLink,
    id: "5f0a1b2c-3d4e-4f5a-8b6c-9d0e1f2a3b4c",
    role: "guest",
    guestAccessEndsAt: "2027-01-31T23:59:59.999Z",
    createdByName: null,
    email: "lin@globex.example",
  } as const;

  const slackLink = {
    ...memberLink,
    id: "6a1b2c3d-4e5f-4a6b-9c7d-0e1f2a3b4c5d",
    forSlackPerson: true,
  };

  it("has types every server answer fits, both ways", () => {
    expectTypeOf<typeof SharedChannel.Encoded>().toExtend<Channel>();
    expectTypeOf<typeof SharedInvite.Encoded>().toExtend<Invite>();
    expectTypeOf<Invite>().toExtend<typeof SharedInvite.Encoded>();
    expectTypeOf<typeof SharedCreatedInvite.Encoded>().toExtend<CreatedInvite>();
    expectTypeOf<CreatedInvite>().toExtend<typeof SharedCreatedInvite.Encoded>();
    expectTypeOf<typeof SharedInviteList.Encoded>().toExtend<InviteList>();
    expectTypeOf<InviteList>().toExtend<typeof SharedInviteList.Encoded>();
    expectTypeOf<typeof SharedEmailInvitesSent.Encoded>().toExtend<EmailInvitesSent>();
    expectTypeOf<EmailInvitesSent>().toExtend<typeof SharedEmailInvitesSent.Encoded>();
    expectTypeOf<typeof SharedInviteResent.Encoded>().toExtend<InviteResent>();
    expectTypeOf<InviteResent>().toExtend<typeof SharedInviteResent.Encoded>();
  });

  it("calls the shared paths, every id in its own encoded segment", () => {
    for (const [workspace, channel, other] of [
      [workspaceId, channelId, inviteId],
      ["w/1?x", "c#2 3", "u%4/5"],
    ] as const) {
      expect(apiPaths.channel(workspace, channel)).toBe(channelPath(workspace, channel));
      expect(apiPaths.channelDescription(workspace, channel)).toBe(
        channelDescriptionPath(workspace, channel),
      );
      expect(apiPaths.channelArchive(workspace, channel)).toBe(
        channelArchivePath(workspace, channel),
      );
      expect(apiPaths.leaveChannel(workspace, channel)).toBe(leaveChannelPath(workspace, channel));
      expect(apiPaths.channelMember(workspace, channel, other)).toBe(
        channelMemberPath(workspace, channel, other),
      );
      expect(apiPaths.invites(workspace)).toBe(workspaceInvitesPath(workspace));
      expect(apiPaths.invite(workspace, other)).toBe(workspaceInvitePath(workspace, other));
      expect(apiPaths.emailInvites(workspace)).toBe(workspaceEmailInvitesPath(workspace));
      expect(apiPaths.inviteResend(workspace, other)).toBe(
        workspaceInviteResendPath(workspace, other),
      );
      expect(apiPaths.inviteRegenerate(workspace, other)).toBe(
        workspaceInviteRegeneratePath(workspace, other),
      );
    }
  });

  it("sends each write with the route's method and a body the shared request Schemas accept", async () => {
    const sent: Array<{ method: string; path: string; body: unknown }> = [];
    const { fetch } = fakeFetch((request) => {
      sent.push({
        method: request.method,
        path: request.url.slice("https://work.zeke.so".length),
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
    const guestEnd = "2027-01-31T23:59:59.999Z";
    await api.createChannel("t", workspaceId, { name: "launch", visibility: "public" });
    await api.createChannel("t", workspaceId, {
      name: "launch-private",
      visibility: "private",
      description: "Plans for the launch",
    });
    await api.renameChannel("t", workspaceId, channelId, "launch-2027");
    await api.setChannelDescription("t", workspaceId, channelId, "What we ship");
    await api.setChannelDescription("t", workspaceId, channelId, null);
    await api.setChannelArchived("t", workspaceId, channelId, true);
    await api.addChannelMember("t", workspaceId, channelId, "graceUser03");
    await api.createInvite("t", workspaceId, { role: "member" });
    await api.createInvite("t", workspaceId, { role: "guest", guestAccessEndsAt: guestEnd });
    await api.sendEmailInvites("t", workspaceId, ["lin@globex.example"], { role: "admin" });
    await api.sendEmailInvites("t", workspaceId, ["a@acme.example", "b@acme.example"], {
      role: "guest",
      guestAccessEndsAt: guestEnd,
    });
    const schemas = [
      CreateChannelRequest,
      CreateChannelRequest,
      RenameChannelRequest,
      SetChannelDescriptionRequest,
      SetChannelDescriptionRequest,
      SetChannelArchivedRequest,
      AddChannelMemberRequest,
      CreateInviteRequest,
      CreateInviteRequest,
      SendEmailInvitesRequest,
      SendEmailInvitesRequest,
    ] as const;
    expect(sent).toHaveLength(schemas.length);
    for (const [index, schema] of schemas.entries()) {
      expect({ index, accepted: sharedDecodes(schema, sent[index]?.body) }).toEqual({
        index,
        accepted: true,
      });
    }
    expect(sent.map(({ method, path }) => `${method} ${path}`)).toEqual([
      `POST ${workspaceChannelsPath(workspaceId)}`,
      `POST ${workspaceChannelsPath(workspaceId)}`,
      `PATCH ${channelPath(workspaceId, channelId)}`,
      `PUT ${channelDescriptionPath(workspaceId, channelId)}`,
      `PUT ${channelDescriptionPath(workspaceId, channelId)}`,
      `PUT ${channelArchivePath(workspaceId, channelId)}`,
      `POST ${channelMembersPath(workspaceId, channelId)}`,
      `POST ${workspaceInvitesPath(workspaceId)}`,
      `POST ${workspaceInvitesPath(workspaceId)}`,
      `POST ${workspaceEmailInvitesPath(workspaceId)}`,
      `POST ${workspaceEmailInvitesPath(workspaceId)}`,
    ]);
    // Only a guest's invite carries an end date; the server refuses one on any other role.
    expect(sent[7]?.body).toEqual({ role: "member" });
    expect(sent[0]?.body).toEqual({ name: "launch", visibility: "public" });
  });

  it("sends the writes without a body to their routes, with the JSON content type", async () => {
    const { fetch, requests } = fakeFetch(() => json(500, {}));
    const api = createApiClient({
      serverOrigin: "https://work.zeke.so",
      scheme: "zeke-mobile",
      fetch,
      getRetries: 0,
    });
    await api.leaveChannel("t", workspaceId, channelId);
    await api.removeChannelMember("t", workspaceId, channelId, "graceUser03");
    await api.listInvites("t", workspaceId);
    await api.resendInvite("t", workspaceId, inviteId);
    await api.regenerateInvite("t", workspaceId, inviteId);
    await api.revokeInvite("t", workspaceId, inviteId);
    expect(
      requests.map(
        (request) => `${request.method} ${request.url.slice("https://work.zeke.so".length)}`,
      ),
    ).toEqual([
      `POST ${leaveChannelPath(workspaceId, channelId)}`,
      `DELETE ${channelMemberPath(workspaceId, channelId, "graceUser03")}`,
      `GET ${workspaceInvitesPath(workspaceId)}`,
      `POST ${workspaceInviteResendPath(workspaceId, inviteId)}`,
      `POST ${workspaceInviteRegeneratePath(workspaceId, inviteId)}`,
      `DELETE ${workspaceInvitePath(workspaceId, inviteId)}`,
    ]);
    for (const request of requests.filter(({ method }) => method !== "GET")) {
      expect(request.headers["content-type"]).toBe("application/json");
      expect(request.headers["authorization"]).toBe("Bearer t");
    }
  });

  it("reads every answer the server writes, as the shared Schemas decode it, and again from the cache", () => {
    expect(sharedDecodes(SharedChannel, runChannel)).toBe(true);
    expect(readChannel(runChannel)).toEqual(runChannel);
    expect(readChannel(JSON.parse(JSON.stringify(runChannel)))).toEqual(runChannel);
    const unarchived = { ...runChannel, archivedAt: null, createdByName: null };
    expect(sharedDecodes(SharedChannel, unarchived)).toBe(true);
    expect(readChannel(unarchived)).toEqual(unarchived);

    const list = {
      _tag: "InviteList",
      invites: [memberLink, guestEmail, slackLink],
      emailEnabled: true,
    };
    expect(sharedDecodes(SharedInviteList, list)).toBe(true);
    expect(readInviteList(list)).toEqual(list);
    const olderList = { _tag: "InviteList", invites: [memberLink] };
    expect(sharedDecodes(SharedInviteList, olderList)).toBe(true);
    expect(readInviteList(olderList)).toEqual(olderList);
    const copyable = { ...memberLink, email: null };
    expect(sharedDecodes(SharedInvite, copyable)).toBe(true);
    expect(readInvite(copyable)).toEqual(copyable);

    const created = {
      ...guestEmail,
      _tag: "CreatedInvite",
      email: undefined,
      link: "https://work.zeke.so/invite#code",
    };
    const { email: _email, ...createdJson } = created;
    expect(sharedDecodes(SharedCreatedInvite, createdJson)).toBe(true);
    expect(readCreatedInvite(createdJson)).toEqual(createdJson);

    const emailed = {
      _tag: "EmailInvitesSent",
      sent: [guestEmail],
      alreadyMembers: ["bram@acme.example"],
      failed: [{ email: "x@globex.example", message: "Couldn't send now, try again later." }],
      invites: [guestEmail, memberLink],
    };
    expect(sharedDecodes(SharedEmailInvitesSent, emailed)).toBe(true);
    expect(readEmailInvitesSent(emailed)).toEqual(emailed);

    const resent = { _tag: "InviteResent", invite: guestEmail, invites: [guestEmail] };
    expect(sharedDecodes(SharedInviteResent, resent)).toBe(true);
    expect(readInviteResent(resent)).toEqual(resent);
  });

  it("reads every known retention, and drops one from a newer server without losing the channel", () => {
    for (const messageRetention of [
      { own: null, keep: "forever" },
      { own: "90d", keep: "90d" },
    ] as const) {
      expect(readChannel({ ...runChannel, messageRetention })).toEqual({
        ...runChannel,
        messageRetention,
      });
    }
    const { messageRetention: _kept, ...withoutRetention } = runChannel;
    for (const messageRetention of [
      { own: "forever", keep: "5y" },
      { own: "3d", keep: "forever" },
      "forever",
    ]) {
      expect(readChannel({ ...runChannel, messageRetention })).toEqual(withoutRetention);
    }
    expect(
      readChannelList({
        _tag: "ChannelList",
        channels: [{ ...runChannel, messageRetention: { own: null, keep: "5y" } }],
        conversations: [],
        unlistedConversationIds: [],
      })?.channels,
    ).toEqual([withoutRetention]);
  });

  it("still reads a channel cached before these fields were kept", () => {
    const cached: unknown = JSON.parse(JSON.stringify(generalChannel));
    expect(readChannel(cached)).toEqual(generalChannel);
    expect(readChannel({ ...generalChannel, isInChannel: true })).toEqual({
      ...generalChannel,
      isInChannel: true,
    });
  });

  it("refuses what the shared Schemas refuse", () => {
    const channels: ReadonlyArray<unknown> = [
      { ...runChannel, isCreator: "yes" },
      { ...runChannel, archivedAt: "yesterday" },
      { ...runChannel, createdAt: null },
      { ...runChannel, createdByName: 3 },
    ];
    for (const sample of channels) {
      expect({
        sample,
        shared: sharedDecodes(SharedChannel, sample),
        app: readChannel(sample),
      }).toEqual({ sample, shared: false, app: undefined });
    }
    const invites: ReadonlyArray<unknown> = [
      { ...memberLink, role: "owner" },
      { ...memberLink, id: "not-a-uuid" },
      { ...memberLink, expiresAt: "soon" },
      { ...memberLink, guestAccessEndsAt: undefined },
      { ...memberLink, createdByName: undefined },
      { ...memberLink, forSlackPerson: false },
      { ...memberLink, email: 3 },
      { ...memberLink, _tag: "CreatedInvite" },
    ];
    for (const sample of invites) {
      expect({
        sample,
        shared: sharedDecodes(SharedInvite, sample),
        app: readInvite(sample),
      }).toEqual({ sample, shared: false, app: undefined });
    }
    const answers: ReadonlyArray<
      readonly [Schema.Decoder<unknown>, (body: unknown) => unknown, unknown]
    > = [
      [
        SharedInviteList,
        readInviteList,
        { _tag: "InviteList", invites: [memberLink], emailEnabled: "yes" },
      ],
      [
        SharedInviteList,
        readInviteList,
        { _tag: "InviteList", invites: [{ ...memberLink, role: "owner" }] },
      ],
      [SharedCreatedInvite, readCreatedInvite, { ...memberLink, _tag: "CreatedInvite" }],
      [
        SharedEmailInvitesSent,
        readEmailInvitesSent,
        {
          _tag: "EmailInvitesSent",
          sent: [],
          alreadyMembers: [],
          failed: [{ email: "x" }],
          invites: [],
        },
      ],
      [
        SharedEmailInvitesSent,
        readEmailInvitesSent,
        { _tag: "EmailInvitesSent", sent: [], alreadyMembers: [1], failed: [], invites: [] },
      ],
      [SharedInviteResent, readInviteResent, { _tag: "InviteResent", invite: null, invites: [] }],
    ];
    for (const [schema, read, sample] of answers) {
      expect({ sample, shared: sharedDecodes(schema, sample), app: read(sample) }).toEqual({
        sample,
        shared: false,
        app: undefined,
      });
    }
  });
});

describe("Zeke Sync wire contracts", () => {
  const workspaceId = acmeWorkspace.id;
  const attemptId = "7b4a2c1e-9d3f-4e5a-8b6c-1d2e3f4a5b6c";
  const zekeChannelId = "4e9f0a1b-2c3d-4e4f-9a5b-8c9d0e1f2a3b";

  const connection = {
    _tag: "SlackConnection",
    available: true,
    workspace: {
      teamName: "Acme",
      status: "connected",
      connectedByName: "Ada",
      connectedAt: "2026-11-01T09:00:00.000Z",
      disconnectedBy: null,
      bot: { state: "ready", approvedByName: "Ada" },
      canApproveBot: true,
      autoSync: { on: true, canChange: true },
      dmSync: { allowed: true, canChange: true },
      sharedChannels: { enabled: false, hasScopes: false, canChange: true },
    },
    account: {
      status: "connected",
      revokedReason: null,
      connectedAt: "2026-11-02T09:00:00.000Z",
      readMarks: "on",
      invitesBot: true,
    },
    people: {
      readAt: "2026-12-01T00:00:00.000Z",
      count: 12,
      members: 10,
      apps: 2,
      ownPersonFound: true,
    },
    channels: { count: 30 },
    dmSync: {
      state: "active",
      revokedReason: null,
      hasScopes: true,
      discovering: false,
      totalConversations: 4,
      syncedConversations: 4,
      removingConversations: 0,
    },
  } as const;

  /** A guest's view from a server before the bot, people, channels and DM sync. */
  const olderConnection = {
    _tag: "SlackConnection",
    available: true,
    workspace: {
      teamName: "Acme",
      status: "disconnected",
      connectedByName: null,
      connectedAt: "2026-11-01T09:00:00.000Z",
      disconnectedBy: "slack",
    },
    account: null,
  } as const;

  const history = {
    state: "copying",
    percent: 62,
    since: "2026-06-01T00:00:00.000Z",
    waiting: "rate-limited",
  } as const;

  const invite = {
    recipientEmail: "lin@globex.example",
    status: "pending",
    createdAt: "2026-12-01T00:00:00.000Z",
    resolvedAt: null,
  } as const;

  const linkedRow = {
    id: "row-1",
    name: "general",
    isPrivate: false,
    isShared: true,
    isArchived: false,
    memberCount: 14,
    link: {
      id: "link-1",
      channel: { id: zekeChannelId, name: "general", visibility: "public" },
      attention: null,
      history,
      bot: "in",
      canAddBot: true,
      sharedInvite: invite,
    },
    unlinkedReason: null,
  } as const;

  const unlinkedRow = {
    id: "row-2",
    name: "plans",
    isPrivate: true,
    isShared: false,
    isArchived: false,
    memberCount: null,
    link: null,
    unlinkedReason: "now-private",
  } as const;

  it("has types every server answer fits, both ways", () => {
    expectTypeOf<typeof SharedSlackConnection.Encoded>().toExtend<SlackConnection>();
    expectTypeOf<SlackConnection>().toExtend<typeof SharedSlackConnection.Encoded>();
    expectTypeOf<typeof SharedSlackConnectStarted.Encoded>().toExtend<SlackConnectStarted>();
    expectTypeOf<SlackConnectStarted>().toExtend<typeof SharedSlackConnectStarted.Encoded>();
    expectTypeOf<typeof SharedSlackConnectFinished.Encoded>().toExtend<SlackConnectFinished>();
    expectTypeOf<SlackConnectFinished>().toExtend<typeof SharedSlackConnectFinished.Encoded>();
    expectTypeOf<typeof SharedSlackChannel.Encoded>().toExtend<SlackChannel>();
    expectTypeOf<SlackChannel>().toExtend<typeof SharedSlackChannel.Encoded>();
    expectTypeOf<typeof SharedSlackChannelsPage.Encoded>().toExtend<SlackChannelsPage>();
    expectTypeOf<SlackChannelsPage>().toExtend<typeof SharedSlackChannelsPage.Encoded>();
    expectTypeOf<typeof SharedSlackLinkChoices.Encoded>().toExtend<SlackLinkChoices>();
    expectTypeOf<SlackLinkChoices>().toExtend<typeof SharedSlackLinkChoices.Encoded>();
    expectTypeOf<typeof SharedSlackChannelLinked.Encoded>().toExtend<SlackChannelLinked>();
    expectTypeOf<SlackChannelLinked>().toExtend<typeof SharedSlackChannelLinked.Encoded>();
    expectTypeOf<typeof SharedSlackChannelUnlinked.Encoded>().toExtend<SlackChannelUnlinked>();
    expectTypeOf<SlackChannelUnlinked>().toExtend<typeof SharedSlackChannelUnlinked.Encoded>();
    expectTypeOf<typeof SharedSlackHistory.Encoded>().toExtend<SlackHistory>();
    expectTypeOf<SlackHistory>().toExtend<typeof SharedSlackHistory.Encoded>();
    expectTypeOf<typeof SharedSlackSharedInvite.Encoded>().toExtend<SlackSharedInvite>();
    expectTypeOf<SlackSharedInvite>().toExtend<typeof SharedSlackSharedInvite.Encoded>();
    type SharedChannelSlack = NonNullable<(typeof SharedChannel.Encoded)["slack"]>;
    type AppChannelSlack = NonNullable<Channel["slack"]>;
    expectTypeOf<SharedChannelSlack>().toExtend<AppChannelSlack>();
    expectTypeOf<AppChannelSlack>().toExtend<SharedChannelSlack>();
  });

  it("calls the shared paths, every id in its own encoded segment", () => {
    for (const [workspace, other] of [
      [workspaceId, "link-1"],
      ["w/1?x", "l#2 3"],
    ] as const) {
      expect(apiPaths.slack(workspace)).toBe(workspaceSlackPath(workspace));
      expect(apiPaths.slackConnect(workspace)).toBe(workspaceSlackConnectPath(workspace));
      expect(apiPaths.slackAccountDisconnect(workspace)).toBe(
        workspaceSlackAccountDisconnectPath(workspace),
      );
      expect(apiPaths.slackRefresh(workspace)).toBe(workspaceSlackRefreshPath(workspace));
      expect(apiPaths.slackChannels(workspace)).toBe(workspaceSlackChannelsPath(workspace));
      expect(apiPaths.slackLinks(workspace)).toBe(workspaceSlackLinksPath(workspace));
      expect(apiPaths.slackLink(workspace, other)).toBe(workspaceSlackLinkPath(workspace, other));
      expect(apiPaths.slackLinkChoices(workspace, other)).toBe(
        workspaceSlackLinkChoicesPath(workspace, other),
      );
      expect(apiPaths.slackDmsStart(workspace)).toBe(workspaceSlackDmsStartPath(workspace));
      expect(apiPaths.slackDmsStop(workspace)).toBe(workspaceSlackDmsStopPath(workspace));
    }
    expect(apiPaths.slackConnectFinish).toBe(slackConnectFinishPath);
    expect(apiPaths.slackChannels(workspaceId, { query: "gen eral", cursor: "c&1" })).toBe(
      `${workspaceSlackChannelsPath(workspaceId)}?query=gen+eral&cursor=c%261`,
    );
    expect(apiPaths.slackChannels(workspaceId, { query: "", cursor: null })).toBe(
      workspaceSlackChannelsPath(workspaceId),
    );
  });

  it("sends each call with the route's method and a body the shared request Schemas accept", async () => {
    const sent: Array<{ method: string; path: string; body: unknown; type: string | undefined }> =
      [];
    const { fetch } = fakeFetch((request) => {
      sent.push({
        method: request.method,
        path: request.url.slice("https://work.zeke.so".length),
        body: request.body === undefined ? undefined : JSON.parse(request.body),
        type: request.headers["content-type"],
      });
      return json(500, {});
    });
    const api = createApiClient({
      serverOrigin: "https://work.zeke.so",
      scheme: "zeke-mobile",
      fetch,
      getRetries: 0,
    });
    await api.startSlackConnect("t", workspaceId, { purpose: "own", desktopBuild: "mobile" });
    await api.startSlackConnect("t", workspaceId, {
      purpose: "own",
      desktopBuild: "mobile-development",
      dms: true,
    });
    await api.finishSlackConnect("t", "Zk3_q-9VhQm2Lw8xYtRb4NcPa7EuDs1FgHjKoIp6Ue0");
    await api.linkSlackChannel("t", workspaceId, "row-1", { kind: "new" });
    await api.linkSlackChannel("t", workspaceId, "row-1", {
      kind: "existing",
      channelId: zekeChannelId,
    });
    await api.stopSlackDmSync("t", workspaceId, true);
    await api.disconnectSlackAccount("t", workspaceId);
    await api.disconnectSlackAccount("t", workspaceId, { removeCopies: true });
    const schemas = [
      StartSlackConnectRequest,
      StartSlackConnectRequest,
      FinishSlackConnectRequest,
      LinkSlackChannelRequest,
      LinkSlackChannelRequest,
      StopSlackDmSyncRequest,
      DisconnectOwnSlackRequest,
      DisconnectOwnSlackRequest,
    ] as const;
    expect(sent).toHaveLength(schemas.length);
    for (const [index, schema] of schemas.entries()) {
      expect({ index, accepted: sharedDecodes(schema, sent[index]?.body) }).toEqual({
        index,
        accepted: true,
      });
    }
    expect(sent.map(({ method, path }) => `${method} ${path}`)).toEqual([
      `POST ${workspaceSlackConnectPath(workspaceId)}`,
      `POST ${workspaceSlackConnectPath(workspaceId)}`,
      `POST ${slackConnectFinishPath}`,
      `POST ${workspaceSlackLinksPath(workspaceId)}`,
      `POST ${workspaceSlackLinksPath(workspaceId)}`,
      `POST ${workspaceSlackDmsStopPath(workspaceId)}`,
      `POST ${workspaceSlackAccountDisconnectPath(workspaceId)}`,
      `POST ${workspaceSlackAccountDisconnectPath(workspaceId)}`,
    ]);
    expect(sent[0]?.body).toEqual({ purpose: "own", desktopBuild: "mobile" });
    expect(sent[1]?.body).toEqual({
      purpose: "own",
      desktopBuild: "mobile-development",
      dms: true,
    });
    for (const request of sent) {
      expect(request.type).toBe("application/json");
    }
  });

  it("sends the calls without a body to their routes", async () => {
    const { fetch, requests } = fakeFetch(() => json(500, {}));
    const api = createApiClient({
      serverOrigin: "https://work.zeke.so",
      scheme: "zeke-mobile",
      fetch,
      getRetries: 0,
    });
    await api.getSlackConnection("t", workspaceId);
    await api.refreshSlack("t", workspaceId);
    await api.listSlackChannels("t", workspaceId, { query: "gen" });
    await api.listSlackLinkChoices("t", workspaceId, "row-1");
    await api.unlinkSlackChannel("t", workspaceId, "link-1");
    await api.startSlackDmSync("t", workspaceId);
    expect(
      requests.map(
        (request) => `${request.method} ${request.url.slice("https://work.zeke.so".length)}`,
      ),
    ).toEqual([
      `GET ${workspaceSlackPath(workspaceId)}`,
      `POST ${workspaceSlackRefreshPath(workspaceId)}`,
      `GET ${workspaceSlackChannelsPath(workspaceId)}?query=gen`,
      `GET ${workspaceSlackLinkChoicesPath(workspaceId, "row-1")}`,
      `DELETE ${workspaceSlackLinkPath(workspaceId, "link-1")}`,
      `POST ${workspaceSlackDmsStartPath(workspaceId)}`,
    ]);
    for (const request of requests) {
      expect(request.headers["authorization"]).toBe("Bearer t");
    }
  });

  it("reads every answer the server writes, as the shared Schemas decode it", () => {
    const samples: ReadonlyArray<
      readonly [Schema.Decoder<unknown>, (body: unknown) => unknown, unknown]
    > = [
      [SharedSlackConnection, readSlackConnection, connection],
      [SharedSlackConnection, readSlackConnection, olderConnection],
      [
        SharedSlackConnection,
        readSlackConnection,
        { ...olderConnection, people: null, channels: { count: null }, dmSync: null },
      ],
      [
        SharedSlackConnectStarted,
        readSlackConnectStarted,
        {
          _tag: "SlackConnectStarted",
          authorizeUrl: "https://slack.com/oauth/v2/authorize?client_id=1&state=s",
          attemptId,
        },
      ],
      [
        SharedSlackConnectFinished,
        readSlackConnectFinished,
        { _tag: "SlackConnectFinished", workspaceId, connection },
      ],
      [SharedSlackChannel, readSlackChannel, linkedRow],
      [SharedSlackChannel, readSlackChannel, unlinkedRow],
      [
        SharedSlackChannel,
        readSlackChannel,
        { ...linkedRow, link: { id: "link-2", channel: null, attention: "no-member" } },
      ],
      [
        SharedSlackChannelsPage,
        readSlackChannelsPage,
        { _tag: "SlackChannelsPage", channels: [linkedRow, unlinkedRow], nextCursor: "next" },
      ],
      [
        SharedSlackLinkChoices,
        readSlackLinkChoices,
        {
          _tag: "SlackLinkChoices",
          channels: [{ id: zekeChannelId, name: "general", visibility: "public", memberCount: 3 }],
        },
      ],
      [
        SharedSlackChannelLinked,
        readSlackChannelLinked,
        {
          _tag: "SlackChannelLinked",
          linkId: "link-1",
          channelId: zekeChannelId,
          created: true,
          channel: linkedRow,
        },
      ],
      [
        SharedSlackChannelLinked,
        readSlackChannelLinked,
        { _tag: "SlackChannelLinked", linkId: "link-1", channelId: zekeChannelId, created: false },
      ],
      [
        SharedSlackChannelUnlinked,
        readSlackChannelUnlinked,
        { _tag: "SlackChannelUnlinked", channelId: null, channel: null },
      ],
      [
        SharedSlackChannelUnlinked,
        readSlackChannelUnlinked,
        { _tag: "SlackChannelUnlinked", channelId: zekeChannelId, channel: unlinkedRow },
      ],
      [SharedSlackHistory, readSlackHistory, history],
      [
        SharedSlackHistory,
        readSlackHistory,
        { state: "failed", percent: 10, since: null, failure: "no-room" },
      ],
      [SharedSlackSharedInvite, readSlackSharedInvite, invite],
    ];
    for (const [schema, read, sample] of samples) {
      expect({ sample, shared: sharedDecodes(schema, sample), app: read(sample) }).toEqual({
        sample,
        shared: true,
        app: sample,
      });
    }
    // Fields the app does not use are ignored, as a Schema decode does.
    const withAutoSync = {
      ...unlinkedRow,
      autoSync: { state: "synced", at: "2026-12-01T00:00:00.000Z", canUndo: true },
    };
    expect(sharedDecodes(SharedSlackChannel, withAutoSync)).toBe(true);
    expect(readSlackChannel(withAutoSync)).toEqual(unlinkedRow);
  });

  it("refuses what the shared Schemas refuse", () => {
    const samples: ReadonlyArray<
      readonly [Schema.Decoder<unknown>, (body: unknown) => unknown, unknown]
    > = [
      [SharedSlackConnection, readSlackConnection, { ...connection, available: "yes" }],
      [SharedSlackConnection, readSlackConnection, { ...connection, _tag: "SlackConnected" }],
      [
        SharedSlackConnection,
        readSlackConnection,
        { ...connection, workspace: { ...connection.workspace, status: "paused" } },
      ],
      [
        SharedSlackConnection,
        readSlackConnection,
        { ...connection, workspace: { ...connection.workspace, connectedAt: "yesterday" } },
      ],
      [
        SharedSlackConnection,
        readSlackConnection,
        { ...connection, workspace: { ...connection.workspace, canApproveBot: false } },
      ],
      [
        SharedSlackConnection,
        readSlackConnection,
        { ...connection, workspace: { ...connection.workspace, dmSync: { allowed: "yes" } } },
      ],
      [
        SharedSlackConnection,
        readSlackConnection,
        { ...connection, dmSync: { ...connection.dmSync, totalConversations: -1 } },
      ],
      [
        SharedSlackConnection,
        readSlackConnection,
        { ...connection, people: { ...connection.people, ownPersonFound: null } },
      ],
      [
        SharedSlackConnectStarted,
        readSlackConnectStarted,
        {
          _tag: "SlackConnectStarted",
          authorizeUrl: "https://evil.example/oauth/v2/authorize?x=1",
          attemptId,
        },
      ],
      [
        SharedSlackConnectStarted,
        readSlackConnectStarted,
        {
          _tag: "SlackConnectStarted",
          authorizeUrl: "https://slack.com/oauth/v2/authorize",
          attemptId,
        },
      ],
      [
        SharedSlackConnectStarted,
        readSlackConnectStarted,
        {
          _tag: "SlackConnectStarted",
          authorizeUrl: "https://slack.com/oauth/v2/authorize?x=1#frag",
          attemptId,
        },
      ],
      [
        SharedSlackConnectStarted,
        readSlackConnectStarted,
        {
          _tag: "SlackConnectStarted",
          authorizeUrl: "https://slack.com/oauth/v2/authorize?x=1",
          attemptId: "attempt-1",
        },
      ],
      [
        SharedSlackConnectFinished,
        readSlackConnectFinished,
        { _tag: "SlackConnectFinished", workspaceId: "acme", connection },
      ],
      [SharedSlackChannel, readSlackChannel, { ...linkedRow, isShared: "no" }],
      [SharedSlackChannel, readSlackChannel, { ...linkedRow, memberCount: 1.5 }],
      [
        SharedSlackChannel,
        readSlackChannel,
        {
          ...linkedRow,
          link: { ...linkedRow.link, channel: { id: "c", name: "x", visibility: "public" } },
        },
      ],
      [
        SharedSlackChannelsPage,
        readSlackChannelsPage,
        { _tag: "SlackChannelsPage", channels: [linkedRow], nextCursor: 3 },
      ],
      [
        SharedSlackLinkChoices,
        readSlackLinkChoices,
        {
          _tag: "SlackLinkChoices",
          channels: [{ id: zekeChannelId, name: "general", visibility: "secret", memberCount: 3 }],
        },
      ],
      [
        SharedSlackChannelLinked,
        readSlackChannelLinked,
        { _tag: "SlackChannelLinked", linkId: "link-1", channelId: zekeChannelId, created: "yes" },
      ],
      [
        SharedSlackChannelUnlinked,
        readSlackChannelUnlinked,
        { _tag: "SlackChannelUnlinked", channelId: "not-a-uuid" },
      ],
      [SharedSlackHistory, readSlackHistory, { ...history, percent: 101 }],
      [SharedSlackHistory, readSlackHistory, { ...history, state: "paused" }],
      [SharedSlackHistory, readSlackHistory, { ...history, waiting: "later" }],
      [SharedSlackSharedInvite, readSlackSharedInvite, { ...invite, status: "maybe" }],
    ];
    for (const [schema, read, sample] of samples) {
      expect({ sample, shared: sharedDecodes(schema, sample), app: read(sample) }).toEqual({
        sample,
        shared: false,
        app: undefined,
      });
    }
  });

  it("reads a newer server's unknown Slack enums without failing the answer", () => {
    const { bot: _bot, ...workspaceWithoutBot } = connection.workspace;
    const { readMarks: _readMarks, ...accountWithoutReadMarks } = connection.account;
    const { dmSync: _dmSync, ...connectionWithoutDmSync } = connection;
    expect(
      readSlackConnection({
        ...connection,
        workspace: { ...connection.workspace, bot: { state: "maybe" } },
        account: { ...connection.account, revokedReason: "admin", readMarks: "sometimes" },
      }),
    ).toEqual({
      ...connection,
      workspace: workspaceWithoutBot,
      account: { ...accountWithoutReadMarks, revokedReason: null },
    });
    expect(
      readSlackConnection({ ...connection, dmSync: { ...connection.dmSync, state: "paused" } }),
    ).toEqual(connectionWithoutDmSync);
    expect(
      readSlackConnection({
        ...connection,
        dmSync: { ...connection.dmSync, state: "revoked", revokedReason: "expired" },
      }),
    ).toEqual({
      ...connection,
      dmSync: { ...connection.dmSync, state: "revoked", revokedReason: null },
    });
    // A struct that is wrong, not just newer, still fails.
    expect(
      readSlackConnection({ ...connection, dmSync: { ...connection.dmSync, hasScopes: "yes" } }),
    ).toBeUndefined();

    const { bot: _linkBot, ...linkWithoutBot } = linkedRow.link;
    const newerLinked = {
      ...linkedRow,
      link: { ...linkedRow.link, attention: "sleepy", bot: "napping" },
    };
    const newerUnlinked = { ...unlinkedRow, unlinkedReason: "admin" };
    expect(readSlackChannel(newerLinked)).toEqual({
      ...linkedRow,
      link: { ...linkWithoutBot, attention: null },
    });
    expect(readSlackChannel(newerUnlinked)).toEqual({ ...unlinkedRow, unlinkedReason: null });
    expect(
      readSlackChannelsPage({
        _tag: "SlackChannelsPage",
        channels: [newerLinked, newerUnlinked],
        nextCursor: null,
      })?.channels,
    ).toHaveLength(2);
  });

  it("reads a channel's Slack history, bot posts and Slack Connect invite, and again from the cache", () => {
    const linked = {
      ...generalChannel,
      isInChannel: true,
      isCreator: false,
      slack: {
        channelName: "general",
        shared: true,
        synced: true,
        history,
        botPosts: true,
        sharedInvite: invite,
      },
    };
    expect(sharedDecodes(SharedChannel, linked)).toBe(true);
    expect(readChannel(linked)).toEqual(linked);
    expect(readChannel(JSON.parse(JSON.stringify(linked)))).toEqual(linked);
    const none = {
      ...generalChannel,
      isInChannel: true,
      isCreator: false,
      slack: { channelName: "general", history: null, sharedInvite: null },
    };
    expect(sharedDecodes(SharedChannel, none)).toBe(true);
    expect(readChannel(none)).toEqual(none);
  });

  it("still reads a Slack-linked channel cached before history, bot posts and invites were kept", () => {
    const cached = { ...generalChannel, slack: { channelName: "general", shared: false } };
    expect(readChannel(JSON.parse(JSON.stringify(cached)))).toEqual(cached);
  });

  it("keeps a channel whose history or invite a newer server describes, without them", () => {
    const newer = {
      ...generalChannel,
      slack: {
        channelName: "general",
        history: { ...history, state: "rewinding" },
        sharedInvite: { ...invite, status: "expired" },
      },
    };
    expect(readChannel(newer)).toEqual({ ...generalChannel, slack: { channelName: "general" } });
    expect(
      readChannel({ ...generalChannel, slack: { channelName: "general", botPosts: "yes" } }),
    ).toBeUndefined();
  });
});

/** A client whose every request is recorded and answered 500. */
const recordingClient = () => {
  const sent: Array<{
    method: string;
    path: string;
    body: unknown;
    headers: Record<string, string>;
  }> = [];
  const { fetch } = fakeFetch((request) => {
    sent.push({
      method: request.method,
      path: request.url.slice("https://work.zeke.so".length),
      body: request.body === undefined ? undefined : JSON.parse(request.body),
      headers: request.headers,
    });
    return json(500, {});
  });
  const api = createApiClient({
    serverOrigin: "https://work.zeke.so",
    scheme: "zeke-mobile",
    fetch,
    getRetries: 0,
  });
  return { api, sent };
};

/** A client every request of which `status` and `body` answer. */
const answeringClient = (status: number, body: unknown) => {
  const { fetch } = fakeFetch(() => json(status, body));
  return createApiClient({
    serverOrigin: "https://work.zeke.so",
    scheme: "zeke-mobile",
    fetch,
    getRetries: 0,
  });
};

describe("workspace settings and member wire contracts", () => {
  const workspaceId = acmeWorkspace.id;
  const channelId = generalChannel.id;
  const userId = "graceUser03";

  const grace: Member = {
    _tag: "Member",
    userId,
    name: "Grace",
    email: "grace@globex.example",
    image: null,
    role: "guest",
    accessEndsAt: "2027-01-31T23:59:59.999Z",
    joinedAt: "2026-11-01T09:00:00.000Z",
  };

  const storage: WorkspaceStorage = {
    _tag: "WorkspaceStorage",
    usedBytes: 38_200_000_000,
    limitBytes: 400_000_000_000,
    members: 8,
  };

  it("has types every server answer fits, both ways", () => {
    expectTypeOf<typeof SharedWorkspace.Encoded>().toExtend<Workspace>();
    expectTypeOf<Workspace>().toExtend<typeof SharedWorkspace.Encoded>();
    expectTypeOf<typeof SharedWorkspaceStorage.Encoded>().toExtend<WorkspaceStorage>();
    expectTypeOf<WorkspaceStorage>().toExtend<typeof SharedWorkspaceStorage.Encoded>();
    expectTypeOf<typeof SharedMember.Encoded>().toExtend<Member>();
    expectTypeOf<Member>().toExtend<typeof SharedMember.Encoded>();
    expectTypeOf<NonNullable<Workspace["messageRetention"]>>().toEqualTypeOf<
      (typeof retentionChoices)[number]
    >();
  });

  it("calls the shared paths, every id in its own encoded segment", () => {
    for (const [workspace, channel, person] of [
      [workspaceId, channelId, userId],
      ["w/1?x", "c#2 3", "u%4/5"],
    ] as const) {
      expect(apiPaths.workspace(workspace)).toBe(workspacePath(workspace));
      expect(apiPaths.workspaceLinkPreviews(workspace)).toBe(workspaceLinkPreviewsPath(workspace));
      expect(apiPaths.workspaceStorage(workspace)).toBe(workspaceStoragePath(workspace));
      expect(apiPaths.workspaceMessageRetention(workspace)).toBe(
        workspaceMessageRetentionPath(workspace),
      );
      expect(apiPaths.channelMessageRetention(workspace, channel)).toBe(
        channelMessageRetentionPath(workspace, channel),
      );
      expect(apiPaths.member(workspace, person)).toBe(workspaceMemberPath(workspace, person));
      expect(apiPaths.leaveWorkspace(workspace)).toBe(leaveWorkspacePath(workspace));
    }
  });

  it("sends each write with the route's method and a body the shared request Schemas accept", async () => {
    const { api, sent } = recordingClient();
    await api.renameWorkspace("t", workspaceId, "Acme Labs");
    await api.setWorkspaceLinkPreviews("t", workspaceId, false);
    await api.setWorkspaceRetention("t", workspaceId, "90d");
    await api.setChannelRetention("t", workspaceId, channelId, "30d");
    await api.setChannelRetention("t", workspaceId, channelId, null);
    await api.changeMemberRole("t", workspaceId, userId, "member");
    await api.setGuestAccessEndsAt("t", workspaceId, userId, "2027-01-31T23:59:59.999Z");
    await api.setGuestAccessEndsAt("t", workspaceId, userId, null);
    const schemas = [
      RenameWorkspaceRequest,
      SetWorkspaceLinkPreviewsRequest,
      SetWorkspaceMessageRetentionRequest,
      SetChannelMessageRetentionRequest,
      SetChannelMessageRetentionRequest,
      ChangeMemberRequest,
      ChangeMemberRequest,
      ChangeMemberRequest,
    ] as const;
    expect(sent).toHaveLength(schemas.length);
    for (const [index, schema] of schemas.entries()) {
      expect({ index, accepted: sharedDecodes(schema, sent[index]?.body) }).toEqual({
        index,
        accepted: true,
      });
    }
    expect(sent.map(({ method, path }) => `${method} ${path}`)).toEqual([
      `PATCH ${workspacePath(workspaceId)}`,
      `PUT ${workspaceLinkPreviewsPath(workspaceId)}`,
      `PUT ${workspaceMessageRetentionPath(workspaceId)}`,
      `PUT ${channelMessageRetentionPath(workspaceId, channelId)}`,
      `PUT ${channelMessageRetentionPath(workspaceId, channelId)}`,
      `PATCH ${workspaceMemberPath(workspaceId, userId)}`,
      `PATCH ${workspaceMemberPath(workspaceId, userId)}`,
      `PATCH ${workspaceMemberPath(workspaceId, userId)}`,
    ]);
    // Exactly one change per member write: the server refuses a role and a date together.
    expect(sent.slice(5).map(({ body }) => body)).toEqual([
      { role: "member" },
      { accessEndsAt: "2027-01-31T23:59:59.999Z" },
      { accessEndsAt: null },
    ]);
    expect(sent[4]?.body).toEqual({ keep: null });
    expect(sharedDecodes(ChangeMemberRequest, { role: "member", accessEndsAt: null })).toBe(false);
  });

  it("sends the reads and the writes without a body to their routes", async () => {
    const { api, sent } = recordingClient();
    await api.getWorkspaceStorage("t", workspaceId);
    await api.removeMember("t", workspaceId, userId);
    await api.leaveWorkspace("t", workspaceId);
    expect(sent.map(({ method, path, body }) => [`${method} ${path}`, body])).toEqual([
      [`GET ${workspaceStoragePath(workspaceId)}`, undefined],
      [`DELETE ${workspaceMemberPath(workspaceId, userId)}`, undefined],
      [`POST ${leaveWorkspacePath(workspaceId)}`, undefined],
    ]);
    expect(sent.map(({ headers }) => headers["authorization"])).toEqual([
      "Bearer t",
      "Bearer t",
      "Bearer t",
    ]);
    // The server's CSRF rule, even for a write without a body.
    expect(sent.map(({ headers }) => headers["content-type"])).toEqual([
      undefined,
      "application/json",
      "application/json",
    ]);
  });

  it("reads every answer the server writes, as the shared Schemas decode it, and again from the cache", () => {
    expect(sharedDecodes(SharedWorkspaceStorage, storage)).toBe(true);
    expect(readWorkspaceStorage(storage)).toEqual(storage);
    const empty = { ...storage, usedBytes: 0, members: 0 };
    expect(sharedDecodes(SharedWorkspaceStorage, empty)).toBe(true);
    expect(readWorkspaceStorage(empty)).toEqual(empty);

    expect(sharedDecodes(SharedMember, grace)).toBe(true);
    expect(readMember(grace)).toEqual(grace);
    const member = { ...grace, role: "member", accessEndsAt: null };
    expect(sharedDecodes(SharedMember, member)).toBe(true);
    expect(readMember(member)).toEqual(member);

    for (const keep of retentionChoices) {
      const workspace = { ...acmeWorkspace, linkPreviews: true, messageRetention: keep };
      expect(sharedDecodes(SharedWorkspace, workspace)).toBe(true);
      expect(readWorkspace(workspace)).toEqual(workspace);
      expect(readWorkspace(JSON.parse(JSON.stringify(workspace)))).toEqual(workspace);
    }
    // A channel's own retention, as `setChannelRetention` answers it.
    const retained = { ...generalChannel, messageRetention: { own: "30d", keep: "30d" } };
    expect(readChannel(retained)).toEqual(retained);
  });

  it("still reads a workspace from an older server or cached before these fields, and a newer server's retention", () => {
    expect(readWorkspace({ ...acmeWorkspace })).toEqual(acmeWorkspace);
    expect(readWorkspace({ ...acmeWorkspace, iconVersion: null })).toEqual({
      ...acmeWorkspace,
      iconVersion: null,
    });
    // A choice added later: the app drops it and reads the workspace, rather than failing every list.
    expect(
      readWorkspace({ ...acmeWorkspace, messageRetention: "5y", linkPreviews: false }),
    ).toEqual({ ...acmeWorkspace, linkPreviews: false });
    expect(
      readWorkspaceList({
        _tag: "WorkspaceList",
        workspaces: [{ ...acmeWorkspace, messageRetention: "3d" }, designWorkspace],
      })?.workspaces,
    ).toEqual([acmeWorkspace, designWorkspace]);
  });

  it("refuses what the shared Schemas refuse", () => {
    const answers: ReadonlyArray<
      readonly [Schema.Decoder<unknown>, (body: unknown) => unknown, unknown]
    > = [
      [SharedWorkspace, readWorkspace, { ...acmeWorkspace, linkPreviews: "yes" }],
      [SharedWorkspace, readWorkspace, { ...acmeWorkspace, linkPreviews: null }],
      [SharedWorkspace, readWorkspace, { ...acmeWorkspace, messageRetention: 90 }],
      [SharedWorkspace, readWorkspace, { ...acmeWorkspace, messageRetention: null }],
      [SharedWorkspaceStorage, readWorkspaceStorage, { ...storage, usedBytes: -1 }],
      [SharedWorkspaceStorage, readWorkspaceStorage, { ...storage, limitBytes: 0 }],
      [SharedWorkspaceStorage, readWorkspaceStorage, { ...storage, members: 1.5 }],
      [SharedWorkspaceStorage, readWorkspaceStorage, { ...storage, usedBytes: "1" }],
      [SharedWorkspaceStorage, readWorkspaceStorage, { ...storage, _tag: "Workspace" }],
      [SharedWorkspaceStorage, readWorkspaceStorage, null],
      [SharedMember, readMember, { ...grace, role: "superuser" }],
      [SharedMember, readMember, { ...grace, accessEndsAt: "soon" }],
      [SharedMember, readMember, { ...grace, joinedAt: null }],
      [SharedMember, readMember, { ...grace, image: 3 }],
      [SharedMember, readMember, { ...grace, _tag: "ConversationCandidate" }],
    ];
    for (const [schema, read, sample] of answers) {
      expect({ sample, shared: sharedDecodes(schema, sample), app: read(sample) }).toEqual({
        sample,
        shared: false,
        app: undefined,
      });
    }
  });

  it("counts a refusal only with the tag and status the route can answer", async () => {
    const refusal = (tag: keyof typeof refusalStatuses) =>
      answeringClient(refusalStatuses[tag], { _tag: tag, message: "Not for your role." });
    expect(
      await refusal("WorkspaceActionNotAllowed").getWorkspaceStorage("t", workspaceId),
    ).toEqual({
      ok: false,
      error: {
        kind: "refused",
        tag: "WorkspaceActionNotAllowed",
        status: 403,
        message: "Not for your role.",
      },
    });
    expect(await refusal("WorkspaceNotFound").leaveWorkspace("t", workspaceId)).toEqual({
      ok: false,
      error: { kind: "refused", tag: "WorkspaceNotFound", status: 404 },
    });
    expect(await refusal("MemberNotFound").removeMember("t", workspaceId, userId)).toEqual({
      ok: false,
      error: { kind: "refused", tag: "MemberNotFound", status: 404 },
    });
    expect(
      await refusal("InvalidWorkspaceRequest").setGuestAccessEndsAt("t", workspaceId, userId, null),
    ).toEqual({
      ok: false,
      error: { kind: "refused", tag: "InvalidWorkspaceRequest", status: 400 },
    });
    expect(
      await refusal("ChannelNotFound").setChannelRetention("t", workspaceId, channelId, "7d"),
    ).toEqual({ ok: false, error: { kind: "refused", tag: "ChannelNotFound", status: 404 } });
    // A member route never answers a channel refusal: one is a proxy's page, not ours.
    expect(
      await refusal("ChannelNotFound").changeMemberRole("t", workspaceId, userId, "admin"),
    ).toEqual({ ok: false, error: { kind: "server", status: 404 } });
    // The right tag at the wrong status is not ours either.
    expect(
      await answeringClient(404, { _tag: "WorkspaceActionNotAllowed" }).renameWorkspace(
        "t",
        workspaceId,
        "A",
      ),
    ).toEqual({ ok: false, error: { kind: "server", status: 404 } });
    expect(await answeringClient(401, {}).setWorkspaceRetention("t", workspaceId, "7d")).toEqual({
      ok: false,
      error: { kind: "unauthorized" },
    });
    expect(
      await answeringClient(200, { _tag: "Workspace" }).setWorkspaceLinkPreviews(
        "t",
        workspaceId,
        true,
      ),
    ).toEqual({ ok: false, error: { kind: "invalid_response" } });
  });
});

describe("doc wire contracts", () => {
  const workspaceId = acmeWorkspace.id;
  const channelId = generalChannel.id;
  const docId = uuidOf(1, 9);
  const folderId = uuidOf(2, 9);
  const commentId = uuidOf(3, 9);
  const replyId = uuidOf(4, 9);
  const versionId = uuidOf(5, 9);
  const at = "2026-12-09T10:00:00.000Z";

  const doc = {
    _tag: "Doc",
    kind: "doc",
    spaceId: null,
    id: docId,
    title: "Board update",
    ownerId: "adaUser01",
    ownerName: "Ada",
    isOwner: true,
    isShared: true,
    hasPublicLink: false,
    role: "edit",
    folderId,
    sharedChannelIds: [channelId],
    sharedChannels: [{ channelId, name: "general", role: "comment" }],
    sharedPeople: [{ userId: "bramUser02", name: "Bram", role: "view" }],
    formatVersion: 1,
    createdAt: at,
    updatedAt: "2026-12-09T10:05:00.123Z",
    editedAt: "2026-12-09T10:04:00.000Z",
  } as const;
  const sharedDoc = {
    ...doc,
    isOwner: false,
    role: "comment",
    folderId: null,
    sharedPeople: [],
    hasPublicLink: true,
  } as const;
  const details = {
    ...doc,
    _tag: "DocDetails",
    kind: "doc",
    spaceId: null,
    ownerImage: "https://work.zeke.so/ada.png",
    entries: [
      { kind: "user", userId: "bramUser02", name: "Bram", image: null, role: "view" },
      { kind: "channel", channelId, name: "general", role: "comment" },
    ],
    publicLink: {
      url: "https://work.zeke.so/p/abc",
      enabledByUserId: "adaUser01",
      enabledByName: "Ada",
      enabledAt: at,
    },
  } as const;
  const folder = {
    _tag: "DocFolder",
    id: folderId,
    name: "Work",
    createdAt: at,
    updatedAt: at,
  } as const;
  const reply = {
    _tag: "DocCommentReply",
    id: replyId,
    commentId,
    authorId: "bramUser02",
    authorName: "Bram",
    authorImage: null,
    body: "Agreed, <@adaUser01>",
    mentionedUserIds: ["adaUser01"],
    createdAt: at,
  } as const;
  const comment = {
    _tag: "DocComment",
    id: commentId,
    docId,
    authorId: "adaUser01",
    authorName: "Ada",
    authorImage: "https://work.zeke.so/ada.png",
    quote: "deploy in March",
    body: "Is March right?",
    mentionedUserIds: [],
    targetBlockId: null,
    resolvedAt: null,
    resolvedByUserId: null,
    resolvedByName: null,
    createdAt: at,
    replies: [reply],
  } as const;
  const onImage = { ...comment, quote: "Bay 4", targetBlockId: "img-1" } as const;
  const resolved = {
    ...comment,
    resolvedAt: at,
    resolvedByUserId: "bramUser02",
    resolvedByName: "Bram",
    replies: [],
  } as const;
  const version = {
    _tag: "DocVersionSummary",
    id: versionId,
    docId,
    versionNumber: 3,
    title: "Board update",
    formatVersion: 1,
    createdAt: at,
  } as const;
  const versionDetail = { ...version, _tag: "DocVersionDetail", snapshot: "AQIDBA==" } as const;
  const publicLinks = {
    _tag: "WorkspacePublicDocLinks",
    enabled: true,
    links: [
      {
        docId,
        title: "Board update",
        enabledByUserId: "adaUser01",
        enabledByName: "Ada",
        enabledAt: at,
      },
    ],
  } as const;
  const slackPerson = {
    id: uuidOf(6, 9),
    name: "Lin",
    kind: "person",
    company: null,
    external: false,
    match: null,
    pinned: false,
    invited: true,
    isGuest: false,
  } as const;
  const slackPeople = {
    _tag: "SlackPeoplePage",
    people: [
      slackPerson,
      {
        ...slackPerson,
        id: uuidOf(7, 9),
        name: "Grace",
        match: { userId: "graceUser03", name: "Grace", how: "email" },
      },
      { ...slackPerson, id: uuidOf(8, 9), name: "Globex Lin", external: true, company: "Globex" },
      { ...slackPerson, id: uuidOf(9, 9), name: "Deploy bot", kind: "app" },
    ],
    nextCursor: null,
    matchedUserIds: ["graceUser03"],
    tab: "members",
  } as const;

  it("has types every server answer fits, both ways", () => {
    // A server from before kinds (and a copy cached before them) leaves `kind` and `spaceId`
    // out; the app reads `doc` and `null`.
    type WithKinds<Encoded> = Omit<Encoded, "kind" | "spaceId"> & {
      kind: DocKind;
      spaceId: string | null;
    };
    expectTypeOf<WithKinds<typeof SharedDoc.Encoded>>().toExtend<Doc>();
    expectTypeOf<Doc>().toExtend<typeof SharedDoc.Encoded>();
    expectTypeOf<WithKinds<typeof SharedDocDetails.Encoded>>().toExtend<DocDetails>();
    expectTypeOf<DocDetails>().toExtend<typeof SharedDocDetails.Encoded>();
    expectTypeOf<typeof SharedDocFolder.Encoded>().toExtend<DocFolder>();
    expectTypeOf<DocFolder>().toExtend<typeof SharedDocFolder.Encoded>();
    expectTypeOf<
      Omit<typeof SharedDocList.Encoded, "docs"> & {
        docs: ReadonlyArray<WithKinds<(typeof SharedDocList.Encoded)["docs"][number]>>;
      }
    >().toExtend<DocList>();
    expectTypeOf<DocList>().toExtend<typeof SharedDocList.Encoded>();
    expectTypeOf<typeof SharedDocLiveChecked.Encoded>().toExtend<DocLiveChecked>();
    expectTypeOf<DocLiveChecked>().toExtend<typeof SharedDocLiveChecked.Encoded>();
    expectTypeOf<typeof SharedDocDeleted.Encoded>().toExtend<DocDeleted>();
    expectTypeOf<DocDeleted>().toExtend<typeof SharedDocDeleted.Encoded>();
    expectTypeOf<typeof SharedDocFolderDeleted.Encoded>().toExtend<DocFolderDeleted>();
    expectTypeOf<DocFolderDeleted>().toExtend<typeof SharedDocFolderDeleted.Encoded>();
    // A server from before block comments leaves `targetBlockId` out; the app reads it as `null`.
    expectTypeOf<
      Omit<typeof SharedDocComment.Encoded, "targetBlockId"> & { targetBlockId: string | null }
    >().toExtend<DocComment>();
    expectTypeOf<DocComment>().toExtend<typeof SharedDocComment.Encoded>();
    expectTypeOf<typeof SharedDocCommentReply.Encoded>().toExtend<DocCommentReply>();
    expectTypeOf<DocCommentReply>().toExtend<typeof SharedDocCommentReply.Encoded>();
    expectTypeOf<
      Omit<typeof SharedDocCommentList.Encoded, "comments"> & {
        comments: ReadonlyArray<
          Omit<(typeof SharedDocCommentList.Encoded)["comments"][number], "targetBlockId"> & {
            targetBlockId: string | null;
          }
        >;
      }
    >().toExtend<DocCommentList>();
    expectTypeOf<DocCommentList>().toExtend<typeof SharedDocCommentList.Encoded>();
    expectTypeOf<typeof SharedDocVersionSummary.Encoded>().toExtend<DocVersionSummary>();
    expectTypeOf<DocVersionSummary>().toExtend<typeof SharedDocVersionSummary.Encoded>();
    expectTypeOf<typeof SharedDocVersionList.Encoded>().toExtend<DocVersionList>();
    expectTypeOf<DocVersionList>().toExtend<typeof SharedDocVersionList.Encoded>();
    expectTypeOf<typeof SharedDocVersionDetail.Encoded>().toExtend<DocVersionDetail>();
    expectTypeOf<DocVersionDetail>().toExtend<typeof SharedDocVersionDetail.Encoded>();
    expectTypeOf<
      typeof SharedWorkspacePublicDocLinks.Encoded
    >().toExtend<WorkspacePublicDocLinks>();
    expectTypeOf<WorkspacePublicDocLinks>().toExtend<
      typeof SharedWorkspacePublicDocLinks.Encoded
    >();
    expectTypeOf<typeof SharedDocSharedCard.Encoded>().toExtend<DocSharedCard>();
    expectTypeOf<DocSharedCard>().toExtend<typeof SharedDocSharedCard.Encoded>();
    // The share picker reads only part of each person.
    expectTypeOf<typeof SharedSlackPeoplePage.Encoded>().toExtend<SlackPeoplePage>();
  });

  it("accepts what the shared Schemas accept, as they encode it", () => {
    const cases: ReadonlyArray<
      readonly [Schema.Decoder<unknown>, unknown, (body: unknown) => unknown]
    > = [
      [SharedDoc, doc, readDoc],
      [SharedDoc, sharedDoc, readDoc],
      [SharedDocDetails, details, readDocDetails],
      [
        SharedDocDetails,
        { ...details, ownerImage: null, publicLink: null, entries: [] },
        readDocDetails,
      ],
      [SharedDocFolder, folder, readDocFolder],
      // With the order and a Space's folder, which an older server leaves out.
      [SharedDoc, { ...doc, position: "a0", spaceFolderId: null }, readDoc],
      [SharedDoc, { ...sharedDoc, position: null, spaceFolderId: folderId }, readDoc],
      [SharedDocDetails, { ...details, position: null, spaceFolderId: null }, readDocDetails],
      [SharedDocFolder, { ...folder, position: "a1" }, readDocFolder],
      [SharedDocFolder, { ...folder, position: null }, readDocFolder],
      [SharedDocList, { _tag: "DocList", docs: [doc, sharedDoc], folders: [folder] }, readDocList],
      [SharedDocList, { _tag: "DocList", docs: [], folders: [] }, readDocList],
      [
        SharedDocLiveChecked,
        { _tag: "DocLiveChecked", role: "view", formatVersion: 2 },
        readDocLiveChecked,
      ],
      [SharedDocDeleted, { _tag: "DocDeleted", id: docId }, readDocDeleted],
      [
        SharedDocFolderDeleted,
        { _tag: "DocFolderDeleted", id: folderId, movedDocIds: [docId] },
        readDocFolderDeleted,
      ],
      [SharedDocCommentReply, reply, readDocCommentReply],
      [SharedDocComment, comment, readDocComment],
      [SharedDocComment, onImage, readDocComment],
      [SharedDocComment, resolved, readDocComment],
      [
        SharedDocCommentList,
        { _tag: "DocCommentList", comments: [comment, resolved] },
        readDocCommentList,
      ],
      [SharedDocVersionSummary, version, readDocVersionSummary],
      [SharedDocVersionList, { _tag: "DocVersionList", versions: [version] }, readDocVersionList],
      [SharedDocVersionDetail, versionDetail, readDocVersionDetail],
      [SharedWorkspacePublicDocLinks, publicLinks, readWorkspacePublicDocLinks],
      [
        SharedWorkspacePublicDocLinks,
        { _tag: "WorkspacePublicDocLinks", enabled: false, links: [] },
        readWorkspacePublicDocLinks,
      ],
    ];
    for (const [schema, sample, read] of cases) {
      expect({ sample, shared: sharedDecodes(schema, sample), app: read(sample) }).toEqual({
        sample,
        shared: true,
        app: sample,
      });
    }
    expect(sharedDecodes(SharedSlackPeoplePage, slackPeople)).toBe(true);
    expect(readSlackPeoplePage(slackPeople)?.people.map(({ name }) => name)).toEqual([
      "Lin",
      "Grace",
      "Globex Lin",
      "Deploy bot",
    ]);
  });

  it("reads a doc from a server that names its latest editor and channel members, ignoring both", () => {
    const editedBy = { userId: "bramUser02", name: "Bram" };
    const newerDoc = { ...doc, editedBy };
    const newerDetails = {
      ...details,
      editedBy: null,
      entries: details.entries.map((entry) =>
        entry.kind === "channel" ? { ...entry, memberIds: ["adaUser01", "bramUser02"] } : entry,
      ),
    };
    expect(sharedDecodes(SharedDoc, newerDoc)).toBe(true);
    expect(sharedDecodes(SharedDocDetails, newerDetails)).toBe(true);
    expect(readDoc(newerDoc)).toEqual(doc);
    expect(readDocDetails(newerDetails)).toEqual(details);
  });

  it("reads a comment from a server before block comments as one on text", () => {
    const { targetBlockId: _left, ...older } = comment;
    expect(readDocComment(older)?.targetBlockId).toBeNull();
    // A block id the doc could not have is refused, though the shared Schema keeps any text.
    expect(readDocComment({ ...comment, targetBlockId: "img 1<script>" })).toBeUndefined();
  });

  it("refuses what the shared Schemas refuse", () => {
    const cases: ReadonlyArray<
      readonly [Schema.Decoder<unknown>, unknown, (body: unknown) => unknown]
    > = [
      [SharedDoc, { ...doc, role: "owner" }, readDoc],
      [SharedDoc, { ...doc, formatVersion: 1.5 }, readDoc],
      [SharedDoc, { ...doc, createdAt: "yesterday" }, readDoc],
      [SharedDoc, { ...doc, folderId: 7 }, readDoc],
      [SharedDoc, { ...doc, hasPublicLink: undefined }, readDoc],
      [SharedDoc, { ...doc, sharedPeople: [{ userId: "bramUser02", name: "Bram" }] }, readDoc],
      [SharedDoc, { ...doc, sharedChannelIds: [7] }, readDoc],
      [SharedDoc, { ...doc, _tag: "DocDetails" }, readDoc],
      [
        SharedDocDetails,
        { ...details, entries: [{ kind: "team", name: "x", role: "view" }] },
        readDocDetails,
      ],
      [
        SharedDocDetails,
        { ...details, publicLink: { url: "https://work.zeke.so/p/abc" } },
        readDocDetails,
      ],
      [SharedDocDetails, { ...details, ownerImage: undefined }, readDocDetails],
      [SharedDocFolder, { ...folder, name: null }, readDocFolder],
      [SharedDocFolder, { ...folder, position: 3 }, readDocFolder],
      [SharedDoc, { ...doc, position: 3 }, readDoc],
      [SharedDoc, { ...doc, spaceFolderId: 3 }, readDoc],
      [SharedDocList, { _tag: "DocList", docs: [{ ...doc, title: 7 }], folders: [] }, readDocList],
      [
        SharedDocLiveChecked,
        { _tag: "DocLiveChecked", role: "admin", formatVersion: 1 },
        readDocLiveChecked,
      ],
      [
        SharedDocFolderDeleted,
        { _tag: "DocFolderDeleted", id: folderId, movedDocIds: [1] },
        readDocFolderDeleted,
      ],
      [SharedDocCommentReply, { ...reply, commentId: "not-a-uuid" }, readDocCommentReply],
      [SharedDocComment, { ...comment, id: "not-a-uuid" }, readDocComment],
      [SharedDocComment, { ...comment, targetBlockId: 7 }, readDocComment],
      [SharedDocComment, { ...comment, resolvedAt: "soon" }, readDocComment],
      [SharedDocComment, { ...comment, replies: [{ ...reply, body: null }] }, readDocComment],
      [SharedDocVersionSummary, { ...version, versionNumber: 0 }, readDocVersionSummary],
      [SharedDocVersionSummary, { ...version, formatVersion: 0 }, readDocVersionSummary],
      [SharedDocVersionSummary, { ...version, docId: "not-a-uuid" }, readDocVersionSummary],
      [SharedDocVersionDetail, { ...versionDetail, snapshot: 7 }, readDocVersionDetail],
      [
        SharedWorkspacePublicDocLinks,
        { ...publicLinks, enabled: "yes" },
        readWorkspacePublicDocLinks,
      ],
      [
        SharedSlackPeoplePage,
        { ...slackPeople, people: [{ ...slackPerson, kind: "bot" }] },
        readSlackPeoplePage,
      ],
      [SharedSlackPeoplePage, { ...slackPeople, nextCursor: 7 }, readSlackPeoplePage],
    ];
    for (const [schema, sample, read] of cases) {
      expect({ sample, shared: sharedDecodes(schema, sample), app: read(sample) }).toEqual({
        sample,
        shared: false,
        app: undefined,
      });
    }
  });

  it("reads a message's doc card, and a workspace's public link setting", () => {
    const card = { docId, title: "Board update", role: "comment" } as const;
    const message = messageBody(4, { docShared: card });
    expect(sharedDecodes(SharedMessage, message)).toBe(true);
    expect(readMessage(message)?.docShared).toEqual(card);
    const badCard = messageBody(4, { docShared: { ...card, role: "owner" } });
    expect(sharedDecodes(SharedMessage, badCard)).toBe(false);
    expect(readMessage(badCard)).toBeUndefined();

    const workspace = { ...acmeWorkspace, publicDocLinksEnabled: false };
    expect(sharedDecodes(SharedWorkspace, workspace)).toBe(true);
    expect(readWorkspace(workspace)).toEqual(workspace);
    expect(readWorkspace({ ...acmeWorkspace, publicDocLinksEnabled: "no" })).toBeUndefined();
  });

  it("calls the shared paths, every id in its own encoded segment", () => {
    for (const [workspace, oneDoc, other] of [
      [workspaceId, docId, folderId],
      ["w/1?x", "d#2 3", "f%4/5"],
    ] as const) {
      expect(apiPaths.docs(workspace)).toBe(workspaceDocsPath(workspace));
      expect(apiPaths.doc(workspace, oneDoc)).toBe(docPath(workspace, oneDoc));
      expect(apiPaths.docFolderPlace(workspace, oneDoc)).toBe(
        docFolderPlacePath(workspace, oneDoc),
      );
      expect(apiPaths.docShare(workspace, oneDoc)).toBe(docSharePath(workspace, oneDoc));
      expect(apiPaths.docUnshare(workspace, oneDoc)).toBe(docUnsharePath(workspace, oneDoc));
      expect(apiPaths.docMakePrivate(workspace, oneDoc)).toBe(
        docMakePrivatePath(workspace, oneDoc),
      );
      expect(apiPaths.docPublicLink(workspace, oneDoc)).toBe(docPublicLinkPath(workspace, oneDoc));
      expect(apiPaths.docFolders(workspace)).toBe(workspaceDocFoldersPath(workspace));
      expect(apiPaths.docFolder(workspace, other)).toBe(docFolderPath(workspace, other));
      expect(apiPaths.docLiveCheck(workspace, oneDoc)).toBe(docLiveCheckPath(workspace, oneDoc));
      expect(apiPaths.docComments(workspace, oneDoc)).toBe(docCommentsPath(workspace, oneDoc));
      expect(apiPaths.docCommentReplies(workspace, oneDoc, other)).toBe(
        docCommentRepliesPath(workspace, oneDoc, other),
      );
      expect(apiPaths.docCommentResolve(workspace, oneDoc, other)).toBe(
        docCommentResolvePath(workspace, oneDoc, other),
      );
      expect(apiPaths.docVersions(workspace, oneDoc)).toBe(docVersionsPath(workspace, oneDoc));
      expect(apiPaths.docVersion(workspace, oneDoc, other)).toBe(
        docVersionPath(workspace, oneDoc, other),
      );
      expect(apiPaths.docVersionCopy(workspace, oneDoc, other)).toBe(
        docVersionCopyPath(workspace, oneDoc, other),
      );
      expect(apiPaths.workspacePublicDocLinks(workspace)).toBe(
        workspacePublicDocLinksPath(workspace),
      );
      expect(apiPaths.workspacePublicDocLink(workspace, oneDoc)).toBe(
        workspacePublicDocLinkPath(workspace, oneDoc),
      );
    }
    const search = new URL(
      apiPaths.docShareSlackPeople(workspaceId, "Lin & co"),
      "https://work.zeke.so",
    );
    expect(search.pathname).toBe(workspaceSlackPeoplePath(workspaceId));
    expect(Object.fromEntries(search.searchParams)).toEqual({
      query: "Lin & co",
      tab: "members",
      filter: "all",
    });
  });

  it("sends bodies the shared request Schemas accept, with the bearer token", async () => {
    const sent: Array<{ method: string; path: string; body: unknown; auth: string | undefined }> =
      [];
    const { fetch } = fakeFetch((request) => {
      sent.push({
        method: request.method,
        path: request.url.slice("https://work.zeke.so".length),
        body: request.body === undefined ? undefined : JSON.parse(request.body),
        auth: request.headers["authorization"],
      });
      return json(500, {});
    });
    const api = createApiClient({
      serverOrigin: "https://work.zeke.so",
      scheme: "zeke-mobile",
      fetch,
      getRetries: 0,
    });
    const anchor = { start: "AQID", end: "BAUG" };
    await api.createDoc("t", workspaceId);
    await api.createDoc("t", workspaceId, { title: "Plans", folderId });
    await api.renameDoc("t", workspaceId, docId, "Plans 2");
    await api.moveDoc("t", workspaceId, docId, null);
    await api.shareDoc("t", workspaceId, docId, { kind: "channel", channelId }, "edit");
    await api.unshareDoc("t", workspaceId, docId, { kind: "user", userId: "bramUser02" });
    await api.setDocPublicLink("t", workspaceId, docId, true);
    await api.createDocFolder("t", workspaceId, "Work");
    await api.renameDocFolder("t", workspaceId, folderId, "Home");
    await api.createDocComment("t", workspaceId, docId, { body: "Hi", quote: "q", anchor });
    await api.createDocComment("t", workspaceId, docId, {
      body: "Whole doc",
      quote: "",
      mentionedUserIds: ["bramUser02"],
    });
    await api.replyToDocComment("t", workspaceId, docId, commentId, { body: "Yes" });
    await api.setDocCommentResolved("t", workspaceId, docId, commentId, true);
    await api.setWorkspacePublicDocLinks("t", workspaceId, false);
    const schemas = [
      CreateDocRequest,
      CreateDocRequest,
      RenameDocRequest,
      MoveDocRequest,
      ShareDocRequest,
      UnshareDocRequest,
      SetDocPublicLinkRequest,
      CreateDocFolderRequest,
      RenameDocFolderRequest,
      CreateDocCommentRequest,
      CreateDocCommentRequest,
      CreateDocCommentReplyRequest,
      ResolveDocCommentRequest,
      SetWorkspacePublicDocLinksRequest,
    ] as const;
    expect(sent).toHaveLength(schemas.length);
    for (const [index, schema] of schemas.entries()) {
      expect({ index, accepted: sharedDecodes(schema, sent[index]?.body) }).toEqual({
        index,
        accepted: true,
      });
    }

    await api.listDocs("t", workspaceId);
    await api.deleteDoc("t", workspaceId, docId);
    await api.makeDocPrivate("t", workspaceId, docId);
    await api.deleteDocFolder("t", workspaceId, folderId);
    await api.getDocDetails("t", workspaceId, docId);
    await api.checkDocLive("t", workspaceId, docId);
    await api.listDocComments("t", workspaceId, docId);
    await api.listDocVersions("t", workspaceId, docId);
    await api.getDocVersion("t", workspaceId, docId, versionId);
    await api.copyDocVersion("t", workspaceId, docId, versionId);
    await api.listWorkspacePublicDocLinks("t", workspaceId);
    await api.revokeWorkspacePublicDocLink("t", workspaceId, docId);
    expect(sent.map(({ method, path }) => `${method} ${path}`)).toEqual(
      [
        `POST ${workspaceDocsPath(workspaceId)}`,
        `POST ${workspaceDocsPath(workspaceId)}`,
        `PATCH ${docPath(workspaceId, docId)}`,
        `PUT ${docFolderPlacePath(workspaceId, docId)}`,
        `POST ${docSharePath(workspaceId, docId)}`,
        `POST ${docUnsharePath(workspaceId, docId)}`,
        `POST ${docPublicLinkPath(workspaceId, docId)}`,
        `POST ${workspaceDocFoldersPath(workspaceId)}`,
        `PATCH ${docFolderPath(workspaceId, folderId)}`,
        `POST ${docCommentsPath(workspaceId, docId)}`,
        `POST ${docCommentsPath(workspaceId, docId)}`,
        `POST ${docCommentRepliesPath(workspaceId, docId, commentId)}`,
        `POST ${docCommentResolvePath(workspaceId, docId, commentId)}`,
        `PATCH ${workspacePublicDocLinksPath(workspaceId)}`,
        `GET ${workspaceDocsPath(workspaceId)}`,
        `DELETE ${docPath(workspaceId, docId)}`,
        `POST ${docMakePrivatePath(workspaceId, docId)}`,
        `DELETE ${docFolderPath(workspaceId, folderId)}`,
        `GET ${docPath(workspaceId, docId)}`,
        `POST ${docLiveCheckPath(workspaceId, docId)}`,
        `GET ${docCommentsPath(workspaceId, docId)}`,
        `GET ${docVersionsPath(workspaceId, docId)}`,
        `GET ${docVersionPath(workspaceId, docId, versionId)}`,
        `POST ${docVersionCopyPath(workspaceId, docId, versionId)}`,
        `GET ${workspacePublicDocLinksPath(workspaceId)}`,
        `DELETE ${workspacePublicDocLinkPath(workspaceId, docId)}`,
      ].map((line) => {
        // Every doc route asks for the kinds the phone opens; folder and workspace routes do not.
        const [method, path] = line.split(" ");
        return `${method ?? ""} ${withDocKindsOnDocRoutes(path ?? "")}`;
      }),
    );
    expect(sent.every(({ auth }) => auth === "Bearer t")).toBe(true);
    expect(sent[0]?.body).toEqual({});
    expect(sent[3]?.body).toEqual({ folderId: null });
  });

  it("reads each route's own refusals, and nothing else", async () => {
    const refusal = (tag: keyof typeof refusalStatuses) =>
      answeringClient(refusalStatuses[tag], { _tag: tag, message: "No." });
    expect(await refusal("DocNotFound").getDocDetails("t", workspaceId, docId)).toEqual({
      ok: false,
      error: { kind: "refused", tag: "DocNotFound", status: 404 },
    });
    expect(await refusal("DocActionNotAllowed").renameDoc("t", workspaceId, docId, "x")).toEqual({
      ok: false,
      error: { kind: "refused", tag: "DocActionNotAllowed", status: 403 },
    });
    expect(await refusal("DocFolderNotFound").moveDoc("t", workspaceId, docId, folderId)).toEqual({
      ok: false,
      error: { kind: "refused", tag: "DocFolderNotFound", status: 404 },
    });
    expect(
      await refusal("PublicDocLinksDisabled").setDocPublicLink("t", workspaceId, docId, true),
    ).toEqual({
      ok: false,
      error: { kind: "refused", tag: "PublicDocLinksDisabled", status: 403 },
    });
    expect(
      await refusal("DocCommentNotFound").setDocCommentResolved(
        "t",
        workspaceId,
        docId,
        commentId,
        true,
      ),
    ).toEqual({ ok: false, error: { kind: "refused", tag: "DocCommentNotFound", status: 404 } });
    expect(
      await refusal("DocVersionNotFound").getDocVersion("t", workspaceId, docId, versionId),
    ).toEqual({ ok: false, error: { kind: "refused", tag: "DocVersionNotFound", status: 404 } });
    expect(
      await refusal("PublicDocLinkNotFound").revokeWorkspacePublicDocLink("t", workspaceId, docId),
    ).toEqual({ ok: false, error: { kind: "refused", tag: "PublicDocLinkNotFound", status: 404 } });
    // A comment refusal is not a doc rename's: a proxy's page, not ours.
    expect(await refusal("DocCommentNotFound").renameDoc("t", workspaceId, docId, "x")).toEqual({
      ok: false,
      error: { kind: "server", status: 404 },
    });
    expect(await answeringClient(401, {}).checkDocLive("t", workspaceId, docId)).toEqual({
      ok: false,
      error: { kind: "unauthorized" },
    });
    expect(
      await answeringClient(200, {
        _tag: "DocList",
        docs: [{ _tag: "Doc" }],
        folders: [],
      }).listDocs("t", workspaceId),
    ).toEqual({ ok: false, error: { kind: "invalid_response" } });
  });

  it("offers the share picker only Slack people who could never be picked", async () => {
    const answered = await answeringClient(200, slackPeople).searchDocShareSlackPeople(
      "t",
      workspaceId,
      "Lin",
    );
    expect(answered).toEqual([{ id: slackPerson.id, name: "Lin" }]);
    // A guest's refusal, a workspace with no Slack, or any failure shows no one.
    expect(
      await answeringClient(403, { _tag: "WorkspaceActionNotAllowed" }).searchDocShareSlackPeople(
        "t",
        workspaceId,
        "Lin",
      ),
    ).toEqual([]);
    expect(
      await answeringClient(500, {}).searchDocShareSlackPeople("t", workspaceId, "Lin"),
    ).toEqual([]);
  });
});
