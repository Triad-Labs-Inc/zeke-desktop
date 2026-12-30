import {
  ChannelNotifySaved,
  InvalidWorkspaceRequest,
  SetChannelNotifyRequest,
} from "@zeke/shared/Server";
import { Effect } from "effect";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import { answerFailures, decodeJsonBody, privateResponse } from "./jsonRoutes.ts";
import { NotificationSettings } from "./NotificationSettings.ts";
import { Push } from "./Push.ts";
import { signedInAccess } from "./signedInRequests.ts";
import { tellChannelNotifyChanged } from "./tellRooms.ts";

/**
 * `PUT /api/workspaces/<id>/channels/<channelId>/notification-setting`
 * with `{ "setting": "usual" | "all" | "mentions" | "nothing" }`: sets the
 * person's own notification setting for the channel or conversation and
 * answers `ChannelNotifySaved` with the setting stored. It checks as every
 * channel route does: sign-in, membership, the channel, then the body.
 * Someone who only sees a public channel, not being in it, gets 403
 * `WorkspaceActionNotAllowed`. The person's own connections then hear
 * `ChannelNotifyChanged`, so their other computers follow, and their
 * phones get the badge it may change (`Push.readMoved`).
 */

const encodeChannelNotifySaved = HttpServerResponse.schemaJson(ChannelNotifySaved);

const invalidChannelNotifyRequest = new InvalidWorkspaceRequest({
  message: 'Send JSON like { "setting": "usual" | "all" | "mentions" | "nothing" }.',
});

const setChannelNotify = (rawWorkspaceId: string, rawChannelId: string) =>
  Effect.gen(function* () {
    const access = yield* signedInAccess(rawWorkspaceId, rawChannelId);
    const body = yield* decodeJsonBody(SetChannelNotifyRequest, invalidChannelNotifyRequest);
    const setting = yield* (yield* NotificationSettings).setForChannel(access, body.setting);
    yield* tellChannelNotifyChanged(access, setting);
    // Muting a conversation, or no longer, changes what it adds to the badge.
    yield* (yield* Push).readMoved(access.userId);
    return yield* encodeChannelNotifySaved(
      { _tag: "ChannelNotifySaved", channelId: access.channelId, setting },
      privateResponse,
    );
  });

/** The route for `method` on `…/channels/<channelId>/notification-setting`, or `undefined`. */
export const routeChannelNotify = (method: string, rawWorkspaceId: string, rawChannelId: string) =>
  method === "PUT" ? answerFailures(setChannelNotify(rawWorkspaceId, rawChannelId)) : undefined;
