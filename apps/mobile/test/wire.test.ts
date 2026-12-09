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
} from "@zeke/shared";
import { Option, Schema } from "effect";
import { describe, expect, expectTypeOf, it } from "vitest";
import { apiPaths, liveSocketUrl } from "../src/lib/apiClient.ts";
import {
  liveCheckIntervalSeconds,
  liveCloseCodes,
  liveHeartbeatSeconds,
  type LiveNotice,
  livePing,
  livePong,
  liveTypingExpirySeconds,
  readLiveNotice,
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
} from "../src/lib/wire.ts";
import { workspaceNameProblem } from "../src/lib/workspaceName.ts";
import { acmeWorkspace } from "./fakes.ts";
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
      channels: [generalChannel],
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
