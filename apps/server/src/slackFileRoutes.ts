import { WorkspaceActionNotAllowed } from "@zeke/shared";
import { slackFilesPerMessage } from "@zeke/shared/slackFiles";
import { Effect } from "effect";
import * as HttpServerRequest from "effect/http/HttpServerRequest";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import { contentDispositionOf, downloadHeaders } from "./files/fileBodies.ts";
import { answerFailures } from "./jsonRoutes.ts";
import { fileNotFound } from "./MessageFiles.ts";
import { signedInAccess } from "./signedInRequests.ts";
import { exactLength } from "./slack/slackApi.ts";
import { Slack } from "./Slack.ts";

/**
 * The download of a Slack file left in Slack, at
 * `GET /api/workspaces/<id>/channels/<channelId>/messages/<messageId>/slack-files/<position>/download`;
 * `routeMessages` in `messageRoutes.ts` hands it `slack-files`. The bytes
 * stream from Slack's file host to the person and are stored nowhere
 * (`slack/slackFileDownloads.ts` says how they are read).
 *
 * The checks, in the channel routes' order: sign-in, `Workspaces.memberOf`,
 * `Channels.accessTo` (so a channel the person may not see is the one
 * `ChannelNotFound` before anything about a file); then a request a page
 * of another site made (`sec-fetch-site: cross-site`, which a browser
 * sends and the desktop app's main process never does) is refused, since a
 * cookie also signs a request in and a `GET` needs no preflight; then the
 * message id and the position, read strictly; then the file. Every file
 * the person may not download is the one 404 `FileNotFound` body. Nobody
 * connected to Slack able to read it is 409 `SlackFileUnreachable`; Slack
 * asking to wait, or out of reach, 429 `SlackFileTryLater` with
 * `retryAfterSeconds`.
 *
 * The answer: always `application/octet-stream` as an attachment, whatever
 * Slack says the file is, under its stored name (`contentDispositionOf`),
 * with the download headers every file shares (`downloadHeaders`), the
 * size `files.info` said as its `content-length`, which the body is held
 * to exactly (`exactLength`: more or fewer bytes and the stream errors),
 * and `accept-ranges: none`: a byte range would mean asking Slack for one,
 * left for later. The body is never buffered and has no deadline: a
 * deploy that replaces the Worker meanwhile cuts it, and the app's Try
 * again starts it over.
 *
 * Nothing here logs a file's name, an id or an address.
 */

/** A page of another site asked: the person's cookie is not reason enough to read Slack. */
const crossSiteRefused = new WorkspaceActionNotAllowed({
  message: "A Slack file is downloaded from the Zeke app, not from another site's page.",
});

/** A message id as the server writes them: a UUID, any case. */
const uuidShape = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** A file's place among a Slack message's files: one digit, below `slackFilesPerMessage`. */
const positionOf = (raw: string): number | undefined => {
  if (!/^[0-9]$/.test(raw)) {
    return undefined;
  }
  const position = Number(raw);
  return position < slackFilesPerMessage ? position : undefined;
};

const downloadSlackFile = (
  rawWorkspaceId: string,
  rawChannelId: string,
  messageId: string,
  rawPosition: string,
) =>
  Effect.gen(function* () {
    const access = yield* signedInAccess(rawWorkspaceId, rawChannelId);
    const request = yield* HttpServerRequest.HttpServerRequest;
    if ((request.headers["sec-fetch-site"] ?? "").trim().toLowerCase() === "cross-site") {
      return yield* crossSiteRefused;
    }
    const position = positionOf(rawPosition);
    if (!uuidShape.test(messageId) || position === undefined) {
      return yield* fileNotFound;
    }
    const file = yield* (yield* Slack).downloadFile(access, { messageId, position });
    return HttpServerResponse.raw(exactLength(file.body, file.size), {
      status: 200,
      headers: {
        ...downloadHeaders,
        "content-type": "application/octet-stream",
        "content-disposition": contentDispositionOf("attachment", file.name),
        "content-length": String(file.size),
        "accept-ranges": "none",
      },
    });
  });

/**
 * The route for `method` on `…/messages/<messageId>/slack-files/…`
 * (`rest`, the segments after `slack-files`, not yet decoded), with its
 * failures answered, or `undefined` when there is none.
 */
export const routeSlackFiles = (
  method: string,
  rawWorkspaceId: string,
  rawChannelId: string,
  messageId: string,
  rest: ReadonlyArray<string>,
) => {
  const [rawPosition, action, ...beyond] = rest;
  if (rawPosition === undefined || action !== "download" || beyond.length > 0 || method !== "GET") {
    return undefined;
  }
  return answerFailures(downloadSlackFile(rawWorkspaceId, rawChannelId, messageId, rawPosition));
};
