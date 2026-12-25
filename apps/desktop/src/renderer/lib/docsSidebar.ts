import type { DocRole, SpacesViewEncoded, WorkspaceRole } from "@zeke/shared";
import { byNameThenId } from "@zeke/shared/docRules";
import { canDeleteOthersSharedDoc } from "@zeke/shared/workspacePermissions";
import type { DocEncoded, DocFolderEncoded } from "../../docsIpc.ts";
import { roleWords } from "./docShare.ts";
import { firstNameOf } from "./roster.ts";
import { canDeleteSpaceDoc, docPlaceActionsOf, type SpaceOfDoc } from "./spaceAccess.ts";

/**
 * What the Spaces sidebar and its pages list, from the workspace's docs as
 * the main process keeps them (most recently changed first), plain and
 * pure. Every doc has exactly one home:
 *
 * - Personal: the person's own docs outside any Space, shared one by one
 *   or not, some in their folders. It shows as the first Space but is not
 *   one on the server: nobody can be added to it.
 * - A Space: the documents in it.
 * - Shared with me: other people's docs outside any Space, shared with the
 *   person or with a channel they are in. A page, not a Space.
 * - Unplaced: a doc whose Space the Spaces list does not have (it failed
 *   offline, or the docs heard of the Space first), listed on its own
 *   until it does, so it stays reachable.
 */

/** How many rows a list shows before its quiet "N more" row. */
export const docsShownBeforeMore = 5;

/** How many documents an open Space shows before its quiet "N more" (board A2). */
export const spaceDocsShownBeforeMore = 3;

export interface DocsFolderGroup {
  readonly folder: DocFolderEncoded;
  readonly docs: ReadonlyArray<DocEncoded>;
}

/** A Space as the sidebar lists it: what the Spaces list says of it. */
export interface DocsSpace {
  readonly id: string;
  readonly name: string;
  readonly role: DocRole;
  readonly memberCount: number;
}

export interface DocsSpaceGroup {
  readonly space: DocsSpace;
  readonly docs: ReadonlyArray<DocEncoded>;
}

export interface DocsTree {
  readonly personal: {
    /** Personal docs in no folder (or whose folder is gone). */
    readonly docs: ReadonlyArray<DocEncoded>;
    /** The person's folders, by name, each with its docs. */
    readonly folders: ReadonlyArray<DocsFolderGroup>;
  };
  /** The person's Spaces, by name, each with its documents. */
  readonly spaces: ReadonlyArray<DocsSpaceGroup>;
  /** Docs in a Space the Spaces list does not have. */
  readonly unplaced: ReadonlyArray<DocEncoded>;
}

/** The Space a doc is in, or `null` (a list cached before Spaces has none). */
export const spaceIdOf = (doc: Pick<DocEncoded, "spaceId">) => doc.spaceId ?? null;

/** A doc in the person's Personal: their own, outside any Space, shared or not. */
export const isPersonalDoc = (doc: DocEncoded) => doc.isOwner && spaceIdOf(doc) === null;

/** A doc on the Shared with me page: someone else's, outside any Space. */
export const isSharedWithMe = (doc: DocEncoded) => !doc.isOwner && spaceIdOf(doc) === null;

/**
 * Whether others can open a Personal doc: it has an access list entry or a
 * public link (`isShared` alone says nothing of the link).
 */
export const isSharedByYou = (doc: DocEncoded) =>
  isPersonalDoc(doc) && (doc.isShared || doc.hasPublicLink);

/** What a Space's sidebar row says at its end. */
export type SpaceMark =
  /** "Can view" or "Can comment", for who cannot edit. */
  | { readonly kind: "role"; readonly words: string }
  /** A lock: nobody else is in it. */
  | { readonly kind: "only-you" }
  | { readonly kind: "people"; readonly count: number };

export const spaceMarkOf = (space: Pick<DocsSpace, "role" | "memberCount">): SpaceMark =>
  space.role !== "edit"
    ? { kind: "role", words: roleWords[space.role] }
    : space.memberCount <= 1
      ? { kind: "only-you" }
      : { kind: "people", count: space.memberCount };

export function docsTree(
  docs: ReadonlyArray<DocEncoded>,
  folders: ReadonlyArray<DocFolderEncoded>,
  spaces: ReadonlyArray<DocsSpace>,
): DocsTree {
  const spaceDocs = new Map<string, Array<DocEncoded>>(spaces.map((space) => [space.id, []]));
  const folderDocs = new Map<string, Array<DocEncoded>>(folders.map((folder) => [folder.id, []]));
  const personalDocs: Array<DocEncoded> = [];
  const unplaced: Array<DocEncoded> = [];
  for (const doc of docs) {
    const spaceId = spaceIdOf(doc);
    if (spaceId !== null) {
      (spaceDocs.get(spaceId) ?? unplaced).push(doc);
    } else if (isPersonalDoc(doc)) {
      const inFolder = doc.folderId === null ? undefined : folderDocs.get(doc.folderId);
      (inFolder ?? personalDocs).push(doc);
    }
  }
  return {
    personal: {
      docs: personalDocs,
      folders: folders
        .toSorted(byNameThenId)
        .map((folder) => ({ folder, docs: folderDocs.get(folder.id) ?? [] })),
    },
    spaces: spaces
      .toSorted(byNameThenId)
      .map((space) => ({ space, docs: spaceDocs.get(space.id) ?? [] })),
    unplaced,
  };
}

/** Personal's access line: "Only you", or "Only you, except 2 docs you shared". */
export function personalAccessLine(personalDocs: ReadonlyArray<DocEncoded>): string {
  const shared = personalDocs.filter(isSharedByYou).length;
  return shared === 0
    ? "Only you"
    : `Only you, except ${shared === 1 ? "1 doc" : `${shared} docs`} you shared`;
}

/** Someone or something a Personal doc is shared with. */
export type SharedWith =
  | { readonly kind: "person"; readonly userId: string; readonly name: string }
  | { readonly kind: "channel"; readonly name: string }
  | { readonly kind: "public-link" };

/** Whom a Personal doc is shared with, by itself: people, then channels, then its public link. */
export const sharedWithOf = (doc: DocEncoded): ReadonlyArray<SharedWith> => [
  ...doc.sharedPeople.map(({ userId, name }) => ({ kind: "person" as const, userId, name })),
  ...doc.sharedChannels.map(({ name }) => ({ kind: "channel" as const, name })),
  ...(doc.hasPublicLink ? [{ kind: "public-link" as const }] : []),
];

export const sharedWithName = (target: SharedWith) =>
  target.kind === "person"
    ? target.name
    : target.kind === "channel"
      ? `#${target.name}`
      : "public link";

/** How many of them the "Shared with" column names before "+N". */
const sharedWithNamed = 2;

/**
 * The "Shared with" column's words: "Only you", "Priya Raman", "#launch,
 * public link", and how many more it does not name.
 */
export function sharedWithWords(doc: DocEncoded): {
  readonly names: string;
  readonly more: number;
} {
  const targets = sharedWithOf(doc);
  if (targets.length === 0) {
    // Shared, but with nobody the list names (a channel since deleted).
    return { names: doc.isShared ? "Shared" : "Only you", more: 0 };
  }
  return {
    names: targets.slice(0, sharedWithNamed).map(sharedWithName).join(", "),
    more: Math.max(0, targets.length - sharedWithNamed),
  };
}

/** How a doc on Shared with me reached the person; one can come both ways. */
export type SharedWithMeTab = "all" | "people" | "channels";

/** The docs a Shared with me tab lists, in the list's order. */
export function sharedWithMeOf(
  docs: ReadonlyArray<DocEncoded>,
  tab: SharedWithMeTab,
): ReadonlyArray<DocEncoded> {
  return docs.filter((doc) => {
    if (!isSharedWithMe(doc)) return false;
    const inChannel = doc.sharedChannels.length > 0;
    // The person's own entry, or nothing the list can name: still from its owner.
    const direct = doc.sharedPeople.length > 0 || !inChannel;
    return tab === "all" || (tab === "channels" ? inChannel : direct);
  });
}

/**
 * Who a doc on Shared with me came from: "Priya Raman" when shared with
 * the person, "Dev, in #launch" when only through channels, "Dev, in
 * #launch +1" for one more channel.
 */
export function sharedFromWords(doc: DocEncoded): string {
  const [first, ...others] = doc.sharedChannels;
  if (first === undefined || doc.sharedPeople.length > 0) {
    return doc.ownerName;
  }
  const more = others.length === 0 ? "" : ` +${others.length}`;
  return `${firstNameOf(doc.ownerName)}, in #${first.name}${more}`;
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
 * rename it with `edit`; move a Personal doc between their folders, which
 * leaves its sharing as it is; delete their own, or (an owner or admin) a
 * Shared one of someone else's. A doc in a Space follows the Space's rule instead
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
    canMove: isPersonalDoc(doc),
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
