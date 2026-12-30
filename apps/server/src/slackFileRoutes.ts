import { DownloadingTooFast, WorkspaceActionNotAllowed } from "@zeke/shared/Server";
import { downloadingTooFastSentence } from "@zeke/shared/slackFiles";
import { Effect } from "effect";
import * as HttpServerRequest from "effect/http/HttpServerRequest";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import { contentDispositionOf, downloadHeaders, whenStreamEnds } from "./files/fileBodies.ts";
import { answerFailures } from "./jsonRoutes.ts";
import { fileNotFound } from "./MessageFiles.ts";
import { signedInAccess } from "./signedInRequests.ts";
import { exactLength } from "./slack/slackApi.ts";
import { Rooms } from "./Rooms.ts";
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
 * `ChannelNotFound` before anything about a file); then a request any
 * other page made is refused (`isOwnRequest`: a `sec-fetch-site` other
 * than `same-origin` or `none`, which a browser sends and the desktop
 * app's main process never does), since a cookie also signs a request in
 * and a `GET` needs no preflight; then the position, read as digits;
 * then the person's limits, counted by the workspace's room
 * (`Rooms.admitSlackDownload`: at most `slackDownloadStartLimit` starts a
 * minute and one download of a file at a time, else 429
 * `DownloadingTooFast`), released when the stream ends, is cancelled, or
 * fails before it starts; then the file (the message id's shape and the
 * position's range are the database's checks). Every file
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

/** Too many starts in a minute, or this file already on its way for the person. */
const downloadingTooFast = new DownloadingTooFast({
  message: downloadingTooFastSentence,
});

/** Another page asked: the person's cookie is not reason enough to read Slack. */
const crossSiteRefused = new WorkspaceActionNotAllowed({
  message: "A Slack file is downloaded from the Zeke app, not from another page.",
});

/**
 * Whether a request came from no other page: without `sec-fetch-site`
 * (the desktop app's main process, with its bearer token), or with
 * `same-origin` or `none` (typed in or opened by the person). `same-site`
 * is refused as well as `cross-site`: another host of the same site is
 * still another page.
 */
const isOwnRequest = (secFetchSite: string | undefined) => {
  if (secFetchSite === undefined) {
    return true;
  }
  const site = secFetchSite.trim().toLowerCase();
  return site === "same-origin" || site === "none";
};

/**
 * A file's place among a Slack message's files, as digits: the range,
 * like the message id's shape, is `findSlackFileToDownload`'s to check.
 */
const positionOf = (raw: string): number | undefined =>
  /^\d+$/.test(raw) ? Number(raw) : undefined;

const downloadSlackFile = (
  rawWorkspaceId: string,
  rawChannelId: string,
  messageId: string,
  rawPosition: string,
) =>
  Effect.gen(function* () {
    const access = yield* signedInAccess(rawWorkspaceId, rawChannelId);
    const request = yield* HttpServerRequest.HttpServerRequest;
    if (!isOwnRequest(request.headers["sec-fetch-site"])) {
      return yield* crossSiteRefused;
    }
    const position = positionOf(rawPosition);
    if (position === undefined) {
      return yield* fileNotFound;
    }
    // One start counted, and one download of this file at a time, per
    // person, before Slack is asked (`live/slackDownloadLimits.ts`).
    const rooms = yield* Rooms;
    const lease = {
      userId: access.userId,
      // The database reads the UUID in any case: one file, one key.
      fileKey: `${access.channelId} ${messageId.toLowerCase()} ${position}`,
      leaseId: crypto.randomUUID(),
    };
    if (!(yield* rooms.admitSlackDownload(access.workspaceId, lease))) {
      return yield* downloadingTooFast;
    }
    const release = rooms.releaseSlackDownload(access.workspaceId, lease);
    const file = yield* (yield* Slack)
      .downloadFile(access, { messageId, position })
      .pipe(Effect.onError(() => release));
    // The lease ends with the stream, ended or cancelled. Inside the
    // length check, so a stream it errors ends it too, and outside nothing
    // else, so a Worker still sees a `FixedLengthStream` and sends its
    // length.
    const body = whenStreamEnds(file.body, () => Effect.runPromise(release));
    return HttpServerResponse.raw(exactLength(body, file.size), {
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
