import type { DocRole, SpacesViewEncoded, WorkspaceRole } from "@zeke/shared";
import {
  canDeleteSpaceDoc,
  isPersonalDoc,
  sharedWithName,
  sharedWithNamed,
  sharedWithOf,
  type SpaceOfDoc,
} from "@zeke/shared/docPlaces";
import { canDeleteOthersSharedDoc } from "@zeke/shared/workspacePermissions";
import type { DocEncoded } from "../../docsIpc.ts";
import { roleWords } from "./docShare.ts";
import { docPlaceActionsOf } from "./spaceAccess.ts";

export {
  isPersonalDoc,
  isSharedByYou,
  isSharedWithMe,
  personalAccessLine,
  sharedFromWords,
  type SharedWith,
  type SharedWithMeTab,
  sharedWithMeOf,
  sharedWithOf,
} from "@zeke/shared/docPlaces";

/**
 * What the Spaces sidebar and its pages list, from the workspace's docs as
 * the main process keeps them (most recently changed first), plain and
 * pure (`arrangedPlaces.ts` puts them in their places and order). Every doc has
 * exactly one home:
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

/** How many docs a list shows before its quiet "N more" row. */
export const docsShownBeforeMore = 5;

/** How many documents an open Space shows before its quiet "N more" (board A2). */
export const spaceDocsShownBeforeMore = 3;

/** The Space a doc is in, or `null` (a list cached before Spaces has none). */
export const spaceIdOf = (doc: Pick<DocEncoded, "spaceId">) => doc.spaceId ?? null;

/** What a Space's sidebar row says at its end. */
export type SpaceMark =
  /** "Can view" or "Can comment", for who cannot edit. */
  | { readonly kind: "role"; readonly words: string }
  /** A lock: nobody else is in it. */
  | { readonly kind: "only-you" }
  | { readonly kind: "people"; readonly count: number };

export const spaceMarkOf = (space: {
  readonly role: DocRole;
  readonly memberCount: number;
}): SpaceMark =>
  space.role !== "edit"
    ? { kind: "role", words: roleWords[space.role] }
    : space.memberCount <= 1
      ? { kind: "only-you" }
      : { kind: "people", count: space.memberCount };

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

/** A doc's title as people read it: "Untitled" for an empty one. */
export const docTitleOf = (title: string) => (title.trim() === "" ? "Untitled" : title);

/** A doc's Space as its delete rule sees it, with the person looking. */
export interface DocSpaceContext extends SpaceOfDoc {
  readonly viewerId: string;
}

/**
 * What the person may do with a doc from its menus (the server decides):
 * rename it with `edit`; delete their own, or (an owner or admin) a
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
