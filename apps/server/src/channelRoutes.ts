import type {
  ChannelMemberDetails,
  ChannelSlackPeoplePage,
  ChannelSlackPersonDetails,
} from "@zeke/db";
import {
  AddChannelMemberRequest,
  Channel,
  ChannelCompanies,
  ChannelFavoriteSaved,
  ChannelMemberList,
  ChannelSlackPeopleList,
  channelDescriptionMaxLength,
  channelNameMaxLength,
  CreateChannelRequest,
  InvalidWorkspaceRequest,
  PublicChannelList,
  RenameChannelRequest,
  SetChannelArchivedRequest,
  SetChannelDescriptionRequest,
  SetChannelFavoriteRequest,
  slackPeopleQueryMaxLength,
} from "@zeke/shared/Server";
import { companiesSharing } from "@zeke/shared/externalCompanies";
import { canSeeSlackPeople } from "@zeke/shared/workspacePermissions";
import { DateTime, Effect } from "effect";
import { captureMemberEvent } from "./analytics/Analytics.ts";
import * as HttpServerRequest from "effect/http/HttpServerRequest";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import { channelListResponse, toChannel } from "./channelLists.ts";
import { Channels } from "./Channels.ts";
import {
  answerFailures,
  decodeJsonBody,
  decodeSegment,
  privateResponse,
  requireJsonContentType,
} from "./jsonRoutes.ts";
import { routeChannelNotify } from "./channelNotifyRoutes.ts";
import { routeFiles } from "./fileRoutes.ts";
import { routeChannelRetention } from "./messageRetentionRoutes.ts";
import {
  routeChannelRead,
  routeChannelSequences,
  routeChannelUnread,
  routeMessages,
  routeSentMessage,
} from "./messageRoutes.ts";
import { signedInAccess, signedInMember, signedInMemberAndChannel } from "./signedInRequests.ts";
import { routeChannelPins, routeMessagePin } from "./pinRoutes.ts";
import { routeChannelDraft } from "./draftRoutes.ts";
import { routeMessageSave } from "./savedItemRoutes.ts";
import { routeChannelThreads } from "./threadRoutes.ts";
import { tellChannelRenamed, tellFavoriteChanged, tellNotesChanged } from "./tellRooms.ts";
import { tellChannelDocsChanged } from "./tellDocRooms.ts";

/**
 * The channel routes, under `/api/workspaces/<id>`; `workspaceRoutes.ts`
 * hands them every path that starts with `channels` or `public-channels`,
 * and {@link routeChannels} matches the rest.
 *
 * - `GET channels`: the channels the person is in, and the conversations in
 *   their list (`ChannelList`).
 * - `POST channels` with `{ "name": …, "visibility": "public" | "private" }`:
 *   answers the new `Channel`. Not for guests.
 * - `GET public-channels`: every public channel, to browse
 *   (`PublicChannelList`, which holds no conversation). Not for guests.
 * - `PATCH channels/<channelId>` with `{ "name": … }`: answers the renamed
 *   `Channel`.
 * - `PUT channels/<channelId>/description` with `{ "description": … }` and
 *   `PUT channels/<channelId>/archive` with `{ "archived": true | false }`:
 *   answer the changed `Channel`; its people reload their lists, as after
 *   a rename.
 * - `POST channels/<channelId>/join` and `POST channels/<channelId>/leave`:
 *   answer the person's `ChannelList` after the change.
 * - `GET channels/<channelId>/members`: the people in the channel.
 * - `GET channels/<channelId>/companies`: the other companies that share it
 *   through Slack, as far as Zeke knows (`ChannelCompanies`).
 * - `POST channels/<channelId>/members` with `{ "userId": … }` and
 *   `DELETE channels/<channelId>/members/<userId>`: answer the
 *   `ChannelMemberList` after the change.
 * - `GET` and `POST channels/<channelId>/messages`,
 *   `GET channels/<channelId>/messages/<messageId>/replies`,
 *   `POST channels/<channelId>/read` and `GET channel-sequences`: the
 *   message routes, in `messageRoutes.ts`.
 * - `PUT channels/<channelId>/threads/<messageId>/follow`: the thread
 *   routes, in `threadRoutes.ts`.
 * - `PUT channels/<channelId>/favorite` with `{ "favorite": true | false }`:
 *   stars or unstars the channel or conversation for the person, answered
 *   with `ChannelFavoriteSaved`. Someone only viewing a public channel gets
 *   403. Only the person's own apps hear that their list changed.
 * - `PUT channels/<channelId>/notification-setting`: the person's own
 *   notification setting for the channel, in `channelNotifyRoutes.ts`.
 * - `PUT channels/<channelId>/message-retention` and its
 *   `GET …/estimate?keep=`: the channel's own "Keep messages", in
 *   `messageRetentionRoutes.ts`.
 * - Everything under `channels/<channelId>/files`: uploading, reading and
 *   removing message files, in `fileRoutes.ts`.
 *
 * Every route that names a channel checks in this order: sign-in,
 * `Workspaces.memberOf`, `Channels.accessTo`, then the body (or the JSON
 * content type for a route without one), then the role inside the write. So
 * a person who may not see the channel gets the one `ChannelNotFound`
 * answer whatever their body holds. Join, leave and `DELETE` carry no body
 * but still need `content-type: application/json` (see `jsonRoutes.ts`).
 *
 * After every write, the workspace's room hears whose channels changed
 * (`tellRooms.ts`), so their apps reload them. When someone joins, leaves,
 * is added to or removed from a channel, everyone in it hears too, since
 * its people list changed.
 *
 * A conversation is a channel row, so `channels/<id>` reaches one too: its
 * people may list its members and read and send its messages here, and get
 * 403 for the channel actions (rename, join, leave, add, remove); everyone
 * else gets the one `ChannelNotFound`. Its own routes are in
 * `conversationRoutes.ts`.
 */

const encodeChannel = HttpServerResponse.schemaJson(Channel);
const encodePublicChannelList = HttpServerResponse.schemaJson(PublicChannelList);
const encodeChannelMemberList = HttpServerResponse.schemaJson(ChannelMemberList);
const encodeChannelCompanies = HttpServerResponse.schemaJson(ChannelCompanies);
const encodeChannelSlackPeopleList = HttpServerResponse.schemaJson(ChannelSlackPeopleList);
const encodeChannelFavoriteSaved = HttpServerResponse.schemaJson(ChannelFavoriteSaved);

const nameRule = `a name of 1 to ${channelNameMaxLength} lowercase letters, digits, - and _, starting with a letter or digit`;

const invalidCreateRequest = new InvalidWorkspaceRequest({
  message: `Send JSON like { "name": "…", "visibility": "public" | "private" } with ${nameRule}.`,
});

const invalidRenameRequest = new InvalidWorkspaceRequest({
  message: `Send JSON like { "name": "…" } with ${nameRule}.`,
});

const invalidDescriptionRequest = new InvalidWorkspaceRequest({
  message: `Send JSON like { "description": "…" } with at most ${channelDescriptionMaxLength} characters and no NUL character, or null for none.`,
});

const invalidArchiveRequest = new InvalidWorkspaceRequest({
  message: 'Send JSON like { "archived": true } or { "archived": false }.',
});

const invalidFavoriteRequest = new InvalidWorkspaceRequest({
  message: 'Send JSON like { "favorite": true } or { "favorite": false }.',
});

const invalidAddMemberRequest = new InvalidWorkspaceRequest({
  message: 'Send JSON like { "userId": "…" } with the id of a member of this workspace.',
});

const wireChannelSlackPeople = (people: ReadonlyArray<ChannelSlackPersonDetails>) =>
  people.map((person) => ({
    id: person.id,
    name: person.name,
    external: person.external,
    company: person.company,
    inChannel: person.inChannel,
    ...(person.hasPicture ? { hasPicture: true } : {}),
  }));

const channelMemberListResponse = (
  members: ReadonlyArray<ChannelMemberDetails>,
  slackPage?: ChannelSlackPeoplePage,
) =>
  encodeChannelMemberList(
    {
      _tag: "ChannelMemberList",
      members: members.map((member) => ({
        _tag: "ChannelMember",
        userId: member.userId,
        name: member.name,
        email: member.email,
        image: member.image,
        role: member.role,
        joinedAt: DateTime.fromDateUnsafe(member.joinedAt),
      })),
      ...(slackPage !== undefined && slackPage.people.length > 0
        ? { slackPeople: wireChannelSlackPeople(slackPage.people) }
        : {}),
      ...(slackPage?.hasMore === true ? { slackPeopleHasMore: true } : {}),
    },
    privateResponse,
  );

/** `GET /api/workspaces/<id>/channels`. */
const listChannels = (rawWorkspaceId: string) =>
  Effect.gen(function* () {
    const member = yield* signedInMember(rawWorkspaceId);
    return yield* channelListResponse(member);
  });

/** `POST /api/workspaces/<id>/channels`. */
const createChannel = (rawWorkspaceId: string) =>
  Effect.gen(function* () {
    const member = yield* signedInMember(rawWorkspaceId);
    const body = yield* decodeJsonBody(CreateChannelRequest, invalidCreateRequest);
    const channel = yield* (yield* Channels).create(member, body);
    yield* tellNotesChanged(member, [member.userId], { membersChanged: false });
    yield* captureMemberEvent(member, "channel_created", {
      visibility: body.visibility,
      has_description: body.description != null && body.description.trim() !== "",
    });
    return yield* encodeChannel(toChannel(channel), privateResponse);
  });

/** `GET /api/workspaces/<id>/public-channels`. */
const listPublicChannels = (rawWorkspaceId: string) =>
  Effect.gen(function* () {
    const member = yield* signedInMember(rawWorkspaceId);
    const channels = yield* (yield* Channels).listPublic(member);
    return yield* encodePublicChannelList(
      { _tag: "PublicChannelList", channels: channels.map(toChannel) },
      privateResponse,
    );
  });

/** `PATCH /api/workspaces/<id>/channels/<channelId>`. */
const renameChannel = (rawWorkspaceId: string, rawChannelId: string) =>
  Effect.gen(function* () {
    const access = yield* signedInAccess(rawWorkspaceId, rawChannelId);
    const body = yield* decodeJsonBody(RenameChannelRequest, invalidRenameRequest);
    const channel = yield* (yield* Channels).rename(access, body.name);
    yield* tellChannelRenamed(access);
    return yield* encodeChannel(toChannel(channel), privateResponse);
  });

/** `PUT /api/workspaces/<id>/channels/<channelId>/description`. */
const setChannelDescription = (rawWorkspaceId: string, rawChannelId: string) =>
  Effect.gen(function* () {
    const access = yield* signedInAccess(rawWorkspaceId, rawChannelId);
    const body = yield* decodeJsonBody(SetChannelDescriptionRequest, invalidDescriptionRequest);
    const set = yield* (yield* Channels).setDescription(access, body.description);
    if (set.changed) {
      yield* tellChannelRenamed(access);
    }
    return yield* encodeChannel(toChannel(set.channel), privateResponse);
  });

/** `PUT /api/workspaces/<id>/channels/<channelId>/archive`. */
const setChannelArchived = (rawWorkspaceId: string, rawChannelId: string) =>
  Effect.gen(function* () {
    const access = yield* signedInAccess(rawWorkspaceId, rawChannelId);
    const body = yield* decodeJsonBody(SetChannelArchivedRequest, invalidArchiveRequest);
    const set = yield* (yield* Channels).setArchived(access, body.archived);
    if (set.changed) {
      yield* tellChannelRenamed(access);
    }
    return yield* encodeChannel(toChannel(set.channel), privateResponse);
  });

/** `PUT /api/workspaces/<id>/channels/<channelId>/favorite`. */
const setChannelFavorite = (rawWorkspaceId: string, rawChannelId: string) =>
  Effect.gen(function* () {
    const access = yield* signedInAccess(rawWorkspaceId, rawChannelId);
    const body = yield* decodeJsonBody(SetChannelFavoriteRequest, invalidFavoriteRequest);
    const favorite = yield* (yield* Channels).setFavorite(access, body.favorite);
    yield* tellFavoriteChanged(access);
    return yield* encodeChannelFavoriteSaved(
      { _tag: "ChannelFavoriteSaved", channelId: access.channelId, favorite },
      privateResponse,
    );
  });

/** `POST /api/workspaces/<id>/channels/<channelId>/join` and `…/leave`. */
const joinOrLeaveChannel = (
  rawWorkspaceId: string,
  rawChannelId: string,
  action: "join" | "leave",
) =>
  Effect.gen(function* () {
    const { member, access } = yield* signedInMemberAndChannel(rawWorkspaceId, rawChannelId);
    const channels = yield* Channels;
    yield* requireJsonContentType;
    yield* action === "join" ? channels.join(access) : channels.leave(access);
    yield* tellNotesChanged(access, [access.userId], {
      membersChanged: false,
      inChannel: access,
    });
    if (action === "leave") {
      yield* tellChannelDocsChanged(access, access.userId);
    }
    return yield* channelListResponse(member);
  });

/** `GET /api/workspaces/<id>/channels/<channelId>/members`. */
const listChannelMembers = (rawWorkspaceId: string, rawChannelId: string) =>
  Effect.gen(function* () {
    const access = yield* signedInAccess(rawWorkspaceId, rawChannelId);
    const channels = yield* Channels;
    const [members, slackPage] = yield* Effect.all(
      [channels.listMembers(access), channels.listSlackPeople(access)],
      { concurrency: "unbounded" },
    );
    return yield* channelMemberListResponse(members, slackPage);
  });

/** `GET /api/workspaces/<id>/channels/<channelId>/slack-people?query=...`. */
const searchChannelSlackPeople = (rawWorkspaceId: string, rawChannelId: string) =>
  Effect.gen(function* () {
    const access = yield* signedInAccess(rawWorkspaceId, rawChannelId);
    const request = yield* HttpServerRequest.HttpServerRequest;
    const rawQuery = new URL(request.originalUrl).searchParams.get("query") ?? "";
    if (rawQuery.length > slackPeopleQueryMaxLength || rawQuery.includes("\u0000")) {
      return yield* new InvalidWorkspaceRequest({
        message: `Search with at most ${slackPeopleQueryMaxLength} characters and no NUL character.`,
      });
    }
    const query = rawQuery.trim();
    if (query === "") {
      return yield* encodeChannelSlackPeopleList(
        { _tag: "ChannelSlackPeopleList", slackPeople: [] },
        privateResponse,
      );
    }
    const channels = yield* Channels;
    const slackPage = yield* channels.listSlackPeople(access, { query });
    return yield* encodeChannelSlackPeopleList(
      {
        _tag: "ChannelSlackPeopleList",
        slackPeople: wireChannelSlackPeople(slackPage.people),
      },
      privateResponse,
    );
  });

/**
 * `GET /api/workspaces/<id>/channels/<channelId>/companies`. A guest, and someone
 * who only views the channel, hears of an invite, which their lists leave out, only as a company
 * without a name.
 */
const listChannelCompanies = (rawWorkspaceId: string, rawChannelId: string) =>
  Effect.gen(function* () {
    const access = yield* signedInAccess(rawWorkspaceId, rawChannelId);
    const known = yield* (yield* Channels).listCompanies(access);
    const seesInvites = access.isInChannel && canSeeSlackPeople(access.role);
    const sharing = companiesSharing(known.companies, seesInvites ? known.invites : []);
    return yield* encodeChannelCompanies(
      {
        _tag: "ChannelCompanies",
        companies: sharing.companies,
        hasUnnamed:
          known.hasUnnamed || sharing.hasUnnamed || (!seesInvites && known.invites.length > 0),
        sharedChangedAt:
          known.sharedChangedAt === null ? null : DateTime.fromDateUnsafe(known.sharedChangedAt),
      },
      privateResponse,
    );
  });

/** `POST /api/workspaces/<id>/channels/<channelId>/members`. */
const addChannelMember = (rawWorkspaceId: string, rawChannelId: string) =>
  Effect.gen(function* () {
    const access = yield* signedInAccess(rawWorkspaceId, rawChannelId);
    const body = yield* decodeJsonBody(AddChannelMemberRequest, invalidAddMemberRequest);
    const channels = yield* Channels;
    yield* channels.addMember(access, body.userId);
    yield* tellNotesChanged(access, [body.userId], {
      membersChanged: false,
      inChannel: access,
    });
    return yield* channelMemberListResponse(yield* channels.listMembers(access));
  });

/** `DELETE /api/workspaces/<id>/channels/<channelId>/members/<userId>`. */
const removeChannelMember = (rawWorkspaceId: string, rawChannelId: string, userId: string) =>
  Effect.gen(function* () {
    const access = yield* signedInAccess(rawWorkspaceId, rawChannelId);
    yield* requireJsonContentType;
    const channels = yield* Channels;
    yield* channels.removeMember(access, userId);
    yield* tellNotesChanged(access, [userId], {
      membersChanged: false,
      inChannel: access,
    });
    yield* tellChannelDocsChanged(access, userId);
    return yield* channelMemberListResponse(yield* channels.listMembers(access));
  });

/**
 * The route for `method` and the segments after `/api/workspaces/<id>/`,
 * which start with `channels`, `public-channels` or `channel-sequences`,
 * with its failures answered, or `undefined` when there is none.
 */
export const routeChannels = (
  method: string,
  workspaceId: string,
  segments: ReadonlyArray<string>,
) => {
  const [collection, rawChannelId, item, ...itemPath] = segments;
  if (collection === "channels" && rawChannelId !== undefined && item === "messages") {
    const [rawMessageId, messageItem, ...beyond] = itemPath;
    if (rawMessageId !== undefined && beyond.length === 0 && messageItem === "pin") {
      return routeMessagePin(
        method,
        workspaceId,
        decodeSegment(rawChannelId),
        decodeSegment(rawMessageId),
      );
    }
    if (rawMessageId !== undefined && beyond.length === 0 && messageItem === "save") {
      return routeMessageSave(
        method,
        workspaceId,
        decodeSegment(rawChannelId),
        decodeSegment(rawMessageId),
      );
    }
    return routeMessages(method, workspaceId, decodeSegment(rawChannelId), itemPath);
  }
  if (
    collection === "channels" &&
    rawChannelId !== undefined &&
    item === "pins" &&
    itemPath.length === 0
  ) {
    return routeChannelPins(method, workspaceId, decodeSegment(rawChannelId));
  }
  if (collection === "channels" && rawChannelId !== undefined && item === "drafts") {
    return routeChannelDraft(method, workspaceId, decodeSegment(rawChannelId), itemPath);
  }
  if (collection === "channels" && rawChannelId !== undefined && item === "threads") {
    return routeChannelThreads(method, workspaceId, decodeSegment(rawChannelId), itemPath);
  }
  if (collection === "channels" && rawChannelId !== undefined && item === "files") {
    return routeFiles(method, workspaceId, decodeSegment(rawChannelId), itemPath);
  }
  if (collection === "channels" && rawChannelId !== undefined && item === "message-retention") {
    return routeChannelRetention(method, workspaceId, decodeSegment(rawChannelId), itemPath);
  }
  const [rawUserId, ...rest] = itemPath;
  if (rest.length > 0) {
    return undefined;
  }
  if (collection === "channel-sequences") {
    return rawChannelId === undefined ? routeChannelSequences(method, workspaceId) : undefined;
  }
  if (collection === "public-channels") {
    return rawChannelId === undefined && method === "GET"
      ? answerFailures(listPublicChannels(workspaceId))
      : undefined;
  }
  if (collection !== "channels") {
    return undefined;
  }
  if (rawChannelId === undefined) {
    if (method === "GET") return answerFailures(listChannels(workspaceId));
    if (method === "POST") return answerFailures(createChannel(workspaceId));
    return undefined;
  }
  const channelId = decodeSegment(rawChannelId);
  if (item === undefined) {
    return method === "PATCH" ? answerFailures(renameChannel(workspaceId, channelId)) : undefined;
  }
  if (item === "read" && rawUserId === undefined) {
    return routeChannelRead(method, workspaceId, channelId);
  }
  if (item === "unread" && rawUserId === undefined) {
    return routeChannelUnread(method, workspaceId, channelId);
  }
  if (item === "favorite" && rawUserId === undefined) {
    return method === "PUT"
      ? answerFailures(setChannelFavorite(workspaceId, channelId))
      : undefined;
  }
  if (item === "description" && rawUserId === undefined) {
    return method === "PUT"
      ? answerFailures(setChannelDescription(workspaceId, channelId))
      : undefined;
  }
  if (item === "archive" && rawUserId === undefined) {
    return method === "PUT"
      ? answerFailures(setChannelArchived(workspaceId, channelId))
      : undefined;
  }
  if (item === "notification-setting" && rawUserId === undefined) {
    return routeChannelNotify(method, workspaceId, channelId);
  }
  if ((item === "join" || item === "leave") && rawUserId === undefined) {
    return method === "POST"
      ? answerFailures(joinOrLeaveChannel(workspaceId, channelId, item))
      : undefined;
  }
  if (item === "members") {
    if (rawUserId === undefined) {
      if (method === "GET") return answerFailures(listChannelMembers(workspaceId, channelId));
      if (method === "POST") return answerFailures(addChannelMember(workspaceId, channelId));
      return undefined;
    }
    return method === "DELETE"
      ? answerFailures(removeChannelMember(workspaceId, channelId, decodeSegment(rawUserId)))
      : undefined;
  }
  if (item === "sent-messages" && rawUserId !== undefined) {
    return routeSentMessage(method, workspaceId, channelId, decodeSegment(rawUserId));
  }
  if (item === "companies" && rawUserId === undefined) {
    return method === "GET"
      ? answerFailures(listChannelCompanies(workspaceId, channelId))
      : undefined;
  }
  if (item === "slack-people" && rawUserId === undefined) {
    return method === "GET"
      ? answerFailures(searchChannelSlackPeople(workspaceId, channelId))
      : undefined;
  }
  return undefined;
};
