import type { ChannelAccess, ChannelMessage } from "@zeke/db";
import {
  InvalidWorkspaceRequest,
  MessageLinkPreviewsChanged,
  RemoveLinkPreviewRequest,
  ShowLinkPreviewsRequest,
} from "@zeke/shared/Server";
import {
  linkPreviewUrlsOf,
  type LinkPreviewPicture,
  maxLinkPreviewsPerMessage,
} from "@zeke/shared/linkPreviewRules";
import { fileContentTypes } from "@zeke/shared/messageFileRules";
import { Effect, Option } from "effect";
import type * as HttpServerRequest from "effect/http/HttpServerRequest";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import { downloadHeaders } from "./files/fileBodies.ts";
import { answerFailures, decodeJsonBody, privateResponse } from "./jsonRoutes.ts";
import { LinkPreviews, pagesToReadOf } from "./LinkPreviews.ts";
import { fileNotFound } from "./MessageFiles.ts";
import { Messages } from "./Messages.ts";
import { readAnswerByPosition, toMessage } from "./messageWire.ts";
import { Rooms } from "./Rooms.ts";
import { signedInAccess } from "./signedInRequests.ts";
import { tellLinkPreviewsChanged } from "./tellRooms.ts";

/**
 * The link preview routes under
 * `/api/workspaces/<id>/channels/<channelId>/messages/<messageId>/link-previews`
 * (`routeMessages` in `messageRoutes.ts` hands them over), and the hook a
 * send and an edit call after their write ({@link readLinkPreviewsLater}).
 *
 * - `POST remove` with `{ "url": "…" }`, and `POST show` with `{}`,
 *   optionally `?positions=1`: the author's "Remove preview" and "Show
 *   previews". Answers `MessageLinkPreviewsChanged`; a change tells the
 *   room a quiet `MessagesChanged`, as a reaction does. Nothing goes to
 *   Slack. Refusals: 404 `MessageNotFound`; 403
 *   `WorkspaceActionNotAllowed` with one of `linkPreviewRefusals` (someone
 *   else's message, owners and admins too; a message from Slack; a
 *   history line), or the send's "join first"; a bad body 400.
 * - `GET <position>/image` and `GET <position>/icon`: the picture,
 *   fetched by the server (`LinkPreviews.picture`), answered with its
 *   kind read from its bytes and the downloads' headers (`nosniff`, a
 *   sandboxing policy, kept by no cache: access can end), or the one 404
 *   `FileNotFound` for anything not shown or that cannot be served.
 */

const encodeMessageLinkPreviewsChanged = HttpServerResponse.schemaJson(MessageLinkPreviewsChanged);

/**
 * After a send or an edit: when the message's text has a link that may
 * get a preview, reads the pages it needs in the background
 * (`LinkPreviews.readPages`, which asks the database what is stored:
 * never read, lost, or expired), so the answer never waits for them. A
 * message from Slack has Slack's unfurls and reads nothing. A message
 * that kept no preview (in someone's notes) costs the one statement of
 * `findLinkPreviewWork`, which finds nothing stored to read: what the
 * answer shows cannot tell, since a lost read shows no preview either.
 */
export const readLinkPreviewsLater = (access: ChannelAccess, message: ChannelMessage) =>
  Effect.gen(function* () {
    if (
      message.fromSlack ||
      message.deletedAt !== null ||
      linkPreviewUrlsOf(message.text).length === 0
    ) {
      return;
    }
    const previews = yield* LinkPreviews;
    const rooms = yield* Rooms;
    yield* rooms.inBackground(previews.readPages(pagesToReadOf(access, message), rooms));
  });

const invalidRemovePreviewRequest = new InvalidWorkspaceRequest({
  message:
    'Send JSON like { "url": "…" } naming the link whose preview goes, as the preview names it.',
});

const invalidShowPreviewsRequest = new InvalidWorkspaceRequest({
  message: "Send an empty JSON object, {}.",
});

/**
 * `POST …/messages/<messageId>/link-previews/remove` with `{ "url": "…" }`
 * (`url`), and `POST …/link-previews/show` with `{}` (`url` `null`, read
 * by {@link showLinkPreviews}), optionally `?positions=1`: the author's
 * "Remove preview" and "Show previews". Answers
 * `MessageLinkPreviewsChanged`; a change tells the room a quiet
 * `MessagesChanged`, as a reaction does. Nothing goes to Slack.
 */
const setLinkPreviewRemoved = (
  rawWorkspaceId: string,
  rawChannelId: string,
  rawMessageId: string,
  readUrl: Effect.Effect<
    string | null,
    InvalidWorkspaceRequest,
    HttpServerRequest.HttpServerRequest
  >,
) =>
  Effect.gen(function* () {
    const access = yield* signedInAccess(rawWorkspaceId, rawChannelId);
    const byPosition = yield* readAnswerByPosition;
    const url = yield* readUrl;
    const set = yield* (yield* Messages).setLinkPreviewRemoved(access, {
      messageId: rawMessageId,
      url,
    });
    if (set.change !== null) {
      yield* tellLinkPreviewsChanged(access, set.change);
    }
    return yield* encodeMessageLinkPreviewsChanged(
      { _tag: "MessageLinkPreviewsChanged", message: toMessage(set.message, byPosition) },
      privateResponse,
    );
  });

/** The body of Remove preview: the link whose preview goes. */
const removedUrl = decodeJsonBody(RemoveLinkPreviewRequest, invalidRemovePreviewRequest).pipe(
  Effect.map((body) => body.url),
);

/** The body of Show previews: `{}`, which names no link. */
const showLinkPreviews = decodeJsonBody(ShowLinkPreviewsRequest, invalidShowPreviewsRequest).pipe(
  Effect.as(null),
);

/** A preview's position as the path writes it: a whole number below `maxLinkPreviewsPerMessage`. */
const readPosition = (raw: string) => {
  if (!/^(0|[1-9][0-9]{0,2})$/.test(raw)) {
    return undefined;
  }
  const position = Number(raw);
  return position < maxLinkPreviewsPerMessage ? position : undefined;
};

/**
 * `GET …/messages/<messageId>/link-previews/<position>/image` (or `icon`):
 * the picture, fetched by the server (`LinkPreviews.picture`), answered
 * with its kind read from its bytes and the downloads' headers (`nosniff`,
 * a sandboxing policy, kept by no cache: access can end), or the one 404
 * `FileNotFound` for anything not shown or that cannot be served.
 */
const linkPreviewPicture = (
  rawWorkspaceId: string,
  rawChannelId: string,
  rawMessageId: string,
  rawPosition: string,
  picture: LinkPreviewPicture,
) =>
  Effect.gen(function* () {
    const access = yield* signedInAccess(rawWorkspaceId, rawChannelId);
    const position = readPosition(rawPosition);
    if (position === undefined) {
      return yield* fileNotFound;
    }
    const found = yield* (yield* LinkPreviews).picture(
      access,
      { messageId: rawMessageId, position, picture },
      yield* Rooms,
    );
    if (Option.isNone(found)) {
      return yield* fileNotFound;
    }
    return HttpServerResponse.uint8Array(found.value.bytes, {
      status: 200,
      contentType: fileContentTypes[found.value.kind],
      headers: downloadHeaders,
    });
  });

/**
 * The route for `method` on `…/messages/<messageId>/link-previews` and
 * the paths under it (`rest`, the segments after `link-previews`), with
 * its failures answered, or `undefined` when there is none.
 */
export const routeLinkPreviews = (
  method: string,
  rawWorkspaceId: string,
  rawChannelId: string,
  messageId: string,
  rest: ReadonlyArray<string>,
) => {
  const [first, second, ...beyond] = rest;
  if ((first === "remove" || first === "show") && second === undefined && method === "POST") {
    return answerFailures(
      setLinkPreviewRemoved(
        rawWorkspaceId,
        rawChannelId,
        messageId,
        first === "remove" ? removedUrl : showLinkPreviews,
      ),
    );
  }
  if (
    first !== undefined &&
    (second === "image" || second === "icon") &&
    beyond.length === 0 &&
    method === "GET"
  ) {
    return answerFailures(
      linkPreviewPicture(rawWorkspaceId, rawChannelId, messageId, first, second),
    );
  }
  return undefined;
};
