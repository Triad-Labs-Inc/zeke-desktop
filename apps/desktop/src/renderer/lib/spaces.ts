import type { DocKind, DocRole } from "@zeke/shared";
import { byNameThenId } from "@zeke/shared/docRules";
import type { DocEncoded } from "../../docsIpc.ts";
import { windowLocale } from "./days.ts";
import { roleWords } from "./docShare.ts";
import { docTitleOf } from "./docsSidebar.ts";
import type { SpaceHomeEncoded, WorkspaceSpaces } from "./useSpaces.ts";

/**
 * What the Spaces overview, a Space's home and the Spaces sidebar show,
 * plain and pure (boards A1 to A3): the role and kind words, what is
 * inside a Space, the home's tabs, sort and search, and when a document
 * was last edited.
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

/** What the overview's Documents column counts each kind as, singular and plural. */
const kindCountWords: Record<DocKind, readonly [string, string]> = {
  doc: ["doc", "docs"],
  slides: ["deck", "decks"],
  sheets: ["sheet", "sheets"],
  whiteboard: ["whiteboard", "whiteboards"],
};

const kindOrder: ReadonlyArray<DocKind> = ["doc", "slides", "sheets", "whiteboard"];

/** How many of each kind `docs` holds. */
export function kindCounts(docs: ReadonlyArray<Pick<DocEncoded, "kind">>): Record<DocKind, number> {
  const counts: Record<DocKind, number> = { doc: 0, slides: 0, sheets: 0, whiteboard: 0 };
  for (const doc of docs) {
    counts[docKindOf(doc)] += 1;
  }
  return counts;
}

/** What is inside a Space, as the overview says it: "3 docs · 3 decks · 2 sheets", or "Empty". */
export function contentsLine(docs: ReadonlyArray<Pick<DocEncoded, "kind">>): string {
  const counts = kindCounts(docs);
  const parts = kindOrder.flatMap((kind) => {
    const count = counts[kind];
    if (count === 0) {
      return [];
    }
    const [one, many] = kindCountWords[kind];
    return [`${count} ${count === 1 ? one : many}`];
  });
  return parts.length === 0 ? "Empty" : parts.join(" · ");
}

/** A Space's documents, from the docs list (most recently changed first). */
export const docsOfSpace = (docs: ReadonlyArray<DocEncoded>, spaceId: string) =>
  docs.filter((doc) => doc.spaceId === spaceId);

/**
 * How the Spaces list stands where the sidebar and the overview show it:
 * still loading with nothing from the cache, or failed with nothing to show.
 */
export function spacesListViewOf(list: WorkspaceSpaces | undefined): {
  readonly loading: boolean;
  readonly failed: boolean;
} {
  return {
    loading: list === undefined || (list.status === "loading" && !list.fromCache),
    failed: list?.status === "error" && list.spaces.length === 0,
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

/** How the home orders its rows. */
export type SpaceSort = "edited" | "name";

export const spaceSorts: ReadonlyArray<{ readonly sort: SpaceSort; readonly label: string }> = [
  { sort: "edited", label: "Last edited" },
  { sort: "name", label: "Name" },
];

/** A doc as the Name sort orders it: by its title as people read it. */
const named = (doc: DocEncoded) => ({ name: docTitleOf(doc.title), id: doc.id });

/**
 * The rows a Space's home shows: the tab's kind, whose title holds
 * `query` (any case), newest edit first or by name.
 */
export function spaceHomeRows(
  docs: ReadonlyArray<DocEncoded>,
  options: { readonly tab: SpaceTab; readonly sort: SpaceSort; readonly query: string },
): ReadonlyArray<DocEncoded> {
  const needle = options.query.trim().toLowerCase();
  const kept = docs.filter(
    (doc) =>
      (options.tab === "all" || docKindOf(doc) === options.tab) &&
      (needle === "" || docTitleOf(doc.title).toLowerCase().includes(needle)),
  );
  return options.sort === "name"
    ? kept.toSorted((a, b) => byNameThenId(named(a), named(b)))
    : kept.toSorted((a, b) => Date.parse(b.editedAt) - Date.parse(a.editedAt));
}

const editedTime = new Intl.DateTimeFormat(windowLocale, { hour: "2-digit", minute: "2-digit" });
const editedWeekday = new Intl.DateTimeFormat(windowLocale, { weekday: "long" });
const editedDay = new Intl.DateTimeFormat(windowLocale, { day: "numeric", month: "short" });

const sameDay = (a: Date, b: Date) =>
  a.getFullYear() === b.getFullYear() &&
  a.getMonth() === b.getMonth() &&
  a.getDate() === b.getDate();

/**
 * When a document was last edited, as the home's Edited column says it:
 * "Just now", a time today ("10:12"), "Yesterday", a weekday this week
 * ("Monday"), else a date ("11 Dec").
 */
export function editedWhen(iso: string, now: Date): string {
  const at = new Date(iso);
  const since = now.getTime() - at.getTime();
  if (Number.isNaN(since)) {
    return "";
  }
  if (since < 60_000) {
    return "Just now";
  }
  if (sameDay(at, now)) {
    return editedTime.format(at);
  }
  const yesterday = new Date(now);
  yesterday.setDate(now.getDate() - 1);
  if (sameDay(at, yesterday)) {
    return "Yesterday";
  }
  if (since < 7 * 24 * 60 * 60_000) {
    return editedWeekday.format(at);
  }
  return editedDay.format(at);
}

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

/** "6 members", "1 member". */
export const memberCountLabel = (count: number) => `${count} ${count === 1 ? "member" : "members"}`;

/** Someone the Create a Space picker can offer (as `SharePerson` in `docShare.ts`). */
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
