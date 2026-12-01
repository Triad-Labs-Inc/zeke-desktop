import type { TokensRevokedEvent } from "@slack/types";
import {
  FinishSlackConnectRequest,
  InvalidWorkspaceRequest,
  MatchSlackPersonRequest,
  SlackConnection,
  SlackConnectFinished,
  slackConnectFinishPath,
  SlackConnectStarted,
  slackEventsPath,
  slackOAuthCallbackPath,
  SlackPeoplePage,
  slackPeoplePageSize,
  slackPeopleQueryMaxLength,
  slackPeopleReloadMaxSize,
  SlackPersonMatched,
  StartSlackConnectRequest,
} from "@zeke/shared";
import { Effect, Option, Schema } from "effect";
import * as HttpServerRequest from "effect/http/HttpServerRequest";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import { Auth } from "../Auth.ts";
import {
  answerFailures,
  decodeJsonBody,
  decodeSegment,
  privateResponse,
  requireJsonContentType,
} from "../jsonRoutes.ts";
import { signedInMember } from "../signedInRequests.ts";
import { Slack } from "../Slack.ts";
import { tellSlackChanged, tellSlackChangedAfter } from "../tellRooms.ts";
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
 *   `POST slack/connect` with `StartSlackConnectRequest`, answering
 *   Slack's authorize address (`workspace`: an owner's or admin's; `own`:
 *   anyone's once connected); `POST slack/disconnect`, an owner's or
 *   admin's, and `POST slack/account/disconnect`, anyone's own account,
 *   both answering the connection after it; `GET slack/people?query&cursor`,
 *   a `SlackPeoplePage` for everyone but guests (`limit`, up to
 *   `slackPeopleReloadMaxSize`, for a reload of the rows shown); `PUT
 *   slack/people/<personId>/match` with `MatchSlackPersonRequest` and
 *   `POST slack/refresh`, an owner's or admin's. Sign-in, then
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
 *   `user_change` and `team_join` do anything, in the background after the
 *   answer. Every other event is answered 200 and not stored. It never
 *   asks `Auth`.
 *
 * Every change tells the workspace's room `SlackChanged`. Nothing here
 * ever logs or answers a token, a code, a name or an id.
 */

const encodeConnection = HttpServerResponse.schemaJson(SlackConnection);
const encodeStarted = HttpServerResponse.schemaJson(SlackConnectStarted);
const encodeFinished = HttpServerResponse.schemaJson(SlackConnectFinished);
const encodePeoplePage = HttpServerResponse.schemaJson(SlackPeoplePage);
const encodePersonMatched = HttpServerResponse.schemaJson(SlackPersonMatched);

const invalidStartRequest = new InvalidWorkspaceRequest({
  message:
    'Send JSON like { "purpose": "workspace" | "own", "desktopBuild": "installed" | "development" }.',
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
    yield* tellSlackChanged(member.workspaceId);
    return yield* encodeConnection(yield* slack.connection(member), privateResponse);
  });

/** `POST /api/workspaces/<id>/slack/account/disconnect`. */
const disconnectOwn = (rawWorkspaceId: string) =>
  Effect.gen(function* () {
    const member = yield* signedInMember(rawWorkspaceId);
    yield* requireJsonContentType;
    const slack = yield* Slack;
    yield* slack.disconnectOwn(member);
    yield* tellSlackChanged(member.workspaceId);
    return yield* encodeConnection(yield* slack.connection(member), privateResponse);
  });

/** Runs a read of Slack's people after the answer, and tells the room if it changed anything. */
const readPeopleInBackground = (
  workspaceId: string,
  readPeople: Effect.Effect<{ readonly ended: boolean }>,
) =>
  tellSlackChangedAfter(
    readPeople.pipe(Effect.map((outcome) => (outcome.ended ? [workspaceId] : []))),
  );

/** `POST /api/workspaces/<id>/slack/refresh`. */
const refreshPeople = (rawWorkspaceId: string) =>
  Effect.gen(function* () {
    const member = yield* signedInMember(rawWorkspaceId);
    yield* requireJsonContentType;
    const slack = yield* Slack;
    const { readPeople } = yield* slack.refreshPeople(member);
    yield* readPeopleInBackground(member.workspaceId, readPeople);
    return yield* encodeConnection(yield* slack.connection(member), privateResponse);
  });

/** `GET /api/workspaces/<id>/slack/people?query&cursor&limit`. */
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
    const page = yield* (yield* Slack).people(member, {
      query,
      cursor: search.get("cursor"),
      limit,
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
      yield* tellSlackChanged(member.workspaceId);
    }
    return yield* encodePersonMatched(
      { _tag: "SlackPersonMatched", person, matchedUserIds },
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
  if (item === "people") {
    if (second === undefined) {
      return method === "GET" ? answerFailures(listPeople(rawWorkspaceId)) : undefined;
    }
    return third === "match" && method === "PUT"
      ? answerFailures(matchPerson(rawWorkspaceId, decodeSegment(second)))
      : undefined;
  }
  if (third !== undefined) {
    return undefined;
  }
  if (item === "account") {
    return second === "disconnect" && method === "POST"
      ? answerFailures(disconnectOwn(rawWorkspaceId))
      : undefined;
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
  yield* tellSlackChanged(finished.workspaceId);
  yield* readPeopleInBackground(finished.workspaceId, finished.readPeople);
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
  if (envelope.value.event.type === "tokens_revoked") {
    const revoked = decodeTokensRevoked(json);
    if (Option.isSome(revoked)) {
      const event: TokensRevokedEvent = revoked.value.event;
      yield* tellSlackChangedAfter(slack.tokensRevoked(teamId, event.tokens.oauth ?? []));
    }
  } else if (envelope.value.event.type === "app_uninstalled") {
    yield* tellSlackChangedAfter(
      slack
        .appUninstalled(teamId)
        .pipe(Effect.map((workspaceId) => (workspaceId === undefined ? [] : [workspaceId]))),
    );
  } else if (
    envelope.value.event.type === "user_change" ||
    envelope.value.event.type === "team_join"
  ) {
    const changed = decodePersonEvent(json);
    if (Option.isSome(changed)) {
      yield* tellSlackChangedAfter(slack.personChanged(teamId, rawUserOf(json)));
    }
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
