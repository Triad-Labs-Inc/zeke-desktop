import type { DocRole, SpacesViewEncoded, WorkspaceRole } from "@zeke/shared";
import { byNameThenId } from "@zeke/shared/docRules";
import { canDeleteOthersSharedDoc } from "@zeke/shared/workspacePermissions";
import type { DocEncoded, DocFolderEncoded } from "../../docsIpc.ts";
import { roleWords } from "./docShare.ts";
import { canDeleteSpaceDoc, docPlaceActionsOf, type SpaceOfDoc } from "./spaceAccess.ts";

/**
 * What the Docs sidebar lists, from the workspace's docs as the main
 * process keeps them (most recently changed first), plain and pure:
 *
 * - Private: the person's own docs on nobody's access list. Those in one
 *   of their folders show under it; the rest (and any whose folder is
 *   gone) at the section's top. Folders are Private-only and one level.
 * - Spaces (board A1): one group per Space the person is in, by name,
 *   each with its documents, most recently changed first. A document in a
 *   Space shows there only, never under Private or Shared in channels.
 *   A Space where the person can only view or comment says so. A document
 *   whose Space the Spaces list does not have (yet: it failed offline, or
 *   the docs heard of the Space first) shows under Shared in channels
 *   until it does, so it stays reachable.
 * - Shared in channels: every other doc. Those on no channel the person
 *   can see in their channel list sit right under the heading; the others
 *   show under each such channel, so a doc shared with two channels shows
 *   twice. Channel groups come in the order of their newest doc.
 */

/** How many rows a list shows before its quiet "N more" row. */
export const docsShownBeforeMore = 5;

/** A channel a group can be named after: the person's channel list knows it. */
export interface DocsChannel {
  readonly id: string;
  readonly name: string;
  readonly visibility: "public" | "private";
}

export interface DocsFolderGroup {
  readonly folder: DocFolderEncoded;
  readonly docs: ReadonlyArray<DocEncoded>;
}

/** A Space as the sidebar lists it: what the Spaces list says of it. */
export interface DocsSpace {
  readonly id: string;
  readonly name: string;
  readonly role: DocRole;
}

export interface DocsSpaceGroup {
  readonly space: DocsSpace;
  readonly docs: ReadonlyArray<DocEncoded>;
  /** "Can view" or "Can comment" in grey on its row; `null` for an editor. */
  readonly roleHint: string | null;
}

/** How many documents an open Space shows before its quiet "N more" (board A2). */
export const spaceDocsShownBeforeMore = 3;

export interface DocsChannelGroup {
  readonly channel: DocsChannel;
  readonly docs: ReadonlyArray<DocEncoded>;
}

export interface DocsTree {
  /** Private docs in no folder. */
  readonly privateDocs: ReadonlyArray<DocEncoded>;
  /** The person's folders, by name, each with its docs. */
  readonly folders: ReadonlyArray<DocsFolderGroup>;
  /** Shared docs on no channel the person sees: shared with people only. */
  readonly peopleDocs: ReadonlyArray<DocEncoded>;
  readonly channelGroups: ReadonlyArray<DocsChannelGroup>;
  /** The person's Spaces, by name, each with its documents. */
  readonly spaceGroups: ReadonlyArray<DocsSpaceGroup>;
  /** What the Private heading opens. */
  readonly newestPrivate: DocEncoded | undefined;
  /** What the Shared heading opens. */
  readonly newestShared: DocEncoded | undefined;
}

/** A doc only its owner has. Everything else in the list is in a Space or Shared. */
export const isPrivateDoc = (doc: DocEncoded) => doc.isOwner && !doc.isShared;

/** The Space a doc is in, or `null` (a list cached before Spaces has none). */
export const spaceIdOf = (doc: DocEncoded) => doc.spaceId ?? null;

/** The sidebar section a doc shows in. */
export type DocSection = "space" | "private" | "shared";

/**
 * Where a doc shows: under its Space when `spaces` lists it, else Private
 * for the person's own unshared doc, else Shared in channels.
 */
export function docSectionOf(
  doc: DocEncoded,
  spaces: ReadonlyArray<{ readonly id: string }>,
): DocSection {
  const spaceId = spaceIdOf(doc);
  if (spaceId !== null) {
    return spaces.some((space) => space.id === spaceId) ? "space" : "shared";
  }
  return isPrivateDoc(doc) ? "private" : "shared";
}

/** The role a Space's sidebar row says in grey: only for who cannot edit (A1). */
export const roleHintOf = (role: DocRole): string | null =>
  role === "edit" ? null : roleWords[role];

export function docsTree(
  docs: ReadonlyArray<DocEncoded>,
  folders: ReadonlyArray<DocFolderEncoded>,
  channels: ReadonlyArray<DocsChannel>,
  spaces: ReadonlyArray<DocsSpace>,
): DocsTree {
  const spaceDocs = new Map<string, Array<DocEncoded>>(spaces.map((space) => [space.id, []]));
  const folderDocs = new Map<string, Array<DocEncoded>>(folders.map((folder) => [folder.id, []]));
  const channelById = new Map(channels.map((channel) => [channel.id, channel]));
  const channelDocs = new Map<string, Array<DocEncoded>>();
  const privateDocs: Array<DocEncoded> = [];
  const peopleDocs: Array<DocEncoded> = [];
  let newestPrivate: DocEncoded | undefined;
  let newestShared: DocEncoded | undefined;
  for (const doc of docs) {
    const section = docSectionOf(doc, spaces);
    if (section === "space") {
      spaceDocs.get(spaceIdOf(doc) ?? "")?.push(doc);
      continue;
    }
    if (section === "private") {
      newestPrivate ??= doc;
      const inFolder = doc.folderId === null ? undefined : folderDocs.get(doc.folderId);
      (inFolder ?? privateDocs).push(doc);
      continue;
    }
    newestShared ??= doc;
    const seen = doc.sharedChannelIds.filter((id) => channelById.has(id));
    if (seen.length === 0) {
      peopleDocs.push(doc);
    }
    for (const channelId of new Set(seen)) {
      const group = channelDocs.get(channelId);
      if (group === undefined) {
        channelDocs.set(channelId, [doc]);
      } else {
        group.push(doc);
      }
    }
  }
  return {
    privateDocs,
    folders: folders
      .toSorted(byNameThenId)
      .map((folder) => ({ folder, docs: folderDocs.get(folder.id) ?? [] })),
    peopleDocs,
    // A Map keeps insertion order: the channel of the newest doc first.
    channelGroups: [...channelDocs].flatMap(([channelId, grouped]) => {
      const channel = channelById.get(channelId);
      return channel === undefined ? [] : [{ channel, docs: grouped }];
    }),
    spaceGroups: spaces.toSorted(byNameThenId).map((space) => ({
      space,
      docs: spaceDocs.get(space.id) ?? [],
      roleHint: roleHintOf(space.role),
    })),
    newestPrivate,
    newestShared,
  };
}

/**
 * Docs with edits not synced that the list no longer has (access ended or
 * deleted while this window was elsewhere): the sidebar keeps a row for
 * each, so their page can still save or discard what is unsent.
 */
export function unsentMissingDocIds(
  docs: ReadonlyArray<DocEncoded>,
  unsentDocIds: ReadonlyArray<string>,
): ReadonlyArray<string> {
  const listed = new Set(docs.map((doc) => doc.id));
  return [...new Set(unsentDocIds)].filter((docId) => !listed.has(docId));
}

/** A list's rows: all of them once expanded, else the first few and how many more. */
export function shownRows<A>(
  rows: ReadonlyArray<A>,
  expanded: boolean,
  shownBeforeMore: number = docsShownBeforeMore,
): { readonly shown: ReadonlyArray<A>; readonly more: number } {
  if (expanded || rows.length <= shownBeforeMore) {
    return { shown: rows, more: 0 };
  }
  return { shown: rows.slice(0, shownBeforeMore), more: rows.length - shownBeforeMore };
}

/** A doc's title as people read it: "Untitled" for an empty one. */
export const docTitleOf = (title: string) => (title.trim() === "" ? "Untitled" : title);

/** A doc's Space as its delete rule sees it, with the person looking. */
export interface DocSpaceContext extends SpaceOfDoc {
  readonly viewerId: string;
}

/**
 * What the person may do with a doc from its menus (the server decides):
 * rename it with `edit`; move a Private doc of theirs between their
 * folders; delete their own, or (an owner or admin) a Shared one of
 * someone else's. A doc in a Space follows the Space's rule instead
 * (`canDeleteSpaceDoc`), never the workspace role: `space` is what the
 * Spaces list knows of it, or `null` while it knows nothing (only the
 * owner then).
 */
export function docActionsOf(
  doc: DocEncoded,
  workspaceRole: WorkspaceRole,
  space: DocSpaceContext | null = null,
) {
  const inSpace = spaceIdOf(doc) !== null;
  return {
    canRename: doc.role === "edit",
    canMove: isPrivateDoc(doc),
    canDelete: inSpace
      ? space === null
        ? doc.isOwner
        : canDeleteSpaceDoc(doc, space, space.viewerId)
      : doc.isOwner || (doc.isShared && canDeleteOthersSharedDoc(workspaceRole)),
  };
}

type WorkspaceSpaces = NonNullable<SpacesViewEncoded["workspace"]>;

/** What a doc's menus read of the Spaces list (`SpacesController` has both). */
export interface SpacesKnown {
  readonly workspace: WorkspaceSpaces | undefined;
  readonly homeOf: (spaceId: string) => WorkspaceSpaces["homes"][number] | undefined;
}

/**
 * What the Spaces list knows of a doc's Space, for its delete rule, or
 * `null` for a doc outside a Space or a Space the list does not hold.
 */
export function docSpaceContextOf(spaces: SpacesKnown, doc: DocEncoded): DocSpaceContext | null {
  const spaceId = spaceIdOf(doc);
  const listed = spaces.workspace;
  const summary = listed?.spaces.find((space) => space.id === spaceId);
  if (spaceId === null || listed === undefined || summary === undefined) {
    return null;
  }
  return {
    viewerId: listed.accountId,
    createdBy: summary.createdBy,
    role: summary.role,
    members: spaces.homeOf(spaceId)?.details?.members ?? null,
  };
}

/** Every action a doc's menus may offer the person, from what the lists know. */
export function docMenuOf(doc: DocEncoded, workspaceRole: WorkspaceRole, spaces: SpacesKnown) {
  return {
    ...docActionsOf(doc, workspaceRole, docSpaceContextOf(spaces, doc)),
    ...docPlaceActionsOf(doc, spaces.workspace?.spaces ?? []),
  };
}
