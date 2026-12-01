import type { TokensRevokedEvent } from "@slack/types";
import {
  FinishSlackConnectRequest,
  InvalidWorkspaceRequest,
  SlackConnection,
  SlackConnectFinished,
  slackConnectFinishPath,
  SlackConnectStarted,
  slackEventsPath,
  slackOAuthCallbackPath,
  StartSlackConnectRequest,
} from "@zeke/shared";
import { Effect, Option, Schema } from "effect";
import * as HttpServerRequest from "effect/http/HttpServerRequest";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import { Auth } from "../Auth.ts";
import {
  answerFailures,
  decodeJsonBody,
  privateResponse,
  requireJsonContentType,
} from "../jsonRoutes.ts";
import { Rooms } from "../Rooms.ts";
import { signedInMember } from "../signedInRequests.ts";
import { Slack } from "../Slack.ts";
import { tellSlackChanged } from "../tellRooms.ts";
import {
  slackCallbackPage,
  slackCallbackScriptPath,
  slackCallbackScriptResponse,
} from "./callbackPage.ts";
import { slackEventsMaxBodySize } from "./slackSignature.ts";

/**
 * The Slack bridge's routes:
 *
 * - Under `/api/workspaces/<id>` (`workspaceRoutes.ts` matches them):
 *   `GET slack`, the workspace's `SlackConnection` for any member;
 *   `POST slack/connect` with `StartSlackConnectRequest`, an owner's or
 *   admin's, answering Slack's authorize address; `POST slack/disconnect`,
 *   an owner's or admin's, answering the connection after it. Sign-in,
 *   then membership, then the body, then the role (in `@zeke/db`), as
 *   every workspace route.
 * - `POST /api/slack/connect/finish` with `FinishSlackConnectRequest` and
 *   the starter's own session: answers `SlackConnectFinished`.
 * - `GET /api/slack/oauth/callback`: where Slack sends the browser back
 *   (`callbackPage.ts`), and its script.
 * - `POST /api/slack/events`: Slack's events. The body is capped
 *   ({@link slackEventsMaxBodySize}), its signature and timestamp checked
 *   before anything parses it, then `url_verification` is answered, and of
 *   the `event_callback`s only `tokens_revoked` and `app_uninstalled` do
 *   anything, in the background after the answer. Every other event is
 *   answered 200 and not stored. It never asks `Auth`.
 *
 * Every change tells the workspace's room `SlackChanged`. Nothing here
 * ever logs or answers a token, a code, a name or an id.
 */

const encodeConnection = HttpServerResponse.schemaJson(SlackConnection);
const encodeStarted = HttpServerResponse.schemaJson(SlackConnectStarted);
const encodeFinished = HttpServerResponse.schemaJson(SlackConnectFinished);

const invalidStartRequest = new InvalidWorkspaceRequest({
  message:
    'Send JSON like { "purpose": "workspace", "desktopBuild": "installed" | "development" }.',
});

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
    const { revokeTokens } = yield* slack.disconnect(member);
    yield* (yield* Rooms).inBackground(revokeTokens);
    yield* tellSlackChanged(member.workspaceId);
    return yield* encodeConnection(yield* slack.connection(member), privateResponse);
  });

/**
 * The route for a path under `/api/workspaces/<id>/slack`, `item` being
 * the segment after `slack`, or `undefined` when there is none.
 */
export const routeWorkspaceSlack = (
  method: string,
  rawWorkspaceId: string,
  item: string | undefined,
) => {
  if (item === undefined) {
    return method === "GET" ? answerFailures(getConnection(rawWorkspaceId)) : undefined;
  }
  if (item === "connect") {
    return method === "POST" ? answerFailures(startConnect(rawWorkspaceId)) : undefined;
  }
  if (item === "disconnect") {
    return method === "POST" ? answerFailures(disconnect(rawWorkspaceId)) : undefined;
  }
  return undefined;
};

/** `POST /api/slack/connect/finish`. */
const finishConnect = Effect.gen(function* () {
  const user = yield* (yield* Auth).currentUser;
  const body = yield* decodeJsonBody(FinishSlackConnectRequest, invalidFinishRequest);
  const finished = yield* (yield* Slack).finish(user, body.code);
  yield* tellSlackChanged(finished.workspaceId);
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
  event: Schema.Struct({ type: Schema.String }),
});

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

const decodeEnvelope = Schema.decodeUnknownOption(Schema.Union([UrlVerification, EventCallback]));
const decodeTokensRevoked = Schema.decodeUnknownOption(Schema.Struct({ event: TokensRevoked }));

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
  const rooms = yield* Rooms;
  /** Tells each changed workspace's room, in the background, after the answer. */
  const thenTell = (work: Effect.Effect<ReadonlyArray<string>, unknown>) =>
    rooms.inBackground(
      work.pipe(
        Effect.flatMap((workspaceIds) =>
          Effect.forEach(
            workspaceIds,
            (workspaceId) => rooms.tell(workspaceId, { kind: "SlackChanged" }),
            {
              discard: true,
            },
          ),
        ),
        // The service logged the failure; Slack's later calls heal it.
        Effect.catch(() => Effect.void),
      ),
    );
  if (envelope.value.event.type === "tokens_revoked") {
    const revoked = decodeTokensRevoked(json);
    if (Option.isSome(revoked)) {
      const event: TokensRevokedEvent = revoked.value.event;
      yield* thenTell(slack.tokensRevoked(teamId, event.tokens.oauth ?? []));
    }
  } else if (envelope.value.event.type === "app_uninstalled") {
    yield* thenTell(
      slack
        .appUninstalled(teamId)
        .pipe(Effect.map((workspaceId) => (workspaceId === undefined ? [] : [workspaceId]))),
    );
  }
  return received;
});

/** Whether a request path is one of the Slack routes outside `/api/workspaces`. */
export const isSlackPath = (pathname: string) =>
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
  return HttpServerResponse.text("Not found", { status: 404 });
});
