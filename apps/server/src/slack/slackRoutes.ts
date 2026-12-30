import type { TokensRevokedEvent } from "@slack/types";
import type { SlackChannelEvent, SlackPeopleListing } from "@zeke/db";
import {
  channelNameMaxLength,
  CreateSlackSharedChannelRequest,
  DisconnectOwnSlackRequest,
  FinishSlackConnectRequest,
  InvalidWorkspaceRequest,
  LinkSlackChannelRequest,
  MatchSlackPersonRequest,
  SetSlackAllowDmSyncRequest,
  SetSlackAutoSyncRequest,
  SetSlackSharedChannelsRequest,
  SlackAutoSyncAction,
  SlackAutoSyncDone,
  SlackAutoSyncList,
  SlackChannelLinked,
  SlackChannelsPage,
  SlackLinkBotAdded,
  SlackLinkChoices,
  slackChannelsPageSize,
  slackChannelsQueryMaxLength,
  slackChannelsReloadMaxSize,
  SlackChannelUnlinked,
  SlackConnection,
  SlackConnectFinished,
  slackConnectFinishPath,
  SlackConnectStarted,
  SlackDmLinkUpdated,
  slackEventsPath,
  slackOAuthCallbackPath,
  SlackPeoplePage,
  SlackMembersFilter,
  slackMembersFilters,
  SlackPeopleTab,
  slackPeoplePageSize,
  slackPeopleQueryMaxLength,
  slackPeopleReloadMaxSize,
  SlackPersonMatched,
  SlackReadsChecked,
  SlackSharedChannelCreated,
  StartSlackConnectRequest,
  StopSlackDmSyncRequest,
} from "@zeke/shared/Server";
import { fileContentTypes } from "@zeke/shared/messageFileRules";
import { slackIconsPathPrefix, slackIconTokenOf } from "@zeke/shared/slackIcons";
import { Effect, Option, Schema } from "effect";
import { captureMemberEvent } from "../analytics/Analytics.ts";
import * as HttpServerRequest from "effect/http/HttpServerRequest";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import { Auth } from "../Auth.ts";
import { toChannel } from "../channelLists.ts";
import {
  answerFailures,
  decodeJsonBody,
  decodeOptionalJsonBody,
  decodeSegment,
  privateResponse,
  requireJsonContentType,
} from "../jsonRoutes.ts";
import { Push } from "../Push.ts";
import { Rooms } from "../Rooms.ts";
import { signedInAccess, signedInMember } from "../signedInRequests.ts";
import { type SlackChange, type SlackChannelCreated, Slack } from "../Slack.ts";
import {
  tellChannelRead,
  tellMembersChangedAfter,
  tellNotesChanged,
  tellSlackChanged,
  tellSlackChangedAfter,
  tellSlackLinked,
} from "../tellRooms.ts";
import {
  slackCallbackPage,
  slackCallbackScriptPath,
  slackCallbackScriptResponse,
} from "./callbackPage.ts";
import { slackIconCacheControl } from "./slackIcons.ts";
import { slackEventsMaxBodySize } from "./slackSignature.ts";

/**
 * The Slack bridge's routes:
 *
 * - Under `/api/workspaces/<id>` (`workspaceRoutes.ts` matches them):
 *   `GET slack`, the workspace's `SlackConnection` for any member;
 *   `POST slack/connect` with `StartSlackConnectRequest`, answering
 *   Slack's authorize address (`workspace`: an owner's or admin's; `own`:
 *   anyone's once connected); `POST slack/disconnect`, an owner's or
 *   admin's, and `POST slack/account/disconnect`, anyone's own account,
 *   both answering the connection after it; `POST slack/account/reads`,
 *   anyone's, which reads their own cursors in Slack, at most one ask a
 *   minute (`SlackReadsChecked`); `GET slack/people?query&cursor`, a
 *   `SlackPeoplePage` for everyone but guests (`limit`, up to
 *   `slackPeopleReloadMaxSize`, for a reload of the rows shown); `PUT
 *   slack/people/<personId>/match` with `MatchSlackPersonRequest` and
 *   `POST slack/refresh`, an owner's or admin's; `GET
 *   slack/channels?query&cursor`, a `SlackChannelsPage` for everyone but
 *   guests (`limit`, up to `slackChannelsReloadMaxSize`, as for people);
 *   `GET slack/link-choices?slackChannelId`, `POST slack/links` with
 *   `LinkSlackChannelRequest` and `DELETE slack/links/<linkId>`, an
 *   owner's or admin's; `POST slack/links/<linkId>/bot` ("Add Zeke
 *   Sync"), an owner's or admin's; on a server with `SLACK_BOT=off` (or no
 *   ready bot) it answers 404 for any signed-in member of the workspace,
 *   before the body or the role is looked at. `PUT slack/auto-sync` with
 *   `SetSlackAutoSyncRequest` (an owner's or admin's, answering the
 *   connection), `GET slack/auto-sync` (owners and admins) and
 *   `POST slack/auto-sync/<slackChannelRowId>` with `SlackAutoSyncAction`
 *   (an owner's or admin's): auto-sync of new channels. Sign-in, then
 *   membership, then the body, then the role (in `@zeke/db`), as every
 *   workspace route.
 * - `POST /api/slack/connect/finish` with `FinishSlackConnectRequest` and
 *   the starter's own session: answers `SlackConnectFinished`.
 * - `GET /api/slack/oauth/callback`: where Slack sends the browser back
 *   (`callbackPage.ts`), and its script.
 * - `POST /api/slack/events`: Slack's events. The body is capped
 *   ({@link slackEventsMaxBodySize}), its signature and timestamp checked
 *   before anything parses it, then `url_verification` is answered, and of
 *   the `event_callback`s only `tokens_revoked`, `app_uninstalled`,
 *   `user_change`, `team_join`, `file_deleted`, `file_unshared` and the
 *   channel events ({@link channelEventOf}, `channel_created` among them)
 *   do anything, in the background
 *   after the answer. Every other event is
 *   answered 200 and not stored. It never asks `Auth`.
 * - `GET /api/slack/icons/<token>`: the picture of a Zeke Sync bot
 *   post's author, public, never asking `Auth`; one plain 404 for any
 *   token not served, and for all while `SLACK_BOT=off`.
 *
 * Every change tells the workspace's room `SlackChanged`. Nothing here
 * ever logs or answers a token, a code, a name or an id.
 */

const encodeConnection = HttpServerResponse.schemaJson(SlackConnection);
const encodeDmLinkUpdated = HttpServerResponse.schemaJson(SlackDmLinkUpdated);
const encodeStarted = HttpServerResponse.schemaJson(SlackConnectStarted);
const encodeFinished = HttpServerResponse.schemaJson(SlackConnectFinished);
const encodePeoplePage = HttpServerResponse.schemaJson(SlackPeoplePage);
const encodePersonMatched = HttpServerResponse.schemaJson(SlackPersonMatched);
const encodeChannelsPage = HttpServerResponse.schemaJson(SlackChannelsPage);
const encodeLinkChoices = HttpServerResponse.schemaJson(SlackLinkChoices);
const encodeChannelLinked = HttpServerResponse.schemaJson(SlackChannelLinked);
const encodeChannelUnlinked = HttpServerResponse.schemaJson(SlackChannelUnlinked);
const encodeLinkBotAdded = HttpServerResponse.schemaJson(SlackLinkBotAdded);
const encodeReadsChecked = HttpServerResponse.schemaJson(SlackReadsChecked);
const encodeAutoSyncList = HttpServerResponse.schemaJson(SlackAutoSyncList);
const encodeAutoSyncDone = HttpServerResponse.schemaJson(SlackAutoSyncDone);
const encodeSharedChannelCreated = HttpServerResponse.schemaJson(SlackSharedChannelCreated);

const invalidSharedChannelsRequest = new InvalidWorkspaceRequest({
  message: "Say whether shared channels are enabled.",
});

const invalidCreateSharedChannelRequest = new InvalidWorkspaceRequest({
  message: `Send JSON like { "name": "…", "recipientEmail": "…", "visibility": "private" | "public" } with a name of 1 to ${channelNameMaxLength} lowercase letters, digits, - and _, starting with a letter or digit, and a valid email address.`,
});

const invalidAllowDmSyncRequest = new InvalidWorkspaceRequest({
  message: "Say whether members are allowed to sync their Slack DMs.",
});

const invalidStopDmSyncRequest = new InvalidWorkspaceRequest({
  message: 'Send JSON like { "removeCopies": false | true }.',
});

const invalidDisconnectOwnRequest = new InvalidWorkspaceRequest({
  message: 'Send an empty body or JSON like { "removeCopies": false | true }.',
});

const invalidAutoSyncRequest = new InvalidWorkspaceRequest({
  message: "Say whether auto-sync is on.",
});

const invalidAutoSyncAction = new InvalidWorkspaceRequest({
  message:
    "Say what to do with the channel: link, skip, undo, or create with a valid channel name.",
});

const invalidChannelsQuery = new InvalidWorkspaceRequest({
  message: `Search with at most ${slackChannelsQueryMaxLength} characters.`,
});

const invalidLinkRequest = new InvalidWorkspaceRequest({
  message:
    'Send JSON like { "slackChannelId": "…", "target": { "kind": "new" } } or { "kind": "existing", "channelId": "…" }.',
});

const invalidStartRequest = new InvalidWorkspaceRequest({
  message:
    'Send JSON like { "purpose": "workspace" | "own", "desktopBuild": "installed" | "development" | "mobile" | "mobile-development" }.',
});

const invalidMatchRequest = new InvalidWorkspaceRequest({
  message: 'Send JSON like { "userId": "…" }, or { "userId": null } for "Not in Zeke".',
});

const invalidPeopleQuery = new InvalidWorkspaceRequest({
  message: `Search with at most ${slackPeopleQueryMaxLength} characters.`,
});

const invalidPeopleLimit = new InvalidWorkspaceRequest({
  message: `Ask for 1 to ${slackPeopleReloadMaxSize} people.`,
});

/** A `limit` of the people's page: digits only, 1 to the reload's most. */
const peopleLimitOf = (raw: string | null) => {
  if (raw === null) return slackPeoplePageSize;
  if (!/^[0-9]{1,4}$/.test(raw)) return undefined;
  const limit = Number(raw);
  return limit >= 1 && limit <= slackPeopleReloadMaxSize ? limit : undefined;
};

const invalidPeopleTab = new InvalidWorkspaceRequest({
  message: `Ask for the tab "members", with a filter (${slackMembersFilters.join(", ")}), or "apps".`,
});

/** The people's `tab` and `filter`, each left out or one the Schemas name. */
const decodePeopleTab = Schema.decodeUnknownOption(
  Schema.Struct({
    tab: Schema.optionalKey(SlackPeopleTab),
    filter: Schema.optionalKey(SlackMembersFilter),
  }),
);

/**
 * The listing and filter of a people page: no tab (every person, as
 * desktop 0.1.10 and earlier ask), `members` with or without a filter, or
 * `apps`. `undefined` for anything else, a filter off the Members tab
 * included.
 */
const peopleListingOf = (search: URLSearchParams): SlackPeopleListing | undefined => {
  const named: Record<string, string> = {};
  for (const key of ["tab", "filter"]) {
    const value = search.get(key);
    if (value !== null) named[key] = value;
  }
  const decoded = Option.getOrUndefined(decodePeopleTab(named));
  if (decoded === undefined || (decoded.filter !== undefined && decoded.tab !== "members")) {
    return undefined;
  }
  if (decoded.tab === undefined) return { kind: "everyone" };
  return decoded.tab === "members"
    ? { kind: "members", filter: decoded.filter ?? "all" }
    : { kind: "apps" };
};

const invalidChannelsLimit = new InvalidWorkspaceRequest({
  message: `Ask for 1 to ${slackChannelsReloadMaxSize} channels.`,
});

/** A `limit` of the channels' page: digits only, 1 to the reload's most. */
const channelsLimitOf = (raw: string | null) => {
  if (raw === null) return slackChannelsPageSize;
  if (!/^[0-9]{1,4}$/.test(raw)) return undefined;
  const limit = Number(raw);
  return limit >= 1 && limit <= slackChannelsReloadMaxSize ? limit : undefined;
};

const invalidFinishRequest = new InvalidWorkspaceRequest({
  message: 'Send JSON like { "code": "…" } with the code Slack\'s page showed.',
});

/** `GET /api/workspaces/<id>/slack`. */
const getConnection = (rawWorkspaceId: string) =>
  Effect.gen(function* () {
    const member = yield* signedInMember(rawWorkspaceId);
    return yield* encodeConnection(yield* (yield* Slack).connection(member), privateResponse);
  });

/** `POST /api/workspaces/<id>/slack/connect`. */
const startConnect = (rawWorkspaceId: string) =>
  Effect.gen(function* () {
    const member = yield* signedInMember(rawWorkspaceId);
    const body = yield* decodeJsonBody(StartSlackConnectRequest, invalidStartRequest);
    const started = yield* (yield* Slack).startConnect(member, body);
    return yield* encodeStarted(started, privateResponse);
  });

/** `POST /api/workspaces/<id>/slack/disconnect`. */
const disconnect = (rawWorkspaceId: string) =>
  Effect.gen(function* () {
    const member = yield* signedInMember(rawWorkspaceId);
    yield* requireJsonContentType;
    const slack = yield* Slack;
    yield* slack.disconnect(member);
    // Disconnecting turns every link off.
    yield* tellSlackChanged(member.workspaceId, true);
    yield* captureMemberEvent(member, "slack_disconnected", { scope: "workspace" });
    return yield* encodeConnection(yield* slack.connection(member), privateResponse);
  });

/** `POST /api/workspaces/<id>/slack/account/disconnect`. */
const disconnectOwn = (rawWorkspaceId: string) =>
  Effect.gen(function* () {
    const member = yield* signedInMember(rawWorkspaceId);
    const body = yield* decodeOptionalJsonBody(
      DisconnectOwnSlackRequest,
      {},
      invalidDisconnectOwnRequest,
    );
    const slack = yield* Slack;
    yield* slack.disconnectOwn(member, { removeCopies: body.removeCopies === true });
    yield* tellSlackChanged(member.workspaceId, false);
    yield* captureMemberEvent(member, "slack_disconnected", { scope: "account" });
    return yield* encodeConnection(yield* slack.connection(member), privateResponse);
  });

/**
 * `POST /api/workspaces/<id>/slack/account/reads`: reads from Slack for
 * the member (`Slack.readFromSlack`), then tells their apps `ChannelRead`
 * for each channel whose read position moved, as a read in Zeke does, and
 * sends their phones the new badge once (`Push.readMoved`). It
 * queues no read mark for Slack: the position came from there. Once
 * there is a channel to ask Slack about, and only then, the room counts
 * the ask (`Rooms.admitSlackReads`, one per `slackReadsRoomWindowSeconds`
 * per member): an ask past it, or one the room could not count, answers
 * that nothing was checked, with no Slack call.
 */
const readsFromSlack = (rawWorkspaceId: string) =>
  Effect.gen(function* () {
    const member = yield* signedInMember(rawWorkspaceId);
    yield* requireJsonContentType;
    const rooms = yield* Rooms;
    const read = yield* (yield* Slack).readFromSlack(
      member,
      rooms.admitSlackReads(member.workspaceId, member.userId),
    );
    for (const { access, lastReadSequence } of read.moved) {
      yield* tellChannelRead(access, lastReadSequence);
    }
    if (read.moved.length > 0) {
      yield* (yield* Push).readMoved(member.userId);
    }
    return yield* encodeReadsChecked(
      { _tag: "SlackReadsChecked", checked: read.checked, moved: read.moved.length },
      privateResponse,
    );
  });

/**
 * Runs a read of Slack's people after the answer, and tells the room if
 * it ended.
 */
const readInBackground = (workspaceId: string, read: Effect.Effect<{ readonly ended: boolean }>) =>
  tellSlackChangedAfter(
    read.pipe(
      Effect.map(({ ended }): ReadonlyArray<SlackChange> =>
        ended ? [{ workspaceId, linksChanged: false }] : [],
      ),
    ),
  );

/**
 * The people's read, then the channels' (with auto-sync after it), one
 * after the other in the background: they share the connected tokens,
 * and a read of each is paced for its own method.
 */
const readBothInBackground = (
  workspaceId: string,
  reads: {
    readonly readPeople: Effect.Effect<{ readonly ended: boolean }>;
    readonly readChannels: Effect.Effect<ReadonlyArray<SlackChange>>;
  },
) =>
  Effect.gen(function* () {
    yield* readInBackground(workspaceId, reads.readPeople);
    yield* tellSlackChangedAfter(reads.readChannels);
  });

/** `POST /api/workspaces/<id>/slack/refresh`. */
const refreshPeople = (rawWorkspaceId: string) =>
  Effect.gen(function* () {
    const member = yield* signedInMember(rawWorkspaceId);
    yield* requireJsonContentType;
    const slack = yield* Slack;
    yield* readBothInBackground(member.workspaceId, yield* slack.refreshPeople(member));
    return yield* encodeConnection(yield* slack.connection(member), privateResponse);
  });

/** `GET /api/workspaces/<id>/slack/people?query&cursor&limit&tab&filter`. */
const listPeople = (rawWorkspaceId: string) =>
  Effect.gen(function* () {
    const member = yield* signedInMember(rawWorkspaceId);
    const request = yield* HttpServerRequest.HttpServerRequest;
    const search = new URL(request.originalUrl).searchParams;
    const query = search.get("query") ?? "";
    if (query.length > slackPeopleQueryMaxLength) {
      return yield* invalidPeopleQuery;
    }
    const limit = peopleLimitOf(search.get("limit"));
    if (limit === undefined) {
      return yield* invalidPeopleLimit;
    }
    const listing = peopleListingOf(search);
    if (listing === undefined) {
      return yield* invalidPeopleTab;
    }
    const page = yield* (yield* Slack).people(member, {
      query,
      cursor: search.get("cursor"),
      limit,
      listing,
    });
    return yield* encodePeoplePage(page, privateResponse);
  });

/** `PUT /api/workspaces/<id>/slack/people/<personId>/match`. */
const matchPerson = (rawWorkspaceId: string, personId: string) =>
  Effect.gen(function* () {
    const member = yield* signedInMember(rawWorkspaceId);
    const choice = yield* decodeJsonBody(MatchSlackPersonRequest, invalidMatchRequest);
    const { person, changed, matchedUserIds } = yield* (yield* Slack).matchPerson(member, {
      personId,
      choice,
    });
    if (changed) {
      yield* tellSlackChanged(member.workspaceId, false);
    }
    return yield* encodePersonMatched(
      { _tag: "SlackPersonMatched", person, matchedUserIds },
      privateResponse,
    );
  });

/**
 * The headers of a Slack picture's answer: its kind, read from its bytes,
 * `nosniff`, a policy that runs nothing, and kept by nobody but the app
 * that asked (which keeps it in memory for the run).
 */
const pictureHeaders = {
  "x-content-type-options": "nosniff",
  "content-security-policy": "default-src 'none'; sandbox; frame-ancestors 'none'",
  "cache-control": "private, max-age=3600, no-transform",
  "cross-origin-resource-policy": "same-origin",
};

/** `GET /api/workspaces/<id>/slack/people/<personId>/picture`. */
const personPicture = (rawWorkspaceId: string, personId: string) =>
  Effect.gen(function* () {
    const member = yield* signedInMember(rawWorkspaceId);
    const picture = yield* (yield* Slack).picture(member, personId);
    return HttpServerResponse.uint8Array(picture.bytes, {
      status: 200,
      contentType: fileContentTypes[picture.kind],
      headers: pictureHeaders,
    });
  });

/** `GET /api/workspaces/<id>/slack/channels?query&cursor&limit`. */
const listChannels = (rawWorkspaceId: string) =>
  Effect.gen(function* () {
    const member = yield* signedInMember(rawWorkspaceId);
    const request = yield* HttpServerRequest.HttpServerRequest;
    const search = new URL(request.originalUrl).searchParams;
    const query = search.get("query") ?? "";
    if (query.length > slackChannelsQueryMaxLength) {
      return yield* invalidChannelsQuery;
    }
    const limit = channelsLimitOf(search.get("limit"));
    if (limit === undefined) {
      return yield* invalidChannelsLimit;
    }
    const page = yield* (yield* Slack).channels(member, {
      query,
      cursor: search.get("cursor"),
      limit,
    });
    return yield* encodeChannelsPage(page, privateResponse);
  });

/**
 * `POST /api/workspaces/<id>/slack/links`. Everyone in the workspace
 * hears `SlackChanged` (the tab, and the channels' Slack mark); the
 * people put in a new channel get their routing notes and reload their
 * channels.
 */
const linkChannel = (rawWorkspaceId: string) =>
  Effect.gen(function* () {
    const member = yield* signedInMember(rawWorkspaceId);
    const body = yield* decodeJsonBody(LinkSlackChannelRequest, invalidLinkRequest);
    const made = yield* (yield* Slack).link(member, body);
    if (made.created) {
      yield* tellNotesChanged(member, made.addedUserIds, { membersChanged: false });
    }
    yield* tellSlackChanged(member.workspaceId, true);
    if (made.line !== null) {
      // The link's line, which apps paging by position read.
      yield* tellSlackLinked(
        { workspaceId: member.workspaceId, channelId: made.channelId, visibility: made.visibility },
        made.line,
      );
    }
    return yield* encodeChannelLinked(
      {
        _tag: "SlackChannelLinked",
        linkId: made.linkId,
        channelId: made.channelId,
        created: made.created,
        ...(made.channel === undefined ? {} : { channel: made.channel }),
      },
      privateResponse,
    );
  });

/** `DELETE /api/workspaces/<id>/slack/links/<linkId>`. */
const unlinkChannel = (rawWorkspaceId: string, linkId: string) =>
  Effect.gen(function* () {
    const member = yield* signedInMember(rawWorkspaceId);
    yield* requireJsonContentType;
    const ended = yield* (yield* Slack).unlink(member, linkId);
    yield* tellSlackChanged(member.workspaceId, true);
    return yield* encodeChannelUnlinked(
      {
        _tag: "SlackChannelUnlinked",
        // A private channel the person is not in is not theirs to name.
        channelId: ended.seenByActor ? ended.channelId : null,
        ...(ended.channel === undefined ? {} : { channel: ended.channel }),
      },
      privateResponse,
    );
  });

/**
 * `POST /api/workspaces/<id>/slack/links/<linkId>/bot`: "Add Zeke Sync".
 * Everyone in the workspace hears `SlackChanged` (the tab's row). Sign-in
 * and membership come first, as on every workspace route; then a server
 * with `SLACK_BOT=off` answers 404 for any signed-in member of the
 * workspace, before the body or the role is looked at (as does one with
 * no ready bot, after the role).
 */
const addLinkBot = (rawWorkspaceId: string, linkId: string) =>
  Effect.gen(function* () {
    const member = yield* signedInMember(rawWorkspaceId);
    const slack = yield* Slack;
    if (!slack.botOn) {
      return HttpServerResponse.text("Not found", { status: 404 });
    }
    yield* requireJsonContentType;
    const added = yield* slack.addBot(member, linkId);
    if (Option.isNone(added)) {
      return HttpServerResponse.text("Not found", { status: 404 });
    }
    // The channel list's `botPosts` may change with it (`SLACK_BOT=on` here).
    yield* tellSlackChanged(member.workspaceId, true);
    return yield* encodeLinkBotAdded(
      { _tag: "SlackLinkBotAdded", channel: added.value.channel },
      privateResponse,
    );
  });

/**
 * `GET /api/workspaces/<id>/slack/link-choices?slackChannelId=`: the Zeke
 * channels an owner or admin may link that Slack channel to.
 */
const linkChoices = (rawWorkspaceId: string) =>
  Effect.gen(function* () {
    const member = yield* signedInMember(rawWorkspaceId);
    const request = yield* HttpServerRequest.HttpServerRequest;
    const slackChannelId = new URL(request.originalUrl).searchParams.get("slackChannelId") ?? "";
    const choices = yield* (yield* Slack).linkChoices(member, slackChannelId);
    return yield* encodeLinkChoices(choices, privateResponse);
  });

/**
 * `PUT /api/workspaces/<id>/slack/auto-sync`: "Auto-sync new channels" on
 * or off, an owner's or admin's. Everyone hears `SlackChanged` (the
 * switch); the channel list is untouched. Answers the connection.
 */
const setAutoSync = (rawWorkspaceId: string) =>
  Effect.gen(function* () {
    const member = yield* signedInMember(rawWorkspaceId);
    const body = yield* decodeJsonBody(SetSlackAutoSyncRequest, invalidAutoSyncRequest);
    const slack = yield* Slack;
    const { changed } = yield* slack.setAutoSync(member, body.on);
    if (changed) {
      yield* tellSlackChanged(member.workspaceId, false);
    }
    return yield* encodeConnection(yield* slack.connection(member), privateResponse);
  });

/**
 * `GET /api/workspaces/<id>/slack/auto-sync`: the held and auto-synced
 * channels, owners' and admins'. Settling runs first (a held channel whose
 * clash is gone links); what it changed is told as any settling's.
 */
const listAutoSync = (rawWorkspaceId: string) =>
  Effect.gen(function* () {
    const member = yield* signedInMember(rawWorkspaceId);
    const { list, changes } = yield* (yield* Slack).autoSyncList(member);
    if (changes.length > 0) {
      yield* tellSlackChangedAfter(Effect.succeed(changes));
    }
    return yield* encodeAutoSyncList(list, privateResponse);
  });

/**
 * `POST /api/workspaces/<id>/slack/auto-sync/<slackChannelRowId>` (the
 * Channels tab's row id): an owner's
 * or admin's decision for one held or auto-synced channel. A link tells
 * as `POST slack/links` does; an Undo takes everyone who was in the
 * channel out (their notes and channel lists), and everyone hears
 * `SlackChanged` with `linksChanged`.
 */
const actAutoSync = (rawWorkspaceId: string, slackChannelRowId: string) =>
  Effect.gen(function* () {
    const member = yield* signedInMember(rawWorkspaceId);
    const action = yield* decodeJsonBody(SlackAutoSyncAction, invalidAutoSyncAction);
    const acted = yield* (yield* Slack).autoSyncAct(member, slackChannelRowId, action);
    const { made, undone } = acted;
    if (made !== null && made.created) {
      yield* tellNotesChanged(member, made.addedUserIds, { membersChanged: false });
    }
    if (made !== null && made.line !== null) {
      yield* tellSlackLinked(
        { workspaceId: member.workspaceId, channelId: made.channelId, visibility: made.visibility },
        made.line,
      );
    }
    if (undone !== null && undone.removedUserIds.length > 0) {
      yield* tellNotesChanged(member, undone.removedUserIds, { membersChanged: false });
    }
    yield* tellSlackChanged(member.workspaceId, made !== null || undone !== null);
    return yield* encodeAutoSyncDone(
      {
        _tag: "SlackAutoSyncDone",
        channelId: made?.channelId ?? null,
        channel: acted.channel ?? null,
      },
      privateResponse,
    );
  });

/**
 * `PUT /api/workspaces/<id>/slack/dms`: owners and admins turn "Let people
 * sync their Slack DMs" on or off for the workspace. Turning it off stops
 * active DM syncs for everyone (copies stay). Answers the connection.
 */
const setAllowDmSync = (rawWorkspaceId: string) =>
  Effect.gen(function* () {
    const member = yield* signedInMember(rawWorkspaceId);
    const body = yield* decodeJsonBody(SetSlackAllowDmSyncRequest, invalidAllowDmSyncRequest);
    const slack = yield* Slack;
    const { changed, linksChanged } = yield* slack.setAllowDmSync(member, body.allowed);
    if (changed) {
      yield* tellSlackChanged(member.workspaceId, linksChanged);
    }
    return yield* encodeConnection(yield* slack.connection(member), privateResponse);
  });

/** `POST /api/workspaces/<id>/slack/dms/start`: turn DM sync on for the signed-in member alone. */
const startDmSync = (rawWorkspaceId: string) =>
  Effect.gen(function* () {
    const member = yield* signedInMember(rawWorkspaceId);
    yield* requireJsonContentType;
    const slack = yield* Slack;
    const { activated } = yield* slack.startDmSync(member);
    if (activated) {
      yield* tellSlackChanged(member.workspaceId, false);
    }
    return yield* encodeConnection(yield* slack.connection(member), privateResponse);
  });

/** `POST /api/workspaces/<id>/slack/dms/stop`: turn DM sync off for the signed-in member alone. */
const stopDmSync = (rawWorkspaceId: string) =>
  Effect.gen(function* () {
    const member = yield* signedInMember(rawWorkspaceId);
    const body = yield* decodeJsonBody(StopSlackDmSyncRequest, invalidStopDmSyncRequest);
    const slack = yield* Slack;
    const { changed, linksChanged } = yield* slack.stopDmSync(member, {
      removeCopies: body.removeCopies,
    });
    if (changed) {
      yield* tellSlackChanged(member.workspaceId, linksChanged);
    }
    return yield* encodeConnection(yield* slack.connection(member), privateResponse);
  });

/** `POST /api/workspaces/<id>/slack/dms/<channelId>/stop`: stop Slack DM sync on one DM for the signed-in member. */
const stopChannelDmSync = (rawWorkspaceId: string, rawChannelId: string) =>
  Effect.gen(function* () {
    const access = yield* signedInAccess(rawWorkspaceId, rawChannelId);
    yield* requireJsonContentType;
    const slack = yield* Slack;
    const { changed } = yield* slack.stopChannelDmSync(access);
    if (changed) {
      yield* tellSlackChanged(access.workspaceId, true);
    }
    return yield* encodeDmLinkUpdated({ _tag: "SlackDmLinkUpdated", changed }, privateResponse);
  });

/** `POST /api/workspaces/<id>/slack/dms/<channelId>/resume`: resume Slack DM sync on one DM for the signed-in member. */
const resumeChannelDmSync = (rawWorkspaceId: string, rawChannelId: string) =>
  Effect.gen(function* () {
    const access = yield* signedInAccess(rawWorkspaceId, rawChannelId);
    yield* requireJsonContentType;
    const slack = yield* Slack;
    const { changed } = yield* slack.resumeChannelDmSync(access);
    if (changed) {
      yield* tellSlackChanged(access.workspaceId, true);
    }
    return yield* encodeDmLinkUpdated({ _tag: "SlackDmLinkUpdated", changed }, privateResponse);
  });

/**
 * `PUT /api/workspaces/<id>/slack/shared-channels`: owners and admins turn
 * Slack Connect shared channels on or off for the workspace. 404 when
 * `SLACK_BOT=off`. Answers the connection.
 */
const setSharedChannels = (rawWorkspaceId: string) =>
  Effect.gen(function* () {
    const member = yield* signedInMember(rawWorkspaceId);
    const slack = yield* Slack;
    if (!slack.botOn) {
      return HttpServerResponse.text("Not found", { status: 404 });
    }
    const body = yield* decodeJsonBody(SetSlackSharedChannelsRequest, invalidSharedChannelsRequest);
    const { changed } = yield* slack.setSharedChannels(member, body.enabled);
    if (changed) {
      yield* tellSlackChanged(member.workspaceId, false);
    }
    return yield* encodeConnection(yield* slack.connection(member), privateResponse);
  });

/**
 * `POST /api/workspaces/<id>/slack/shared-channels`: owners and admins create
 * a new Slack Connect shared channel, invite the external recipient, and link
 * it to a new Zeke channel immediately. 404 when `SLACK_BOT=off`.
 */
const createSharedChannel = (rawWorkspaceId: string) =>
  Effect.gen(function* () {
    const member = yield* signedInMember(rawWorkspaceId);
    const slack = yield* Slack;
    if (!slack.botOn) {
      return HttpServerResponse.text("Not found", { status: 404 });
    }
    const body = yield* decodeJsonBody(
      CreateSlackSharedChannelRequest,
      invalidCreateSharedChannelRequest,
    );
    const made = yield* slack.createSharedChannel(member, body);
    yield* tellNotesChanged(member, made.addedUserIds, { membersChanged: false });
    yield* tellSlackChanged(member.workspaceId, true);
    return yield* encodeSharedChannelCreated(
      {
        _tag: "SlackSharedChannelCreated",
        channel: toChannel(made.channel),
        linkId: made.linkId,
      },
      privateResponse,
    );
  });

/**
 * The route for a path under `/api/workspaces/<id>/slack`, `segments`
 * being the segments after `slack`.
 */
export const routeWorkspaceSlack = (
  method: string,
  rawWorkspaceId: string,
  segments: ReadonlyArray<string>,
) => {
  const [item, second, third, ...rest] = segments;
  if (rest.length > 0) {
    return undefined;
  }
  if (item === undefined) {
    return method === "GET" ? answerFailures(getConnection(rawWorkspaceId)) : undefined;
  }
  if (item === "channels") {
    return second === undefined && third === undefined && method === "GET"
      ? answerFailures(listChannels(rawWorkspaceId))
      : undefined;
  }
  if (item === "link-choices") {
    return second === undefined && third === undefined && method === "GET"
      ? answerFailures(linkChoices(rawWorkspaceId))
      : undefined;
  }
  if (item === "auto-sync") {
    if (third !== undefined) {
      return undefined;
    }
    if (second === undefined) {
      return method === "PUT"
        ? answerFailures(setAutoSync(rawWorkspaceId))
        : method === "GET"
          ? answerFailures(listAutoSync(rawWorkspaceId))
          : undefined;
    }
    return method === "POST"
      ? answerFailures(actAutoSync(rawWorkspaceId, decodeSegment(second)))
      : undefined;
  }
  if (item === "dms") {
    if (third !== undefined) {
      if (method !== "POST" || second === undefined) {
        return undefined;
      }
      if (third === "stop") {
        return answerFailures(stopChannelDmSync(rawWorkspaceId, decodeSegment(second)));
      }
      return third === "resume"
        ? answerFailures(resumeChannelDmSync(rawWorkspaceId, decodeSegment(second)))
        : undefined;
    }
    if (second === undefined) {
      return method === "PUT" ? answerFailures(setAllowDmSync(rawWorkspaceId)) : undefined;
    }
    if (method !== "POST") {
      return undefined;
    }
    if (second === "start") {
      return answerFailures(startDmSync(rawWorkspaceId));
    }
    return second === "stop" ? answerFailures(stopDmSync(rawWorkspaceId)) : undefined;
  }
  if (item === "shared-channels") {
    if (second !== undefined || third !== undefined) {
      return undefined;
    }
    if (method === "PUT") {
      return answerFailures(setSharedChannels(rawWorkspaceId));
    }
    return method === "POST" ? answerFailures(createSharedChannel(rawWorkspaceId)) : undefined;
  }
  if (item === "links") {
    if (third === "bot" && second !== undefined) {
      return method === "POST"
        ? answerFailures(addLinkBot(rawWorkspaceId, decodeSegment(second)))
        : undefined;
    }
    if (third !== undefined) {
      return undefined;
    }
    if (second === undefined) {
      return method === "POST" ? answerFailures(linkChannel(rawWorkspaceId)) : undefined;
    }
    return method === "DELETE"
      ? answerFailures(unlinkChannel(rawWorkspaceId, decodeSegment(second)))
      : undefined;
  }
  if (item === "people") {
    if (second === undefined) {
      return method === "GET" ? answerFailures(listPeople(rawWorkspaceId)) : undefined;
    }
    if (third === "picture") {
      return method === "GET"
        ? answerFailures(personPicture(rawWorkspaceId, decodeSegment(second)))
        : undefined;
    }
    return third === "match" && method === "PUT"
      ? answerFailures(matchPerson(rawWorkspaceId, decodeSegment(second)))
      : undefined;
  }
  if (third !== undefined) {
    return undefined;
  }
  if (item === "account") {
    if (method !== "POST") {
      return undefined;
    }
    if (second === "disconnect") {
      return answerFailures(disconnectOwn(rawWorkspaceId));
    }
    return second === "reads" ? answerFailures(readsFromSlack(rawWorkspaceId)) : undefined;
  }
  if (second !== undefined) {
    return undefined;
  }
  if (item === "connect") {
    return method === "POST" ? answerFailures(startConnect(rawWorkspaceId)) : undefined;
  }
  if (item === "disconnect") {
    return method === "POST" ? answerFailures(disconnect(rawWorkspaceId)) : undefined;
  }
  if (item === "refresh") {
    return method === "POST" ? answerFailures(refreshPeople(rawWorkspaceId)) : undefined;
  }
  return undefined;
};

/** `POST /api/slack/connect/finish`. */
const finishConnect = Effect.gen(function* () {
  const user = yield* (yield* Auth).currentUser;
  const body = yield* decodeJsonBody(FinishSlackConnectRequest, invalidFinishRequest);
  const finished = yield* (yield* Slack).finish(user, body.code);
  // A workspace connects only while disconnected, so with no link on;
  // an Approve changes the channel list's `botPosts` (`SLACK_BOT=on`).
  yield* tellSlackChanged(finished.workspaceId, finished.botApproved);
  yield* tellMembersChangedAfter(finished.member, finished.importTeamIcon);
  yield* captureMemberEvent(finished.member, "slack_connected", {
    bot_approved: finished.botApproved,
  });
  yield* readInBackground(finished.workspaceId, finished.readPeople);
  // The channels' read, then (Zeke Sync approved, `SLACK_BOT=on`) the bot
  // into the linked channels: the approver's memberships are read first,
  // which say where their token may invite it.
  yield* tellSlackChangedAfter(
    Effect.gen(function* () {
      const read = yield* finished.readChannels;
      const added = yield* finished.addBot;
      return [...read, ...added];
    }),
  );
  return yield* encodeFinished(
    {
      _tag: "SlackConnectFinished",
      workspaceId: finished.workspaceId,
      connection: finished.connection,
    },
    privateResponse,
  );
});

/** `GET /api/slack/oauth/callback?code&state` (or `?error&state` when the person cancelled). */
const oauthCallback = Effect.gen(function* () {
  const request = yield* HttpServerRequest.HttpServerRequest;
  const query = new URL(request.originalUrl).searchParams;
  const outcome = yield* (yield* Slack).completeCallback({
    code: query.get("code"),
    state: query.get("state"),
    error: query.get("error"),
  });
  return slackCallbackPage(outcome);
});

/** The `event_callback` envelope, with only what is read of it. */
const EventCallback = Schema.Struct({
  type: Schema.Literal("event_callback"),
  team_id: Schema.String,
  event_id: Schema.optional(Schema.String),
  event: Schema.Struct({ type: Schema.String }),
  /**
   * When Slack dispatched the event, in seconds
   * (https://docs.slack.dev/apis/events-api/): a retry keeps it, so it
   * orders a join delivered late against a leave.
   */
  event_time: Schema.optional(Schema.Number),
});

/**
 * The user events the app subscribes to, exactly as the settings file
 * (`slack/manifest.yaml`) lists them under `user_events` (a test holds
 * them equal): each one Slack's Events API sends as a user event and this
 * route acts on. `message.channels` and `message.groups` are how Slack
 * names the `message` events of public and private channels; they also
 * carry the archive and conversion subtypes `channelEventOf` reads.
 * docs/operations/slack-app.md says why each is here, and why the RTM-only
 * events this route also reads are not. The app events `tokens_revoked`
 * and `app_uninstalled` are listed here and as bot events
 * (`slackBotEvents` in `slackOAuth.ts`): a workspace with no bot (not
 * approved yet, or `SLACK_BOT=off`) hears them only as user events. One
 * delivery through each changes nothing the second time.
 */
export const slackUserEvents = [
  "message.channels",
  "message.groups",
  "message.im",
  "message.mpim",
  "im_created",
  "reaction_added",
  "reaction_removed",
  "channel_rename",
  "group_rename",
  "channel_archive",
  "channel_deleted",
  "channel_left",
  "group_left",
  "member_joined_channel",
  "member_left_channel",
  "channel_shared",
  "channel_unshared",
  "channel_id_changed",
  "group_deleted",
  "file_deleted",
  "file_unshared",
  "user_change",
  "team_join",
  "channel_created",
  "tokens_revoked",
  "app_uninstalled",
] as const;

/**
 * The events the live queue works (`slack/slackInbound.ts`): stored in
 * `slack_inbox` and handed to the queue, never worked in the request.
 */
const queuedEventTypes = new Set(["message", "reaction_added", "reaction_removed"]);

/**
 * The Slack channel a queued event is about: a message's `channel`, a
 * reaction's `item.channel`. Only an event of a linked channel is stored.
 */
const QueuedEventChannel = Schema.Struct({
  event: Schema.Union([
    Schema.Struct({ channel: Schema.String }),
    Schema.Struct({ item: Schema.Struct({ channel: Schema.String }) }),
  ]),
});

const decodeQueuedEventChannel = Schema.decodeUnknownOption(QueuedEventChannel);

const queuedEventChannelOf = (json: unknown) =>
  Option.map(decodeQueuedEventChannel(json), ({ event }) =>
    "channel" in event ? event.channel : event.item.channel,
  );

/** Whether a `message` event came from a Slack DM (`im` or `mpim`). */
const dmMessageChannelTypeOf = (json: unknown): "im" | "mpim" | null => {
  const event: unknown =
    typeof json === "object" && json !== null ? Reflect.get(json, "event") : undefined;
  const channelType = fieldOf(event, "channel_type");
  return channelType === "im" || channelType === "mpim" ? channelType : null;
};

/** The Slack DM channel id carried by an `im_created` event (`channel` string or `{ id }`). */
const imCreatedChannelIdOf = (json: unknown): string | null => {
  const event: unknown =
    typeof json === "object" && json !== null ? Reflect.get(json, "event") : undefined;
  if (fieldOf(event, "type") !== "im_created" || typeof event !== "object" || event === null) {
    return null;
  }
  const channel: unknown = Reflect.get(event, "channel");
  if (typeof channel === "string" && channel !== "") {
    return channel;
  }
  const id = fieldOf(channel, "id");
  return id === "" ? null : id;
};

/**
 * Candidate Slack user IDs from a live DM event's non-bot `authorizations`
 * and event fields, used to look up opted-in DM syncers without assuming
 * `authorizations[0]` alone.
 */
const candidateDmSlackUserIdsOf = (json: unknown): ReadonlyArray<string> => {
  const ids = new Set<string>();
  if (typeof json !== "object" || json === null) {
    return [];
  }
  const auths: unknown = Reflect.get(json, "authorizations");
  if (Array.isArray(auths)) {
    for (const auth of auths) {
      if (typeof auth === "object" && auth !== null && Reflect.get(auth, "is_bot") !== true) {
        const userId = fieldOf(auth, "user_id");
        if (userId !== "") {
          ids.add(userId);
        }
      }
    }
  }
  const event: unknown = Reflect.get(json, "event");
  const eventUser = fieldOf(event, "user");
  if (eventUser !== "") {
    ids.add(eventUser);
  }
  if (typeof event === "object" && event !== null) {
    const channel: unknown = Reflect.get(event, "channel");
    const channelUser = fieldOf(channel, "user");
    if (channelUser !== "") {
      ids.add(channelUser);
    }
  }
  return [...ids];
};

/** A Slack field read loosely: a non-empty string, else `""`. */
const fieldOf = (value: unknown, key: string): string => {
  if (typeof value !== "object" || value === null) {
    return "";
  }
  const field: unknown = Reflect.get(value, key);
  return typeof field === "string" ? field : "";
};

/**
 * What a stored event is about, whatever delivered it, for `slack_inbox`'s
 * `dedupe_key`: one Slack message can come through each subscription that
 * sees it (a person's `message.channels` and the bot's), or in one
 * delivery that names several authorizations, under another `event_id`
 * each time (which shape Slack sends is untried). Built from the event
 * alone: its type and subtype, its channel, and Slack's own times, which
 * every delivery of the same message carries alike.
 *
 * - `message`: the subtype, the channel, the event's `ts`, and the `ts`
 *   it acts on (`message.ts` for a change, `deleted_ts` for a delete).
 *   Each change and delete is an event of its own, at its own `ts`.
 * - `reaction_added` and `reaction_removed`: the message's channel and
 *   `ts`, the reactor, the emoji and the event's `event_ts`.
 *
 * `null` when a part is missing (never deduplicated, as before), so two
 * different events never share a key.
 */
export const slackEventDedupeKey = (json: unknown): string | null => {
  const event: unknown =
    typeof json === "object" && json !== null ? Reflect.get(json, "event") : undefined;
  const type = fieldOf(event, "type");
  if (type === "message") {
    const channel = fieldOf(event, "channel");
    const ts = fieldOf(event, "ts");
    if (channel === "" || ts === "") {
      return null;
    }
    const message: unknown =
      typeof event === "object" && event !== null ? Reflect.get(event, "message") : undefined;
    const target = fieldOf(message, "ts") || fieldOf(event, "deleted_ts");
    return ["message", fieldOf(event, "subtype"), channel, ts, target].join(":");
  }
  if (type === "reaction_added" || type === "reaction_removed") {
    const item: unknown =
      typeof event === "object" && event !== null ? Reflect.get(event, "item") : undefined;
    const parts = [
      fieldOf(item, "channel"),
      fieldOf(item, "ts"),
      fieldOf(event, "user"),
      fieldOf(event, "reaction"),
      fieldOf(event, "event_ts"),
    ];
    return parts.includes("") ? null : [type, ...parts].join(":");
  }
  return null;
};

/**
 * `file_deleted` and `file_unshared`: the Slack file alone, no channel
 * (https://docs.slack.dev/reference/events/file_deleted,
 * https://docs.slack.dev/reference/events/file_unshared).
 */
const FileRemovedEvent = Schema.Struct({
  event: Schema.Struct({
    type: Schema.Literals(["file_deleted", "file_unshared"]),
    file_id: Schema.String.check(Schema.isMaxLength(64)),
  }),
});

const decodeFileRemovedEvent = Schema.decodeUnknownOption(FileRemovedEvent);

/**
 * `shared_channel_invite_accepted` and `shared_channel_invite_declined`:
 * Slack Connect external invite status updates delivered to the bot.
 */
const SharedChannelInviteEvent = Schema.Struct({
  event: Schema.Struct({
    type: Schema.Literals(["shared_channel_invite_accepted", "shared_channel_invite_declined"]),
    approval_required: Schema.optional(Schema.Boolean),
    invite: Schema.optional(
      Schema.Struct({
        id: Schema.optional(Schema.String),
        channel: Schema.optional(Schema.Struct({ id: Schema.optional(Schema.String) })),
      }),
    ),
    channel: Schema.optional(
      Schema.Union([Schema.String, Schema.Struct({ id: Schema.optional(Schema.String) })]),
    ),
  }),
});

const decodeSharedChannelInviteEvent = Schema.decodeUnknownOption(SharedChannelInviteEvent);

const UrlVerification = Schema.Struct({
  type: Schema.Literal("url_verification"),
  challenge: Schema.String.check(Schema.isMaxLength(512)),
});

/**
 * `tokens_revoked`: whose user tokens (`oauth`) and bot tokens Slack
 * revoked, as Slack ids (https://docs.slack.dev/reference/events/tokens_revoked).
 * Decoded into `@slack/types`' own type of it.
 */
const TokensRevoked = Schema.Struct({
  type: Schema.Literal("tokens_revoked"),
  tokens: Schema.Struct({
    oauth: Schema.optionalKey(Schema.mutable(Schema.Array(Schema.String))),
    bot: Schema.optionalKey(Schema.mutable(Schema.Array(Schema.String))),
  }),
});

/**
 * `user_change` and `team_join`: a person's whole user object
 * (https://docs.slack.dev/reference/events/user_change,
 * https://docs.slack.dev/reference/events/team_join), read by
 * `slackUsers.ts`. Only its `id` is checked here.
 */
const PersonEvent = Schema.Struct({
  type: Schema.Literals(["user_change", "team_join"]),
  user: Schema.Struct({ id: Schema.String }),
});

/**
 * The channel events Zeke reads, each with only what is read of it, from
 * the examples of https://docs.slack.dev/reference/events/<name>:
 * `channel_rename` and `group_rename` carry the channel as an object;
 * `channel_archive`, `channel_deleted`, `group_deleted`, `channel_shared`,
 * `channel_unshared` (with `is_ext_shared`), `member_joined_channel` and
 * `member_left_channel` (with `user`), `channel_left` and `group_left`
 * carry its id. `channel_id_changed` names the old and new ids. Slack
 * documents `group_archive`, `group_unarchive` and `channel_unarchive` for
 * the RTM API only, so the archive of a private channel and every
 * unarchive come as `message` events of those subtypes, which the
 * subscribed `message.channels` and `message.groups` deliver; the events
 * themselves are read too, should Slack send them. A channel made private
 * has no event of its own: it comes as a `message` of the subtype
 * `channel_convert_to_private`
 * (https://docs.slack.dev/reference/events/message/channel_convert_to_private),
 * which the same subscriptions deliver, as does one made public again
 * (`channel_convert_to_public`,
 * https://docs.slack.dev/reference/events/message/channel_convert_to_public).
 *
 * Every `group_*` event, and the `group_archive` and `group_unarchive`
 * subtypes, is a private channel's (`inPrivate`): for a channel Zeke
 * holds as public it says that it became private, which a channel made
 * private with nobody connected in it tells no other way.
 * `member_joined_channel`'s `channel_type` is not read: its page says the
 * letter follows the id's prefix, not whether the channel is private now.
 */
const ChannelIdEvent = Schema.Struct({
  type: Schema.Literals([
    "channel_archive",
    "group_archive",
    "channel_unarchive",
    "group_unarchive",
    "channel_deleted",
    "group_deleted",
    "channel_shared",
    "channel_unshared",
    "channel_left",
    "group_left",
  ]),
  channel: Schema.String,
  is_ext_shared: Schema.optional(Schema.Boolean),
});

const RenameEvent = Schema.Struct({
  type: Schema.Literals(["channel_rename", "group_rename"]),
  channel: Schema.Struct({ id: Schema.String, name: Schema.String }),
});

const MemberEvent = Schema.Struct({
  type: Schema.Literals(["member_joined_channel", "member_left_channel"]),
  channel: Schema.String,
  user: Schema.String,
});

/**
 * `channel_created`: a public channel was created, with its id inside
 * `channel` (https://docs.slack.dev/reference/events/channel_created).
 * Its id, and who created it (whose token asks Slack first); only
 * `conversations.info`'s answer says what the channel is.
 */
const CreatedEvent = Schema.Struct({
  type: Schema.Literal("channel_created"),
  channel: Schema.Struct({ id: Schema.String, creator: Schema.optional(Schema.String) }),
});

const IdChangedEvent = Schema.Struct({
  type: Schema.Literal("channel_id_changed"),
  old_channel_id: Schema.String,
  new_channel_id: Schema.String,
});

const ArchiveMessage = Schema.Struct({
  type: Schema.Literal("message"),
  subtype: Schema.Literals([
    "channel_archive",
    "group_archive",
    "channel_unarchive",
    "group_unarchive",
  ]),
  channel: Schema.String,
});

const ConvertMessage = Schema.Struct({
  type: Schema.Literal("message"),
  subtype: Schema.Literals(["channel_convert_to_private", "channel_convert_to_public"]),
  channel: Schema.String,
});

const decodeChannelEvent = Schema.decodeUnknownOption(
  Schema.Struct({
    event: Schema.Union([
      ChannelIdEvent,
      RenameEvent,
      MemberEvent,
      CreatedEvent,
      IdChangedEvent,
      ArchiveMessage,
      ConvertMessage,
    ]),
    authorizations: Schema.optional(
      Schema.Array(Schema.Struct({ user_id: Schema.optional(Schema.String) })),
    ),
  }),
);

/**
 * A signed event's channel change, or `None` for any other event. Who
 * left in `channel_left` and `group_left` is the person whose
 * authorization the event came through: Slack sends those to that person
 * alone.
 */
export const channelEventOf = (
  json: unknown,
): Option.Option<SlackChannelEvent | SlackChannelCreated> =>
  decodeChannelEvent(json).pipe(
    Option.flatMap(
      ({ event, authorizations }): Option.Option<SlackChannelEvent | SlackChannelCreated> => {
        if (event.type === "message") {
          if (event.subtype === "channel_convert_to_private") {
            return Option.some({ kind: "madePrivate", slackChannelId: event.channel });
          }
          if (event.subtype === "channel_convert_to_public") {
            // Only a read makes the row public: Slack confirms it there.
            return Option.some({ kind: "madePublic", slackChannelId: event.channel });
          }
          return Option.some({
            kind: "archived",
            slackChannelId: event.channel,
            archived: event.subtype.endsWith("_archive"),
            inPrivate: event.subtype.startsWith("group_"),
          });
        }
        if (event.type === "channel_created") {
          return Option.some({
            kind: "created",
            slackChannelId: event.channel.id,
            ...(event.channel.creator === undefined
              ? {}
              : { creatorSlackUserId: event.channel.creator }),
          });
        }
        const inPrivate = event.type.startsWith("group_");
        switch (event.type) {
          case "channel_rename":
          case "group_rename":
            return Option.some({
              kind: "renamed",
              slackChannelId: event.channel.id,
              name: event.channel.name,
              inPrivate,
            });
          case "member_joined_channel":
          case "member_left_channel":
            return Option.some({
              kind: event.type === "member_joined_channel" ? "memberJoined" : "memberLeft",
              slackChannelId: event.channel,
              slackUserId: event.user,
            });
          case "channel_id_changed":
            return Option.some({
              kind: "idChanged",
              oldChannelId: event.old_channel_id,
              newChannelId: event.new_channel_id,
            });
          case "channel_archive":
          case "group_archive":
          case "channel_unarchive":
          case "group_unarchive":
            return Option.some({
              kind: "archived",
              slackChannelId: event.channel,
              archived: event.type.endsWith("_archive"),
              inPrivate,
            });
          case "channel_deleted":
          case "group_deleted":
            return Option.some({ kind: "deleted", slackChannelId: event.channel, inPrivate });
          case "channel_shared":
          case "channel_unshared":
            return Option.some({
              kind: "shared",
              slackChannelId: event.channel,
              shared: event.type === "channel_shared" || event.is_ext_shared === true,
            });
          default: {
            const userId = authorizations?.[0]?.user_id;
            return userId === undefined
              ? Option.none()
              : Option.some({
                  kind: "memberLeft",
                  slackChannelId: event.channel,
                  slackUserId: userId,
                  inPrivate,
                });
          }
        }
      },
    ),
  );

const decodeEnvelope = Schema.decodeUnknownOption(Schema.Union([UrlVerification, EventCallback]));
const decodeTokensRevoked = Schema.decodeUnknownOption(Schema.Struct({ event: TokensRevoked }));
const decodePersonEvent = Schema.decodeUnknownOption(Schema.Struct({ event: PersonEvent }));

/** The raw user object of an event, kept whole for `slackUsers.ts`. */
const rawUserOf = (json: unknown): unknown =>
  typeof json === "object" &&
  json !== null &&
  "event" in json &&
  typeof json.event === "object" &&
  json.event !== null &&
  "user" in json.event
    ? json.event.user
    : undefined;

const plain = (text: string, status: number) =>
  HttpServerResponse.text(text, { status, headers: { "cache-control": "no-store" } });

/** The answer to every signed event Zeke takes, or does not: 200, with nothing in it. */
const received = plain("", 200);

/**
 * Reads the body, at most {@link slackEventsMaxBodySize}, as bytes: the
 * signature covers the raw body, so nothing may parse it first. `None`
 * for a body over the limit, or one that could not be read.
 */
const readCappedBody = Effect.gen(function* () {
  const request = yield* HttpServerRequest.HttpServerRequest;
  const declared = Number(request.headers["content-length"] ?? "0");
  if (Number.isFinite(declared) && declared > Number(slackEventsMaxBodySize)) {
    return Option.none<Uint8Array>();
  }
  return yield* request.arrayBuffer.pipe(
    Effect.map((buffer) => new Uint8Array(buffer)),
    Effect.provideService(HttpServerRequest.MaxBodySize, slackEventsMaxBodySize),
    Effect.option,
  );
});

const parseJson = (body: Uint8Array): unknown => {
  try {
    return JSON.parse(new TextDecoder().decode(body));
  } catch {
    return undefined;
  }
};

/** `POST /api/slack/events`. */
const slackEvents = Effect.gen(function* () {
  const slack = yield* Slack;
  if (!slack.available) {
    return plain("Not found", 404);
  }
  const request = yield* HttpServerRequest.HttpServerRequest;
  const body = yield* readCappedBody;
  if (Option.isNone(body)) {
    return plain("Too large", 413);
  }
  const signed = yield* slack.isSigned({
    timestamp: request.headers["x-slack-request-timestamp"],
    signature: request.headers["x-slack-signature"],
    body: body.value,
  });
  if (!signed) {
    return plain("Not signed by Slack", 401);
  }
  const json = parseJson(body.value);
  const envelope = decodeEnvelope(json);
  if (Option.isNone(envelope)) {
    return received;
  }
  if (envelope.value.type === "url_verification") {
    return HttpServerResponse.text(JSON.stringify({ challenge: envelope.value.challenge }), {
      contentType: "application/json",
      headers: { "cache-control": "no-store" },
    });
  }
  const teamId = envelope.value.team_id;
  const eventType = envelope.value.event.type;
  // An archive or unarchive comes as a `message` of its subtype: a channel event, worked here.
  if (queuedEventTypes.has(eventType) && Option.isNone(channelEventOf(json))) {
    const { event_id: eventId, event_time: eventTime } = envelope.value;
    const slackChannelId = queuedEventChannelOf(json);
    if (
      eventId === undefined ||
      eventTime === undefined ||
      !Number.isSafeInteger(eventTime) ||
      Option.isNone(slackChannelId)
    ) {
      return received;
    }
    const eventInput = {
      teamId,
      slackChannelId: slackChannelId.value,
      dedupeKey: slackEventDedupeKey(json),
      eventId,
      eventType,
      eventTime,
      payload: json,
    };
    const outcome = yield* slack.receiveEvent(eventInput);
    if (outcome === "failed") {
      // Slack sends an event again after a failure; a stored one is never stored twice.
      return plain("Try again", 503);
    }
    if (
      outcome === "unlinked" &&
      eventType === "message" &&
      dmMessageChannelTypeOf(json) !== null
    ) {
      const candidateSlackUserIds = candidateDmSlackUserIdsOf(json);
      if (candidateSlackUserIds.length > 0) {
        const discovery = yield* slack.discoverUnseenDm({
          teamId,
          slackChannelId: slackChannelId.value,
          candidateSlackUserIds,
          afterLinked: slack.receiveEvent(eventInput).pipe(Effect.map((r) => r !== "failed")),
        });
        if (discovery === "retry") {
          return plain("Try again", 503);
        }
      }
    }
    return received;
  }
  if (eventType === "im_created") {
    const slackChannelId = imCreatedChannelIdOf(json);
    const candidateSlackUserIds = candidateDmSlackUserIdsOf(json);
    if (slackChannelId !== null && candidateSlackUserIds.length > 0) {
      const discovery = yield* slack.discoverUnseenDm({
        teamId,
        slackChannelId,
        candidateSlackUserIds,
      });
      if (discovery === "retry") {
        return plain("Try again", 503);
      }
    }
    return received;
  }
  if (envelope.value.event.type === "tokens_revoked") {
    const revoked = decodeTokensRevoked(json);
    if (Option.isSome(revoked)) {
      const event: TokensRevokedEvent = revoked.value.event;
      // A bot user's revoked token ends the bot alone; the workspace stays.
      yield* tellSlackChangedAfter(
        slack.tokensRevoked(teamId, event.tokens.oauth ?? [], event.tokens.bot ?? []),
      );
    }
  } else if (envelope.value.event.type === "app_uninstalled") {
    yield* tellSlackChangedAfter(
      slack
        .appUninstalled(teamId)
        .pipe(
          Effect.map((workspaceId) =>
            workspaceId === undefined ? [] : [{ workspaceId, linksChanged: true }],
          ),
        ),
    );
  } else if (
    envelope.value.event.type === "file_deleted" ||
    envelope.value.event.type === "file_unshared"
  ) {
    const removed = decodeFileRemovedEvent(json);
    if (Option.isSome(removed)) {
      const rooms = yield* Rooms;
      yield* rooms.inBackground(
        slack.fileRemovedInSlack({
          teamId,
          slackFileId: removed.value.event.file_id,
          kind: removed.value.event.type === "file_deleted" ? "deleted" : "unshared",
        }),
      );
    }
  } else if (
    envelope.value.event.type === "shared_channel_invite_accepted" ||
    envelope.value.event.type === "shared_channel_invite_declined"
  ) {
    const inviteEvent = decodeSharedChannelInviteEvent(json);
    if (Option.isSome(inviteEvent)) {
      const event = inviteEvent.value.event;
      // When `approval_required: true`, the recipient accepted but admin approval
      // is still pending; keep waiting until `channel_shared` confirms approval
      // (so a later admin `shared_channel_invite_declined` is not ignored).
      if (event.type === "shared_channel_invite_accepted" && event.approval_required === true) {
        return received;
      }
      const slackInviteId = event.invite?.id;
      const slackChannelId =
        typeof event.channel === "string"
          ? event.channel
          : (event.channel?.id ?? event.invite?.channel?.id);
      yield* tellSlackChangedAfter(
        slack.sharedInviteResolved({
          teamId,
          ...(slackInviteId === undefined ? {} : { slackInviteId }),
          ...(slackChannelId === undefined ? {} : { slackChannelId }),
          outcome: event.type === "shared_channel_invite_accepted" ? "accepted" : "declined",
        }),
      );
    }
  } else if (
    envelope.value.event.type === "user_change" ||
    envelope.value.event.type === "team_join"
  ) {
    const changed = decodePersonEvent(json);
    if (Option.isSome(changed)) {
      yield* tellSlackChangedAfter(
        slack
          .personChanged(teamId, rawUserOf(json))
          .pipe(
            Effect.map((workspaceIds) =>
              workspaceIds.map((workspaceId) => ({ workspaceId, linksChanged: false })),
            ),
          ),
      );
    }
  } else {
    const channelEvent = channelEventOf(json);
    if (Option.isSome(channelEvent)) {
      yield* tellSlackChangedAfter(
        slack.channelChanged(teamId, channelEvent.value, envelope.value.event_time ?? null),
      );
    }
  }
  return received;
});

/**
 * The one answer for every icon that is not served: the plain 404 of any
 * unknown address, so a token that does not exist, one retired, one of a
 * member removed or without a picture, and every token while
 * `SLACK_BOT=off` all look alike, and alike to an address never served.
 */
const iconNotFound = () => HttpServerResponse.text("Not found", { status: 404 });

/**
 * The headers of an icon: its kind, read from its bytes; `nosniff`; a
 * policy that runs nothing; readable by any site (Slack fetches it, and a
 * Slack client may show it from Slack's address or ours); kept a day by
 * anyone, the token's picture never changing. No cookie is ever set here.
 */
const iconHeaders = {
  "x-content-type-options": "nosniff",
  "content-security-policy": "default-src 'none'; sandbox",
  "cross-origin-resource-policy": "cross-origin",
  "cache-control": slackIconCacheControl,
};

/**
 * `GET /api/slack/icons/<token>` (and `HEAD`, the same with no body):
 * the picture of a Zeke Sync bot post's author (`slack/slackIcons.ts`).
 * Public: Slack fetches it with no credentials, so it never asks `Auth`.
 * Nothing here logs or answers the token.
 */
const slackIcon = (token: string) =>
  Effect.gen(function* () {
    const icon = yield* (yield* Slack).icon(token);
    if (Option.isNone(icon)) {
      return iconNotFound();
    }
    return HttpServerResponse.uint8Array(icon.value.bytes, {
      status: 200,
      contentType: fileContentTypes[icon.value.kind],
      headers: iconHeaders,
    });
  });

/**
 * The answer to `HEAD`: `GET`'s status and headers (its content type and
 * length among them), with no body. An icon's `HEAD` takes the same
 * checks, and the same cache read or picture fetch, as its `GET`, in case
 * Slack or a proxy asks it first (untried).
 */
const withoutBody = (answer: HttpServerResponse.HttpServerResponse) => {
  const body = answer.body;
  const headers: Record<string, string> = { ...answer.headers };
  const contentType: unknown = Reflect.get(body, "contentType");
  const contentLength: unknown = Reflect.get(body, "contentLength");
  if (typeof contentType === "string") {
    headers["content-type"] = contentType;
  }
  if (typeof contentLength === "number") {
    headers["content-length"] = String(contentLength);
  }
  return HttpServerResponse.empty({ status: answer.status, headers });
};

/** Whether a request path is one of the Slack routes outside `/api/workspaces`. */
export const isSlackPath = (pathname: string) =>
  pathname.startsWith(slackIconsPathPrefix) ||
  pathname === slackConnectFinishPath ||
  pathname === slackOAuthCallbackPath ||
  pathname === slackCallbackScriptPath ||
  pathname === slackEventsPath;

/**
 * Answers a request whose path {@link isSlackPath} accepted. A method these
 * routes do not serve is a 404, like every unknown route.
 */
export const handleSlackRequest = Effect.gen(function* () {
  const request = yield* HttpServerRequest.HttpServerRequest;
  const { pathname } = new URL(request.originalUrl);
  if (pathname === slackEventsPath && request.method === "POST") {
    return yield* slackEvents;
  }
  if (pathname === slackConnectFinishPath && request.method === "POST") {
    return yield* answerFailures(finishConnect);
  }
  if (pathname === slackOAuthCallbackPath && request.method === "GET") {
    return yield* oauthCallback;
  }
  if (pathname === slackCallbackScriptPath && request.method === "GET") {
    return slackCallbackScriptResponse();
  }
  if (pathname.startsWith(slackIconsPathPrefix)) {
    const token = slackIconTokenOf(pathname);
    const method = request.method;
    const answer =
      (method === "GET" || method === "HEAD") && token !== undefined
        ? yield* answerFailures(slackIcon(token))
        : iconNotFound();
    return method === "HEAD" ? withoutBody(answer) : answer;
  }
  return HttpServerResponse.text("Not found", { status: 404 });
});
