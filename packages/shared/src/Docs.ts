import { Effect, Schema } from "effect";
import { docAccessRoles, docKinds } from "./docRules.ts";
import {
  docLiveCheckPath,
  docLiveSocketPath,
  docLiveSocketUrl,
  docPath,
  workspaceDocsPath,
} from "./docUrls.ts";
import { workspacePath } from "./Workspaces.ts";

/**
 * The wire contracts of a workspace's docs and of a person's doc folders.
 * A doc's addresses, its live connection's included, are in `docUrls.ts`.
 * The rules of who has a doc are at the top of `packages/db/src/docs.ts`;
 * the limits a title or a folder name must keep are in `docRules.ts`. The
 * doc's text is not here: it lives in the doc's room.
 *
 * Every id in a path is percent-encoded into its own segment, as in
 * `workspacePath`.
 */

export { docLiveCheckPath, docLiveSocketPath, docLiveSocketUrl, docPath, workspaceDocsPath };

/**
 * The query parameter (`?channelMembers=1`) that asks `GET` {@link docPath}
 * for each visible channel entry's `memberIds`. Only the move dialog asks;
 * without it, and on every write's answer, no channel's members are read
 * or sent.
 */
export const docChannelMembersQueryName = "channelMembers";

/** `PUT` with {@link MoveDocRequest} moves the doc into one of its owner's folders, or out. */
export const docFolderPlacePath = (workspaceId: string, docId: string) =>
  `${docPath(workspaceId, docId)}/folder`;

/**
 * `PUT` with {@link ArrangeRequest} puts the doc after another item of the
 * place it is in: its folder, or the top of its Space or of its owner's
 * docs. In a Space its editors, outside one the doc's owner. Answers the
 * {@link Doc}.
 */
export const docPositionPath = (workspaceId: string, docId: string) =>
  `${docPath(workspaceId, docId)}/position`;

/** `POST` with {@link ShareDocRequest} adds an entry to the doc's access list, or changes its role. */
export const docSharePath = (workspaceId: string, docId: string) =>
  `${docPath(workspaceId, docId)}/share`;

/** `POST` with {@link UnshareDocRequest} removes an entry from the doc's access list. */
export const docUnsharePath = (workspaceId: string, docId: string) =>
  `${docPath(workspaceId, docId)}/unshare`;

/**
 * `POST` with `{}` removes every entry from the doc's access list, so it is
 * Private again; its owner only. Answers the doc's `DocDetails`.
 */
export const docMakePrivatePath = (workspaceId: string, docId: string) =>
  `${docPath(workspaceId, docId)}/make-private`;

/**
 * `POST` with {@link SetDocPublicLinkRequest} turns the doc's public link
 * on or off; its owner and editors only. Turning it on again gives a new
 * address, so an old one never works again. Answers the doc's `DocDetails`.
 */
export const docPublicLinkPath = (workspaceId: string, docId: string) =>
  `${docPath(workspaceId, docId)}/public-link`;

/** `POST` with {@link CreateDocFolderRequest} creates a folder of the person's own. */
export const workspaceDocFoldersPath = (workspaceId: string) =>
  `${workspacePath(workspaceId)}/doc-folders`;

/** One of the person's folders: `PATCH` renames it, `DELETE` deletes it (its docs stay). */
export const docFolderPath = (workspaceId: string, folderId: string) =>
  `${workspaceDocFoldersPath(workspaceId)}/${encodeURIComponent(folderId)}`;

/**
 * `PUT` with {@link ArrangeRequest} puts the folder after another item among
 * the person's own docs and folders. Answers the {@link DocFolder}.
 */
export const docFolderPositionPath = (workspaceId: string, folderId: string) =>
  `${docFolderPath(workspaceId, folderId)}/position`;

/** A doc's id: a uuid. */
export const DocId = Schema.String.check(Schema.isUUID());

export type DocId = typeof DocId.Type;

/** A role an access list entry gives: `view`, `comment` or `edit`. */
export const DocRole = Schema.Literals(docAccessRoles);

export type DocRole = typeof DocRole.Type;

/** A document's kind: a prose doc, a slide deck or a workbook (`docKinds`). */
export const DocKind = Schema.Literals(docKinds);

export type DocKind = typeof DocKind.Type;

/** Who an access list entry names: one member of the workspace, or everyone in one named channel. */
export const DocShareTarget = Schema.Union([
  Schema.Struct({ kind: Schema.Literal("user"), userId: Schema.String }),
  Schema.Struct({ kind: Schema.Literal("channel"), channelId: Schema.String }),
]);

export type DocShareTarget = typeof DocShareTarget.Type;

/**
 * A new document's first state, instead of an empty one: `snapshot` is its
 * whole Yjs state in base64, at most `docMaxEncodedBytes` once decoded,
 * written in its kind's stored format `formatVersion` (the kind's first
 * when left out). It may hold no comment marks, images or link previews.
 */
export const DocSeed = Schema.Struct({
  snapshot: Schema.String,
  formatVersion: Schema.optionalKey(Schema.Int),
});

export type DocSeed = typeof DocSeed.Type;

/**
 * `POST` to {@link workspaceDocsPath}: a Private doc of the person's own,
 * optionally in one of their folders. A missing title is an empty one,
 * which the apps show as "Untitled"; a missing kind is a prose doc; a
 * missing seed an empty document.
 */
export const CreateDocRequest = Schema.Struct({
  title: Schema.optionalKey(Schema.String),
  folderId: Schema.optionalKey(Schema.NullOr(Schema.String)),
  kind: Schema.optionalKey(DocKind),
  seed: Schema.optionalKey(DocSeed),
});

/** `PATCH` to {@link docPath}. */
export const RenameDocRequest = Schema.Struct({ title: Schema.String });

/** `PUT` to {@link docFolderPlacePath}: `null` takes the doc out of any folder. */
export const MoveDocRequest = Schema.Struct({ folderId: Schema.NullOr(Schema.String) });

/** A doc or a folder beside others in one place: one's own docs, a Space, or a folder of either. */
export const PlacedItem = Schema.Struct({
  kind: Schema.Literals(["doc", "folder"]),
  id: Schema.String,
});

export type PlacedItem = typeof PlacedItem.Type;

/**
 * Where the caller has a doc: its Space (`null` for its owner's own docs),
 * and its folder there (`null` for the top).
 */
export const ExpectedDocPlace = Schema.Struct({
  spaceId: Schema.NullOr(Schema.String),
  folderId: Schema.NullOr(Schema.String),
});

export type ExpectedDocPlace = typeof ExpectedDocPlace.Type;

/**
 * `PUT` to a doc's or a folder's `…/position`: the item to go right after,
 * in the same place, or `null` for the top. An item that is not in that
 * place is refused with {@link DocPlaceChanged}, and so is a doc that is not
 * in `place` any more: `null` would put it on top of wherever someone moved
 * it to. Without `place` it is arranged where it is; a folder needs none.
 * The server makes the key; `placeAfter` in `docOrder.ts` makes the same one
 * from the same list.
 */
export const ArrangeRequest = Schema.Struct({
  after: Schema.NullOr(PlacedItem),
  place: Schema.optionalKey(ExpectedDocPlace),
});

export type ArrangeRequest = typeof ArrangeRequest.Type;

/** `POST` to {@link docSharePath}. */
export const ShareDocRequest = Schema.Struct({ target: DocShareTarget, role: DocRole });

/** `POST` to {@link docPublicLinkPath}. */
export const SetDocPublicLinkRequest = Schema.Struct({ enabled: Schema.Boolean });

/** `POST` to {@link docUnsharePath}. */
export const UnshareDocRequest = Schema.Struct({ target: DocShareTarget });

/** `POST` to {@link workspaceDocFoldersPath}. */
export const CreateDocFolderRequest = Schema.Struct({ name: Schema.String });

/** `PATCH` to {@link docFolderPath}. */
export const RenameDocFolderRequest = Schema.Struct({ name: Schema.String });

/** A channel on a doc's access list and the role its entry gives the channel. */
export const DocSharedChannel = Schema.Struct({
  channelId: Schema.String,
  name: Schema.String,
  role: DocRole,
});

export type DocSharedChannel = typeof DocSharedChannel.Type;

/** A person on a doc's access list and the role their own entry gives them. */
export const DocSharedPerson = Schema.Struct({
  userId: Schema.String,
  name: Schema.String,
  role: DocRole,
});

export type DocSharedPerson = typeof DocSharedPerson.Type;

/** Who made a doc's latest edit. */
export const DocEditor = Schema.Struct({
  userId: Schema.String,
  name: Schema.String,
});

export type DocEditor = typeof DocEditor.Type;

const docFields = {
  id: Schema.String,
  /**
   * Its kind. A client sees `slides` and `sheets` only when it asked for
   * them (`docKindsQueryName`). Missing from a server from before kinds (a
   * rollback) and from a copy cached before them, which reads as `doc`.
   */
  kind: DocKind.pipe(Schema.withDecodingDefaultKey(Effect.succeed("doc" as const))),
  /**
   * The Space it is in, whose members have it with their Space role;
   * `null` outside a Space. Missing as `kind` is, which reads as `null`.
   */
  spaceId: Schema.NullOr(Schema.String).pipe(Schema.withDecodingDefaultKey(Effect.succeed(null))),
  title: Schema.String,
  ownerId: Schema.String,
  ownerName: Schema.String,
  isOwner: Schema.Boolean,
  /** Whether the doc is in a Space or has any access list entry; Private when not. */
  isShared: Schema.Boolean,
  /** Whether anyone with the doc's public link can read it now, signed in or not. */
  hasPublicLink: Schema.Boolean,
  /** The person's role on it: `edit` for its owner. */
  role: DocRole,
  /** The owner's own folder, for the owner only; `null` for everyone else. */
  folderId: Schema.NullOr(Schema.String),
  /**
   * Its folder in its Space (`SpaceSummary.folders`), `null` at the Space's
   * top and outside one. Missing from a server from before Space folders.
   */
  spaceFolderId: Schema.optionalKey(Schema.NullOr(Schema.String)),
  /**
   * Its order key among the docs and folders of its place (`byOrder` in
   * `docOrder.ts`): for everyone in its Space, or its owner outside one.
   * `null` while nobody placed it, and for anyone who does not see the
   * place. Missing from a server from before the order, which cannot
   * arrange: the app then keeps its own order.
   */
  position: Schema.optionalKey(Schema.NullOr(Schema.String)),
  /** The channels on its access list the person may know of. */
  sharedChannelIds: Schema.Array(Schema.String),
  /** The same channels, by name, with the role each channel's entry gives. */
  sharedChannels: Schema.Array(DocSharedChannel),
  /**
   * The people on its access list the person's list may show: every one for
   * its owner, else only the person's own entry.
   */
  sharedPeople: Schema.Array(DocSharedPerson),
  /** The stored document format; a client that meets a higher one than it knows opens it read-only. */
  formatVersion: Schema.Int,
  createdAt: Schema.DateTimeUtcFromString,
  updatedAt: Schema.DateTimeUtcFromString,
  editedAt: Schema.DateTimeUtcFromString,
  /**
   * Who made its latest edit, as its room recorded it; `null` when none is
   * recorded (edited before rooms recorded it, or that person's account is
   * gone). Missing from a server from before it, and from a copy cached
   * before it: shown as nobody, never as the owner.
   */
  editedBy: Schema.optionalKey(Schema.NullOr(DocEditor)),
};

/** A doc as the signed-in person sees it in their list. */
export const Doc = Schema.TaggedStruct("Doc", docFields);

export type Doc = typeof Doc.Type;

/** One entry of a doc's access list. */
export const DocAccessEntry = Schema.Union([
  Schema.Struct({
    kind: Schema.Literal("user"),
    userId: Schema.String,
    name: Schema.String,
    image: Schema.NullOr(Schema.String),
    role: DocRole,
  }),
  Schema.Struct({
    kind: Schema.Literal("channel"),
    channelId: Schema.String,
    name: Schema.String,
    role: DocRole,
    /**
     * The channel's active members, only when the person may see who is in
     * it (a public channel, or a private one they are in); missing
     * otherwise, and from a server from before it.
     */
    memberIds: Schema.optionalKey(Schema.Array(Schema.String)),
  }),
]);

export type DocAccessEntry = typeof DocAccessEntry.Type;

/**
 * A doc's public link: its whole address, and who turned it on and when.
 * The address is the only secret that opens the public page.
 */
export const DocPublicLink = Schema.Struct({
  url: Schema.String,
  enabledByUserId: Schema.String,
  enabledByName: Schema.String,
  enabledAt: Schema.DateTimeUtcFromString,
});

export type DocPublicLink = typeof DocPublicLink.Type;

/**
 * One doc with its owner and access list. Its owner sees every entry;
 * anyone else sees the people on it and only the channels they are in.
 * `publicLink` is the doc's public link for its owner and editors only,
 * `null` for everyone else and while there is none (`hasPublicLink`
 * says whether there is one).
 */
export const DocDetails = Schema.TaggedStruct("DocDetails", {
  ...docFields,
  ownerImage: Schema.NullOr(Schema.String),
  entries: Schema.Array(DocAccessEntry),
  publicLink: Schema.NullOr(DocPublicLink),
});

export type DocDetails = typeof DocDetails.Type;

/** One of the signed-in person's own folders. Nobody else ever sees it. */
export const DocFolder = Schema.TaggedStruct("DocFolder", {
  id: Schema.String,
  name: Schema.String,
  /** Its order key among the person's own docs and folders, as {@link Doc}'s `position`. */
  position: Schema.optionalKey(Schema.NullOr(Schema.String)),
  createdAt: Schema.DateTimeUtcFromString,
  updatedAt: Schema.DateTimeUtcFromString,
});

export type DocFolder = typeof DocFolder.Type;

/** `GET` {@link workspaceDocsPath}: the person's docs, most recently changed first, and their folders. */
export const DocList = Schema.TaggedStruct("DocList", {
  docs: Schema.Array(Doc),
  folders: Schema.Array(DocFolder),
});

export type DocList = typeof DocList.Type;

/** The answer to {@link docLiveCheckPath}: the person's role on the doc now, and its stored format. */
export const DocLiveChecked = Schema.TaggedStruct("DocLiveChecked", {
  role: DocRole,
  formatVersion: Schema.Int,
});

export type DocLiveChecked = typeof DocLiveChecked.Type;

/** `DELETE` {@link docPath}: the doc is gone for everyone who had it. */
export const DocDeleted = Schema.TaggedStruct("DocDeleted", { id: Schema.String });

export type DocDeleted = typeof DocDeleted.Type;

/** `DELETE` {@link docFolderPath}: the folder is gone; `movedDocIds` are now at the top level. */
export const DocFolderDeleted = Schema.TaggedStruct("DocFolderDeleted", {
  id: Schema.String,
  movedDocIds: Schema.Array(Schema.String),
});

export type DocFolderDeleted = typeof DocFolderDeleted.Type;

/**
 * The doc does not exist or the person may not see it: one answer for
 * every case (an id that is not a uuid, a doc of another workspace, a
 * Private doc of someone else), so nobody learns a doc exists.
 */
export class DocNotFound extends Schema.TaggedError<
  DocNotFound,
  { readonly brand: unique symbol }
>()("DocNotFound", { message: Schema.String }) {}

/**
 * The workspace's owner or admins turned public links off, so no doc's
 * link can be turned on.
 */
export class PublicDocLinksDisabled extends Schema.TaggedError<
  PublicDocLinksDisabled,
  { readonly brand: unique symbol }
>()("PublicDocLinksDisabled", { message: Schema.String }) {}

/**
 * No doc of the workspace has a public link with this id: one answer for
 * a doc with no link, a Private doc and no doc at all, so an owner or
 * admin never learns a doc exists.
 */
export class PublicDocLinkNotFound extends Schema.TaggedError<
  PublicDocLinkNotFound,
  { readonly brand: unique symbol }
>()("PublicDocLinkNotFound", { message: Schema.String }) {}

/** The folder does not exist or is someone else's: one answer for every case. */
export class DocFolderNotFound extends Schema.TaggedError<
  DocFolderNotFound,
  { readonly brand: unique symbol }
>()("DocFolderNotFound", { message: Schema.String }) {}

/**
 * What is being arranged, or the item it was to go after, is not in that
 * place any more (moved or deleted meanwhile), or never was: one answer for
 * every case. The app reads the lists again.
 */
export class DocPlaceChanged extends Schema.TaggedError<
  DocPlaceChanged,
  { readonly brand: unique symbol }
>()("DocPlaceChanged", { message: Schema.String }) {}

/**
 * The person sees the doc, but their role does not allow this: a viewer
 * or commenter renaming it, anyone but its owner moving it or changing
 * its access list, or deleting it without being its owner, or an owner or
 * admin of the workspace.
 */
export class DocActionNotAllowed extends Schema.TaggedError<
  DocActionNotAllowed,
  { readonly brand: unique symbol }
>()("DocActionNotAllowed", { message: Schema.String }) {}
