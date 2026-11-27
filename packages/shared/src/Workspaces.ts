import { Schema } from "effect";
import { workspaceNameMaxLength } from "./workspaceNames.ts";

export { workspaceNameMaxLength };

/**
 * The server path for the signed-in person's workspaces: `GET` lists them,
 * `POST` creates one.
 */
export const workspacesPath = "/api/workspaces";

/** The server path for one workspace: `PATCH` renames it. */
export const workspacePath = (id: string) => `${workspacesPath}/${id}`;

/** A workspace id: a UUID, in lower or upper case hex. */
export const WorkspaceId = Schema.String.check(Schema.isUUID());

export type WorkspaceId = typeof WorkspaceId.Type;

/**
 * A workspace name as people type it. Decoding trims the spaces around it,
 * then requires 1 to {@link workspaceNameMaxLength} characters, so a name of
 * only spaces is refused. A control character (Unicode category Cc, such as
 * NUL, a tab or a line break) is refused anywhere in the name: Postgres
 * cannot store NUL, and the others have no place in a one-line name. The
 * server decodes every name it receives with this, whatever the desktop app
 * checked first.
 */
export const WorkspaceName = Schema.Trim.check(
  Schema.isMinLength(1),
  Schema.isMaxLength(workspaceNameMaxLength),
  Schema.isPattern(/^\P{Cc}*$/u),
);

/**
 * A member's role in a workspace. Owners and admins run it, members take
 * part, and guests see only the channels they were invited to.
 */
export const WorkspaceRole = Schema.Literals(["owner", "admin", "member", "guest"]);

export type WorkspaceRole = typeof WorkspaceRole.Type;

/** A workspace as the signed-in person sees it. `role` is their own role. */
export const Workspace = Schema.TaggedStruct("Workspace", {
  id: WorkspaceId,
  name: Schema.String,
  role: WorkspaceRole,
});

export type Workspace = typeof Workspace.Type;

/** `GET /api/workspaces`: the signed-in person's workspaces, oldest first. */
export const WorkspaceList = Schema.TaggedStruct("WorkspaceList", {
  workspaces: Schema.Array(Workspace),
});

export type WorkspaceList = typeof WorkspaceList.Type;

/** The JSON body of `POST /api/workspaces`. */
export const CreateWorkspaceRequest = Schema.Struct({ name: WorkspaceName });

export type CreateWorkspaceRequest = typeof CreateWorkspaceRequest.Type;

/** The JSON body of `PATCH /api/workspaces/<id>`. */
export const RenameWorkspaceRequest = Schema.Struct({ name: WorkspaceName });

export type RenameWorkspaceRequest = typeof RenameWorkspaceRequest.Type;

/**
 * The workspace does not exist, or the signed-in person is not a member of
 * it. The server answers 404 and never tells the two apart, so nobody can
 * learn which workspaces exist.
 */
export class WorkspaceNotFound extends Schema.TaggedError<
  WorkspaceNotFound,
  { readonly brand: unique symbol }
>()("WorkspaceNotFound", { message: Schema.String }) {}

/**
 * The signed-in person is a member, but their role may not do this, for
 * example a member who is not the owner renaming the workspace. The server
 * answers 403.
 */
export class WorkspaceActionNotAllowed extends Schema.TaggedError<
  WorkspaceActionNotAllowed,
  { readonly brand: unique symbol }
>()("WorkspaceActionNotAllowed", { message: Schema.String }) {}

/**
 * The request body is not JSON of the right shape, or the name is not valid.
 * The server answers 400.
 */
export class InvalidWorkspaceRequest extends Schema.TaggedError<
  InvalidWorkspaceRequest,
  { readonly brand: unique symbol }
>()("InvalidWorkspaceRequest", { message: Schema.String }) {}

/**
 * The server has a database, but the workspace query failed or timed out.
 * The server answers 503. It says nothing about the session.
 */
export class WorkspacesUnavailable extends Schema.TaggedError<
  WorkspacesUnavailable,
  { readonly brand: unique symbol }
>()("WorkspacesUnavailable", { message: Schema.String }) {}
