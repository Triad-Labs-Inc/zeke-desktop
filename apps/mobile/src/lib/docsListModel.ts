import { firstNameOf } from "@zeke/shared/docPlaces";
import { canHaveDocAccessList, type DocKind } from "@zeke/shared/docRules";
import { conversationKind } from "./sidebarModel.ts";
import type { Channel, Conversation, Doc, DocRole } from "./wire.ts";

/**
 * The words and lists of docs the phone's screens share: a conversation's
 * Docs tab (as the desktop's `conversationDocs.ts`), the kinds and their
 * pills, and Recent. What Personal, a Space and Shared with me list is in
 * `spacesModel.ts`.
 */

/** The doc screen of `docId`. */
export const docPath = (docId: string) => `/doc/${encodeURIComponent(docId)}`;

/** A doc's title as people read it: "Untitled" for an empty one. */
export const docTitleOf = (title: string) => (title.trim() === "" ? "Untitled" : title);

/**
 * Whether a list can be taken at its word: the server answered it, and
 * nothing has failed since. One from the phone's copy, or whose latest read
 * failed, shows what it has, but never says that something is missing.
 */
export const isListKnown = (list: {
  readonly status: "idle" | "loading" | "ready";
  readonly fromCache: boolean;
  readonly problem: string | null;
}): boolean => list.status === "ready" && !list.fromCache && list.problem === null;

/** Delete's question and what it says will happen, as the desktop dialog words it. */
export const deleteDocWords = (doc: Pick<Doc, "title" | "isShared">) => ({
  title: `Delete “${docTitleOf(doc.title)}”?`,
  message: doc.isShared
    ? "It is deleted for everyone who has it. This can't be undone."
    : "It is deleted for good. This can't be undone.",
});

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

/**
 * Who the person's own doc is shared with, in a few plain words: "Jonah",
 * "Priya, #launch", "Priya, Jonah, #launch", "Priya, Jonah and 2 others",
 * then its public link: "Priya, public link", or "Public link" alone.
 */
export function notesAudience(doc: Doc): string {
  if (!doc.hasPublicLink) {
    return listAudience(doc);
  }
  return doc.isShared ? `${listAudience(doc)}, public link` : "Public link";
}

/** Who is on the doc's own list, as {@link notesAudience} names them. */
function listAudience(doc: Doc): string {
  const names = [
    ...doc.sharedPeople.map((person) => firstNameOf(person.name)),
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

/** Whether anyone but the owner can open a doc: its list, its Space or its public link. */
const othersCanOpen = (doc: Doc) => doc.isShared || doc.hasPublicLink;

/** The person's own docs: Private ones ("Only you"), then Shared ones with who has each. */
export function docsForNotesSpace(docs: ReadonlyArray<Doc>) {
  const own = byEdited(docs).filter((doc) => doc.isOwner);
  return {
    privateRows: own
      .filter((doc) => !othersCanOpen(doc))
      .map((doc): ConversationDocRow => ({ doc, audience: "Only you" })),
    sharedRows: own
      .filter(othersCanOpen)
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
/* Spaces, kinds and Recent (the Spaces tab and a Space's home).        */
/* ------------------------------------------------------------------ */

/** What the Spaces tab's pills keep: every kind, or one. */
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

/** A kind as a row's spoken label and a New menu say it. */
export const docKindLabels: Readonly<Record<DocKind, string>> = {
  doc: "Doc",
  slides: "Slides",
  sheets: "Sheet",
  whiteboard: "Whiteboard",
};

const keptBy = (doc: Pick<Doc, "kind">, filter: DocKindFilter) =>
  filter === "all" || doc.kind === filter;

/** "6 members", "1 member". */
export const memberCountLabel = (count: number) => `${count} ${count === 1 ? "member" : "members"}`;

/** When a doc last changed: its last edit, else its last update. */
export const changedAtOf = (doc: Pick<Doc, "editedAt" | "updatedAt">) => {
  const edited = Date.parse(doc.editedAt);
  return Number.isNaN(edited) ? timeOf(doc.updatedAt) : edited;
};

/** Newest change first; the list's own order breaks ties. */
export const byChanged = (docs: ReadonlyArray<Doc>) =>
  docs
    .map((doc, index) => ({ doc, index }))
    .sort((a, b) => changedAtOf(b.doc) - changedAtOf(a.doc) || a.index - b.index)
    .map(({ doc }) => doc);

/** The documents the Spaces tab's Recent lists: of `filter`'s kind, newest change first. */
export function recentDocsOf(
  docs: ReadonlyArray<Doc>,
  filter: DocKindFilter,
  limit = 12,
): ReadonlyArray<Doc> {
  return byChanged(docs.filter((doc) => keptBy(doc, filter))).slice(0, limit);
}

/** Only the docs of `filter`'s kind, in their order. */
export const docsOfKind = (docs: ReadonlyArray<Doc>, filter: DocKindFilter) =>
  filter === "all" ? docs : docs.filter((doc) => doc.kind === filter);

/** What says which documents a Space holds: the workspace's docs list, and the Space's own. */
interface SpaceDocsSources {
  readonly docsList: Parameters<typeof isListKnown>[0] & { readonly docs: ReadonlyArray<Doc> };
  /** The Space's own list (`listSpaceDocs`), `read` once the server answered it on this visit. */
  readonly home: { readonly docs: ReadonlyArray<Doc> | null; readonly read: boolean } | undefined;
}

/**
 * A Space's documents, and whether that is surely all of them. A known docs
 * list says it (a doc moved elsewhere is not here), with those only the
 * Space's own list has, which it has not caught up with yet. While the docs
 * list is the phone's copy, or failed, the Space's own list decides once it
 * was read; before that, everything either of them has shows.
 */
export function spaceDocsOf(
  { docsList, home }: SpaceDocsSources,
  spaceId: string,
): { readonly docs: ReadonlyArray<Doc>; readonly known: boolean } {
  const read = home?.read === true;
  const listKnown = isListKnown(docsList);
  const own = home?.docs ?? [];
  const listed = read && !listKnown ? [] : docsList.docs;
  const ids = new Set(listed.map(({ id }) => id));
  const extra = read || !listKnown ? own.filter(({ id }) => !ids.has(id)) : [];
  return {
    docs: [...listed, ...extra].filter((doc) => doc.spaceId === spaceId),
    known: read || listKnown,
  };
}

const folderQuery = (folderId: string | null) =>
  folderId === null ? "" : `?folder=${encodeURIComponent(folderId)}`;

/** The Space screen of `spaceId`, or of one of its folders. */
export const spacePath = (spaceId: string, folderId: string | null = null) =>
  `/space/${encodeURIComponent(spaceId)}${folderQuery(folderId)}`;

/** The Personal screen, or one of the person's folders in it. */
export const personalPath = (folderId: string | null = null) => `/personal${folderQuery(folderId)}`;
