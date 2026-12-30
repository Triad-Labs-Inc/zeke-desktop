import type { RetentionEstimate } from "@zeke/db";
import {
  Channel,
  InvalidWorkspaceRequest,
  MessageRetentionEstimate,
  SetChannelMessageRetentionRequest,
  SetWorkspaceMessageRetentionRequest,
  Workspace,
} from "@zeke/shared/Server";
import { isRetentionChoice } from "@zeke/shared/messageRetention";
import { Effect } from "effect";
import * as HttpServerRequest from "effect/http/HttpServerRequest";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import { toChannel } from "./channelLists.ts";
import { Channels } from "./Channels.ts";
import { answerFailures, decodeJsonBody, privateResponse, toWorkspace } from "./jsonRoutes.ts";
import { signedInAccess, signedInMember } from "./signedInRequests.ts";
import { tellChannelRenamed, tellNotesChanged } from "./tellRooms.ts";
import { Workspaces } from "./Workspaces.ts";

/**
 * The routes of "Keep messages", for a workspace and for a channel: the
 * header of `MessageRetentionRoutes.ts` in `@zeke/shared` says what each
 * answers, `@zeke/db`'s `messageRetention.ts` the rules. They check in the
 * routes' one order: sign-in, membership, the channel check, then the body
 * or the query, then the role inside the operation.
 *
 * - `PUT <workspace>/message-retention` and its `GET …/estimate?keep=`.
 * - `PUT channels/<channelId>/message-retention` and its
 *   `GET …/estimate?keep=`.
 */

const encodeWorkspace = HttpServerResponse.schemaJson(Workspace);
const encodeChannel = HttpServerResponse.schemaJson(Channel);
const encodeEstimate = HttpServerResponse.schemaJson(MessageRetentionEstimate);

const invalidWorkspaceRequest = new InvalidWorkspaceRequest({
  message: 'Send JSON like { "keep": "90d" }: forever, 2y, 1y, 6m, 90d, 30d or 7d.',
});

const invalidChannelRequest = new InvalidWorkspaceRequest({
  message:
    'Send JSON like { "keep": "90d" }: forever, 2y, 1y, 6m, 90d, 30d or 7d, or null to follow the workspace.',
});

const invalidEstimateRequest = new InvalidWorkspaceRequest({
  message: "Ask with ?keep= and one of forever, 2y, 1y, 6m, 90d, 30d or 7d.",
});

/** The `keep` of an estimate's query, else 400 `InvalidWorkspaceRequest`. */
const keepOfQuery = Effect.gen(function* () {
  const request = yield* HttpServerRequest.HttpServerRequest;
  const keep = new URL(request.originalUrl).searchParams.getAll("keep");
  const [only] = keep;
  if (keep.length !== 1 || !isRetentionChoice(only)) {
    return yield* invalidEstimateRequest;
  }
  return only;
});

const estimateResponse = (estimate: RetentionEstimate) =>
  encodeEstimate({ _tag: "MessageRetentionEstimate", ...estimate }, privateResponse);

/** `PUT /api/workspaces/<id>/message-retention`. */
const setWorkspaceRetention = (rawWorkspaceId: string) =>
  Effect.gen(function* () {
    const member = yield* signedInMember(rawWorkspaceId);
    const body = yield* decodeJsonBody(
      SetWorkspaceMessageRetentionRequest,
      invalidWorkspaceRequest,
    );
    const set = yield* (yield* Workspaces).setMessageRetention(member, body.keep);
    if (set.changed) {
      // Nobody's channels changed: everyone's apps load the workspaces
      // again, as for "Show link previews", and the channel lists answer
      // what each channel now keeps the next time they load.
      yield* tellNotesChanged(member, [], { membersChanged: true });
    }
    return yield* encodeWorkspace(toWorkspace(set.workspace), privateResponse);
  });

/** `GET /api/workspaces/<id>/message-retention/estimate?keep=`. */
const estimateWorkspaceRetention = (rawWorkspaceId: string) =>
  Effect.gen(function* () {
    const member = yield* signedInMember(rawWorkspaceId);
    const keep = yield* keepOfQuery;
    return yield* estimateResponse(
      yield* (yield* Workspaces).estimateMessageRetention(member, keep),
    );
  });

/** `PUT /api/workspaces/<id>/channels/<channelId>/message-retention`. */
const setChannelRetention = (rawWorkspaceId: string, rawChannelId: string) =>
  Effect.gen(function* () {
    const access = yield* signedInAccess(rawWorkspaceId, rawChannelId);
    const body = yield* decodeJsonBody(SetChannelMessageRetentionRequest, invalidChannelRequest);
    const set = yield* (yield* Channels).setMessageRetention(access, body.keep);
    if (set.changed) {
      // The channel's people load their channel lists again, as for a
      // rename.
      yield* tellChannelRenamed(access);
    }
    return yield* encodeChannel(toChannel(set.channel), privateResponse);
  });

/** `GET /api/workspaces/<id>/channels/<channelId>/message-retention/estimate?keep=`. */
const estimateChannelRetention = (rawWorkspaceId: string, rawChannelId: string) =>
  Effect.gen(function* () {
    const access = yield* signedInAccess(rawWorkspaceId, rawChannelId);
    const keep = yield* keepOfQuery;
    return yield* estimateResponse(yield* (yield* Channels).estimateMessageRetention(access, keep));
  });

/**
 * The workspace's route for `method` and the segments after
 * `<id>/message-retention`, or `undefined` when there is none.
 */
export const routeWorkspaceRetention = (
  method: string,
  workspaceId: string,
  segments: ReadonlyArray<string>,
) => {
  if (segments.length === 0) {
    return method === "PUT" ? answerFailures(setWorkspaceRetention(workspaceId)) : undefined;
  }
  if (segments.length === 1 && segments[0] === "estimate") {
    return method === "GET" ? answerFailures(estimateWorkspaceRetention(workspaceId)) : undefined;
  }
  return undefined;
};

/**
 * A channel's route for `method` and the segments after
 * `channels/<channelId>/message-retention`, or `undefined` when there is
 * none.
 */
export const routeChannelRetention = (
  method: string,
  workspaceId: string,
  channelId: string,
  segments: ReadonlyArray<string>,
) => {
  if (segments.length === 0) {
    return method === "PUT"
      ? answerFailures(setChannelRetention(workspaceId, channelId))
      : undefined;
  }
  if (segments.length === 1 && segments[0] === "estimate") {
    return method === "GET"
      ? answerFailures(estimateChannelRetention(workspaceId, channelId))
      : undefined;
  }
  return undefined;
};
