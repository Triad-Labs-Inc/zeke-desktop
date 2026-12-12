import { Schema } from "effect";
import { retentionChoices } from "./messageRetention.ts";
import { workspaceIconProblems } from "./workspaceIcons.ts";
import { workspaceNameMaxLength } from "./workspaceNames.ts";

export { workspaceNameMaxLength };

/**
 * The server path for the signed-in person's workspaces: `GET` lists them,
 * `POST` creates one.
 */
export const workspacesPath = "/api/workspaces";

/**
 * The server path for one workspace: `PATCH` renames it, `DELETE` deletes it.
 * Like every path builder here, it percent-encodes each value it puts in the
 * path, so any value stays inside its own segment.
 */
export const workspacePath = (id: string) => `${workspacesPath}/${encodeURIComponent(id)}`;

/**
 * `PUT` with `{ "on": <boolean> }` (`SetWorkspaceLinkPreviewsRequest`): the
 * workspace's "Show link previews", for owners and admins, answered with
 * the {@link Workspace}.
 */
export const workspaceLinkPreviewsPath = (id: string) => `${workspacePath(id)}/link-previews`;

/**
 * The workspace's doc public links, for owners and admins: `GET` lists
 * every doc with a public link on, `PATCH` with
 * {@link SetWorkspacePublicDocLinksRequest} turns public links on or off
 * for the whole workspace (off turns every link off at once). Both answer
 * {@link WorkspacePublicDocLinks}.
 */
export const workspacePublicDocLinksPath = (id: string) => `${workspacePath(id)}/public-doc-links`;

/**
 * `DELETE` turns one doc's public link off, for owners and admins, whether
 * or not they have the doc. Answers {@link WorkspacePublicDocLinks}.
 */
export const workspacePublicDocLinkPath = (id: string, docId: string) =>
  `${workspacePublicDocLinksPath(id)}/${encodeURIComponent(docId)}`;

/**
 * A workspace picture's version (`Workspace.iconVersion`): a positive whole
 * number.
 */
export const WorkspaceIconVersion = Schema.Int.check(Schema.isGreaterThanOrEqualTo(1));

/** A workspace id: a UUID, in lower or upper case hex. */
export const WorkspaceId = Schema.String.check(Schema.isUUID());

export type WorkspaceId = typeof WorkspaceId.Type;

/**
 * Which characters a workspace name may hold, as one pattern in two parts.
 *
 * `(?=.*[…])` requires at least one visible character: a letter (with or
 * without accent marks), a number, punctuation or a symbol, which covers
 * emoji. So a name made only of zero-width or other invisible characters is
 * refused.
 *
 * `[^…]*` then refuses, anywhere in the name:
 *
 * - control characters (category Cc, such as NUL, a tab or a line break):
 *   Postgres cannot store NUL, and the others have no place in a one-line
 *   name;
 * - the line and paragraph separators U+2028 and U+2029 (Zl, Zp), which
 *   break a line too;
 * - lone surrogates (Cs), which are not text and cannot be written as
 *   UTF-8; the `u` flag makes the pattern see them;
 * - the bidirectional overrides and isolates (U+202A to U+202E and U+2066
 *   to U+2069), which can make a name read as something it is not.
 *
 * Other format characters (Cf) are allowed on purpose: the zero-width joiner
 * is part of many emoji, and the zero-width non-joiner of some scripts.
 */
const allowedNamePattern =
  /^(?=.*[\p{L}\p{N}\p{P}\p{S}])[^\p{Cc}\p{Zl}\p{Zp}\p{Cs}\u202A-\u202E\u2066-\u2069]*$/u;

/**
 * A workspace name as people type it. Decoding trims the spaces around it,
 * then requires a length of 1 to {@link workspaceNameMaxLength}, counted as
 * JavaScript string length (see `workspaceNames.ts`), so a name of only
 * spaces is refused, and only the characters `allowedNamePattern` allows.
 * The server decodes every name it receives with this, whatever the desktop
 * app checked first.
 */
export const WorkspaceName = Schema.Trim.check(
  Schema.isMinLength(1),
  Schema.isMaxLength(workspaceNameMaxLength),
  Schema.isPattern(allowedNamePattern),
);

/**
 * A member's role in a workspace. Owners and admins run it, members take
 * part, and guests see only the channels they were invited to.
 * The same list as `workspaceRoles` and the `workspace_members` CHECK in
 * `packages/db/src/schema.ts`; change all three together.
 */
export const WorkspaceRole = Schema.Literals(["owner", "admin", "member", "guest"]);

export type WorkspaceRole = typeof WorkspaceRole.Type;

/**
 * How long messages are kept (`messageRetention.ts`): one of its
 * `retentionChoices`. Read strictly: a choice added later needs a new key,
 * or an installed app would refuse the answer that carries it.
 */
export const RetentionChoice = Schema.Literals(retentionChoices);

/**
 * A workspace as the signed-in person sees it. `role` is their own role.
 * `linkPreviews` is its "Show link previews" switch (on unless an owner
 * or admin turned it off): off, no message of it shows a preview.
 * Missing from a server from before link previews, which shows none.
 * `messageRetention` is how long it keeps messages ("Keep messages",
 * `forever` unless an owner or admin chose otherwise), which its
 * conversations and every channel without a choice of its own follow;
 * everyone sees it. Missing from a server from before it, which keeps
 * everything.
 * `publicDocLinksEnabled` is whether its docs may have public links (on
 * unless an owner or admin turned them off). Missing from a server from
 * before the switch, which allows them.
 * `iconVersion` names its picture (`workspaceIcons.ts`): a positive whole
 * number while it has one, which changes with every new picture, or
 * `null` for none. Missing from a server from before pictures, which has
 * none.
 */
export const Workspace = Schema.TaggedStruct("Workspace", {
  id: WorkspaceId,
  name: Schema.String,
  role: WorkspaceRole,
  linkPreviews: Schema.optionalKey(Schema.Boolean),
  messageRetention: Schema.optionalKey(RetentionChoice),
  publicDocLinksEnabled: Schema.optionalKey(Schema.Boolean),
  iconVersion: Schema.optionalKey(Schema.NullOr(WorkspaceIconVersion)),
});

export type Workspace = typeof Workspace.Type;

/** `GET /api/workspaces`: the signed-in person's workspaces, oldest first. */
export const WorkspaceList = Schema.TaggedStruct("WorkspaceList", {
  workspaces: Schema.Array(Workspace),
});

export type WorkspaceList = typeof WorkspaceList.Type;

/** The JSON body of `PATCH` {@link workspacePublicDocLinksPath}. */
export const SetWorkspacePublicDocLinksRequest = Schema.Struct({ enabled: Schema.Boolean });

export type SetWorkspacePublicDocLinksRequest = typeof SetWorkspacePublicDocLinksRequest.Type;

/**
 * One doc with its public link on, as an owner or admin sees it in
 * Settings: its title and who turned the link on when. Never the doc's
 * text or the link's address.
 */
export const WorkspacePublicDocLink = Schema.Struct({
  docId: Schema.String,
  title: Schema.String,
  enabledByUserId: Schema.String,
  enabledByName: Schema.String,
  enabledAt: Schema.DateTimeUtcFromString,
});

export type WorkspacePublicDocLink = typeof WorkspacePublicDocLink.Type;

/**
 * {@link workspacePublicDocLinksPath}: whether the workspace allows public
 * links, and every doc with one on, most recently turned on first.
 */
export const WorkspacePublicDocLinks = Schema.TaggedStruct("WorkspacePublicDocLinks", {
  enabled: Schema.Boolean,
  links: Schema.Array(WorkspacePublicDocLink),
});

export type WorkspacePublicDocLinks = typeof WorkspacePublicDocLinks.Type;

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
 * The workspace has no picture right now. The server answers 404; unlike
 * `WorkspaceNotFound`, the workspace itself is fine.
 */
export class WorkspaceIconNotFound extends Schema.TaggedError<
  WorkspaceIconNotFound,
  { readonly brand: unique symbol }
>()("WorkspaceIconNotFound", { message: Schema.String }) {}

/**
 * The bytes sent as the workspace's picture are not one it may have
 * (`workspaceIconOf`'s problem in `workspaceIcons.ts`). The server answers
 * 400.
 */
export class WorkspaceIconRefused extends Schema.TaggedError<
  WorkspaceIconRefused,
  { readonly brand: unique symbol }
>()("WorkspaceIconRefused", {
  message: Schema.String,
  reason: Schema.Literals(workspaceIconProblems),
}) {}

/**
 * The server has a database, but the workspace query failed or timed out.
 * The server answers 503. It says nothing about the session.
 */
export class WorkspacesUnavailable extends Schema.TaggedError<
  WorkspacesUnavailable,
  { readonly brand: unique symbol }
>()("WorkspacesUnavailable", { message: Schema.String }) {}
