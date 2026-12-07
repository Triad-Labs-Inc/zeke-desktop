import type { WorkspaceSearchOptions } from "@zeke/shared";
import {
  formatSearchQuery,
  type ParsedSearchQuery,
  parseSearchQuery,
  type SearchFileType,
  type SearchSort,
  type SearchTab,
  searchMaxQueryLength,
} from "@zeke/shared/searchQuery";

/**
 * The search results page's rules, as pure functions: the filter tokens
 * of a query and how one comes off, what typed text adds, resolving
 * `in:` and `from:` names to the ids the server takes, what a search
 * asks, and the one-click ways out of an empty answer. The page holds
 * the state and asks the main process.
 */

/** One of a query's operators, drawn as a removable token. */
export type SearchFilterKey = "in" | "from" | "hasFile" | "hasLink";

export interface SearchFilterToken {
  readonly key: SearchFilterKey;
  /** As the box writes it: `in:#design`, `from:@Grace Hopper`, `has:file`. */
  readonly label: string;
}

/** The operators of `query`, in the order the box writes them. */
export function filterTokensOf(query: ParsedSearchQuery): ReadonlyArray<SearchFilterToken> {
  const tokens: Array<SearchFilterToken> = [];
  if (query.inChannel !== null) {
    tokens.push({ key: "in", label: `in:#${query.inChannel}` });
  }
  if (query.fromPerson !== null) {
    tokens.push({ key: "from", label: `from:@${query.fromPerson}` });
  }
  if (query.hasFile) {
    tokens.push({ key: "hasFile", label: "has:file" });
  }
  if (query.hasLink) {
    tokens.push({ key: "hasLink", label: "has:link" });
  }
  return tokens;
}

/** `query` without the operator `key`. */
export function withoutFilter(query: ParsedSearchQuery, key: SearchFilterKey): ParsedSearchQuery {
  if (key === "in") {
    return { ...query, inChannel: null };
  }
  if (key === "from") {
    return { ...query, fromPerson: null };
  }
  return key === "hasFile" ? { ...query, hasFile: false } : { ...query, hasLink: false };
}

/**
 * The query once the box's free text is `draft`: operators typed there
 * join the tokens (a new `in:` or `from:` takes the place of the old
 * one), and the rest is the free text.
 */
export function queryWithDraft(query: ParsedSearchQuery, draft: string): ParsedSearchQuery {
  return parseSearchQuery(`${formatSearchQuery({ ...query, text: "" })} ${draft}`);
}

/** Whether `query`, as the box writes it, is short enough for the server. */
export const fitsSearch = (query: ParsedSearchQuery) =>
  formatSearchQuery(query).length <= searchMaxQueryLength;

// ---------------------------------------------------------------------------
// Resolving names.

/** A channel or conversation `in:` may name: its id and the names it answers to. */
export interface NamedChannel {
  readonly id: string;
  /** A channel's name, a conversation's title. */
  readonly name: string;
}

/** Someone `from:` may name. */
export interface SearchPersonName {
  readonly userId: string;
  readonly name: string;
  /** Their email, whose part before `@` also names them; `null` when unknown. */
  readonly email: string | null;
}

/** What an `in:` or `from:` name stands for. */
export type NameResolution =
  /** No such operator. */
  | { readonly status: "none" }
  /** What it may name is still loading. */
  | { readonly status: "pending" }
  | { readonly status: "resolved"; readonly id: string }
  /** Nothing the person may reach answers to `name`. */
  | { readonly status: "unresolved"; readonly name: string };

const noOperator: NameResolution = { status: "none" };
const pending: NameResolution = { status: "pending" };

const normal = (text: string) => text.trim().replace(/^[#@]/u, "").toLowerCase();

/**
 * The channel or conversation `name` (`ParsedSearchQuery.inChannel`)
 * names, by its name in any case. While the channels still load
 * (`loading`) and none matches, it waits.
 */
export function resolveChannel(
  name: string | null,
  channels: ReadonlyArray<NamedChannel>,
  loading: boolean,
): NameResolution {
  if (name === null) {
    return noOperator;
  }
  const wanted = normal(name);
  const match = channels.find((channel) => normal(channel.name) === wanted);
  if (match !== undefined) {
    return { status: "resolved", id: match.id };
  }
  return loading ? pending : { status: "unresolved", name };
}

/**
 * The person `name` (`ParsedSearchQuery.fromPerson`) names: `me` is the
 * viewer; else by their whole name, then the part of their email before
 * `@`, then their first name when only one person has it, in any case.
 * While people still load (`loading`) and none matches, it waits.
 */
export function resolvePerson(
  name: string | null,
  people: ReadonlyArray<SearchPersonName>,
  viewerId: string,
  loading: boolean,
): NameResolution {
  if (name === null) {
    return noOperator;
  }
  const wanted = normal(name);
  if (wanted === "me") {
    return { status: "resolved", id: viewerId };
  }
  const byName = people.find((person) => normal(person.name) === wanted);
  const byHandle =
    byName ??
    people.find(
      (person) => person.email !== null && normal(person.email.split("@")[0] ?? "") === wanted,
    );
  if (byHandle !== undefined) {
    return { status: "resolved", id: byHandle.userId };
  }
  const byFirstName = people.filter(
    (person) => normal(person.name.split(/\s+/u)[0] ?? "") === wanted,
  );
  const ids = new Set(byFirstName.map((person) => person.userId));
  const [only] = byFirstName;
  if (ids.size === 1 && only !== undefined) {
    return { status: "resolved", id: only.userId };
  }
  return loading ? pending : { status: "unresolved", name };
}

// ---------------------------------------------------------------------------
// What a search asks.

/** The page's controls, beside the query. */
export interface SearchControls {
  readonly tab: SearchTab;
  readonly sort: SearchSort;
  readonly fileType: SearchFileType;
}

/**
 * What the page asks the server, or why it asks nothing yet: an `in:` or
 * `from:` still resolving (`pending`), one that names nothing
 * (`unresolved`, never searched without it), or nothing to search for on
 * Messages and Files (`empty`).
 */
export type SearchPlan =
  | { readonly kind: "search"; readonly key: string; readonly options: WorkspaceSearchOptions }
  | { readonly kind: "pending" }
  | { readonly kind: "unresolved"; readonly filter: "in" | "from"; readonly label: string }
  | { readonly kind: "empty" };

/** Whether Messages and Files have something to look for: words, or a filter. */
export const hasCriteria = (query: ParsedSearchQuery) =>
  query.text.trim() !== "" ||
  query.inChannel !== null ||
  query.fromPerson !== null ||
  query.hasFile ||
  query.hasLink;

/** What to ask for `query` on the page's controls, `in:` and `from:` resolved as given. */
export function searchPlanOf(
  query: ParsedSearchQuery,
  controls: SearchControls,
  channel: NameResolution,
  person: NameResolution,
): SearchPlan {
  const { tab } = controls;
  const narrows = tab === "messages" || tab === "files";
  if (narrows) {
    if (channel.status === "unresolved") {
      return { kind: "unresolved", filter: "in", label: `in:#${channel.name}` };
    }
    if (person.status === "unresolved") {
      return { kind: "unresolved", filter: "from", label: `from:@${person.name}` };
    }
    if (channel.status === "pending" || person.status === "pending") {
      return { kind: "pending" };
    }
    if (!hasCriteria(query)) {
      return { kind: "empty" };
    }
  }
  const text = query.text.trim();
  const options: WorkspaceSearchOptions = {
    ...(text === "" ? {} : { q: text }),
    tab,
    ...(narrows && channel.status === "resolved" ? { channelId: channel.id } : {}),
    ...(narrows && person.status === "resolved" ? { authorUserId: person.id } : {}),
    ...(narrows && query.hasFile ? { hasFile: true } : {}),
    ...(narrows && query.hasLink ? { hasLink: true } : {}),
    ...(narrows ? { sort: controls.sort } : {}),
    ...(tab === "files" && controls.fileType !== "all" ? { fileType: controls.fileType } : {}),
  };
  return { kind: "search", key: JSON.stringify(options), options };
}

// ---------------------------------------------------------------------------
// Ways out of an empty answer.

export type RecoveryAction =
  | { readonly kind: "remove"; readonly filter: SearchFilterKey; readonly label: string }
  | { readonly kind: "reset-type"; readonly label: string }
  | { readonly kind: "messages"; readonly label: string };

/**
 * The one-click ways out of no results: drop each filter (`Remove
 * in:#design filter`), the Files tab's type, or, off Messages, search
 * messages instead. Channels and People take no filters.
 */
export function recoveryActionsOf(
  query: ParsedSearchQuery,
  controls: SearchControls,
): ReadonlyArray<RecoveryAction> {
  const narrows = controls.tab === "messages" || controls.tab === "files";
  const actions: Array<RecoveryAction> = narrows
    ? filterTokensOf(query).map((token) => ({
        kind: "remove",
        filter: token.key,
        label: `Remove ${token.label} filter`,
      }))
    : [];
  if (controls.tab === "files" && controls.fileType !== "all") {
    actions.push({ kind: "reset-type", label: "Reset file type" });
  }
  if (controls.tab !== "messages") {
    actions.push({ kind: "messages", label: "Search messages instead" });
  }
  return actions;
}

// ---------------------------------------------------------------------------
// Words.

/** The Files tab's type choices, as its menu names them. */
export const fileTypeLabels: Readonly<Record<SearchFileType, string>> = {
  all: "All files",
  image: "Images",
  video: "Videos",
  audio: "Audio",
  pdf: "PDFs",
  other: "Other files",
};

/** The sort choices, as the menu names them. */
export const sortLabels: Readonly<Record<SearchSort, string>> = {
  newest: "Newest",
  relevant: "Relevant",
};

const fileTypeBadges: Readonly<Record<SearchFileType, string>> = {
  all: "FILE",
  image: "IMG",
  video: "VIDEO",
  audio: "AUDIO",
  pdf: "PDF",
  other: "FILE",
};

/**
 * The few letters a file's tile shows: its name's extension in capitals
 * (`PNG`, `MP4`, `JSON`), at most four letters, else its kind's.
 */
export function fileBadgeOf(name: string, fileType: SearchFileType): string {
  const dot = name.lastIndexOf(".");
  const extension = dot > 0 ? name.slice(dot + 1) : "";
  return /^[a-z0-9]{1,4}$/iu.test(extension) ? extension.toUpperCase() : fileTypeBadges[fileType];
}

/** "1 reply", "3 replies". */
export const repliesWords = (count: number) => (count === 1 ? "1 reply" : `${count} replies`);

/** "1 file", "3 files". */
export const filesWords = (count: number) => (count === 1 ? "1 file" : `${count} files`);

/** "1 member", "12 members". */
export const membersWords = (count: number) => (count === 1 ? "1 member" : `${count} members`);
