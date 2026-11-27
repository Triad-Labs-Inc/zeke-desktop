import type { WorkspaceOfMember } from "@zeke/db";
import {
  InvalidWorkspaceRequest,
  InviteNotFound,
  MemberNotFound,
  NotSignedIn,
  SignInUnavailable,
  type Workspace,
  WorkspaceActionNotAllowed,
  WorkspaceNotFound,
  WorkspacesUnavailable,
} from "@zeke/shared";
import { ByteSize, Effect, type Schema } from "effect";
import * as HttpServerRequest from "effect/http/HttpServerRequest";
import * as HttpServerResponse from "effect/http/HttpServerResponse";

/**
 * What the JSON routes under `/api/workspaces` and `/api/invites` share:
 * reading a body, the CSRF rule, and turning every failure into its answer.
 */

/** A person's workspaces, members and invites are theirs: no cache may keep them. */
export const privateResponse = { headers: { "cache-control": "no-store" } };

/**
 * The most body bytes read from a request. Every body is a few short
 * fields, so a few kilobytes is plenty; a larger body is refused before it
 * is parsed.
 */
const maxBodySize = ByteSize.kibibytes(4);

/**
 * Whether the request says its body is JSON. A charset parameter is fine.
 *
 * This is the CSRF rule. A session can also arrive as a browser cookie, and
 * a page on another site cannot send this content type without a CORS
 * preflight, which this server never grants. So every route that changes
 * something requires it, the body-less `DELETE` and leave routes included:
 * a `DELETE` alone already needs a preflight, but leaving is a `POST`, which
 * a plain form on another site could send.
 */
const saysJson = (request: HttpServerRequest.HttpServerRequest) =>
  (request.headers["content-type"] ?? "").split(";")[0]?.trim().toLowerCase() ===
  "application/json";

/**
 * Reads a JSON body and decodes it with `schema`. Any failure, a missing
 * JSON content type included, is `invalidRequest`.
 */
export const decodeJsonBody = <A>(
  schema: Schema.Decoder<A>,
  invalidRequest: InvalidWorkspaceRequest,
) =>
  Effect.gen(function* () {
    const request = yield* HttpServerRequest.HttpServerRequest;
    if (!saysJson(request)) {
      return yield* invalidRequest;
    }
    return yield* HttpServerRequest.schemaBodyJson(schema).pipe(
      Effect.provideService(HttpServerRequest.MaxBodySize, maxBodySize),
      Effect.mapError(() => invalidRequest),
    );
  });

const jsonContentTypeRequired = new InvalidWorkspaceRequest({
  message: "Send this request with the header content-type: application/json.",
});

/**
 * The CSRF rule for a route without a body: the request must still say
 * `content-type: application/json` (see `saysJson`). Its body is ignored.
 */
export const requireJsonContentType = HttpServerRequest.HttpServerRequest.pipe(
  Effect.flatMap((request) =>
    saysJson(request) ? Effect.void : Effect.fail(jsonContentTypeRequired),
  ),
);

/** A workspace from `@zeke/db` as the `Workspace` Schema's value. */
export const toWorkspace = (workspace: WorkspaceOfMember): Workspace => ({
  _tag: "Workspace",
  ...workspace,
});

/** Every failure a JSON route can answer with. */
export type RouteFailure =
  | NotSignedIn
  | SignInUnavailable
  | WorkspaceNotFound
  | WorkspaceActionNotAllowed
  | InvalidWorkspaceRequest
  | WorkspacesUnavailable
  | MemberNotFound
  | InviteNotFound;

const encodeNotSignedIn = HttpServerResponse.schemaJson(NotSignedIn);
const encodeSignInUnavailable = HttpServerResponse.schemaJson(SignInUnavailable);
const encodeWorkspaceNotFound = HttpServerResponse.schemaJson(WorkspaceNotFound);
const encodeActionNotAllowed = HttpServerResponse.schemaJson(WorkspaceActionNotAllowed);
const encodeInvalidRequest = HttpServerResponse.schemaJson(InvalidWorkspaceRequest);
const encodeWorkspacesUnavailable = HttpServerResponse.schemaJson(WorkspacesUnavailable);
const encodeMemberNotFound = HttpServerResponse.schemaJson(MemberNotFound);
const encodeInviteNotFound = HttpServerResponse.schemaJson(InviteNotFound);

/** A failure as its JSON answer, with its status. */
const answerFailure = (error: RouteFailure) => {
  if (error instanceof NotSignedIn) {
    return encodeNotSignedIn(error, { ...privateResponse, status: 401 });
  }
  if (error instanceof SignInUnavailable) {
    return encodeSignInUnavailable(error, { ...privateResponse, status: 503 });
  }
  if (error instanceof WorkspaceNotFound) {
    return encodeWorkspaceNotFound(error, { ...privateResponse, status: 404 });
  }
  if (error instanceof WorkspaceActionNotAllowed) {
    return encodeActionNotAllowed(error, { ...privateResponse, status: 403 });
  }
  if (error instanceof InvalidWorkspaceRequest) {
    return encodeInvalidRequest(error, { ...privateResponse, status: 400 });
  }
  if (error instanceof WorkspacesUnavailable) {
    return encodeWorkspacesUnavailable(error, { ...privateResponse, status: 503 });
  }
  if (error instanceof MemberNotFound) {
    return encodeMemberNotFound(error, { ...privateResponse, status: 404 });
  }
  return encodeInviteNotFound(error, { ...privateResponse, status: 404 });
};

const routeFailureClasses = [
  NotSignedIn,
  SignInUnavailable,
  WorkspaceNotFound,
  WorkspaceActionNotAllowed,
  InvalidWorkspaceRequest,
  WorkspacesUnavailable,
  MemberNotFound,
  InviteNotFound,
];

const isRouteFailure = <E>(error: E): error is Extract<E, RouteFailure> =>
  routeFailureClasses.some((failureClass) => error instanceof failureClass);

/**
 * Answers every failure of a route with its JSON body and status. Any other
 * failure, such as a response that cannot be encoded, passes through: it is
 * a bug, and `handleRequest` turns it into a defect.
 */
export const answerFailures = <A, E, R>(route: Effect.Effect<A, E, R>) =>
  route.pipe(Effect.catchIf(isRouteFailure<E>, answerFailure));
