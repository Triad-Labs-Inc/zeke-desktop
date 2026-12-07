import {
  AddChannelMemberRequest,
  AddConversationPeopleRequest,
  archiveActionOf,
  canAddPeopleToConversation,
  canAddToChannel,
  canBrowseChannels,
  canConverse,
  canCreateChannels,
  canEditChannelDescription,
  canHideConversation,
  canJoinChannel,
  canLeaveChannel,
  canRemoveFromChannel,
  canRenameChannel,
  canSeeChannel,
  type Channel,
  type ChannelKind,
  type ChannelsView,
  type ChannelVisibility,
  type ConversationHistory,
  type ConversationLastEntryPreview,
  CreateChannelRequest,
  isAlwaysInGeneral,
  normalizeChannelDescription,
  RenameChannelRequest,
  SetChannelArchivedRequest,
  SetChannelDescriptionRequest,
  StartConversationRequest,
} from "@zeke/shared";
import { Effect, Layer, Option, Schema } from "effect";
import { ChannelSelectionFile } from "../src/main/channels/ChannelSelectionFile.ts";
import { Channels, ChannelsListener } from "../src/main/channels/Channels.ts";
import { ServerApi } from "../src/main/ServerApi.ts";
import { SelectionFileFailed } from "../src/main/workspaces/SelectionFile.ts";
import {
  type FakeServer,
  type FakeWorkspace,
  isActiveMember,
  json,
  notFound,
  requestUrl,
  scheme,
  settle,
  type TestUser,
  type TestWorld,
} from "./accountsFakes.ts";
import { type MembersWorld, membersLayer } from "./membersFakes.ts";
import { type AccountsOptions, serverAddressOf, type WorkspacesWorld } from "./workspacesFakes.ts";

/**
 * The channel routes on the fake server (`accountsFakes.ts`), with the real
 * server's rules from `workspacePermissions.ts` checked in the real
 * server's order (`apps/server/src/channelRoutes.ts`, then the operations
 * in `packages/db/src/channels.ts`): sign-in, membership, the channel
 * check, the body, then the role. Also stand-ins for the channels' window
 * and selection file.
 *
 * Conversations too (`apps/server/src/conversationRoutes.ts`): a
 * conversation is a channel of the kind `conversation` with a fixed set of
 * `people`, listed for a person by the server's rule (`isListedFor`): their
 * notes, or a latest sequence above where they hid it. Each member gets
 * their notes the first time their list is asked for. The rules refuse
 * with the server's own sentences.
 */

/** A channel on the fake server, with the ids of the people in it. */
export interface FakeChannel {
  readonly id: string;
  readonly workspaceId: string;
  readonly kind: ChannelKind;
  name: string;
  readonly visibility: ChannelVisibility;
  readonly isGeneral: boolean;
  readonly createdBy: string | null;
  readonly members: Set<string>;
  /** A conversation's fixed set of people, in the server's order; empty for a channel. */
  readonly people: ReadonlyArray<TestUser>;
  /**
   * A conversation's entry for each person: -1 once they opened it, the
   * latest sequence when they hid it, 0 (absent) otherwise.
   */
  readonly hiddenAfter: Map<string, number>;
  /** When it was made, on the fake server's clock of writes (`ChannelMessageHooks.tick`). */
  readonly createdAt: number;
  /** Its own "Keep messages", answered only once set; `null` follows the workspace. */
  messageRetention?: string | null;
  /** Linked Slack metadata (including `sharedInvite`), answered only once set. */
  slack?: Channel["slack"];
  /** What it is for, answered only once set. */
  description?: string | null;
  /** When it was archived (ISO 8601), answered only once set; `null` while active. */
  archivedAt?: string | null;
}

/** Whether a fake channel is archived now: read-only, as on the real server. */
export const isArchivedFake = (channel: Pick<FakeChannel, "archivedAt">) =>
  channel.archivedAt !== undefined && channel.archivedAt !== null;

/**
 * What the message routes (`messagesFakes.ts`) tell the channel routes,
 * which come first: a channel's latest sequence and newest entry, and
 * what adding people to a conversation writes (the history lines, and the
 * copied history). Until they are installed, nothing has messages.
 */
export interface ChannelMessageHooks {
  latestOf(channelId: string): number;
  lastEntryAtOf(channelId: string): string | null;
  /** The conversation's `lastEntryPreview` for `viewerId`; `undefined` leaves it out. */
  lastEntryPreviewOf(
    channelId: string,
    viewerId: string,
  ): ConversationLastEntryPreview | null | undefined;
  /** When the channel's newest message was saved, on the clock of `tick`, or -1 for none. */
  newestPostOf(channelId: string): number;
  /** The fake server's clock of writes: one more for every channel or message made. */
  tick(): number;
  peopleAdded(input: {
    readonly from: FakeChannel;
    readonly to: FakeChannel;
    readonly actor: TestUser;
    readonly added: ReadonlyArray<TestUser>;
    readonly history: ConversationHistory;
  }): void;
}

/** The sentences of the server's conversation rules (`apps/server/src/Conversations.ts`). */
export const conversationSentences = {
  notAllowed: "You can't start a conversation with these people.",
  notesAreYours: "Your notes are only for you. Start a new message to include other people.",
  notesStayListed: "Your notes can't be hidden.",
  personLeft: "This person is no longer in the workspace.",
} as const;

const refusedWith = (message: string) => json(403, { _tag: "WorkspaceActionNotAllowed", message });

/** The refusal of a conversation's set of people (see `setOf` below). */
const refusalOf = (refused: "member-not-found" | "not-allowed") =>
  refused === "member-not-found"
    ? notFound("MemberNotFound")
    : refusedWith(conversationSentences.notAllowed);

const notAllowed = () => json(403, { _tag: "WorkspaceActionNotAllowed", message: "No." });
const badRequest = () => json(400, { _tag: "InvalidWorkspaceRequest", message: "Bad." });
const nameTaken = () => json(409, { _tag: "ChannelNameTaken", message: "Taken." });

const joinedAt = "2026-11-27T12:00:00.000Z";

const decodeBody = <A>(schema: Schema.Decoder<A>, body: string | undefined) =>
  Schema.decodeUnknownOption(Schema.fromJsonString(schema))(body ?? "");

/**
 * Adds the channel routes to `server`, in front of whatever answers now.
 * Every workspace gets its "general" the first time it is asked about,
 * with every owner, admin and member in it, as the server does when a
 * workspace is created or someone joins it.
 */
export const installChannelRoutes = (server: FakeServer) => {
  const channels: Array<FakeChannel> = [];
  // Each person's stars, as `${channelId} ${userId}`.
  const favorites = new Set<string>();
  const isFavoriteOf = (channelId: string, userId: string) =>
    favorites.has(`${channelId} ${userId}`);
  let clock = 0;
  /** How the fake answers: `omitHiddenConversations` answers as a server before the DMs list. */
  const settings = { omitHiddenConversations: false };
  const hooks: ChannelMessageHooks = {
    latestOf: () => 0,
    lastEntryAtOf: () => null,
    lastEntryPreviewOf: () => undefined,
    newestPostOf: () => -1,
    tick: () => {
      clock += 1;
      return clock;
    },
    peopleAdded: () => {},
  };

  const nextId = () => `20000000-0000-4000-8000-${String(channels.length + 1).padStart(12, "0")}`;

  const addChannel = (
    workspaceId: string,
    name: string,
    visibility: ChannelVisibility,
    members: ReadonlyArray<TestUser>,
    createdBy: TestUser | null = members[0] ?? null,
  ) => {
    const channel: FakeChannel = {
      id: nextId(),
      workspaceId,
      kind: "channel",
      name,
      visibility,
      isGeneral: name === "general",
      createdBy: createdBy?.id ?? null,
      members: new Set(members.map((member) => member.id)),
      people: [],
      hiddenAfter: new Map(),
      createdAt: hooks.tick(),
    };
    channels.push(channel);
    return channel;
  };

  /** The conversation of exactly `people` in the workspace, if there is one. */
  const conversationWith = (workspaceId: string, people: ReadonlyArray<string>) => {
    const wanted = new Set(people);
    return channels.find(
      (channel) =>
        channel.workspaceId === workspaceId &&
        channel.kind === "conversation" &&
        channel.people.length === wanted.size &&
        channel.people.every((person) => wanted.has(person.id)),
    );
  };

  /**
   * The conversation of `people` (the person who starts it first), made
   * now unless it exists. `openedBy` sees it in their list at once.
   */
  const addConversation = (
    workspaceId: string,
    people: ReadonlyArray<TestUser>,
    openedBy: TestUser | null = people[0] ?? null,
  ) => {
    const existing = conversationWith(
      workspaceId,
      people.map((person) => person.id),
    );
    const conversation: FakeChannel = existing ?? {
      id: nextId(),
      workspaceId,
      kind: "conversation",
      name: "",
      visibility: "private",
      isGeneral: false,
      createdBy: people[0]?.id ?? null,
      members: new Set(people.map((person) => person.id)),
      people,
      hiddenAfter: new Map(),
      createdAt: hooks.tick(),
    };
    if (existing === undefined) {
      channels.push(conversation);
    }
    if (openedBy !== null) {
      conversation.hiddenAfter.set(openedBy.id, -1);
    }
    return { conversation, created: existing === undefined };
  };

  /** The person's notes in the workspace, made on first use, as the server's backfill does. */
  const notesOf = (workspace: FakeWorkspace, userId: string) => {
    const person = workspace.people.get(userId);
    return person === undefined
      ? undefined
      : addConversation(workspace.id, [person], null).conversation;
  };

  /** Whether the server lists `conversation` for `userId` (`conversationLists.ts`). */
  const isListedFor = (conversation: FakeChannel, userId: string) =>
    conversation.members.has(userId) &&
    (conversation.people.length === 1 ||
      hooks.latestOf(conversation.id) > (conversation.hiddenAfter.get(userId) ?? 0));

  /** When a conversation's newest entry was saved, or when it was made while it has none. */
  const activityOf = (conversation: FakeChannel) => {
    const newest = hooks.newestPostOf(conversation.id);
    return newest === -1 ? conversation.createdAt : newest;
  };

  /** The person's conversations in the server's list order: notes first, then newest entry first. */
  const conversationsFor = (workspace: FakeWorkspace, userId: string) => {
    notesOf(workspace, userId);
    return channels
      .filter(
        (channel) =>
          channel.workspaceId === workspace.id &&
          channel.kind === "conversation" &&
          isListedFor(channel, userId),
      )
      .toSorted(
        (left, right) =>
          Number(right.people.length === 1) - Number(left.people.length === 1) ||
          activityOf(right) - activityOf(left),
      );
  };

  /** Whether `conversation` is `userId`'s notes: its set of people is only them. */
  const isNotesOf = (conversation: FakeChannel, userId: string) =>
    conversation.people.length === 1 && conversation.people[0]?.id === userId;

  const conversationView = (
    workspace: FakeWorkspace,
    conversation: FakeChannel,
    viewerId: string,
  ) => ({
    _tag: "Conversation",
    id: conversation.id,
    people: conversation.people.map((person) => ({
      userId: person.id,
      name: person.name,
      image: null,
      isInWorkspace: isActiveMember(workspace, person.id),
    })),
    lastEntryAt: hooks.lastEntryAtOf(conversation.id),
    isNotes: isNotesOf(conversation, viewerId),
    isFavorite: isFavoriteOf(conversation.id, viewerId),
    ...previewOf(conversation.id, viewerId),
  });

  const previewOf = (conversationId: string, viewerId: string) => {
    const preview = hooks.lastEntryPreviewOf(conversationId, viewerId);
    return preview === undefined ? {} : { lastEntryPreview: preview };
  };

  /**
   * The conversations with an entry that `userId` can reach and their list
   * leaves out (`listUnlistedConversationIds`).
   */
  const unlistedFor = (workspace: FakeWorkspace, userId: string) =>
    channels
      .filter(
        (channel) =>
          channel.workspaceId === workspace.id &&
          channel.kind === "conversation" &&
          channel.members.has(userId) &&
          hooks.latestOf(channel.id) > 0 &&
          !isListedFor(channel, userId),
      )
      .map((channel) => channel.id)
      .toSorted();

  /** The workspace's "general", made on first use, with everyone who is always in it. */
  const generalOf = (workspace: FakeWorkspace) => {
    const general =
      channels.find((channel) => channel.workspaceId === workspace.id && channel.isGeneral) ??
      addChannel(workspace.id, "general", "public", [], null);
    for (const [userId, role] of workspace.roles) {
      if (isAlwaysInGeneral(role)) general.members.add(userId);
    }
    return general;
  };

  /** The workspace's channels of the kind `channel`. */
  const channelsOf = (workspace: FakeWorkspace) => {
    generalOf(workspace);
    return channels.filter(
      (channel) => channel.workspaceId === workspace.id && channel.kind === "channel",
    );
  };

  const channelView = (workspace: FakeWorkspace, channel: FakeChannel, userId: string) => ({
    _tag: "Channel",
    id: channel.id,
    name: channel.name,
    visibility: channel.visibility,
    isGeneral: channel.isGeneral,
    isInChannel: channel.members.has(userId),
    isCreator: channel.createdBy === userId,
    memberCount: [...channel.members].filter((member) => isActiveMember(workspace, member)).length,
    isFavorite: isFavoriteOf(channel.id, userId),
    ...(channel.slack === undefined ? {} : { slack: channel.slack }),
    ...(channel.description === undefined ? {} : { description: channel.description }),
    ...(channel.archivedAt === undefined ? {} : { archivedAt: channel.archivedAt }),
    ...(channel.messageRetention === undefined
      ? {}
      : {
          messageRetention: {
            own: channel.messageRetention,
            keep: channel.messageRetention ?? workspace.messageRetention ?? "forever",
          },
        }),
  });

  /** "general" first, then by name, as `inListOrder` in `channelLists.ts` orders them. */
  const inOrder = (left: FakeChannel, right: FakeChannel) =>
    Number(right.isGeneral) - Number(left.isGeneral) || left.name.localeCompare(right.name);

  const channelList = (workspace: FakeWorkspace, userId: string) => ({
    _tag: "ChannelList",
    channels: channelsOf(workspace)
      .filter((channel) => channel.members.has(userId))
      .toSorted(inOrder)
      .map((channel) => channelView(workspace, channel, userId)),
    conversations: conversationsFor(workspace, userId).map((conversation) =>
      conversationView(workspace, conversation, userId),
    ),
    unlistedConversationIds: unlistedFor(workspace, userId),
    // A server from before the DMs list names the hidden ones only by id.
    ...(settings.omitHiddenConversations
      ? {}
      : {
          hiddenConversations: unlistedFor(workspace, userId)
            .map((id) => channels.find((channel) => channel.id === id))
            .filter((channel) => channel !== undefined)
            .toSorted((left, right) => activityOf(right) - activityOf(left))
            .map((conversation) => conversationView(workspace, conversation, userId)),
        }),
  });

  /** The channels and conversations `GET channel-sequences` lists for `userId`. */
  const listedFor = (workspace: FakeWorkspace, userId: string) => [
    ...channelsOf(workspace).filter((channel) => channel.members.has(userId)),
    ...conversationsFor(workspace, userId),
  ];

  /**
   * The set of a request, with the actor first, as the server decides it
   * (`conversations.ts`): a conversation of the set that the actor can
   * reach opens whatever the rules say now; otherwise someone named who is
   * not an active member is `member-not-found`, and a set the rule refuses
   * `not-allowed`.
   */
  const setOf = (
    workspace: FakeWorkspace,
    actor: TestUser,
    userIds: ReadonlyArray<string>,
  ): ReadonlyArray<TestUser> | "member-not-found" | "not-allowed" => {
    const existing = conversationWith(workspace.id, [
      actor.id,
      ...userIds.filter((userId) => userId !== actor.id),
    ]);
    if (existing?.members.has(actor.id) === true) {
      return [actor, ...existing.people.filter((person) => person.id !== actor.id)];
    }
    const people = [actor];
    for (const userId of userIds) {
      const person = workspace.people.get(userId);
      if (userId === actor.id || person === undefined || !isActiveMember(workspace, userId)) {
        return "member-not-found";
      }
      people.push(person);
    }
    const allowed = canConverse(
      people.map((person) => ({
        userId: person.id,
        role: workspace.roles.get(person.id) ?? "guest",
        channelIds: channelsOf(workspace)
          .filter((channel) => channel.members.has(person.id))
          .map((channel) => channel.id),
      })),
    );
    return allowed ? people : "not-allowed";
  };

  const conversationRoute = (
    method: string,
    workspace: FakeWorkspace,
    actor: TestUser,
    segments: ReadonlyArray<string>,
    body: string | undefined,
    saysJson: boolean,
  ): Response => {
    const [collection, item, action] = segments;
    if (collection === "conversation-candidates" && item === undefined && method === "GET") {
      // Whoever the person may start a one-to-one with, by the same rule.
      return json(200, {
        _tag: "ConversationCandidateList",
        people: [...workspace.people.values()]
          .filter(
            (person) =>
              person.id !== actor.id &&
              isActiveMember(workspace, person.id) &&
              typeof setOf(workspace, actor, [person.id]) !== "string",
          )
          .toSorted((left, right) => left.name.localeCompare(right.name))
          .map((person) => ({
            _tag: "ConversationCandidate",
            userId: person.id,
            name: person.name,
            email: person.email,
            image: null,
            role: workspace.roles.get(person.id),
          })),
      });
    }
    if (collection !== "conversations" || method !== "POST") {
      return new Response("Not found", { status: 404 });
    }
    if (item === undefined || (item === "find" && action === undefined)) {
      const request = saysJson ? decodeBody(StartConversationRequest, body) : Option.none();
      if (Option.isNone(request)) return badRequest();
      const people = setOf(workspace, actor, request.value.userIds);
      if (typeof people === "string") return refusalOf(people);
      if (item === "find") {
        const found = conversationWith(
          workspace.id,
          people.map((person) => person.id),
        );
        return json(200, {
          _tag: "FoundConversation",
          conversation: found === undefined ? null : conversationView(workspace, found, actor.id),
        });
      }
      const opened = addConversation(workspace.id, people, actor);
      return json(200, {
        _tag: "OpenedConversation",
        conversation: conversationView(workspace, opened.conversation, actor.id),
        created: opened.created,
      });
    }
    const conversation = channels.find(
      (candidate) =>
        candidate.id === decodeURIComponent(item) &&
        candidate.workspaceId === workspace.id &&
        candidate.kind === "conversation" &&
        candidate.members.has(actor.id),
    );
    if (conversation === undefined) return notFound("ChannelNotFound");
    if (action === "hide") {
      if (!saysJson) return badRequest();
      if (!canHideConversation({ isNotes: isNotesOf(conversation, actor.id) })) {
        return refusedWith(conversationSentences.notesStayListed);
      }
      conversation.hiddenAfter.set(actor.id, hooks.latestOf(conversation.id));
      return json(200, { _tag: "ConversationHidden" });
    }
    if (action === "people") {
      const request = saysJson ? decodeBody(AddConversationPeopleRequest, body) : Option.none();
      if (Option.isNone(request)) return badRequest();
      if (!canAddPeopleToConversation({ isNotes: isNotesOf(conversation, actor.id) })) {
        return refusedWith(conversationSentences.notesAreYours);
      }
      const others = conversation.people
        .filter((person) => person.id !== actor.id)
        .map((person) => person.id);
      const people = setOf(workspace, actor, [...new Set([...others, ...request.value.userIds])]);
      if (typeof people === "string") return refusalOf(people);
      const opened = addConversation(workspace.id, people, actor);
      if (opened.created) {
        hooks.peopleAdded({
          from: conversation,
          to: opened.conversation,
          actor,
          added: people.filter(
            (person) => !conversation.people.some((existing) => existing.id === person.id),
          ),
          history: request.value.history,
        });
      }
      return json(200, {
        _tag: "OpenedConversation",
        conversation: conversationView(workspace, opened.conversation, actor.id),
        created: opened.created,
      });
    }
    return new Response("Not found", { status: 404 });
  };

  const memberList = (workspace: FakeWorkspace, channel: FakeChannel) => ({
    _tag: "ChannelMemberList",
    members: [...channel.members]
      .filter((userId) => isActiveMember(workspace, userId))
      .map((userId) => {
        const person = workspace.people.get(userId);
        return {
          _tag: "ChannelMember",
          userId,
          name: person?.name ?? "",
          email: person?.email ?? "",
          image: null,
          role: workspace.roles.get(userId),
          joinedAt,
        };
      }),
  });

  const isNameTaken = (workspace: FakeWorkspace, name: string, except?: FakeChannel) =>
    channelsOf(workspace).some((channel) => channel.name === name && channel !== except);

  const channelRoute = (
    method: string,
    workspace: FakeWorkspace,
    actor: TestUser,
    segments: ReadonlyArray<string>,
    body: string | undefined,
    saysJson: boolean,
  ): Response => {
    const role = workspace.roles.get(actor.id) ?? "guest";
    const [collection, rawChannelId, item, rawUserId] = segments;
    if (collection === "public-channels" && rawChannelId === undefined && method === "GET") {
      if (!canBrowseChannels(role)) return notAllowed();
      return json(200, {
        _tag: "PublicChannelList",
        channels: channelsOf(workspace)
          .filter((channel) => channel.visibility === "public")
          .toSorted((left, right) => left.name.localeCompare(right.name))
          .map((channel) => channelView(workspace, channel, actor.id)),
      });
    }
    if (collection === "conversations" || collection === "conversation-candidates") {
      return conversationRoute(method, workspace, actor, segments, body, saysJson);
    }
    if (collection !== "channels") return new Response("Not found", { status: 404 });
    if (rawChannelId === undefined) {
      if (method === "GET") return json(200, channelList(workspace, actor.id));
      if (method !== "POST") return new Response("Not found", { status: 404 });
      const request = saysJson ? decodeBody(CreateChannelRequest, body) : Option.none();
      if (Option.isNone(request)) return badRequest();
      if (!canCreateChannels(role)) return notAllowed();
      if (isNameTaken(workspace, request.value.name)) return nameTaken();
      const created = addChannel(workspace.id, request.value.name, request.value.visibility, [
        actor,
      ]);
      return json(200, channelView(workspace, created, actor.id));
    }

    // The channel check: one answer for every channel the person may not see.
    const channel = channels.find(
      (candidate) =>
        candidate.workspaceId === workspace.id && candidate.id === decodeURIComponent(rawChannelId),
    );
    const isInChannel = channel?.members.has(actor.id) ?? false;
    if (
      channel === undefined ||
      !canSeeChannel({ role, visibility: channel.visibility, isInChannel })
    ) {
      return notFound("ChannelNotFound");
    }
    const person = { role, isInChannel, isCreator: channel.createdBy === actor.id };
    const isArchived = isArchivedFake(channel);
    if (item === "favorite" && rawUserId === undefined && method === "PUT") {
      const parsed: unknown = saysJson ? JSON.parse(body ?? "{}") : undefined;
      const favorite =
        typeof parsed === "object" && parsed !== null && "favorite" in parsed
          ? parsed.favorite
          : undefined;
      if (typeof favorite !== "boolean") return badRequest();
      if (!isInChannel) return notAllowed();
      if (favorite) favorites.add(`${channel.id} ${actor.id}`);
      else favorites.delete(`${channel.id} ${actor.id}`);
      return json(200, { _tag: "ChannelFavoriteSaved", channelId: channel.id, favorite });
    }
    // The channel actions answer 403 to someone in a conversation.
    if (channel.kind === "conversation" && !(item === "members" && method === "GET")) {
      return notAllowed();
    }

    if (item === undefined && method === "PATCH") {
      const request = saysJson ? decodeBody(RenameChannelRequest, body) : Option.none();
      if (Option.isNone(request)) return badRequest();
      if (
        !canRenameChannel({
          kind: "channel",
          actor: person,
          isGeneral: channel.isGeneral,
          isArchived,
        })
      )
        return notAllowed();
      if (isNameTaken(workspace, request.value.name, channel)) return nameTaken();
      channel.name = request.value.name;
      return json(200, channelView(workspace, channel, actor.id));
    }
    if (item === "description" && rawUserId === undefined && method === "PUT") {
      const request = saysJson ? decodeBody(SetChannelDescriptionRequest, body) : Option.none();
      if (Option.isNone(request)) return badRequest();
      if (!canEditChannelDescription({ kind: "channel", actor: person, isArchived }))
        return notAllowed();
      channel.description = normalizeChannelDescription(request.value.description);
      return json(200, channelView(workspace, channel, actor.id));
    }
    if (item === "archive" && rawUserId === undefined && method === "PUT") {
      const request = saysJson ? decodeBody(SetChannelArchivedRequest, body) : Option.none();
      if (Option.isNone(request)) return badRequest();
      const rule = {
        kind: "channel" as const,
        actor: person,
        visibility: channel.visibility,
        isGeneral: channel.isGeneral,
        isArchived,
        isSyncedWithSlack: channel.slack !== undefined && channel.slack !== null,
      };
      if (archiveActionOf(rule) === null) return notAllowed();
      if (request.value.archived !== isArchived) {
        channel.archivedAt = request.value.archived ? new Date().toISOString() : null;
      }
      return json(200, channelView(workspace, channel, actor.id));
    }
    if (item === "message-retention" && method === "PUT") {
      const parsed: unknown = saysJson ? JSON.parse(body ?? "{}") : undefined;
      const keep =
        typeof parsed === "object" && parsed !== null && "keep" in parsed ? parsed.keep : undefined;
      if (keep !== null && typeof keep !== "string") return badRequest();
      if (role !== "owner" && role !== "admin") return notAllowed();
      channel.messageRetention = keep;
      return json(200, channelView(workspace, channel, actor.id));
    }
    if ((item === "join" || item === "leave") && method === "POST") {
      if (!saysJson) return badRequest();
      if (item === "join") {
        if (
          !isInChannel &&
          !canJoinChannel({
            kind: "channel",
            role,
            visibility: channel.visibility,
            isArchived,
          })
        ) {
          return notAllowed();
        }
        channel.members.add(actor.id);
      } else {
        if (!canLeaveChannel({ kind: "channel", isGeneral: channel.isGeneral }))
          return notAllowed();
        channel.members.delete(actor.id);
      }
      return json(200, channelList(workspace, actor.id));
    }
    if (item === "members" && rawUserId === undefined) {
      if (method === "GET") return json(200, memberList(workspace, channel));
      if (method === "POST") {
        const request = saysJson ? decodeBody(AddChannelMemberRequest, body) : Option.none();
        if (Option.isNone(request)) return badRequest();
        const targetId = request.value.userId;
        const targetRole = workspace.roles.get(targetId);
        if (targetRole === undefined || !isActiveMember(workspace, targetId)) {
          return notFound("MemberNotFound");
        }
        if (!canAddToChannel({ kind: "channel", actor: person, targetRole, isArchived }))
          return notAllowed();
        channel.members.add(targetId);
        return json(200, memberList(workspace, channel));
      }
    }
    if (item === "members" && rawUserId !== undefined && method === "DELETE") {
      if (!saysJson) return badRequest();
      const targetId = decodeURIComponent(rawUserId);
      const targetRole = workspace.roles.get(targetId);
      if (targetRole === undefined || !channel.members.has(targetId)) {
        return notFound("MemberNotFound");
      }
      if (
        !canRemoveFromChannel({
          kind: "channel",
          actor: { ...person, userId: actor.id },
          target: { userId: targetId, role: targetRole },
          isGeneral: channel.isGeneral,
        })
      ) {
        return notAllowed();
      }
      channel.members.delete(targetId);
      return json(200, memberList(workspace, channel));
    }
    return new Response("Not found", { status: 404 });
  };

  const answering = server.answer;
  server.answer = async (input, init) => {
    const url = requestUrl(input);
    const match =
      /^\/api\/workspaces\/([^/]+)\/((?:public-channels|channels|conversations|conversation-candidates)(?:\/.*)?)$/.exec(
        url.pathname,
      );
    if (match === null) {
      return answering(input, init);
    }
    const method = init?.method ?? "GET";
    const headers = Object.fromEntries(new Headers(init?.headers).entries());
    const body = typeof init?.body === "string" ? init.body : undefined;
    server.requests.push({ method, path: url.pathname, headers, body });
    if (server.mode === "down") {
      throw new TypeError("fetch failed");
    }
    if (server.mode === "unavailable") {
      return json(503, { _tag: "WorkspacesUnavailable", message: "Not now." });
    }
    const bearer = headers["authorization"]?.replace(/^Bearer /, "");
    const user = bearer === undefined ? undefined : server.sessions.get(bearer);
    if (user === undefined) return json(401, { _tag: "NotSignedIn", message: "Sign in." });
    const workspace = server.workspaces.find(
      (candidate) => candidate.id === match[1] && isActiveMember(candidate, user.id),
    );
    if (workspace === undefined) return notFound("WorkspaceNotFound");
    return channelRoute(
      method,
      workspace,
      user,
      (match[2] ?? "").split("/"),
      body,
      headers["content-type"] === "application/json",
    );
  };

  return {
    channels,
    addChannel,
    addConversation,
    generalOf,
    notesOf,
    isListedFor,
    listedFor,
    unlistedFor,
    hooks,
    settings,
  };
};

/** An in-memory channel selection file. */
export const makeChannelSelectionFile = (contents?: string) => {
  const file = { contents, failRead: false, failWrite: false, writes: 0 };
  const layer = Layer.succeed(
    ChannelSelectionFile,
    ChannelSelectionFile.of({
      read: Effect.suspend(() =>
        file.failRead
          ? Effect.fail(new SelectionFileFailed({ operation: "read" }))
          : Effect.succeed(file.contents),
      ),
      write: (text) =>
        Effect.suspend(() => {
          if (file.failWrite) {
            return Effect.fail(new SelectionFileFailed({ operation: "write" }));
          }
          file.contents = text;
          file.writes += 1;
          return Effect.void;
        }),
    }),
  );
  return Object.assign(file, { layer });
};

/** Collects every channels view the window would have been sent. */
export const makeChannelsListener = () => {
  const views: Array<ChannelsView> = [];
  const layer = Layer.succeed(
    ChannelsListener,
    ChannelsListener.of({ changed: (view) => Effect.sync(() => views.push(view)) }),
  );
  return Object.assign(views, { layer });
};

export interface ChannelsWorld {
  readonly selection: ReturnType<typeof makeChannelSelectionFile>;
  readonly channelsViews: ReturnType<typeof makeChannelsListener>;
}

export const makeChannelsWorld = (
  options: { selection?: ReturnType<typeof makeChannelSelectionFile> } = {},
): ChannelsWorld => ({
  selection: options.selection ?? makeChannelSelectionFile(),
  channelsViews: makeChannelsListener(),
});

/**
 * `Channels` beside `Members`, on top of `Workspaces` and `Accounts`, as
 * the app builds them; every service is provided.
 */
export const channelsLayer = (
  world: TestWorld,
  workspacesWorld: WorkspacesWorld,
  membersWorld: MembersWorld,
  channelsWorld: ChannelsWorld,
  options: { accounts?: AccountsOptions } = {},
) => {
  const server = ServerApi.layer({
    serverAddress: serverAddressOf(options.accounts),
    scheme,
    fetch: world.server.fetch,
  });
  return Channels.layer.pipe(
    Layer.provide([server, channelsWorld.selection.layer, channelsWorld.channelsViews.layer]),
    Layer.provideMerge(membersLayer(world, workspacesWorld, membersWorld, options)),
  );
};

/** Waits until the channels view satisfies `done`, letting background work run. */
export const waitForChannels = (done: (view: ChannelsView) => boolean) =>
  Effect.gen(function* () {
    const channels = yield* Channels;
    for (let attempt = 0; attempt < 200; attempt += 1) {
      const view = yield* channels.view;
      if (done(view)) return view;
      yield* settle;
    }
    return yield* Effect.die(
      new Error(
        `The channels view never reached the expected state: ${JSON.stringify(yield* channels.view)}`,
      ),
    );
  });
