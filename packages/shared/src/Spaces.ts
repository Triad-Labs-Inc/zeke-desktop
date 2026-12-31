import { Schema } from "effect";
import { Doc, DocKind, docPath, DocRole, DocSeed } from "./Docs.ts";
import { workspacePath } from "./Workspaces.ts";

/**
 * The wire contracts of Spaces: shared collections of documents in one
 * workspace. Every member of a Space has one role (`view`, `comment` or
 * `edit`) on everything in it; anyone with `edit` manages the Space and its
 * members, a Space always keeps one editor, and only its creator deletes it
 * while they are in it. The rules are at the top of
 * `packages/db/src/spaces.ts`; the name and description limits are in
 * `docRules.ts`.
 *
 * A list of a Space's documents, like every doc list, holds `slides` and
 * `sheets` only for a client that names them (`docKindsQueryName`).
 */

/** `GET` lists the Spaces the person is in ({@link SpaceList}); `POST` with {@link CreateSpaceRequest} creates one. */
export const workspaceSpacesPath = (workspaceId: string) => `${workspacePath(workspaceId)}/spaces`;

/**
 * One Space: `GET` reads it with its members, `PATCH` with
 * {@link UpdateSpaceRequest} renames or describes it (editors), `DELETE`
 * deletes it (its creator while a member, else any editor); its documents
 * become Private to their owners.
 */
export const spacePath = (workspaceId: string, spaceId: string) =>
  `${workspaceSpacesPath(workspaceId)}/${encodeURIComponent(spaceId)}`;

/** `GET` lists the Space's documents ({@link SpaceDocList}); `POST` with {@link CreateSpaceDocRequest} creates one in it (editors). */
export const spaceDocsPath = (workspaceId: string, spaceId: string) =>
  `${spacePath(workspaceId, spaceId)}/docs`;

/** `POST` with {@link SetSpaceMemberRequest} adds a member or changes their role (editors). */
export const spaceMembersPath = (workspaceId: string, spaceId: string) =>
  `${spacePath(workspaceId, spaceId)}/members`;

/** `DELETE` removes another member (editors); leaving is {@link spaceLeavePath}. */
export const spaceMemberPath = (workspaceId: string, spaceId: string, userId: string) =>
  `${spaceMembersPath(workspaceId, spaceId)}/${encodeURIComponent(userId)}`;

/** `POST` with `{}` leaves the Space; refused for its last editor. */
export const spaceLeavePath = (workspaceId: string, spaceId: string) =>
  `${spacePath(workspaceId, spaceId)}/leave`;

/**
 * `PUT` with {@link MoveDocToSpaceRequest} moves a doc into a Space, or from
 * one Space to another in one write: its owner only, into a Space where
 * they can edit. A doc from outside a Space loses its access list and
 * public link. Taking it out of its Space is "Make private"
 * (`docMakePrivatePath`). Answers the doc's `DocDetails`.
 */
export const docSpacePlacePath = (workspaceId: string, docId: string) =>
  `${docPath(workspaceId, docId)}/space`;

/**
 * `PUT` with {@link ArrangeSpaceRequest} puts the Space after another one in
 * the person's own list, which nobody else sees. Any member. Answers the
 * whole {@link SpaceList}.
 */
export const spacePositionPath = (workspaceId: string, spaceId: string) =>
  `${spacePath(workspaceId, spaceId)}/position`;

/** `POST` with {@link SpaceFolderNameRequest} creates a folder in the Space (editors). Answers the {@link SpaceFolder}. */
export const spaceFoldersPath = (workspaceId: string, spaceId: string) =>
  `${spacePath(workspaceId, spaceId)}/folders`;

/**
 * One folder of a Space (editors): `PATCH` with {@link SpaceFolderNameRequest}
 * renames it, `DELETE` deletes it ({@link SpaceFolderDeleted}); its documents
 * move to the Space's top.
 */
export const spaceFolderPath = (workspaceId: string, spaceId: string, folderId: string) =>
  `${spaceFoldersPath(workspaceId, spaceId)}/${encodeURIComponent(folderId)}`;

/**
 * `PUT` with `ArrangeRequest` puts the folder after another item at the
 * Space's top (editors). Answers the {@link SpaceFolder}.
 */
export const spaceFolderPositionPath = (workspaceId: string, spaceId: string, folderId: string) =>
  `${spaceFolderPath(workspaceId, spaceId, folderId)}/position`;

/**
 * `PUT` with {@link SetDocSpaceFolderRequest} puts a document of a Space in
 * one of the Space's folders, or out of any, on top: anyone who can edit in
 * the Space, whoever owns the document. Answers the `Doc`.
 */
export const docSpaceFolderPath = (workspaceId: string, docId: string) =>
  `${docPath(workspaceId, docId)}/space-folder`;

/** How many first members a new Space may be created with at once. */
export const spaceFirstMembersMax = 200;

/**
 * `POST` to {@link workspaceSpacesPath}; a missing or blank description is
 * none. `members` adds the first members in the same write, each with
 * `role` (the creator is always an editor, and named here changes nothing);
 * one who may not be added refuses the whole request, so nothing is made.
 */
export const CreateSpaceRequest = Schema.Struct({
  name: Schema.String,
  description: Schema.optionalKey(Schema.NullOr(Schema.String)),
  members: Schema.optionalKey(
    Schema.Struct({
      userIds: Schema.Array(Schema.String).check(Schema.isMaxLength(spaceFirstMembersMax)),
      role: DocRole,
    }),
  ),
});

/** `PATCH` to {@link spacePath}: a field left out stays; a `null` or blank description clears it. */
export const UpdateSpaceRequest = Schema.Struct({
  name: Schema.optionalKey(Schema.String),
  description: Schema.optionalKey(Schema.NullOr(Schema.String)),
});

/** `POST` to {@link spaceMembersPath}. */
export const SetSpaceMemberRequest = Schema.Struct({ userId: Schema.String, role: DocRole });

/**
 * `PUT` to {@link docSpacePlacePath}: on top of the Space, or of its folder
 * `folderId`. For a doc already in the Space, a missing `folderId` changes
 * nothing.
 */
export const MoveDocToSpaceRequest = Schema.Struct({
  spaceId: Schema.String,
  folderId: Schema.optionalKey(Schema.NullOr(Schema.String)),
});

/**
 * `PUT` to {@link docSpaceFolderPath}: `null` for the Space's top. With
 * `spaceId`, the Space the caller has the doc in, a doc its owner moved to
 * another one meanwhile is refused with `DocPlaceChanged`.
 */
export const SetDocSpaceFolderRequest = Schema.Struct({
  folderId: Schema.NullOr(Schema.String),
  spaceId: Schema.optionalKey(Schema.String),
});

/** `POST` to {@link spaceFoldersPath} and `PATCH` to {@link spaceFolderPath}: a name as a doc folder's. */
export const SpaceFolderNameRequest = Schema.Struct({ name: Schema.String });

/** `PUT` to {@link spacePositionPath}: the id of the Space to go right after, `null` for the top. */
export const ArrangeSpaceRequest = Schema.Struct({ after: Schema.NullOr(Schema.String) });

/**
 * `POST` to {@link spaceDocsPath}: a missing title is an empty one, a
 * missing kind a prose doc, a missing seed an empty document (`DocSeed`),
 * a missing `folderId` the Space's top.
 */
export const CreateSpaceDocRequest = Schema.Struct({
  title: Schema.optionalKey(Schema.String),
  folderId: Schema.optionalKey(Schema.NullOr(Schema.String)),
  kind: Schema.optionalKey(DocKind),
  seed: Schema.optionalKey(DocSeed),
});

/** One member of a Space and their role in it. */
export const SpaceMember = Schema.Struct({
  userId: Schema.String,
  name: Schema.String,
  image: Schema.NullOr(Schema.String),
  role: DocRole,
});

export type SpaceMember = typeof SpaceMember.Type;

/** A folder in a Space, one level, the same for everyone in the Space. */
export const SpaceFolder = Schema.TaggedStruct("SpaceFolder", {
  id: Schema.String,
  name: Schema.String,
  /** Its order key among the documents and folders at the Space's top, as `Doc`'s `position`. */
  position: Schema.NullOr(Schema.String),
  createdAt: Schema.DateTimeUtcFromString,
  updatedAt: Schema.DateTimeUtcFromString,
});

export type SpaceFolder = typeof SpaceFolder.Type;

const spaceFields = {
  id: Schema.String,
  name: Schema.String,
  description: Schema.NullOr(Schema.String),
  /** Who created it; `null` once their account is gone. */
  createdBy: Schema.NullOr(Schema.String),
  /** The person's role in it. */
  role: DocRole,
  /** Whether the person may delete it now: its creator while a member, else any editor. */
  canDelete: Schema.Boolean,
  memberCount: Schema.Int,
  /**
   * Its order key in the person's own list of Spaces (`byOrder` in
   * `docOrder.ts`), `null` while they never placed it. Missing from a server
   * from before the order.
   */
  position: Schema.optionalKey(Schema.NullOr(Schema.String)),
  /** Its folders, by name. Missing from a server from before Space folders. */
  folders: Schema.optionalKey(Schema.Array(SpaceFolder)),
  createdAt: Schema.DateTimeUtcFromString,
  updatedAt: Schema.DateTimeUtcFromString,
};

/** A Space as the person sees it in their list. */
export const SpaceSummary = Schema.TaggedStruct("SpaceSummary", spaceFields);

export type SpaceSummary = typeof SpaceSummary.Type;

/** A Space with its members, by name. */
export const SpaceDetails = Schema.TaggedStruct("SpaceDetails", {
  ...spaceFields,
  members: Schema.Array(SpaceMember),
});

export type SpaceDetails = typeof SpaceDetails.Type;

/**
 * `GET` {@link workspaceSpacesPath}: the Spaces the person is in, by name.
 *
 * `agentDocEditsSupported` says that this server applies and records agents'
 * changes to a Space's docs (`DocAgentRuns.ts`). An app must not let an agent
 * edit one when it is missing: there would be nothing to show or undo.
 * `agentBoardEditsSupported` says the same of whiteboards,
 * `agentSlidesEditsSupported` of decks and `agentSheetsEditsSupported` of
 * workbooks: each is missing on a server older than such changes.
 * `agentPersonalEditsSupported` says that all of it holds for the docs in the
 * person's Personal too, which an older server refuses.
 */
export const SpaceList = Schema.TaggedStruct("SpaceList", {
  spaces: Schema.Array(SpaceSummary),
  agentDocEditsSupported: Schema.optionalKey(Schema.Boolean),
  agentBoardEditsSupported: Schema.optionalKey(Schema.Boolean),
  agentSlidesEditsSupported: Schema.optionalKey(Schema.Boolean),
  agentSheetsEditsSupported: Schema.optionalKey(Schema.Boolean),
  agentPersonalEditsSupported: Schema.optionalKey(Schema.Boolean),
});

export type SpaceList = typeof SpaceList.Type;

/** `GET` {@link spaceDocsPath}: the Space's documents, most recently changed first. */
export const SpaceDocList = Schema.TaggedStruct("SpaceDocList", { docs: Schema.Array(Doc) });

export type SpaceDocList = typeof SpaceDocList.Type;

/** `DELETE` {@link spacePath}: the Space is gone; its documents are Private to their owners. */
export const SpaceDeleted = Schema.TaggedStruct("SpaceDeleted", { id: Schema.String });

export type SpaceDeleted = typeof SpaceDeleted.Type;

/** `DELETE` {@link spaceFolderPath}: the folder is gone; its documents are at the Space's top. */
export const SpaceFolderDeleted = Schema.TaggedStruct("SpaceFolderDeleted", { id: Schema.String });

export type SpaceFolderDeleted = typeof SpaceFolderDeleted.Type;

/** `POST` {@link spaceLeavePath}: the person is no longer in the Space. */
export const SpaceLeft = Schema.TaggedStruct("SpaceLeft", { id: Schema.String });

export type SpaceLeft = typeof SpaceLeft.Type;

/**
 * The Space does not exist or the person is not in it: one answer for
 * every case, owners and admins of the workspace included, so nobody
 * learns a Space exists.
 */
export class SpaceNotFound extends Schema.TaggedError<
  SpaceNotFound,
  { readonly brand: unique symbol }
>()("SpaceNotFound", { message: Schema.String }) {}

/**
 * The person is in the Space, but their role does not allow this: a viewer
 * or commenter renaming it, managing members or adding a document;
 * someone other than its creator deleting it while the creator is in it;
 * or removing themselves (that is leaving).
 */
export class SpaceActionNotAllowed extends Schema.TaggedError<
  SpaceActionNotAllowed,
  { readonly brand: unique symbol }
>()("SpaceActionNotAllowed", { message: Schema.String }) {}

/** The Space has no such folder: one answer for every case, a folder of another Space included. */
export class SpaceFolderNotFound extends Schema.TaggedError<
  SpaceFolderNotFound,
  { readonly brand: unique symbol }
>()("SpaceFolderNotFound", { message: Schema.String }) {}

/** The change would leave the Space with nobody who can edit it. */
export class SpaceLastEditor extends Schema.TaggedError<
  SpaceLastEditor,
  { readonly brand: unique symbol }
>()("SpaceLastEditor", { message: Schema.String }) {}

/**
 * The person cannot be added to the Space: not a member of its workspace,
 * or a guest.
 */
export class SpaceMemberNotAddable extends Schema.TaggedError<
  SpaceMemberNotAddable,
  { readonly brand: unique symbol }
>()("SpaceMemberNotAddable", { message: Schema.String }) {}
