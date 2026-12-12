import {
  formatSearchQuery,
  type ParsedSearchQuery,
  parseSearchQuery,
  type SearchFileType,
  searchMaxQueryLength,
} from "@zeke/shared/searchQuery";
import {
  type ChannelNamesLoad,
  fileBadgeOf,
  filterTokensOf,
  hasCriteria,
  type NamedChannel,
  type NameResolution,
  type PinnedAuthor,
  personDetailOf,
  resolveChannel,
  resolvePerson,
  type SearchControls,
  type SearchFilterKey,
  type SearchFilterToken,
  type SearchPersonName,
  type SearchPlan,
  sameName,
  searchPlanOf,
  sortLabels,
  tabNarrows,
  tabTakesHas,
  withoutFilter,
} from "@zeke/shared/searchResolution";

export {
  type ChannelNamesLoad,
  fileBadgeOf,
  filterTokensOf,
  hasCriteria,
  type NamedChannel,
  type NameResolution,
  type PinnedAuthor,
  personDetailOf,
  resolveChannel,
  resolvePerson,
  type SearchControls,
  type SearchFilterKey,
  type SearchFilterToken,
  type SearchPersonName,
  type SearchPlan,
  sameName,
  searchPlanOf,
  sortLabels,
  tabNarrows,
  tabTakesHas,
  withoutFilter,
};

/**
 * The search results page's rules, as pure functions: desktop-specific
 * draft helpers, empty-result recovery actions, and pluralized labels
 * on top of `@zeke/shared/searchResolution`.
 */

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
// Ways out of an empty answer.

export type RecoveryAction =
  | { readonly kind: "remove"; readonly filter: SearchFilterKey; readonly label: string }
  | { readonly kind: "reset-type"; readonly label: string }
  | { readonly kind: "messages"; readonly label: string };

/**
 * The one-click ways out of no results: drop each filter the tab takes
 * (`Remove in:#design filter`; Docs takes no `has:`), the Files tab's
 * type, or, off Messages, search messages instead. Channels and People
 * take no filters.
 */
export function recoveryActionsOf(
  query: ParsedSearchQuery,
  controls: SearchControls,
): ReadonlyArray<RecoveryAction> {
  const narrows = tabNarrows(controls.tab);
  const takesHas = tabTakesHas(controls.tab);
  const actions: Array<RecoveryAction> = narrows
    ? filterTokensOf(query)
        .filter((token) => takesHas || token.key === "in" || token.key === "from")
        .map((token) => ({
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

/** "1 reply", "3 replies". */
export const repliesWords = (count: number) => (count === 1 ? "1 reply" : `${count} replies`);

/** "1 file", "3 files". */
export const filesWords = (count: number) => (count === 1 ? "1 file" : `${count} files`);

/** "1 member", "12 members". */
export const membersWords = (count: number) => (count === 1 ? "1 member" : `${count} members`);
