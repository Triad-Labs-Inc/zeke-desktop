import {
  byOrder,
  type OrderChange,
  type Ordered,
  type OrderedRef,
  placeAfter,
} from "@zeke/shared/docOrder";
import { byNameThenId } from "@zeke/shared/docRules";
import type { DocEncoded, DocFolderEncoded } from "../../docsIpc.ts";
import type { SpaceFolderEncoded } from "../../spacesIpc.ts";
import { isPersonalDoc, spaceIdOf } from "./docsSidebar.ts";
import type { SpaceSummaryEncoded } from "./useSpaces.ts";

/**
 * Where docs and folders are arranged, and in which order, plain and pure:
 * the top of Personal or of a Space, or one folder of either. The order is
 * `docOrder.ts`'s, the server's own rule, so a drop shows where it will be
 * before the server answers ({@link planMove}).
 *
 * A list from a server from before the order has no `position` key: those
 * places keep the order this app always had ({@link hasOrder}), and nothing
 * in them can be arranged.
 */

/** A place docs are arranged in: `folderId` is `null` for its top, where its folders are too. */
export type DocPlace =
  | { readonly kind: "personal"; readonly folderId: string | null }
  | { readonly kind: "space"; readonly spaceId: string; readonly folderId: string | null };

/** A doc or a folder in a place. */
export type PlacedRef = OrderedRef<"doc" | "folder">;

/** What a place is read from: the docs list and the Spaces list, as the window holds them. */
export interface PlaceLists {
  readonly docs: ReadonlyArray<DocEncoded>;
  /** The person's own folders. */
  readonly folders: ReadonlyArray<DocFolderEncoded>;
  readonly spaces: ReadonlyArray<SpaceSummaryEncoded>;
}

export type AnyFolder = DocFolderEncoded | SpaceFolderEncoded;

export const samePlace = (a: DocPlace, b: DocPlace) => sameHome(a, b) && a.folderId === b.folderId;

/** Whether both are in Personal, or in the same Space. */
export const sameHome = (a: DocPlace, b: DocPlace) =>
  a.kind === "personal" ? b.kind === "personal" : b.kind === "space" && a.spaceId === b.spaceId;

/** The top of the Space, or of Personal, that `place` is in. */
export const topOf = (place: DocPlace): DocPlace => ({ ...place, folderId: null });

export const sameRef = (a: PlacedRef | null, b: PlacedRef | null) =>
  a === null || b === null ? a === b : a.kind === b.kind && a.id === b.id;

/** Each docs list by id, made once per list: every row asks, on every drag and draw. */
const docsById = new WeakMap<PlaceLists["docs"], ReadonlyMap<string, DocEncoded>>();

export function docOf({ docs }: PlaceLists, docId: string): DocEncoded | undefined {
  let byId = docsById.get(docs);
  if (byId === undefined) {
    byId = new Map(docs.map((doc) => [doc.id, doc]));
    docsById.set(docs, byId);
  }
  return byId.get(docId);
}

export const spaceOf = (lists: PlaceLists, spaceId: string) =>
  lists.spaces.find((space) => space.id === spaceId);

/** The folders at the top of the place's Space, or of Personal. */
export const foldersOf = (lists: PlaceLists, place: DocPlace): ReadonlyArray<AnyFolder> =>
  place.kind === "personal" ? lists.folders : (spaceOf(lists, place.spaceId)?.folders ?? []);

/**
 * The place a doc shows in, or `null` for one in none the person sees: on
 * Shared with me, or in a Space the list does not have. A doc whose folder
 * is gone shows at the top.
 */
export function placeOfDoc(lists: PlaceLists, doc: DocEncoded): DocPlace | null {
  const spaceId = spaceIdOf(doc);
  if (spaceId === null) {
    if (!isPersonalDoc(doc)) return null;
    const known = lists.folders.some((folder) => folder.id === doc.folderId);
    return { kind: "personal", folderId: known ? doc.folderId : null };
  }
  const space = spaceOf(lists, spaceId);
  if (space === undefined) return null;
  const folderId = doc.spaceFolderId ?? null;
  const known = space.folders?.some((folder) => folder.id === folderId) === true;
  return { kind: "space", spaceId, folderId: known ? folderId : null };
}

/** The top of the home a folder is in, or `null` once it is gone. */
export function placeOfFolder(lists: PlaceLists, folderId: string): DocPlace | null {
  if (lists.folders.some((folder) => folder.id === folderId)) {
    return { kind: "personal", folderId: null };
  }
  const space = lists.spaces.find((each) => each.folders?.some((folder) => folder.id === folderId));
  return space === undefined ? null : { kind: "space", spaceId: space.id, folderId: null };
}

export function placeOfItem(lists: PlaceLists, item: PlacedRef): DocPlace | null {
  if (item.kind === "folder") return placeOfFolder(lists, item.id);
  const doc = docOf(lists, item.id);
  return doc === undefined ? null : placeOfDoc(lists, doc);
}

/** One row of a place: a doc, or a folder with its docs in their order. */
export type PlaceItem =
  | { readonly kind: "doc"; readonly id: string; readonly doc: DocEncoded }
  | {
      readonly kind: "folder";
      readonly id: string;
      readonly folder: AnyFolder;
      readonly docs: ReadonlyArray<DocEncoded>;
    };

export const itemsOfDocs = (docs: ReadonlyArray<DocEncoded>): ReadonlyArray<PlaceItem> =>
  docs.map((doc) => ({ kind: "doc", id: doc.id, doc }));

/** Whether the server keeps the order of these: each says its `position`, set or not. */
export const hasOrder = (items: ReadonlyArray<{ readonly position?: string | null | undefined }>) =>
  items.every((item) => item.position !== undefined);

/** `docs` of one place in its order; as the list has them from an older server. */
const docsInOrder = (docs: ReadonlyArray<DocEncoded>) =>
  hasOrder(docs) ? docs.toSorted(byOrder) : docs;

/** The top of a home: its docs and folders in one order, or docs then folders by name without one. */
function topItems(
  folders: ReadonlyArray<AnyFolder>,
  docs: ReadonlyArray<DocEncoded>,
  docsOf: (folderId: string) => ReadonlyArray<DocEncoded>,
): ReadonlyArray<PlaceItem> {
  const folderItem = (folder: AnyFolder): PlaceItem => ({
    kind: "folder",
    id: folder.id,
    folder,
    docs: docsInOrder(docsOf(folder.id)),
  });
  if (!hasOrder(docs) || !hasOrder(folders)) {
    return [...itemsOfDocs(docs), ...folders.toSorted(byNameThenId).map(folderItem)];
  }
  const rowOf = (item: PlaceItem) => (item.kind === "doc" ? item.doc : item.folder);
  return [...itemsOfDocs(docs), ...folders.map(folderItem)].toSorted((a, b) =>
    byOrder(rowOf(a), rowOf(b)),
  );
}

export interface DocsSpaceGroup {
  readonly space: SpaceSummaryEncoded;
  readonly items: ReadonlyArray<PlaceItem>;
}

export interface DocsTree {
  /** The person's own docs and folders, in their order. */
  readonly personal: ReadonlyArray<PlaceItem>;
  /** The person's Spaces in their own order (by name without one), each with what is in it. */
  readonly spaces: ReadonlyArray<DocsSpaceGroup>;
  /** Docs in a Space the Spaces list does not have. */
  readonly unplaced: ReadonlyArray<DocEncoded>;
}

/** Every Space in the person's own order; by name from an older server. */
export const spacesInOrder = (spaces: ReadonlyArray<SpaceSummaryEncoded>) =>
  hasOrder(spaces) ? spaces.toSorted(byOrder) : spaces.toSorted(byNameThenId);

export function docsTree(lists: PlaceLists): DocsTree {
  /** By home (`""` for Personal), then by folder (`""` for its top). */
  const homes = new Map<string, Map<string, Array<DocEncoded>>>();
  const unplaced: Array<DocEncoded> = [];
  for (const doc of lists.docs) {
    const place = placeOfDoc(lists, doc);
    if (place === null) {
      if (spaceIdOf(doc) !== null) unplaced.push(doc);
      continue;
    }
    const homeId = place.kind === "personal" ? "" : place.spaceId;
    const home = homes.get(homeId) ?? new Map<string, Array<DocEncoded>>();
    homes.set(homeId, home);
    const folderId = place.folderId ?? "";
    const docs = home.get(folderId) ?? [];
    home.set(folderId, docs);
    docs.push(doc);
  }
  const itemsOf = (homeId: string, folders: ReadonlyArray<AnyFolder>) => {
    const docsOf = (folderId: string) => homes.get(homeId)?.get(folderId) ?? [];
    return topItems(folders, docsOf(""), docsOf);
  };
  return {
    personal: itemsOf("", lists.folders),
    spaces: spacesInOrder(lists.spaces).map((space) => ({
      space,
      items: itemsOf(space.id, space.folders ?? []),
    })),
    unplaced,
  };
}

const orderedAs =
  <Kind extends string>(kind: Kind) =>
  ({ id, position, createdAt }: Ordered) => ({ kind, id, position, createdAt });

/** Everything in a place in its order, as {@link placeAfter} reads it. */
export function itemsOfPlace(
  lists: PlaceLists,
  place: DocPlace,
): ReadonlyArray<Ordered & PlacedRef> {
  const docs = lists.docs.filter((doc) => {
    const own = placeOfDoc(lists, doc);
    return own !== null && samePlace(own, place);
  });
  const folders = place.folderId === null ? foldersOf(lists, place) : [];
  return [...docs.map(orderedAs("doc")), ...folders.map(orderedAs("folder"))].toSorted(byOrder);
}

/** What one drop changes in the lists, shown until the server's own answer is in them. */
export interface PlaceEdit {
  /** The doc that goes to another place, in its own home or not. */
  readonly moved: { readonly docId: string; readonly to: DocPlace } | null;
  /** New order keys, by the id of the doc, folder or Space. */
  readonly positions: ReadonlyMap<string, string>;
}

const editOf = (moved: PlaceEdit["moved"], changes: ReadonlyArray<OrderChange>): PlaceEdit => ({
  moved,
  positions: new Map(changes.map((change) => [change.id, change.position])),
});

/** `lists` as they will be once the server has `edits`, in their order. */
export const withEdits = (lists: PlaceLists, edits: ReadonlyArray<PlaceEdit>): PlaceLists =>
  edits.reduce(withEdit, lists);

function withEdit(lists: PlaceLists, { moved, positions }: PlaceEdit): PlaceLists {
  const placed = <Row extends { readonly id: string }>(row: Row): Row => {
    const position = positions.get(row.id);
    return position === undefined ? row : { ...row, position };
  };
  return {
    docs: lists.docs.map((doc) => {
      const row = placed(doc);
      if (moved === null || moved.docId !== doc.id) return row;
      const { to } = moved;
      if (to.kind === "space") {
        return { ...row, spaceId: to.spaceId, folderId: null, spaceFolderId: to.folderId };
      }
      const leftSpace = spaceIdOf(doc) !== null;
      return {
        ...row,
        folderId: to.folderId,
        // Out of its Space it has no sharing of its own.
        ...(leftSpace ? { spaceId: null, spaceFolderId: null, isShared: false } : {}),
      };
    }),
    folders: lists.folders.map(placed),
    spaces: lists.spaces.map((space) =>
      space.folders === undefined
        ? placed(space)
        : { ...placed(space), folders: space.folders.map(placed) },
    ),
  };
}

/**
 * What putting `item` right after `after` in `to` (`null` for the top)
 * changes: "changed" when either is not there any more, `null` when it is
 * there already. Whether it may go there is `dropRules.ts`'s to say.
 */
export function planMove(
  lists: PlaceLists,
  item: PlacedRef,
  to: DocPlace,
  after: PlacedRef | null,
): PlaceEdit | "changed" | null {
  const from = placeOfItem(lists, item);
  if (from === null) return "changed";
  const stays = samePlace(from, to);
  if (!hasOrder([...itemsOfPlace(lists, from), ...itemsOfPlace(lists, to)])) {
    // An older server keeps no order to show: only the folder changes.
    return stays ? null : editOf({ docId: item.id, to }, []);
  }
  const changes = placeAfter(itemsOfPlace(lists, to), item, after);
  if (changes === undefined) return "changed";
  if (stays && changes.length === 0) return null;
  return editOf(stays ? null : { docId: item.id, to }, changes);
}

/** {@link planMove} for a Space in the person's own list, after the Space `after`. */
export function planSpaceMove(
  lists: PlaceLists,
  spaceId: string,
  after: string | null,
): PlaceEdit | "changed" | null {
  if (spaceOf(lists, spaceId) === undefined) return "changed";
  const changes = placeAfter(
    lists.spaces.map(orderedAs("space")),
    { kind: "space", id: spaceId },
    after === null ? null : { kind: "space", id: after },
  );
  if (changes === undefined) return "changed";
  return changes.length === 0 ? null : editOf(null, changes);
}

/**
 * A list's rows until "N more" opens it: its first few docs and every
 * folder, so a folder never hides, in their order. `more` counts the docs
 * left out.
 */
export function shownItems(
  items: ReadonlyArray<PlaceItem>,
  expanded: boolean,
  docsBeforeMore: number,
): { readonly shown: ReadonlyArray<PlaceItem>; readonly more: number } {
  let docs = 0;
  const shown = items.filter(
    (item) => item.kind === "folder" || expanded || (docs += 1) <= docsBeforeMore,
  );
  return { shown, more: items.length - shown.length };
}

/** Every doc of a home, those in its folders where the folder is. */
export const docsOfItems = (items: ReadonlyArray<PlaceItem>): ReadonlyArray<DocEncoded> =>
  items.flatMap((item) => (item.kind === "doc" ? [item.doc] : item.docs));

/** Whether a home's own rows are in the order people arrange, so there are spots between them. */
export const isArranged = (items: ReadonlyArray<PlaceItem>) =>
  hasOrder(items.map((item) => (item.kind === "doc" ? item.doc : item.folder)));

export const refOf = (item: PlaceItem): PlacedRef => ({ kind: item.kind, id: item.id });

/** The name people know a place by: its folder's, its Space's, or Personal. */
export function placeName(lists: PlaceLists, place: DocPlace): string {
  if (place.folderId !== null) {
    const folder = foldersOf(lists, place).find((each) => each.id === place.folderId);
    if (folder !== undefined) return folder.name;
  }
  return homeName(lists, place);
}

export const homeName = (lists: PlaceLists, place: DocPlace) =>
  place.kind === "personal" ? "Personal" : (spaceOf(lists, place.spaceId)?.name ?? "this Space");
