import { canHaveDocAccessList, type DocKind } from "@zeke/shared/docRules";
import { canDeleteOthersSharedDoc } from "@zeke/shared/workspacePermissions";
import { conversationKind } from "./sidebarModel.ts";
import type {
  Channel,
  Conversation,
  Doc,
  DocFolder,
  DocRole,
  DocSharedPerson,
  SpaceSummary,
  WorkspaceRole,
} from "./wire.ts";

/**
 * What the Docs tab and a conversation's Docs tab list, plain and pure, as
 * the desktop window has it (`docsSidebar.ts`, `conversationDocs.ts`), from
 * the workspace's docs as the server lists them (most recently changed
 * first):
 *
 * - Private: the person's own docs on nobody's access list. Those in one
 *   of their folders show under it; the rest (and any whose folder is
 *   gone) at the section's top, above the folders. That order is the
 *   desktop sidebar's and the spec's (a deleted folder's docs move to the
 *   top of Private), not board M1's. Folders are Private-only and one level, so
 *   sharing a doc moves it to Shared and making it private again puts it
 *   back in its folder (the server keeps `folderId`).
 * - Shared: every other doc outside a Space. Those on no channel the person sees sit right
 *   under the heading (shared with people); the others show under each
 *   such channel, so a doc shared with two channels shows twice. Channel
 *   groups come in the order of their newest doc.
 * - A doc in a Space (`spaceId`) is in neither: it shows under its Space,
 *   as the desktop sidebar has it (`docsSidebar.ts`).
 */

/** A channel a group can be named after: the person's channel list knows it. */
export interface DocsChannel {
  readonly id: string;
  readonly name: string;
  readonly visibility: "public" | "private";
}

export interface DocsFolderGroup {
  readonly folder: DocFolder;
  readonly docs: ReadonlyArray<Doc>;
}

export interface DocsChannelGroup {
  readonly channel: DocsChannel;
  readonly docs: ReadonlyArray<Doc>;
}

export interface DocsTree {
  /** Private docs in no folder. */
  readonly privateDocs: ReadonlyArray<Doc>;
  /** The person's folders, by name, each with its docs. */
  readonly folders: ReadonlyArray<DocsFolderGroup>;
  /** Shared docs on no channel the person sees: shared with people only. */
  readonly peopleDocs: ReadonlyArray<Doc>;
  readonly channelGroups: ReadonlyArray<DocsChannelGroup>;
}

/** The doc screen of `docId`. */
export const docPath = (docId: string) => `/doc/${encodeURIComponent(docId)}`;

/** A doc only its owner has. Everything else in the list is Shared. */
export const isPrivateDoc = (doc: Doc) => doc.isOwner && !doc.isShared;

/** A doc's title as people read it: "Untitled" for an empty one. */
export const docTitleOf = (title: string) => (title.trim() === "" ? "Untitled" : title);

/** Folders by name, case and accents aside; the id breaks a tie so the order never jumps. */
export const sortedFolders = (folders: ReadonlyArray<DocFolder>): ReadonlyArray<DocFolder> =>
  [...folders].sort(
    (a, b) =>
      a.name.localeCompare(b.name, undefined, { sensitivity: "base" }) || a.id.localeCompare(b.id),
  );

/** The channels the Shared section groups by: the workspace's channels, never a conversation. */
export const docsChannelsOf = (channels: ReadonlyArray<Channel>): ReadonlyArray<DocsChannel> =>
  channels.map(({ id, name, visibility }) => ({ id, name, visibility }));

export function docsTree(
  docs: ReadonlyArray<Doc>,
  folders: ReadonlyArray<DocFolder>,
  channels: ReadonlyArray<DocsChannel>,
): DocsTree {
  const folderDocs = new Map<string, Array<Doc>>(folders.map((folder) => [folder.id, []]));
  const channelById = new Map(channels.map((channel) => [channel.id, channel]));
  const channelDocs = new Map<string, Array<Doc>>();
  const privateDocs: Array<Doc> = [];
  const peopleDocs: Array<Doc> = [];
  for (const doc of docs) {
    if (doc.spaceId !== null) {
      continue;
    }
    if (isPrivateDoc(doc)) {
      const inFolder = doc.folderId === null ? undefined : folderDocs.get(doc.folderId);
      (inFolder ?? privateDocs).push(doc);
      continue;
    }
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
    folders: sortedFolders(folders).map((folder) => ({
      folder,
      docs: folderDocs.get(folder.id) ?? [],
    })),
    peopleDocs,
    // A Map keeps insertion order: the channel of the newest doc first.
    channelGroups: [...channelDocs].flatMap(([channelId, grouped]) => {
      const channel = channelById.get(channelId);
      return channel === undefined ? [] : [{ channel, docs: grouped }];
    }),
  };
}

/** Whether the list shows nothing in either section. */
export const isEmptyTree = (tree: DocsTree) =>
  tree.privateDocs.length === 0 &&
  tree.folders.length === 0 &&
  tree.peopleDocs.length === 0 &&
  tree.channelGroups.length === 0;

/**
 * What the person may do with a doc from its actions (the server decides):
 * rename it with `edit`; move a Private doc of theirs between their
 * folders; delete their own, or (an owner or admin) a Shared one of
 * someone else's.
 */
export function docActionsOf(doc: Doc, workspaceRole: WorkspaceRole | null) {
  return {
    canRename: doc.role === "edit",
    canMove: isPrivateDoc(doc),
    canDelete:
      doc.isOwner ||
      (doc.isShared && workspaceRole !== null && canDeleteOthersSharedDoc(workspaceRole)),
  };
}

/** Whether a doc has any action its sheet would offer. */
export const hasDocActions = (doc: Doc, workspaceRole: WorkspaceRole | null) => {
  const { canRename, canMove, canDelete } = docActionsOf(doc, workspaceRole);
  return canRename || canMove || canDelete;
};

/** One place Move to folder offers: out of every folder (`null`), or one folder. */
export interface MoveTarget {
  readonly folderId: string | null;
  readonly name: string;
  /** Where the doc is now: shown checked, and choosing it changes nothing. */
  readonly current: boolean;
}

/**
 * Where Move to folder can put a Private doc (board M9): "Not in a
 * folder", then the person's folders by name. A folder since deleted
 * reads as not in one.
 */
export function moveTargetsOf(
  doc: Doc,
  folders: ReadonlyArray<DocFolder>,
): ReadonlyArray<MoveTarget> {
  const inFolder = doc.folderId !== null && folders.some(({ id }) => id === doc.folderId);
  return [
    { folderId: null, name: "Not in a folder", current: !inFolder },
    ...sortedFolders(folders).map((folder) => ({
      folderId: folder.id,
      name: folder.name,
      current: folder.id === doc.folderId,
    })),
  ];
}

/** Delete's question and what it says will happen, as the desktop dialog words it. */
export const deleteDocWords = (doc: Pick<Doc, "title" | "isShared">) => ({
  title: `Delete “${docTitleOf(doc.title)}”?`,
  message: doc.isShared
    ? "It is deleted for everyone who has it. This can't be undone."
    : "It is deleted for good. This can't be undone.",
});

/** A folder goes; its docs stay, at the top of Private. */
export const deleteFolderWords = (folder: Pick<DocFolder, "name">) => ({
  title: `Delete the folder “${folder.name}”?`,
  message: "Its docs move to the top of Private. No doc is deleted.",
});

/** The first letters of who a doc shared with people only has, for its row's faces. */
export const sharedFacesOf = (doc: Doc, viewerId: string): ReadonlyArray<DocSharedPerson> => {
  const others = doc.sharedPeople.filter(({ userId }) => userId !== viewerId);
  const owner: ReadonlyArray<DocSharedPerson> =
    doc.isOwner || others.some(({ userId }) => userId === doc.ownerId)
      ? []
      : [{ userId: doc.ownerId, name: doc.ownerName, role: "edit" }];
  return [...owner, ...others].slice(0, 2);
};

/**
 * Docs with edits not synced that the list no longer has (access ended or
 * deleted while the phone was elsewhere): the list keeps a row for each,
 * so their page can still save or discard what is unsent.
 */
export function unsentMissingDocIds(
  docs: ReadonlyArray<Doc>,
  unsentDocIds: ReadonlyArray<string>,
): ReadonlyArray<string> {
  const listed = new Set(docs.map((doc) => doc.id));
  return [...new Set(unsentDocIds)].filter((docId) => !listed.has(docId));
}

/** The words of a role, as a card and a tab's rows say it. */
export const roleWords: Readonly<Record<DocRole, string>> = {
  edit: "Can edit",
  comment: "Can comment",
  view: "Can view",
};

/** A doc card's quiet line: "Doc · Can edit". */
export const docCardSubtitle = (role: DocRole) => `Doc · ${roleWords[role]}`;

/* ------------------------------------------------------------------ */
/* A conversation's Docs tab (boards M16, A5, A6, A7).                 */
/* ------------------------------------------------------------------ */

/** Whose docs a tab lists. */
export type DocsTabPlace =
  | { readonly kind: "channel"; readonly channelId: string; readonly name: string }
  | { readonly kind: "person"; readonly userId: string; readonly name: string }
  | { readonly kind: "notes" };

/** One row of a tab: the doc, and the plain words in its right column. */
export interface ConversationDocRow {
  readonly doc: Doc;
  readonly audience: string;
}

/** A tab's rows: one list, or the notes' two sections. */
export type ConversationDocs =
  | {
      readonly kind: "channel" | "person";
      readonly place: DocsTabPlace & { readonly kind: "channel" | "person" };
      readonly rows: ReadonlyArray<ConversationDocRow>;
      /** The person's own docs not yet shared here, for "Share a doc" (board M16). */
      readonly shareable: ReadonlyArray<Doc>;
      readonly count: number;
    }
  | {
      readonly kind: "notes";
      readonly privateRows: ReadonlyArray<ConversationDocRow>;
      readonly sharedRows: ReadonlyArray<ConversationDocRow>;
      readonly count: number;
    };

const timeOf = (iso: string) => {
  const time = Date.parse(iso);
  return Number.isNaN(time) ? 0 : time;
};

/** Newest change first; the list's own order breaks ties. */
const byEdited = (docs: ReadonlyArray<Doc>) =>
  docs
    .map((doc, index) => ({ doc, index }))
    .sort((a, b) => timeOf(b.doc.editedAt) - timeOf(a.doc.editedAt) || a.index - b.index)
    .map(({ doc }) => doc);

/**
 * Whose docs the tab of a channel or conversation lists, or `null` for a
 * place with no tab: a group, or a one-to-one with someone only on Slack.
 * A doc is never shared with a group.
 */
export function docsTabPlaceOf(
  place:
    | { readonly kind: "channel"; readonly channel: Pick<Channel, "id" | "name"> }
    | { readonly kind: "conversation"; readonly conversation: Conversation },
  viewerId: string,
): DocsTabPlace | null {
  if (place.kind === "channel") {
    return { kind: "channel", channelId: place.channel.id, name: place.channel.name };
  }
  const { conversation } = place;
  if (conversation.isNotes) {
    return { kind: "notes" };
  }
  if (
    conversationKind(conversation, viewerId) !== "dm" ||
    (conversation.slackPeople ?? []).length > 0
  ) {
    return null;
  }
  const other = conversation.people.find(({ userId }) => userId !== viewerId);
  return other === undefined ? null : { kind: "person", userId: other.userId, name: other.name };
}

/** The docs shared with a channel, each with the channel's own role: "#launch can view". */
export function docsForChannel(
  docs: ReadonlyArray<Doc>,
  channelId: string,
): ReadonlyArray<ConversationDocRow> {
  return byEdited(docs).flatMap((doc) => {
    const entry = doc.sharedChannels.find((each) => each.channelId === channelId);
    return entry === undefined ? [] : [{ doc, audience: roleWords[entry.role] }];
  });
}

/**
 * The docs the person and `other` shared with each other directly: theirs
 * on the other's list ("Priya can edit"), and the other's on theirs ("You
 * can view"). A doc both reach only through a channel is not here.
 */
export function docsForDirectMessage(
  docs: ReadonlyArray<Doc>,
  viewerId: string,
  other: { readonly userId: string; readonly name: string },
): ReadonlyArray<ConversationDocRow> {
  return byEdited(docs).flatMap((doc) => {
    if (doc.isOwner) {
      const entry = doc.sharedPeople.find((each) => each.userId === other.userId);
      return entry === undefined
        ? []
        : [{ doc, audience: `${other.name} ${lowerFirst(roleWords[entry.role])}` }];
    }
    if (doc.ownerId === other.userId) {
      const entry = doc.sharedPeople.find((each) => each.userId === viewerId);
      return entry === undefined
        ? []
        : [{ doc, audience: `You ${lowerFirst(roleWords[entry.role])}` }];
    }
    return [];
  });
}

const lowerFirst = (words: string) => words.charAt(0).toLowerCase() + words.slice(1);

/** A first name, as the notes' audience line writes people: "Priya" for "Priya Raman". */
const firstName = (name: string) => name.trim().split(/\s+/)[0] ?? name;

/**
 * Who the person's own doc is shared with, in a few plain words: "Jonah",
 * "Priya, #launch", "Priya, Jonah, #launch", "Priya, Jonah and 2 others".
 */
export function notesAudience(doc: Doc): string {
  const names = [
    ...doc.sharedPeople.map((person) => firstName(person.name)),
    ...doc.sharedChannels.map((channel) => `#${channel.name}`),
  ];
  if (names.length === 0) {
    // Shared, but with nobody the list names (a channel since deleted).
    return "Shared";
  }
  if (names.length <= 3) {
    return names.join(", ");
  }
  return `${names.slice(0, 2).join(", ")} and ${names.length - 2} others`;
}

/** The person's own docs: Private ones ("Only you"), then Shared ones with who has each. */
export function docsForNotesSpace(docs: ReadonlyArray<Doc>) {
  const own = byEdited(docs).filter((doc) => doc.isOwner);
  return {
    privateRows: own
      .filter((doc) => !doc.isShared)
      .map((doc): ConversationDocRow => ({ doc, audience: "Only you" })),
    sharedRows: own
      .filter((doc) => doc.isShared)
      .map((doc): ConversationDocRow => ({ doc, audience: notesAudience(doc) })),
  };
}

/** The person's own docs not yet shared with `place`, newest change first, for its "Share a doc". */
function shareableTo(
  docs: ReadonlyArray<Doc>,
  place: DocsTabPlace & { readonly kind: "channel" | "person" },
): ReadonlyArray<Doc> {
  return byEdited(docs).filter(
    (doc) =>
      doc.isOwner &&
      // A deck, a workbook, or a doc in a Space has no access list of its own.
      canHaveDocAccessList(doc) &&
      (place.kind === "channel"
        ? !doc.sharedChannelIds.includes(place.channelId)
        : !doc.sharedPeople.some((person) => person.userId === place.userId)),
  );
}

/**
 * What `place`'s Docs tab lists, or `null` when it has no tab: no place,
 * or a channel or one-to-one with nothing shared there yet. The notes
 * always have it.
 */
export function conversationDocsOf(
  place: DocsTabPlace | null,
  docs: ReadonlyArray<Doc>,
  viewerId: string,
): ConversationDocs | null {
  if (place === null) {
    return null;
  }
  if (place.kind === "notes") {
    const { privateRows, sharedRows } = docsForNotesSpace(docs);
    return {
      kind: "notes",
      privateRows,
      sharedRows,
      count: privateRows.length + sharedRows.length,
    };
  }
  const rows =
    place.kind === "channel"
      ? docsForChannel(docs, place.channelId)
      : docsForDirectMessage(docs, viewerId, place);
  return rows.length === 0
    ? null
    : { kind: place.kind, place, rows, shareable: shareableTo(docs, place), count: rows.length };
}

/** The Docs tab's heading line: "1 doc shared with this channel", "2 docs shared with Priya Raman". */
export function docsTabHeading(docs: ConversationDocs): string {
  if (docs.kind === "notes") {
    return "Every doc you made, private and shared";
  }
  const count = docs.count === 1 ? "1 doc" : `${docs.count} docs`;
  return docs.place.kind === "channel"
    ? `${count} shared with this channel`
    : `${count} shared with ${docs.place.name}`;
}

const monthNames = [
  "Jan",
  "Feb",
  "Mar",
  "Apr",
  "May",
  "Jun",
  "Jul",
  "Aug",
  "Sep",
  "Oct",
  "Nov",
  "Dec",
];

const dayMonthOf = (date: Date) => `${date.getDate()} ${monthNames[date.getMonth()] ?? ""}`;

/** A day as docs say it: "9 Dec", with the year when it is not `now`'s ("9 Dec 2025"). */
export const docDayLabel = (date: Date, now: number): string =>
  date.getFullYear() === new Date(now).getFullYear()
    ? dayMonthOf(date)
    : `${dayMonthOf(date)} ${date.getFullYear()}`;

/** When a doc last changed, in a few words (board M16): "2 min ago", "yesterday", "4 Dec". */
export function changedAgo(at: number, now: number): string {
  const minutes = Math.floor((now - at) / 60_000);
  if (minutes < 1) {
    return "just now";
  }
  if (minutes < 60) {
    return `${minutes} min ago`;
  }
  const hours = Math.floor(minutes / 60);
  if (hours < 24) {
    return hours === 1 ? "1 hour ago" : `${hours} hours ago`;
  }
  const days = Math.floor(hours / 24);
  if (days === 1) {
    return "yesterday";
  }
  if (days < 7) {
    return `${days} days ago`;
  }
  return dayMonthOf(new Date(at));
}

/** A tab row's quiet line: "Maya Chen · Changed 2 min ago", or only when it changed. */
export function docRowDetail(
  doc: Doc,
  now: number,
  options: { readonly showOwner: boolean },
): string {
  const edited = Date.parse(doc.editedAt);
  const changed = Number.isNaN(edited) ? "Changed" : `Changed ${changedAgo(edited, now)}`;
  return options.showOwner ? `${doc.ownerName} · ${changed}` : changed;
}

/* ------------------------------------------------------------------ */
/* Spaces, kinds and Recent (the Spaces hub and a Space's home).        */
/* ------------------------------------------------------------------ */

/** What the hub's and a Space's pills keep: every kind, or one. */
export type DocKindFilter = "all" | DocKind;

export const docKindFilters: ReadonlyArray<{
  readonly filter: DocKindFilter;
  readonly label: string;
}> = [
  { filter: "all", label: "All" },
  { filter: "doc", label: "Docs" },
  { filter: "slides", label: "Slides" },
  { filter: "sheets", label: "Sheets" },
  { filter: "whiteboard", label: "Whiteboards" },
];

const kindOrder: ReadonlyArray<DocKind> = ["doc", "slides", "sheets", "whiteboard"];

/** What a count of each kind is called, one and many: "doc", "decks". */
const kindCountWords: Readonly<Record<DocKind, readonly [string, string]>> = {
  doc: ["doc", "docs"],
  slides: ["deck", "decks"],
  sheets: ["sheet", "sheets"],
  whiteboard: ["whiteboard", "whiteboards"],
};

/** A kind as a row's spoken label and a New menu say it. */
export const docKindLabels: Readonly<Record<DocKind, string>> = {
  doc: "Doc",
  slides: "Slides",
  sheets: "Sheet",
  whiteboard: "Whiteboard",
};

const keptBy = (doc: Pick<Doc, "kind">, filter: DocKindFilter) =>
  filter === "all" || doc.kind === filter;

/** How many of each kind `docs` holds. */
export function kindCounts(docs: ReadonlyArray<Pick<Doc, "kind">>): Record<DocKind, number> {
  const counts: Record<DocKind, number> = { doc: 0, slides: 0, sheets: 0, whiteboard: 0 };
  for (const doc of docs) {
    counts[doc.kind] += 1;
  }
  return counts;
}

/** "6 members", "1 member". */
export const memberCountLabel = (count: number) => `${count} ${count === 1 ? "member" : "members"}`;

/**
 * What a Space holds, as its row in the hub says it: "3 docs · 2 decks ·
 * 1 sheet · 4 members", or "Empty · 4 members".
 */
export function spaceSummaryLine(
  docs: ReadonlyArray<Pick<Doc, "kind">>,
  memberCount: number,
): string {
  const counts = kindCounts(docs);
  const parts = kindOrder.flatMap((kind) => {
    const count = counts[kind];
    if (count === 0) {
      return [];
    }
    const [one, many] = kindCountWords[kind];
    return [`${count} ${count === 1 ? one : many}`];
  });
  return [...(parts.length === 0 ? ["Empty"] : parts), memberCountLabel(memberCount)].join(" · ");
}

/** When a doc last changed: its last edit, else its last update. */
const changedAtOf = (doc: Pick<Doc, "editedAt" | "updatedAt">) => {
  const edited = Date.parse(doc.editedAt);
  return Number.isNaN(edited) ? timeOf(doc.updatedAt) : edited;
};

/** Newest change first; the list's own order breaks ties. */
const byChanged = (docs: ReadonlyArray<Doc>) =>
  docs
    .map((doc, index) => ({ doc, index }))
    .sort((a, b) => changedAtOf(b.doc) - changedAtOf(a.doc) || a.index - b.index)
    .map(({ doc }) => doc);

/** The documents the hub's Recent lists: of `filter`'s kind, newest change first. */
export function recentDocsOf(
  docs: ReadonlyArray<Doc>,
  filter: DocKindFilter,
  limit = 12,
): ReadonlyArray<Doc> {
  return byChanged(docs.filter((doc) => keptBy(doc, filter))).slice(0, limit);
}

/** A Space's documents of `filter`'s kind, newest change first. */
export function spaceDocsOf(
  docs: ReadonlyArray<Doc>,
  spaceId: string,
  filter: DocKindFilter,
): ReadonlyArray<Doc> {
  return byChanged(docs.filter((doc) => doc.spaceId === spaceId && keptBy(doc, filter)));
}

/** Only the docs of `filter`'s kind, in their order. */
export const docsOfKind = (docs: ReadonlyArray<Doc>, filter: DocKindFilter) =>
  filter === "all" ? docs : docs.filter((doc) => doc.kind === filter);

/**
 * A Space's docs as the hub shows them: the docs list's, with those the
 * Space's own list answered (`listSpaceDocs`) laid over them, so a doc the
 * workspace list has not caught up with yet shows too. Newest change first.
 */
export function mergedSpaceDocs(
  listed: ReadonlyArray<Doc>,
  fromSpace: ReadonlyArray<Doc> | undefined,
  spaceId: string,
): ReadonlyArray<Doc> {
  const byId = new Map<string, Doc>();
  for (const doc of listed) {
    if (doc.spaceId === spaceId) byId.set(doc.id, doc);
  }
  for (const doc of fromSpace ?? []) {
    if (doc.spaceId === spaceId) byId.set(doc.id, doc);
  }
  return byChanged([...byId.values()]);
}

/** Where a doc lives, as a Recent row says it: its Space's name, else Private or Shared. */
export function docPlaceLabel(
  doc: Pick<Doc, "spaceId" | "isOwner" | "isShared">,
  spaces: ReadonlyArray<Pick<SpaceSummary, "id" | "name">>,
): string {
  if (doc.spaceId !== null) {
    return spaces.find((space) => space.id === doc.spaceId)?.name ?? "Space";
  }
  return doc.isOwner && !doc.isShared ? "Private" : "Shared";
}

/** Spaces by name, case and accents aside; the id breaks a tie. */
export const sortedSpaces = (spaces: ReadonlyArray<SpaceSummary>): ReadonlyArray<SpaceSummary> =>
  [...spaces].sort(
    (a, b) =>
      a.name.localeCompare(b.name, undefined, { sensitivity: "base" }) || a.id.localeCompare(b.id),
  );

/** The Space screen of `spaceId`. */
export const spacePath = (spaceId: string) => `/space/${encodeURIComponent(spaceId)}`;
