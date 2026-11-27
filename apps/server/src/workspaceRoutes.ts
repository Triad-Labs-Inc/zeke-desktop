import {
  CreateWorkspaceRequest,
  InvalidWorkspaceRequest,
  NotSignedIn,
  RenameWorkspaceRequest,
  SignInUnavailable,
  Workspace,
  WorkspaceActionNotAllowed,
  WorkspaceList,
  workspaceNameMaxLength,
  WorkspaceNotFound,
  workspacesPath,
  WorkspacesUnavailable,
} from "@zeke/shared";
import type { WorkspaceOfMember } from "@zeke/db";
import { ByteSize, Effect, type Schema } from "effect";
import * as HttpServerRequest from "effect/http/HttpServerRequest";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import { Auth } from "./Auth.ts";
import { Workspaces } from "./Workspaces.ts";

/**
 * The workspace routes:
 *
 * - `GET /api/workspaces`: the signed-in person's workspaces.
 * - `POST /api/workspaces` with `{ "name": "…" }`: creates one, with them as
 *   its owner.
 * - `PATCH /api/workspaces/<id>` with `{ "name": "…" }`: renames one; owners
 *   only.
 *
 * Success is 200, never 201: the desktop app reads a body only from a 200.
 *
 * Every route checks in the same order: sign-in first, then membership of
 * the workspace the path names, then the body, then the role. So a person
 * who is not a member gets 404 whatever their body holds, and learns nothing
 * about the workspace.
 */

const encodeWorkspace = HttpServerResponse.schemaJson(Workspace);
const encodeWorkspaceList = HttpServerResponse.schemaJson(WorkspaceList);
const encodeNotSignedIn = HttpServerResponse.schemaJson(NotSignedIn);
const encodeSignInUnavailable = HttpServerResponse.schemaJson(SignInUnavailable);
const encodeWorkspaceNotFound = HttpServerResponse.schemaJson(WorkspaceNotFound);
const encodeActionNotAllowed = HttpServerResponse.schemaJson(WorkspaceActionNotAllowed);
const encodeInvalidRequest = HttpServerResponse.schemaJson(InvalidWorkspaceRequest);
const encodeWorkspacesUnavailable = HttpServerResponse.schemaJson(WorkspacesUnavailable);

/** A person's workspaces are theirs: no cache may keep them. */
const privateResponse = { headers: { "cache-control": "no-store" } };

/**
 * The most body bytes read from a request. A name is short, so a few
 * kilobytes is plenty; a larger body is refused before it is parsed.
 */
const maxBodySize = ByteSize.kibibytes(4);

const invalidRequest = new InvalidWorkspaceRequest({
  message: `Send JSON like { "name": "…" } with a name of 1 to ${workspaceNameMaxLength} characters: at least one visible, and no control characters, line separators or text direction controls.`,
});

/** Whether a request path belongs to the workspace routes. */
export const isWorkspacesPath = (pathname: string) =>
  pathname === workspacesPath || pathname.startsWith(`${workspacesPath}/`);

/**
 * Reads a JSON body and decodes it with `schema`, which trims and checks the
 * name. Any failure is `InvalidWorkspaceRequest`.
 *
 * The content type must be `application/json`. A session can also arrive as
 * a browser cookie, and a page on another site cannot send this content type
 * without a CORS preflight, which this server never grants. So a browser
 * cannot be tricked into creating or renaming a workspace for someone.
 */
const decodeJsonBody = <A>(schema: Schema.Decoder<A>) =>
  Effect.gen(function* () {
    const request = yield* HttpServerRequest.HttpServerRequest;
    const mediaType = (request.headers["content-type"] ?? "").split(";")[0]?.trim().toLowerCase();
    if (mediaType !== "application/json") {
      return yield* invalidRequest;
    }
    return yield* HttpServerRequest.schemaBodyJson(schema).pipe(
      Effect.provideService(HttpServerRequest.MaxBodySize, maxBodySize),
      Effect.mapError(() => invalidRequest),
    );
  });

const toWorkspace = (workspace: WorkspaceOfMember): Workspace => ({
  _tag: "Workspace",
  ...workspace,
});

/** `GET /api/workspaces`. */
const listWorkspaces = Effect.gen(function* () {
  const user = yield* (yield* Auth).currentUser;
  const workspaces = yield* (yield* Workspaces).list(user);
  return yield* encodeWorkspaceList(
    { _tag: "WorkspaceList", workspaces: workspaces.map(toWorkspace) },
    privateResponse,
  );
});

/** `POST /api/workspaces`. */
const createWorkspace = Effect.gen(function* () {
  const user = yield* (yield* Auth).currentUser;
  const body = yield* decodeJsonBody(CreateWorkspaceRequest);
  const workspace = yield* (yield* Workspaces).create(user, body.name);
  return yield* encodeWorkspace(toWorkspace(workspace), privateResponse);
});

/** `PATCH /api/workspaces/<id>`. */
const renameWorkspace = (rawWorkspaceId: string) =>
  Effect.gen(function* () {
    const user = yield* (yield* Auth).currentUser;
    const workspaces = yield* Workspaces;
    const member = yield* workspaces.memberOf(user, rawWorkspaceId);
    const body = yield* decodeJsonBody(RenameWorkspaceRequest);
    const workspace = yield* workspaces.rename(member, body.name);
    return yield* encodeWorkspace(toWorkspace(workspace), privateResponse);
  });

/** Every failure of a workspace route, as its JSON answer. */
const answerFailures = Effect.catchTags({
  NotSignedIn: (error: NotSignedIn) =>
    encodeNotSignedIn(error, { ...privateResponse, status: 401 }),
  SignInUnavailable: (error: SignInUnavailable) =>
    encodeSignInUnavailable(error, { ...privateResponse, status: 503 }),
  WorkspaceNotFound: (error: WorkspaceNotFound) =>
    encodeWorkspaceNotFound(error, { ...privateResponse, status: 404 }),
  WorkspaceActionNotAllowed: (error: WorkspaceActionNotAllowed) =>
    encodeActionNotAllowed(error, { ...privateResponse, status: 403 }),
  InvalidWorkspaceRequest: (error: InvalidWorkspaceRequest) =>
    encodeInvalidRequest(error, { ...privateResponse, status: 400 }),
  WorkspacesUnavailable: (error: WorkspacesUnavailable) =>
    encodeWorkspacesUnavailable(error, { ...privateResponse, status: 503 }),
});

/**
 * Answers a request whose path {@link isWorkspacesPath} accepted. A method
 * or path these routes do not serve is a 404, like every unknown route,
 * before sign-in is checked.
 */
export const handleWorkspacesRequest = Effect.gen(function* () {
  const request = yield* HttpServerRequest.HttpServerRequest;
  const { pathname } = new URL(request.originalUrl);

  if (pathname === workspacesPath) {
    if (request.method === "GET") {
      return yield* listWorkspaces.pipe(answerFailures);
    }
    if (request.method === "POST") {
      return yield* createWorkspace.pipe(answerFailures);
    }
  } else {
    // `/api/workspaces/<id>`: exactly one more path segment, not empty.
    const rawWorkspaceId = pathname.slice(`${workspacesPath}/`.length);
    if (rawWorkspaceId !== "" && !rawWorkspaceId.includes("/") && request.method === "PATCH") {
      return yield* renameWorkspace(rawWorkspaceId).pipe(answerFailures);
    }
  }

  return HttpServerResponse.text("Not found", { status: 404 });
});
