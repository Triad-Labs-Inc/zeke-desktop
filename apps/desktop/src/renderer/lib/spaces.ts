import type { DocKind, DocRole } from "@zeke/shared";
import { byNameThenId } from "@zeke/shared/docRules";
import type { DocEncoded } from "../../docsIpc.ts";
import { windowLocale } from "./days.ts";
import { roleWords } from "./docShare.ts";
import { docsOfItems, type DocPlace, itemsOfDocs, type PlaceItem } from "./arrangedPlaces.ts";
import { docTitleOf, isPersonalDoc, isSharedByYou, spaceIdOf } from "./docsSidebar.ts";
import { firstNameOf } from "./roster.ts";
import type { WorkspaceDocs } from "./useDocs.ts";
import type { SpaceHomeEncoded, SpacesPage, WorkspaceSpaces } from "./useSpaces.ts";

export { firstPeopleQuestion } from "@zeke/shared/docPlaces";

/**
 * What the Spaces page, the homes (a Space's, Personal's, Shared with
 * me) and the Spaces sidebar show, plain and pure (boards A1 to A3): the
 * role and kind words, what a Space's card says, the homes' tabs, sort and
 * search, and when a document was last edited.
 */

/** A doc's kind; one listed before kinds is a prose doc. */
export const docKindOf = (doc: { readonly kind?: DocKind | undefined }): DocKind =>
  doc.kind ?? "doc";

const kindLabels: Readonly<Record<DocKind, string>> = {
  doc: "Doc",
  slides: "Slides",
  sheets: "Sheet",
  whiteboard: "Whiteboard",
};

/** One document kind, as a row's Kind column and ⌘T say it. */
export const kindLabel = (kind: DocKind) => kindLabels[kind];

/** How many of each kind `docs` holds. */
export function kindCounts(docs: ReadonlyArray<Pick<DocEncoded, "kind">>): Record<DocKind, number> {
  const counts: Record<DocKind, number> = { doc: 0, slides: 0, sheets: 0, whiteboard: 0 };
  for (const doc of docs) {
    counts[docKindOf(doc)] += 1;
  }
  return counts;
}

/** A Space's documents, from the docs list (most recently changed first). */
export const docsOfSpace = (docs: ReadonlyArray<DocEncoded>, spaceId: string) =>
  docs.filter((doc) => doc.spaceId === spaceId);

/**
 * How the Spaces list stands where the sidebar and the Spaces page show it:
 * still loading with nothing from the cache, failed with nothing to show, or
 * `known`, when an empty one says there is none ({@link docsListViewOf}).
 */
export function spacesListViewOf(list: WorkspaceSpaces | undefined): {
  readonly loading: boolean;
  readonly failed: boolean;
  readonly known: boolean;
} {
  return {
    known: list?.status === "loaded" && !list.fromCache && list.error === null,
    loading: list === undefined || (list.status === "loading" && !list.fromCache),
    failed: list?.status === "error" && list.spaces.length === 0,
  };
}

/**
 * How the docs list stands, as {@link spacesListViewOf}. A list shown from
 * this computer's cache, or whose latest load failed, may miss docs: only
 * once `known` does an empty one say there is nothing.
 */
export function docsListViewOf(list: WorkspaceDocs | undefined): {
  readonly loading: boolean;
  readonly failed: boolean;
  readonly known: boolean;
} {
  // A failed load keeps the list it had, and its status, with `error` beside it.
  const failed = list !== undefined && (list.status === "error" || list.error !== null);
  return {
    loading:
      list === undefined ||
      list.status === "idle" ||
      (list.status === "loading" && !list.fromCache),
    failed,
    known: list?.status === "loaded" && !list.fromCache && !failed,
  };
}

/** A tab of a Space's home: everything, or one kind. */
export type SpaceTab = "all" | DocKind;

export const spaceTabs: ReadonlyArray<{ readonly tab: SpaceTab; readonly label: string }> = [
  { tab: "all", label: "All" },
  { tab: "doc", label: "Docs" },
  { tab: "slides", label: "Slides" },
  { tab: "sheets", label: "Sheets" },
  { tab: "whiteboard", label: "Whiteboards" },
];

/** How many documents each tab holds. */
export function tabCounts(docs: ReadonlyArray<Pick<DocEncoded, "kind">>): Record<SpaceTab, number> {
  return { all: docs.length, ...kindCounts(docs) };
}

/** The documents of a tab, in the list's order. */
export const docsOfTab = (docs: ReadonlyArray<DocEncoded>, tab: SpaceTab) =>
  tab === "all" ? docs : docs.filter((doc) => docKindOf(doc) === tab);

/** A tab of Personal's home: a Space's, or the docs the person shared from it. */
export type PersonalTab = SpaceTab | "shared";

/** Personal's tabs with their counts: Whiteboards only once there is one. */
export function personalTabs(
  docs: ReadonlyArray<DocEncoded>,
  /** Files on their way in, counted with the documents they become. */
  onTheWay: ReadonlyArray<Pick<DocEncoded, "kind">> = [],
): ReadonlyArray<{ readonly tab: PersonalTab; readonly label: string; readonly count: number }> {
  const counts = tabCounts([...docs, ...onTheWay]);
  return [
    ...spaceTabs
      .filter(({ tab }) => tab !== "whiteboard" || counts.whiteboard > 0)
      .map((each) => ({ ...each, count: counts[each.tab] })),
    { tab: "shared", label: "Shared by you", count: docs.filter(isSharedByYou).length },
  ];
}

export const docsOfPersonalTab = (docs: ReadonlyArray<DocEncoded>, tab: PersonalTab) =>
  tab === "shared" ? docs.filter(isSharedByYou) : docsOfTab(docs, tab);

/** Where files dropped on a page go (the Spaces page is Personal's), or `null` for nowhere. */
export function placeOfSpacesPage(page: SpacesPage | null): DocPlace | null {
  if (page === null || page.kind === "personal") return { kind: "personal", folderId: null };
  return page.kind === "space" ? { kind: "space", spaceId: page.spaceId, folderId: null } : null;
}

/** How a home orders its rows: "order" is the one people arrange (`arrangedPlaces.ts`). */
export type HomeSort = "order" | "edited" | "name";

/** A doc as the Name sort orders it: by its title as people read it. */
const named = (doc: DocEncoded) => ({ name: docTitleOf(doc.title), id: doc.id });

/**
 * The rows a home shows of its tab's `docs`: those whose title holds
 * `query` (any case), newest edit first or by name; as given with "order".
 */
export function homeRows(
  docs: ReadonlyArray<DocEncoded>,
  options: { readonly sort: HomeSort; readonly query: string },
): ReadonlyArray<DocEncoded> {
  const needle = options.query.trim().toLowerCase();
  const kept =
    needle === ""
      ? docs
      : docs.filter((doc) => docTitleOf(doc.title).toLowerCase().includes(needle));
  if (options.sort === "order") {
    return kept;
  }
  return options.sort === "name"
    ? kept.toSorted((a, b) => byNameThenId(named(a), named(b)))
    : kept.toSorted((a, b) => Date.parse(b.editedAt) - Date.parse(a.editedAt));
}

/**
 * The rows a home shows of `items`, all that is in it: everything with its
 * folders while it is `whole`, in the order people arrange with every kind
 * and no search; else only the documents of its tab (`docsOf`) that match.
 */
export function homeItems(
  items: ReadonlyArray<PlaceItem>,
  docsOf: (docs: ReadonlyArray<DocEncoded>) => ReadonlyArray<DocEncoded>,
  options: { readonly tab: string; readonly sort: HomeSort; readonly query: string },
): { readonly items: ReadonlyArray<PlaceItem>; readonly whole: boolean } {
  return options.sort === "order" && options.tab === "all" && options.query.trim() === ""
    ? { items, whole: true }
    : { items: itemsOfDocs(homeRows(docsOf(docsOfItems(items)), options)), whole: false };
}

const editedTime = new Intl.DateTimeFormat(windowLocale, { hour: "2-digit", minute: "2-digit" });
const editedWeekday = new Intl.DateTimeFormat(windowLocale, { weekday: "long" });
const editedDay = new Intl.DateTimeFormat(windowLocale, { day: "numeric", month: "short" });

const sameDay = (a: Date, b: Date) =>
  a.getFullYear() === b.getFullYear() &&
  a.getMonth() === b.getMonth() &&
  a.getDate() === b.getDate();

/**
 * When a document was last edited, by itself (`alone`, a column's words)
 * and as the end of a sentence (`after`).
 */
function editedMoment(iso: string, now: Date): { readonly alone: string; readonly after: string } {
  const at = new Date(iso);
  const since = now.getTime() - at.getTime();
  if (Number.isNaN(since)) {
    return { alone: "", after: "" };
  }
  if (since < 60_000) {
    return { alone: "Just now", after: "just now" };
  }
  if (sameDay(at, now)) {
    const time = editedTime.format(at);
    return { alone: time, after: `at ${time}` };
  }
  const yesterday = new Date(now);
  yesterday.setDate(now.getDate() - 1);
  if (sameDay(at, yesterday)) {
    return { alone: "Yesterday", after: "yesterday" };
  }
  const day = (since < 7 * 24 * 60 * 60_000 ? editedWeekday : editedDay).format(at);
  return { alone: day, after: `on ${day}` };
}

/**
 * When a document was last edited, as the home's Edited column says it:
 * "Just now", a time today ("10:12"), "Yesterday", a weekday this week
 * ("Monday"), else a date ("11 Dec").
 */
export const editedWhen = (iso: string, now: Date): string => editedMoment(iso, now).alone;

/**
 * The access line's role ("You can edit"). The home's access line under
 * its description (A2, A3) is the role, then " · " and a note; a narrow
 * column (F31b) shows the role alone.
 */
export const roleLine = (role: DocRole) => `You ${roleWords[role].toLowerCase()}`;

/** The access line's note after the role. */
export const accessNote = (madeByYou: boolean) =>
  madeByYou ? "You made this Space" : "Every member's role applies to every document here";

/**
 * Who made a document's latest edit, as the home's "Last edited by" says
 * it: "You" for the person looking, else their name; `null` while none is
 * recorded (an older server, a doc nobody edited since editors were
 * recorded, or a deleted account), never its owner in their place.
 */
export function editedByName(doc: Pick<DocEncoded, "editedBy">, viewerId: string): string | null {
  const editor = doc.editedBy ?? null;
  if (editor === null) {
    return null;
  }
  return editor.userId === viewerId ? "You" : editor.name;
}

/**
 * Who made a document's latest edit and when, as the Spaces page says it:
 * "You edited at 09:40", "Jonah edited yesterday", "Dev edited on Monday";
 * "Edited just now" while no editor is recorded.
 */
export function editedLine(
  doc: Pick<DocEncoded, "editedBy" | "editedAt">,
  viewerId: string,
  now: Date,
): string {
  const name = editedByName(doc, viewerId);
  const who = name === null ? "Edited" : `${firstNameOf(name)} edited`;
  return `${who} ${editedMoment(doc.editedAt, now).after}`.trimEnd();
}

/**
 * Where a document lives, as the Spaces page says it: its Space's name,
 * "Personal", or for one someone else shared the channel it came through
 * ("#launch"), else "Shared with me".
 */
export function docPlaceName(
  doc: DocEncoded,
  spaces: ReadonlyArray<{ readonly id: string; readonly name: string }>,
): string {
  const spaceId = spaceIdOf(doc);
  if (spaceId !== null) {
    return spaces.find((space) => space.id === spaceId)?.name ?? "In a Space";
  }
  if (isPersonalDoc(doc)) {
    return "Personal";
  }
  const [channel] = doc.sharedChannels;
  return channel === undefined || doc.sharedPeople.length > 0
    ? "Shared with me"
    : `#${channel.name}`;
}

/** Who is in a Space, as its card says it: "Only you", "6 people", "4 people · you can view". */
export function peopleLine({
  memberCount,
  role,
}: {
  readonly memberCount: number;
  readonly role: DocRole;
}): string {
  const people = memberCount <= 1 ? "Only you" : `${memberCount} people`;
  return role === "edit" ? people : `${people} · you ${roleWords[role].toLowerCase()}`;
}

/** What the docs of one place come to, for its card. */
export interface DocsSum {
  readonly count: number;
  readonly latest: Pick<DocEncoded, "editedAt" | "editedBy">;
}

/** Personal, among the Space ids of {@link docsSums}. */
export const personalSum = "";

/** The docs of each Space, by its id, and of {@link personalSum}; none for a place without docs. */
export function docsSums(docs: ReadonlyArray<DocEncoded>): ReadonlyMap<string, DocsSum> {
  const sums = new Map<string, DocsSum>();
  for (const doc of docs) {
    const place = spaceIdOf(doc) ?? (isPersonalDoc(doc) ? personalSum : null);
    if (place === null) continue;
    const sum = sums.get(place);
    sums.set(place, {
      count: (sum?.count ?? 0) + 1,
      latest:
        sum === undefined || Date.parse(doc.editedAt) > Date.parse(sum.latest.editedAt)
          ? doc
          : sum.latest,
    });
  }
  return sums;
}

/**
 * How much is in a place and its latest edit, as its card says it: "8 docs ·
 * Priya edited just now", without "you" where nobody else is (`alone`).
 *
 * `null` for a place without docs, unless the list is `known` and the person
 * is alone there: the docs and the Spaces load apart, so a Space someone was
 * just added to may be listed before its docs are.
 */
export function docsLine(
  sum: DocsSum | undefined,
  {
    known,
    viewerId,
    now,
    alone = true,
  }: {
    readonly known: boolean;
    readonly viewerId: string;
    readonly now: Date;
    readonly alone?: boolean;
  },
): string | null {
  if (sum === undefined) {
    return known && alone ? "No docs yet" : null;
  }
  const { count, latest } = sum;
  const editor = latest.editedBy ?? null;
  const isYours = editor?.userId === viewerId;
  const who =
    editor === null || (isYours && alone) ? "" : isYours ? "you " : `${firstNameOf(editor.name)} `;
  return [
    `${count} ${count === 1 ? "doc" : "docs"}`,
    `${who}edited ${editedMoment(latest.editedAt, now).after}`.trimEnd(),
  ].join(" · ");
}

/** "6 members", "1 member". */
export const memberCountLabel = (count: number) => `${count} ${count === 1 ? "member" : "members"}`;

/** Someone the New Space picker can offer (as `SharePerson` in `docShare.ts`). */
export interface SpacePickPerson {
  readonly userId: string;
  readonly name: string;
  readonly isYou: boolean;
  readonly accessEnded: boolean;
}

/** How many people the picker lists at once. */
export const spacePickShown = 8;

/**
 * The picker's rows for `query` (board A4, the same picker as Share):
 * active people of the workspace other than the person, not picked yet,
 * whose name holds the query, by name.
 */
export function spaceMemberCandidates(
  people: ReadonlyArray<SpacePickPerson>,
  query: string,
  pickedIds: ReadonlyArray<string>,
): ReadonlyArray<SpacePickPerson> {
  const needle = query.trim().toLowerCase();
  if (needle === "") {
    return [];
  }
  const picked = new Set(pickedIds);
  return people
    .filter(
      (person) =>
        !person.isYou &&
        !person.accessEnded &&
        !picked.has(person.userId) &&
        person.name.toLowerCase().includes(needle),
    )
    .toSorted((a, b) => byNameThenId({ ...a, id: a.userId }, { ...b, id: b.userId }))
    .slice(0, spacePickShown);
}

/**
 * What a Space's home shows under its header: its documents are still
 * loading (or the home is), it or the docs list could not be read and
 * holds nothing to show, it is gone, it is empty, or its list.
 */
export type SpaceHomeView =
  | { readonly kind: "loading" }
  | { readonly kind: "failed" }
  | { readonly kind: "gone" }
  | { readonly kind: "empty" }
  | { readonly kind: "list" };

export function spaceHomeViewOf(
  home: Pick<SpaceHomeEncoded, "status" | "gone"> | undefined,
  docs: { readonly loading: boolean; readonly failed: boolean; readonly count: number },
): SpaceHomeView {
  if (home?.gone === true) {
    return { kind: "gone" };
  }
  if (home === undefined || home.status === "idle" || home.status === "loading" || docs.loading) {
    return { kind: "loading" };
  }
  if (docs.count > 0) {
    return { kind: "list" };
  }
  // A docs list that failed to load says nothing of whether the Space is empty.
  return home.status === "error" || docs.failed ? { kind: "failed" } : { kind: "empty" };
}

/**
 * How many people have `doc` open now ("here now", A2): `0` unless the
 * workspace's room said so for the Space the doc is in, so a count left
 * from before the doc moved never shows.
 */
export function hereNowOf(
  workspace: Pick<WorkspaceSpaces, "hereNow"> | undefined,
  doc: Pick<DocEncoded, "id" | "spaceId">,
): number {
  const spaceId = doc.spaceId ?? null;
  if (spaceId === null) {
    return 0;
  }
  const said = workspace?.hereNow.find((each) => each.docId === doc.id);
  return said !== undefined && said.spaceId === spaceId ? said.count : 0;
}

/** A2's words for a head count. */
export const hereNowLabel = (count: number) => `${count} here now`;
