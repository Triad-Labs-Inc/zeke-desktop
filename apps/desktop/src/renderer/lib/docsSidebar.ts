import type { WorkspaceRole } from "@zeke/shared";
import { canDeleteOthersSharedDoc } from "@zeke/shared/workspacePermissions";
import type { DocEncoded, DocFolderEncoded } from "../../docsIpc.ts";

/**
 * What the Docs sidebar lists, from the workspace's docs as the main
 * process keeps them (most recently changed first), plain and pure:
 *
 * - Private: the person's own docs on nobody's access list. Those in one
 *   of their folders show under it; the rest (and any whose folder is
 *   gone) at the section's top. Folders are Private-only and one level.
 * - Shared: every other doc. Those on no channel the person can see in
 *   their channel list sit right under the heading; the others show under
 *   each such channel, so a doc shared with two channels shows twice.
 *   Channel groups come in the order of their newest doc.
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
  /** What the Private heading opens. */
  readonly newestPrivate: DocEncoded | undefined;
  /** What the Shared heading opens. */
  readonly newestShared: DocEncoded | undefined;
}

/** A doc only its owner has. Everything else in the list is Shared. */
export const isPrivateDoc = (doc: DocEncoded) => doc.isOwner && !doc.isShared;

const byName = (a: DocFolderEncoded, b: DocFolderEncoded) =>
  a.name.localeCompare(b.name, undefined, { sensitivity: "base" }) || a.id.localeCompare(b.id);

export function docsTree(
  docs: ReadonlyArray<DocEncoded>,
  folders: ReadonlyArray<DocFolderEncoded>,
  channels: ReadonlyArray<DocsChannel>,
): DocsTree {
  const folderDocs = new Map<string, Array<DocEncoded>>(folders.map((folder) => [folder.id, []]));
  const channelById = new Map(channels.map((channel) => [channel.id, channel]));
  const channelDocs = new Map<string, Array<DocEncoded>>();
  const privateDocs: Array<DocEncoded> = [];
  const peopleDocs: Array<DocEncoded> = [];
  let newestPrivate: DocEncoded | undefined;
  let newestShared: DocEncoded | undefined;
  for (const doc of docs) {
    if (isPrivateDoc(doc)) {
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
      .toSorted(byName)
      .map((folder) => ({ folder, docs: folderDocs.get(folder.id) ?? [] })),
    peopleDocs,
    // A Map keeps insertion order: the channel of the newest doc first.
    channelGroups: [...channelDocs].flatMap(([channelId, grouped]) => {
      const channel = channelById.get(channelId);
      return channel === undefined ? [] : [{ channel, docs: grouped }];
    }),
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
): { readonly shown: ReadonlyArray<A>; readonly more: number } {
  if (expanded || rows.length <= docsShownBeforeMore) {
    return { shown: rows, more: 0 };
  }
  return { shown: rows.slice(0, docsShownBeforeMore), more: rows.length - docsShownBeforeMore };
}

/** A doc's title as people read it: "Untitled" for an empty one. */
export const docTitleOf = (title: string) => (title.trim() === "" ? "Untitled" : title);

/**
 * What the person may do with a doc from its menus (the server decides):
 * rename it with `edit`; move a Private doc of theirs between their
 * folders; delete their own, or (an owner or admin) a Shared one of
 * someone else's.
 */
export function docActionsOf(doc: DocEncoded, workspaceRole: WorkspaceRole) {
  return {
    canRename: doc.role === "edit",
    canMove: isPrivateDoc(doc),
    canDelete: doc.isOwner || (doc.isShared && canDeleteOthersSharedDoc(workspaceRole)),
  };
}
