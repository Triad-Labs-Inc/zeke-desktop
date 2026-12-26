import { byOrder, type Ordered } from "@zeke/shared/docOrder";
import {
  canDeleteSpaceDoc,
  firstNameOf,
  firstPeopleQuestion,
  isPersonalDoc,
  isSharedByYou,
  isSharedWithMe,
  sharedFromWords,
  sharedWithMeOf,
  type SharedWithMeTab,
  sharedWithName,
  sharedWithNamed,
  sharedWithOf,
} from "@zeke/shared/docPlaces";
import { byNameThenId } from "@zeke/shared/docRules";
import { canDeleteOthersSharedDoc } from "@zeke/shared/workspacePermissions";
import {
  byChanged,
  changedAtOf,
  type DocKindFilter,
  docKindFilters,
  docKindLabels,
  docDayLabel,
  docsOfKind,
  docTitleOf,
  roleWords,
} from "./docsListModel.ts";
import type { SharePerson } from "./docShareModel.ts";
import type { SpaceDocCount } from "./liveNotices.ts";
import { timeLabel } from "./messageModel.ts";
import type { Doc, SpaceDetails, SpaceSummary, WorkspaceRole } from "./wire.ts";

/**
 * What the Spaces tab, Personal, a Space's home and Shared with me show,
 * plain and pure, with the desktop app's rules and words (`docPlaces.ts`):
 * one list of Spaces with Personal first, each holding its folders and docs
 * in the order people arranged (`docOrder.ts`).
 *
 * A server from before that order sends no `position`: its lists keep the
 * order they had, docs most recently changed first and names by letter, and
 * its Spaces have no folders.
 *
 * Whatever says that something is missing ("Empty", "Only you", "Shared 0")
 * takes `known`, and stays unsaid until the lists it reads are
 * (`isListKnown`); what is there shows from the phone's copy too.
 */

/* ------------------------------------------------------------------ */
/* Order.                                                              */
/* ------------------------------------------------------------------ */

/** Whether a server that keeps the order sent every one of `items`. */
const areOrdered = (items: ReadonlyArray<Pick<Ordered, "position">>) =>
  items.every(({ position }) => position !== undefined);

/** The Spaces in the person's own order, or by name from an older server. */
export const spacesInOrder = (spaces: ReadonlyArray<SpaceSummary>): ReadonlyArray<SpaceSummary> =>
  [...spaces].sort(areOrdered(spaces) ? byOrder : byNameThenId);

/** A folder of Personal or of a Space, as a list shows it. */
export interface PlaceFolder extends Ordered {
  readonly name: string;
}

/** One row of a place's top: a doc in no folder, or a folder with what is in it. */
export type PlaceItem<Folder extends PlaceFolder = PlaceFolder> =
  | { readonly kind: "doc"; readonly doc: Doc }
  | { readonly kind: "folder"; readonly folder: Folder; readonly docs: ReadonlyArray<Doc> };

/** The folder a doc is in: its owner's in Personal, everyone's in a Space. */
export const folderIdOf = (doc: Pick<Doc, "spaceId" | "folderId" | "spaceFolderId">) =>
  doc.spaceId === null ? doc.folderId : (doc.spaceFolderId ?? null);

/**
 * What a place shows at its top, folders and docs mixed in the order
 * people arranged; from an older server the docs, most recently changed
 * first, then the folders by name. A doc whose folder is gone is at the
 * top.
 */
export function placeItems<Folder extends PlaceFolder>(
  docs: ReadonlyArray<Doc>,
  folders: ReadonlyArray<Folder>,
): ReadonlyArray<PlaceItem<Folder>> {
  const ordered = areOrdered(docs) && areOrdered(folders);
  const inFolder = new Map<string, Array<Doc>>(folders.map(({ id }) => [id, []]));
  const loose: Array<Doc> = [];
  for (const doc of ordered ? [...docs].sort(byOrder) : byChanged(docs)) {
    (inFolder.get(folderIdOf(doc) ?? "") ?? loose).push(doc);
  }
  const items: ReadonlyArray<PlaceItem<Folder>> = [
    ...loose.map((doc) => ({ kind: "doc" as const, doc })),
    ...[...folders]
      .sort(byNameThenId)
      .map((folder) => ({ kind: "folder" as const, folder, docs: inFolder.get(folder.id) ?? [] })),
  ];
  const keyOf = (item: PlaceItem<Folder>) => (item.kind === "doc" ? item.doc : item.folder);
  return ordered ? [...items].sort((a, b) => byOrder(keyOf(a), keyOf(b))) : items;
}

/* ------------------------------------------------------------------ */
/* A place's pills.                                                    */
/* ------------------------------------------------------------------ */

/** What a place's pills keep: everything, one kind, or in Personal what the person shared. */
export type PlaceFilter = DocKindFilter | "shared";

export interface PlacePill {
  readonly filter: PlaceFilter;
  readonly label: string;
}

/** "Docs 3"; an unknown none is only "Docs". */
const countedLabel = (label: string, count: number, known: boolean) =>
  count === 0 && !known ? label : `${label} ${count}`;

/** A place's pills with their counts, folders' docs included: Whiteboards only once there is one. */
export function placePills(
  docs: ReadonlyArray<Doc>,
  place: "personal" | "space",
  known: boolean,
): ReadonlyArray<PlacePill> {
  const [all, ...kinds] = docKindFilters.flatMap(({ filter, label }): ReadonlyArray<PlacePill> => {
    const count = docsOfKind(docs, filter).length;
    return filter === "all"
      ? [{ filter, label }]
      : filter === "whiteboard" && count === 0
        ? []
        : [{ filter, label: countedLabel(label, count, known) }];
  });
  return [
    ...(all === undefined ? [] : [all]),
    ...(place === "personal"
      ? [
          {
            filter: "shared" as const,
            label: countedLabel("Shared", docs.filter(isSharedByYou).length, known),
          },
        ]
      : []),
    ...kinds,
  ];
}

/**
 * The rows a pill keeps: all of `items`, or the matching docs in that order
 * without their folders, so one in a folder is found too.
 */
export const itemsKept = <Folder extends PlaceFolder>(
  items: ReadonlyArray<PlaceItem<Folder>>,
  filter: PlaceFilter,
): ReadonlyArray<PlaceItem<Folder>> => {
  if (filter === "all") {
    return items;
  }
  const docs = items.flatMap((item) => (item.kind === "doc" ? [item.doc] : item.docs));
  return (filter === "shared" ? docs.filter(isSharedByYou) : docsOfKind(docs, filter)).map(
    (doc) => ({ kind: "doc", doc }),
  );
};

/* ------------------------------------------------------------------ */
/* Here now.                                                           */
/* ------------------------------------------------------------------ */

/** How many people have each Space document open now, by its id. */
export type HereNow = Readonly<Record<string, SpaceDocCount>>;

/** The counts of a room's `Hello`, in place of every count held. */
export const hereNowSaid = (counts: ReadonlyArray<SpaceDocCount>): HereNow =>
  Object.fromEntries(counts.filter(({ count }) => count > 0).map((each) => [each.docId, each]));

/** One document's count changed; `0` takes it away, unless the doc has moved to another Space since. */
export const hereNowChanged = (held: HereNow, said: SpaceDocCount): HereNow => {
  if (said.count > 0) {
    return { ...held, [said.docId]: said };
  }
  if (held[said.docId]?.spaceId !== said.spaceId) {
    return held;
  }
  const { [said.docId]: _closed, ...others } = held;
  return others;
};

/**
 * The counts of Spaces with other people in them: in a Space of one's own
 * the only one here is the person, on another device.
 */
export const hereNowOfOthers = (
  held: HereNow,
  spaces: ReadonlyArray<Pick<SpaceSummary, "id" | "memberCount">>,
): HereNow => {
  const shared = new Set(spaces.filter(({ memberCount }) => memberCount > 1).map(({ id }) => id));
  return Object.fromEntries(Object.entries(held).filter(([, said]) => shared.has(said.spaceId)));
};

/** How many people have `doc` open now, in the Space it is in. */
export const hereNowOf = (held: HereNow, doc: Pick<Doc, "id" | "spaceId">): number => {
  const said = held[doc.id];
  return said !== undefined && said.spaceId === doc.spaceId ? said.count : 0;
};

/* ------------------------------------------------------------------ */
/* The Spaces tab's rows.                                              */
/* ------------------------------------------------------------------ */

/** A row's quiet line, and what it says in green after it: "2 here now". */
export interface RowLine {
  readonly detail: string;
  readonly live: string | null;
}

const countWords: Readonly<Record<DocKindFilter, readonly [string, string]>> = {
  all: ["item", "items"],
  doc: ["doc", "docs"],
  slides: ["deck", "decks"],
  sheets: ["sheet", "sheets"],
  whiteboard: ["whiteboard", "whiteboards"],
};

const counted = (count: number, filter: DocKindFilter) => {
  const [one, many] = countWords[filter];
  return `${count} ${count === 1 ? one : many}`;
};

/** "5 items", "2 decks"; none is "Empty" or "No decks", and `null` while that is not known. */
const contentsWords = (docs: ReadonlyArray<Doc>, filter: DocKindFilter, known: boolean) => {
  const count = docsOfKind(docs, filter).length;
  return count > 0
    ? counted(count, filter)
    : !known
      ? null
      : filter === "all"
        ? "Empty"
        : `No ${countWords[filter][1]}`;
};

const joined = (parts: ReadonlyArray<string | null>) =>
  parts.filter((part) => part !== null).join(" · ");

/** "11 people", "1 person". */
const peopleWords = (count: number) => (count === 1 ? "1 person" : `${count} people`);

/** Personal's row: "5 items · 2 shared", or "5 items · Only you". */
export const personalLine = (
  docs: ReadonlyArray<Doc>,
  filter: DocKindFilter,
  known: boolean,
): string => {
  const own = docs.filter(isPersonalDoc);
  const shared = docsOfKind(own, filter).filter(isSharedByYou).length;
  return joined([
    contentsWords(own, filter, known),
    shared > 0 ? `${shared} shared` : known ? "Only you" : null,
  ]);
};

/**
 * A Space's row: what is in it, then "Only you", "11 people", or what the
 * person may do when they cannot edit. While people have something of it
 * open, how many do takes the place of how many are in it.
 */
export function spaceLine(
  space: Pick<SpaceSummary, "id" | "role" | "memberCount">,
  docs: ReadonlyArray<Doc>,
  options: {
    readonly filter: DocKindFilter;
    readonly docsKnown: boolean;
    readonly spacesKnown: boolean;
    readonly hereNow: HereNow;
  },
): RowLine {
  const inSpace = docs.filter((doc) => doc.spaceId === space.id);
  // Someone with two documents open is in both counts, so the largest one is
  // as many as are surely here.
  const here = Math.max(0, ...inSpace.map((doc) => hereNowOf(options.hereNow, doc)));
  const who =
    space.role !== "edit"
      ? roleWords[space.role]
      : space.memberCount <= 1
        ? options.spacesKnown
          ? "Only you"
          : null
        : here > 0
          ? null
          : peopleWords(space.memberCount);
  return {
    detail: joined([contentsWords(inSpace, options.filter, options.docsKnown), who]),
    live: here > 0 ? `${here} here now` : null,
  };
}

/** Shared with me's row: "4 docs from people and channels", or that there is nothing. */
export function sharedWithMeLine(
  docs: ReadonlyArray<Doc>,
  filter: DocKindFilter,
  known: boolean,
): string {
  const kept = docsOfKind(docs.filter(isSharedWithMe), filter);
  if (kept.length === 0) {
    return !known
      ? ""
      : filter === "all"
        ? "Nothing shared with you yet"
        : `No ${countWords[filter][1]}`;
  }
  const from = [
    ...(sharedWithMeOf(kept, "people").length > 0 ? ["people"] : []),
    ...(sharedWithMeOf(kept, "channels").length > 0 ? ["channels"] : []),
  ].join(" and ");
  // Only prose docs are shared one by one.
  return `${counted(kept.length, filter === "all" ? "doc" : filter)} from ${from}`;
}

/** Docs in a Space the Spaces list does not have (it failed, or the docs heard of the Space first). */
export const unplacedDocs = (
  docs: ReadonlyArray<Doc>,
  spaces: ReadonlyArray<Pick<SpaceSummary, "id">>,
): ReadonlyArray<Doc> => {
  const listed = new Set(spaces.map(({ id }) => id));
  return docs.filter((doc) => doc.spaceId !== null && !listed.has(doc.spaceId));
};

/** Where a doc lives: its Space's name, "Personal", or who shared it ("Dev, in #launch"). */
export const docPlaceLabel = (
  doc: Doc,
  spaces: ReadonlyArray<Pick<SpaceSummary, "id" | "name">>,
): string =>
  doc.spaceId !== null
    ? (spaces.find(({ id }) => id === doc.spaceId)?.name ?? "Space")
    : doc.isOwner
      ? "Personal"
      : sharedFromWords(doc);

/* ------------------------------------------------------------------ */
/* Doc and folder rows.                                                */
/* ------------------------------------------------------------------ */

/** A doc's row anywhere: its kind, then `note`, then how many have it open. */
export const docLine = (doc: Doc, note: string | null, hereNow: HereNow): RowLine => {
  const here = hereNowOf(hereNow, doc);
  return {
    detail: joined([docKindLabels[doc.kind], note]),
    live: here > 0 ? `${here} here` : null,
  };
};

/**
 * Whom a Personal doc is shared with, by itself: "Shared with Priya",
 * "#launch, public link", "Shared with Priya, #launch +1"; `null` for a doc
 * only its owner has.
 */
export function sharedWithLine(doc: Doc): string | null {
  const targets = sharedWithOf(doc);
  const [first] = targets;
  if (first === undefined) {
    // Shared, but with nobody the list names (a channel since deleted).
    return doc.isShared ? "Shared" : null;
  }
  const names = targets
    .slice(0, sharedWithNamed)
    .map((target) => (target.kind === "person" ? firstNameOf(target.name) : sharedWithName(target)))
    .join(", ");
  const more = targets.length > sharedWithNamed ? ` +${targets.length - sharedWithNamed}` : "";
  return `${first.kind === "person" ? "Shared with " : ""}${names}${more}`;
}

/** A folder's row: "Folder · 3 docs", "Folder · 4 items" with other kinds in it, "Folder · Empty". */
export const folderLine = (docs: ReadonlyArray<Doc>, known: boolean): string => {
  const onlyDocs = docs.length > 0 && docs.every(({ kind }) => kind === "doc");
  return joined(["Folder", contentsWords(docs, onlyDocs ? "doc" : "all", known)]);
};

/** When the newest of `docs` changed, or `undefined` for none. */
export const newestChange = (docs: ReadonlyArray<Doc>): number | undefined =>
  docs.length === 0 ? undefined : Math.max(...docs.map(changedAtOf));

const shortWeekdays = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"] as const;

/** When something changed, at a row's end: "Just now", "9:41 AM", "Yesterday", "Mon", "9 Dec". */
export function changedWhen(at: number, now: number): string {
  if (now - at < 60_000) {
    return "Just now";
  }
  const date = new Date(at);
  const today = new Date(now);
  // Whole days between the two calendar days; rounded, as a day of a clock change is not 24 hours.
  const days = Math.round(
    (new Date(today.getFullYear(), today.getMonth(), today.getDate()).getTime() -
      new Date(date.getFullYear(), date.getMonth(), date.getDate()).getTime()) /
      86_400_000,
  );
  return days === 0
    ? timeLabel(at)
    : days === 1
      ? "Yesterday"
      : days < 7
        ? (shortWeekdays[date.getDay()] ?? "")
        : docDayLabel(date, now);
}

/* ------------------------------------------------------------------ */
/* Shared with me.                                                     */
/* ------------------------------------------------------------------ */

const sharedWithMeTabs: ReadonlyArray<{
  readonly tab: SharedWithMeTab;
  readonly label: string;
  /** What it says when nothing came that way. */
  readonly empty: string;
}> = [
  { tab: "all", label: "All", empty: "Nothing shared with you yet." },
  { tab: "people", label: "People", empty: "Nobody has shared a doc with you directly yet." },
  { tab: "channels", label: "Channels", empty: "Nothing shared with your channels yet." },
];

/** Shared with me's pills with their counts, and each one's words when it is empty. */
export const sharedWithMePills = (docs: ReadonlyArray<Doc>, known: boolean) =>
  sharedWithMeTabs.map(({ tab, label, empty }) => ({
    tab,
    label: tab === "all" ? label : countedLabel(label, sharedWithMeOf(docs, tab).length, known),
    empty,
  }));

/** The docs others shared, by themselves or with a channel, most recently changed first. */
export const sharedWithMeDocs = (docs: ReadonlyArray<Doc>, tab: SharedWithMeTab) =>
  byChanged(sharedWithMeOf(docs, tab));

/* ------------------------------------------------------------------ */
/* A Space's home.                                                     */
/* ------------------------------------------------------------------ */

/** The line under a Space's name: "You can edit · 6 people", or "Only you" once that is known. */
export const spaceAccessLine = (
  space: Pick<SpaceSummary, "role" | "memberCount">,
  known: boolean,
): string | null =>
  space.memberCount > 1
    ? `You ${roleWords[space.role].toLowerCase()} · ${peopleWords(space.memberCount)}`
    : known
      ? "Only you"
      : null;

/**
 * What adding `name` to a Space asks: once, for the first other person in
 * one that holds documents. `documentCount` is `null` while nobody can say
 * how many (`spaceDocsOf`), which is never none.
 */
export function firstPersonQuestion(
  name: string,
  space: Pick<SpaceSummary, "name" | "memberCount">,
  documentCount: number | null,
): AccessQuestion | null {
  if (space.memberCount > 1 || documentCount === 0) {
    return null;
  }
  const { title, description } = firstPeopleQuestion([name], documentCount, space.name);
  return { title, message: description };
}

/** How many people a Space's picker lists at once: typing narrows the rest. */
const peopleShown = 8;

/** Who New Space offers for `query`: active people other than the person, not picked yet, by name. */
export function peopleForSpace(
  people: ReadonlyArray<SharePerson>,
  pickedIds: ReadonlyArray<string>,
  query: string,
): ReadonlyArray<SharePerson> {
  const needle = query.trim().toLowerCase();
  if (needle === "") {
    return [];
  }
  return peopleAddable(people, pickedIds)
    .filter(({ name }) => name.toLowerCase().includes(needle))
    .slice(0, peopleShown);
}

/**
 * The people a Space's pickers offer. For a guest only those they share a
 * channel with, as the server allows (`canShareDocWithPerson`): the people
 * they may message, less those only an old conversation reaches (an older
 * server doesn't say which), or nobody until those (`null`) or their role
 * are known.
 */
export function peopleAddableToSpace(
  people: ReadonlyArray<SharePerson>,
  role: WorkspaceRole | null,
  messageable: ReadonlyArray<{ readonly userId: string; readonly canShareWith?: boolean }> | null,
): ReadonlyArray<SharePerson> {
  if (role !== null && role !== "guest") {
    return people;
  }
  const reachable = new Set(
    messageable?.filter((each) => each.canShareWith !== false).map(({ userId }) => userId),
  );
  return people.filter(({ userId }) => reachable.has(userId));
}

/** Everyone who can be added beside those of `takenIds`, by name. */
export const peopleAddable = (
  people: ReadonlyArray<SharePerson>,
  takenIds: ReadonlyArray<string>,
): ReadonlyArray<SharePerson> => {
  const taken = new Set(takenIds);
  return people
    .filter((person) => !person.isYou && !person.accessEnded && !taken.has(person.userId))
    .sort((a, b) => byNameThenId({ ...a, id: a.userId }, { ...b, id: b.userId }));
};

/* ------------------------------------------------------------------ */
/* What the person may do.                                             */
/* ------------------------------------------------------------------ */

/** What a doc's actions read of the Space it is in. */
export type SpaceForActions = Pick<SpaceSummary, "createdBy" | "role" | "folders"> & {
  /** Its members, once its home was read. */
  readonly members: SpaceDetails["members"] | null;
};

/** What the lists know of a doc's Space, or `null` for a doc outside one or a Space they do not have. */
export function spaceForActions(
  doc: Pick<Doc, "spaceId">,
  spaces: ReadonlyArray<SpaceSummary>,
  detailsOf: (spaceId: string) => SpaceDetails | null,
): SpaceForActions | null {
  const space = spaces.find(({ id }) => id === doc.spaceId);
  return space === undefined ? null : { ...space, members: detailsOf(space.id)?.members ?? null };
}

/**
 * What the person may do with a doc from its actions (the server decides):
 * rename it with `edit`; move a Personal doc between their own folders,
 * which leaves its sharing as it is, or in a Space where they edit any doc
 * between its folders; delete their own, or (an owner or admin) a shared
 * one of someone else's. In a Space deleting follows the Space's rule,
 * never the workspace role.
 */
export function docActionsOf(
  doc: Doc,
  viewer: { readonly id: string; readonly role: WorkspaceRole | null },
  space: SpaceForActions | null,
) {
  const inSpace = doc.spaceId !== null;
  return {
    canRename: doc.role === "edit",
    canMoveToFolder: inSpace
      ? space !== null && space.role === "edit" && space.folders !== undefined
      : isPersonalDoc(doc),
    canDelete: inSpace
      ? space === null
        ? doc.isOwner
        : canDeleteSpaceDoc(doc, space, viewer.id)
      : doc.isOwner ||
        (doc.isShared && viewer.role !== null && canDeleteOthersSharedDoc(viewer.role)),
  };
}

/** One place Move to folder offers: out of every folder (`null`), or one folder. */
export interface MoveTarget {
  readonly folderId: string | null;
  readonly name: string;
  /** Where the doc is now: shown checked, and choosing it changes nothing. */
  readonly current: boolean;
}

/**
 * Where Move to folder can put a doc: "Not in a folder", then the folders
 * of its place by name. A folder since deleted reads as not in one.
 */
export function moveTargetsOf(
  doc: Doc,
  folders: ReadonlyArray<PlaceFolder>,
): ReadonlyArray<MoveTarget> {
  const folderId = folderIdOf(doc);
  return [
    {
      folderId: null,
      name: "Not in a folder",
      current: !folders.some(({ id }) => id === folderId),
    },
    ...[...folders]
      .sort(byNameThenId)
      .map(({ id, name }) => ({ folderId: id, name, current: id === folderId })),
  ];
}

/** The Spaces a doc of the person's own may move to: those they can edit, in their order. */
export const spacesToMoveTo = (
  doc: Pick<Doc, "isOwner" | "spaceId">,
  spaces: ReadonlyArray<SpaceSummary>,
): ReadonlyArray<SpaceSummary> =>
  doc.isOwner ? spaces.filter(({ role, id }) => role === "edit" && id !== doc.spaceId) : [];

/* ------------------------------------------------------------------ */
/* What is asked first.                                                */
/* ------------------------------------------------------------------ */

/** What is asked before something changes who can open what. */
export interface AccessQuestion {
  readonly title: string;
  readonly message: string;
}

/**
 * What moving `doc` into `target` asks, or `null` when nobody gains or
 * loses it: a doc only its owner has, into a Space with nobody else. A doc
 * shared by itself loses that sharing, and it says with whom. The Spaces are
 * as the server has them now, never as the phone last heard of them.
 */
export function moveToSpaceQuestion(
  doc: Doc,
  target: Pick<SpaceSummary, "name" | "memberCount">,
  /** The Space it is in, `null` outside one. */
  source: Pick<SpaceSummary, "name" | "memberCount"> | null,
  /** Whether the docs list can say whom the doc is shared with (`isListKnown`). */
  sharingKnown: boolean,
): AccessQuestion | null {
  const alone = target.memberCount <= 1;
  const shared = isSharedByYou(doc);
  const sharedWith = sharedWithOf(doc).map(sharedWithName);
  // A document in a Space has no sharing of its own.
  const mayBeShared = source === null && !sharingKnown;
  const leavesOthers = source !== null && source.memberCount > 1;
  if (alone && !shared && !mayBeShared && !leavesOthers) {
    return null;
  }
  const parts = [
    alone
      ? `Only you will be able to open it, until you add people to ${target.name}.`
      : `Only the ${target.memberCount} members of ${target.name} will be able to open it, each with their Space role.`,
    ...(mayBeShared
      ? ["Any sharing of its own ends."]
      : shared
        ? [
            sharedWith.length === 0
              ? "Its own sharing ends."
              : `Its own sharing ends: ${sharedWith.join(", ")}.`,
          ]
        : []),
    ...(leavesOthers ? [`Anyone in ${source.name} who isn't in ${target.name} loses it.`] : []),
  ];
  return { title: `Move “${docTitleOf(doc.title)}” to ${target.name}?`, message: parts.join(" ") };
}

/** Leaving a Space takes everything in it: a document there is reached only through membership. */
export const leaveSpaceWords = (space: Pick<SpaceSummary, "name">) => ({
  title: `Leave “${space.name}”?`,
  message:
    "You lose access to everything in it, including what you made. A member who can edit can add you back.",
});

/** Where a folder is, for its words: Personal, or a Space by name. */
export type FolderPlace =
  { readonly kind: "personal" } | { readonly kind: "space"; readonly name: string };

const placeName = (place: FolderPlace) => (place.kind === "personal" ? "Personal" : place.name);

/** Who sees a folder, as its name prompts say it. */
export const folderPromptWords = (place: FolderPlace) =>
  place.kind === "personal"
    ? "Folders keep your docs in Personal together. Only you see them."
    : `Everyone in ${place.name} sees its folders.`;

/** A folder goes; what is in it stays in its place. */
export const deleteFolderWords = (folder: Pick<PlaceFolder, "name">, place: FolderPlace) => ({
  title: `Delete the folder “${folder.name}”?`,
  message: `Its docs stay in ${placeName(place)}, outside any folder. No doc is deleted.`,
});
