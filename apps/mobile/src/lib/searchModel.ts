import { conversationTitleOf } from "@zeke/shared/conversationTitles";
import { formatFileSize } from "@zeke/shared/fileSizes";
import { plainMentionText } from "@zeke/shared/mentionClaims";
import {
  formatSearchQuery,
  type HighlightSegment,
  highlightSegments,
  type ParsedSearchQuery,
  parseSearchQuery,
  type SearchFileType,
  type SearchSort,
  type SearchTab,
  type SearchTextParts,
  searchFileTypes,
  searchSorts,
  searchTabLabels,
  searchTabs,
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
  type SearchRequestOptions,
  sameName,
  searchPlanOf,
  sortLabels,
  tabNarrows,
  tabTakesHas,
  withoutFilter,
} from "@zeke/shared/searchResolution";
import type { ApiFailure } from "./apiClient.ts";
import { failureSentence } from "./failureCopy.ts";
import { replyCountLabel, threadPlaceLabel } from "./messageModel.ts";
import { docEditedLabel } from "./docScreenModel.ts";
import { docTitleOf } from "./docsListModel.ts";
import { channelTargetPath, docTargetPath, messageTargetPath } from "./pushNotifications.ts";
import { roleLabel } from "./roleNames.ts";
import { relativeTimeLabel } from "./sidebarModel.ts";
import {
  type Channel,
  type Conversation,
  isUuid,
  type Member,
  type SearchChannelHit,
  type SearchFileHit,
  type SearchHit,
  type SearchMessageHit,
  type SearchDocHit,
  type SearchPersonHit,
  type WorkspaceRole,
} from "./wire.ts";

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
 * Mobile-specific workspace search helpers on top of
 * `@zeke/shared/searchResolution`: box text edits, building the local
 * channel/person pools, hit pagination/routing, recovery actions, and
 * row view models.
 */

// ---------------------------------------------------------------------------
// Filters.

/** The box's text once `key` comes off. */
export const textWithoutFilter = (text: string, key: SearchFilterKey): string =>
  formatSearchQuery(withoutFilter(parseSearchQuery(text), key));

/** The box's text with `has:file` or `has:link` turned on or off. */
export const textWithHasFilter = (text: string, key: "hasFile" | "hasLink", on: boolean): string =>
  formatSearchQuery({ ...parseSearchQuery(text), [key]: on });

/** The box's text with `is:pinned` turned on or off. */
export const textWithPinnedFilter = (text: string, on: boolean): string =>
  formatSearchQuery({ ...parseSearchQuery(text), isPinned: on });

/** The box's text with `from:` naming `name`. */
export const textWithAuthor = (text: string, name: string): string =>
  formatSearchQuery({ ...parseSearchQuery(text), fromPerson: name });

/**
 * The box's text with an `in:#` or `from:@` started at its end, for the
 * person to type the name after. An operator with no name yet is ignored
 * by `parseSearchQuery`, so nothing is searched for it.
 */
export const textWithOperatorStarted = (text: string, operator: "in" | "from"): string => {
  const start = operator === "in" ? "in:#" : "from:@";
  const trimmed = text.trimEnd();
  if (trimmed === start || trimmed.endsWith(` ${start}`)) {
    return trimmed;
  }
  return trimmed === "" ? start : `${trimmed} ${start}`;
};

// ---------------------------------------------------------------------------
// Resolving names.

/**
 * The names `in:` may take: the person's channels by name, their
 * conversations by title, and the public channels they may browse (once
 * loaded), each id once.
 */
export const namedChannelsOf = (
  input: {
    readonly channels: ReadonlyArray<Channel>;
    readonly conversations: ReadonlyArray<Conversation>;
    readonly publicChannels: ReadonlyArray<Channel>;
  },
  viewerId: string,
): ReadonlyArray<NamedChannel> => {
  const seen = new Set<string>();
  const named: Array<NamedChannel> = [];
  const add = (id: string, name: string) => {
    if (!seen.has(id)) {
      seen.add(id);
      named.push({ id, name });
    }
  };
  for (const channel of input.channels) {
    add(channel.id, channel.name);
  }
  for (const conversation of input.conversations) {
    add(conversation.id, conversationTitleOf(conversation, viewerId));
  }
  for (const channel of input.publicChannels) {
    add(channel.id, channel.name);
  }
  return named;
};

/** The people `from:` may name: the workspace's members, then anyone else in the person's conversations. */
export const searchPeopleOf = (
  members: ReadonlyArray<Member>,
  conversations: ReadonlyArray<Conversation>,
): ReadonlyArray<SearchPersonName> => {
  const byId = new Map<string, SearchPersonName>();
  for (const member of members) {
    byId.set(member.userId, { userId: member.userId, name: member.name, email: member.email });
  }
  for (const conversation of conversations) {
    for (const person of conversation.people) {
      if (!byId.has(person.userId)) {
        byId.set(person.userId, { userId: person.userId, name: person.name, email: null });
      }
    }
  }
  return [...byId.values()];
};

/**
 * Whether `in:` names a channel the lists do not hold yet, so the public
 * channels are worth loading: never for a guest (who may only search
 * channels they are in), and never while the role is still unknown (`null`).
 */
export const needsPublicChannels = (
  inChannel: string | null,
  named: ReadonlyArray<NamedChannel>,
  role: WorkspaceRole | null,
): boolean =>
  role !== null &&
  role !== "guest" &&
  inChannel !== null &&
  !named.some((channel) => sameName(channel.name, inChannel));

// ---------------------------------------------------------------------------
// One channel's search, and pinned messages.

/**
 * The channel or conversation a search opened from a channel looks in (its
 * Search button), by id: its chip says `in:#design` (`label`), and taking
 * it off searches the whole workspace with the same words.
 */
export interface SearchScope {
  readonly channelId: string;
  /** "#design", or a conversation's title. */
  readonly label: string;
}

/** The chip of a scope: `in:#design`, or `in:Ada Lovelace` for a conversation. */
export const scopeChipLabel = (scope: SearchScope): string => `in:${scope.label}`;

/** What a search asks the server: `WorkspaceSearchOptions`, `is:pinned` included. */
export type SearchOptions = SearchRequestOptions & { readonly pinned?: boolean };

/** {@link SearchPlan}, whose search may also ask for pinned messages only. */
export type MobileSearchPlan =
  | Exclude<SearchPlan, { readonly kind: "search" }>
  | { readonly kind: "search"; readonly key: string; readonly options: SearchOptions };

const planOf = (options: SearchOptions): MobileSearchPlan => ({
  kind: "search",
  key: JSON.stringify(options),
  options,
});

/**
 * What to ask for `query`, as `searchPlanOf` says, in `scope` when no `in:`
 * names another place, and with `is:pinned` on Messages: alone (no words,
 * no other filter) it lists the pinned messages, in the scope's channel or
 * the whole workspace.
 */
export const scopedSearchPlanOf = (
  query: ParsedSearchQuery,
  controls: SearchControls,
  channel: NameResolution,
  person: NameResolution,
  scope: SearchScope | null,
): MobileSearchPlan => {
  const where: NameResolution =
    scope !== null && query.inChannel === null
      ? { status: "resolved", id: scope.channelId }
      : channel;
  const base = searchPlanOf(query, controls, where, person);
  if (!query.isPinned || controls.tab !== "messages") {
    return base;
  }
  if (base.kind === "search") {
    return planOf({ ...base.options, pinned: true });
  }
  if (base.kind !== "empty") {
    return base;
  }
  return planOf({
    tab: controls.tab,
    ...(where.status === "resolved" ? { channelId: where.id } : {}),
    sort: controls.sort,
    pinned: true,
  });
};

// ---------------------------------------------------------------------------
// Controls.

export const defaultSearchControls: SearchControls = {
  tab: "messages",
  sort: "newest",
  fileType: "all",
};

// ---------------------------------------------------------------------------
// Pages of hits.

/** A hit's key, unique across a tab's pages. */
export const searchHitKey = (hit: SearchHit): string => {
  switch (hit["_tag"]) {
    case "SearchMessageHit":
      return `message:${hit.messageId}`;
    case "SearchDocHit":
      return `doc:${hit.docId}`;
    case "SearchFileHit":
      return `file:${hit.fileId}`;
    case "SearchChannelHit":
      return `channel:${hit.channelId}`;
    default:
      return `person:${hit.userId}`;
  }
};

/** `page` after `loaded`, each hit once: a hit that moved between pages is not listed twice. */
export const appendedHits = (
  loaded: ReadonlyArray<SearchHit>,
  page: ReadonlyArray<SearchHit>,
): ReadonlyArray<SearchHit> => {
  const known = new Set(loaded.map(searchHitKey));
  const added: Array<SearchHit> = [];
  for (const hit of page) {
    const key = searchHitKey(hit);
    if (!known.has(key)) {
      known.add(key);
      added.push(hit);
    }
  }
  return added.length === 0 ? loaded : [...loaded, ...added];
};

/**
 * Where a tap on a hit goes: a reply's thread, the thread of a message
 * with replies, else the channel; a file to its message's thread or
 * channel; a channel to itself, where a channel the person is not in
 * offers Join; a doc to itself. A person opens a conversation, which the screen starts
 * (`null` here).
 *
 * A reply or a top-level message without replies carries its `messageId`
 * (and a reply its `sequence`, which thread pages read by), so the screen
 * loads back to it and shows it; a parent opens its thread, at the top.
 * The screen reads them with {@link messageTargetOf}.
 */
export const searchHitPath = (hit: SearchHit): string | null => {
  switch (hit["_tag"]) {
    case "SearchMessageHit":
    case "SearchFileHit": {
      if (hit.parentMessageId !== null) {
        return `${channelTargetPath(hit)}?${targetQuery(hit.messageId, hit.sequence)}`;
      }
      if (hit["_tag"] === "SearchMessageHit" && hit.replyCount > 0) {
        return channelTargetPath({ channelId: hit.channelId, parentMessageId: hit.messageId });
      }
      return `${channelTargetPath(hit)}?${targetQuery(hit.messageId, null)}`;
    }
    case "SearchChannelHit":
      return channelTargetPath({ channelId: hit.channelId, parentMessageId: null });
    case "SearchDocHit":
      return docTargetPath({ docId: hit.docId, commentId: null });
    default:
      return null;
  }
};

/**
 * Where a saved message or a pinned card jumps: a reply in its thread, at
 * the reply; any other message in its channel, at the message.
 */
export const messageJumpPath = (target: {
  readonly channelId: string;
  readonly messageId: string;
  readonly parentMessageId: string | null;
  readonly sequence: number;
}): string => messageTargetPath(target);

const targetQuery = (messageId: string, sequence: number | null) => {
  const query = new URLSearchParams({ messageId });
  if (sequence !== null) {
    query.set("sequence", String(sequence));
  }
  return query.toString();
};

/** The message a screen opens at, from its route's (untrusted) `messageId` and `sequence`. */
export interface MessageJump {
  readonly messageId: string;
  /** A reply's sequence, which tells a thread when it has read back past it; else `null`. */
  readonly sequence: number | null;
}

const firstParam = (value: unknown): unknown => (Array.isArray(value) ? value[0] : value);

/**
 * The jump a route's params name, or `null`: a `messageId` that is not a
 * UUID names none, and a `sequence` that is not a positive whole number
 * is left out, so a hand-made link never builds a malformed request.
 */
export const messageTargetOf = (messageId: unknown, sequence: unknown): MessageJump | null => {
  const id = firstParam(messageId);
  if (!isUuid(id)) {
    return null;
  }
  const text = firstParam(sequence);
  const number = typeof text === "string" && /^[1-9]\d{0,15}$/u.test(text) ? Number(text) : null;
  return {
    messageId: id,
    sequence: number !== null && Number.isSafeInteger(number) ? number : null,
  };
};

// ---------------------------------------------------------------------------
// Ways out of an empty answer.

export type RecoveryAction =
  | { readonly kind: "remove"; readonly filter: SearchFilterKey; readonly label: string }
  | { readonly kind: "unpin"; readonly label: string }
  | { readonly kind: "unscope"; readonly label: string }
  | { readonly kind: "reset-type"; readonly label: string }
  | { readonly kind: "messages"; readonly label: string }
  | { readonly kind: "clear"; readonly label: string };

/**
 * The filters of `query` that `tab` searches with, as chips: Docs never take
 * `has:`, so a `has:file` or `has:link` typed there shows no chip and no
 * "Remove" (it would change nothing). Channels and People take no filters.
 */
export const tabFilterTokensOf = (
  query: ParsedSearchQuery,
  tab: SearchTab,
): ReadonlyArray<SearchFilterToken> => {
  if (!tabNarrows(tab)) return [];
  const takesHas = tabTakesHas(tab);
  return filterTokensOf(query).filter(
    (token) => takesHas || (token.key !== "hasFile" && token.key !== "hasLink"),
  );
};

/**
 * The one-tap ways out of no results: drop each filter the tab takes
 * (`is:pinned` too), search the whole workspace (one channel's search),
 * the Files tab's type, search messages instead (off Messages), or clear
 * the search.
 */
export const recoveryActionsOf = (
  query: ParsedSearchQuery,
  controls: SearchControls,
  scope: SearchScope | null = null,
): ReadonlyArray<RecoveryAction> => {
  const actions: Array<RecoveryAction> = tabFilterTokensOf(query, controls.tab).map((token) => ({
    kind: "remove",
    filter: token.key,
    label: `Remove ${token.label}`,
  }));
  if (query.isPinned && controls.tab === "messages") {
    actions.push({ kind: "unpin", label: "Remove is:pinned" });
  }
  if (scope !== null && query.inChannel === null && tabNarrows(controls.tab)) {
    actions.push({ kind: "unscope", label: `Remove ${scopeChipLabel(scope)}` });
  }
  if (controls.tab === "files" && controls.fileType !== "all") {
    actions.push({ kind: "reset-type", label: "Show all files" });
  }
  if (controls.tab !== "messages") {
    actions.push({ kind: "messages", label: "Search messages instead" });
  }
  if (formatSearchQuery(query) !== "") {
    actions.push({ kind: "clear", label: "Clear search" });
  }
  return actions;
};

/** What the screen says while `in:` or `from:` keeps a search from running, or `null`. */
export const blockedNoticeOf = (plan: SearchPlan): string | null => {
  switch (plan.kind) {
    case "unresolved":
      return plan.filter === "in"
        ? `No channel you can search matches ${plan.label}.`
        : `No one in this workspace matches ${plan.label}.`;
    case "channels-unreachable":
      return `Zeke couldn't load the public channels to find ${plan.label}.`;
    case "ambiguous-author":
      return `More than one person matches ${plan.label}. Choose who you mean.`;
    default:
      return null;
  }
};

/** What an answer with no hits says. */
export const noResultsText = (
  query: ParsedSearchQuery,
  tab: SearchTab,
): { readonly title: string; readonly body: string } => {
  const text = query.text.trim();
  if (text === "" && query.isPinned && tab === "messages") {
    return { title: "No pinned messages", body: "Pin a message from its menu to find it here." };
  }
  const what = searchTabLabels[tab].toLowerCase();
  const title = text === "" ? `No ${what} found` : `No ${what} match “${text}”`;
  const body = tabNarrows(tab)
    ? "Try other words, or fewer filters."
    : tab === "channels"
      ? "Only channels you can see are listed."
      : "Only people you share the workspace with are listed.";
  return { title, body };
};

/** Why a search failed; a query the server would not read is not about a workspace's name. */
export const searchFailureSentence = (failure: ApiFailure): string =>
  failure.kind === "refused" && failure.tag === "InvalidWorkspaceRequest"
    ? "Zeke couldn't run that search. Try other words."
    : failureSentence(failure);

// ---------------------------------------------------------------------------
// Words.

/** The tabs, in the desktop app's order: Messages, Docs, Files, Channels, People. */
export const searchTabOptions: ReadonlyArray<{
  readonly value: SearchTab;
  readonly label: string;
}> = searchTabs.map((value) => ({ value, label: searchTabLabels[value] }));

/** The Files tab's type pills. */
export const fileTypeLabels: Readonly<Record<SearchFileType, string>> = {
  all: "All files",
  image: "Images",
  video: "Videos",
  audio: "Audio",
  pdf: "PDFs",
  other: "Other",
};

export const fileTypeOptions: ReadonlyArray<{
  readonly value: SearchFileType;
  readonly label: string;
}> = searchFileTypes.map((value) => ({ value, label: fileTypeLabels[value] }));

/** The other sort, for the toggle. */
export const otherSort = (sort: SearchSort): SearchSort =>
  searchSorts.find((each) => each !== sort) ?? "newest";

const filesWords = (count: number) => (count === 1 ? "1 file" : `${count} files`);

const membersWords = (count: number) => (count === 1 ? "1 member" : `${count} members`);

// ---------------------------------------------------------------------------
// Rows.

export interface SearchRowView {
  readonly key: string;
  /** The author, `#channel`, or the person's name. */
  readonly title: string;
  /** The part of `title` the words matched (channels and people), or the excerpt's (messages, files). */
  readonly segments: ReadonlyArray<HighlightSegment>;
  /** A doc's matched text, its words marked, below its title and detail; `null` otherwise. */
  readonly excerptSegments: ReadonlyArray<HighlightSegment> | null;
  /** Where it is, and what else is worth a glance: "#design · In a thread · 2 files". */
  readonly detail: string;
  readonly timeLabel: string | null;
  /** A message pinned in its channel: the row shows a Pinned badge. */
  readonly pinned: boolean;
  readonly accessibilityLabel: string;
}

export interface SearchRowContext {
  readonly viewerId: string;
  readonly now: number;
  readonly parts: SearchTextParts;
  readonly nameOf: (userId: string) => string | undefined;
}

export const authorOf = (hit: SearchMessageHit | SearchFileHit): string =>
  hit.author?.name ?? hit.slackAuthor?.name ?? "Unknown person";

const spoken = (parts: ReadonlyArray<string | null>) =>
  parts.filter((part): part is string => part !== null && part !== "").join(", ");

const messageRowOf = (hit: SearchMessageHit, context: SearchRowContext): SearchRowView => {
  const plain = plainMentionText(hit.excerpt, context.nameOf).replace(/\s+/gu, " ").trim();
  const excerpt =
    plain === "" && hit.fileCount > 0
      ? "Shared a file"
      : `${hit.excerptCutBefore ? "…" : ""}${plain}${hit.excerptCut ? "…" : ""}`;
  const place = threadPlaceLabel(hit, context.viewerId);
  const notes = [
    place,
    hit.parentMessageId === null ? null : "In a thread",
    hit.replyCount > 0 ? replyCountLabel(hit.replyCount) : null,
    hit.fileCount > 0 ? filesWords(hit.fileCount) : null,
  ].filter((part): part is string => part !== null);
  const timeLabel = relativeTimeLabel(Date.parse(hit.createdAt), context.now);
  const title = authorOf(hit);
  const pinned = hit.isPinned === true;
  return {
    key: searchHitKey(hit),
    title,
    segments: highlightSegments(excerpt, context.parts),
    excerptSegments: null,
    detail: notes.join(" · "),
    timeLabel,
    pinned,
    accessibilityLabel: spoken([title, pinned ? "Pinned" : null, excerpt, ...notes, timeLabel]),
  };
};

const fileRowOf = (hit: SearchFileHit, context: SearchRowContext): SearchRowView => {
  const place = threadPlaceLabel(hit, context.viewerId);
  const title = authorOf(hit);
  const notes = [
    title,
    place,
    hit.parentMessageId === null ? null : "In a thread",
    formatFileSize(hit.size),
  ].filter((part): part is string => part !== null);
  const timeLabel = relativeTimeLabel(Date.parse(hit.createdAt), context.now);
  return {
    key: searchHitKey(hit),
    title: hit.name,
    segments: highlightSegments(hit.name, context.parts),
    excerptSegments: null,
    detail: notes.join(" · "),
    timeLabel,
    pinned: false,
    accessibilityLabel: spoken([`File ${hit.name}`, ...notes, timeLabel]),
  };
};

const channelRowOf = (hit: SearchChannelHit, context: SearchRowContext): SearchRowView => {
  const notes = [
    hit.visibility === "private" ? "Private" : null,
    membersWords(hit.memberCount),
    hit.isMember ? null : "Not joined",
  ].filter((part): part is string => part !== null);
  return {
    key: searchHitKey(hit),
    title: `#${hit.name}`,
    segments: [{ text: "#", matched: false }, ...highlightSegments(hit.name, context.parts)],
    excerptSegments: null,
    detail: notes.join(" · "),
    timeLabel: null,
    pinned: false,
    accessibilityLabel: spoken([`Channel ${hit.name}`, ...notes]),
  };
};

const personRowOf = (hit: SearchPersonHit, context: SearchRowContext): SearchRowView => {
  const notes = [hit.isSelf ? "You" : null, roleLabel(hit.role)].filter(
    (part): part is string => part !== null,
  );
  return {
    key: searchHitKey(hit),
    title: hit.name,
    segments: highlightSegments(hit.name, context.parts),
    excerptSegments: null,
    detail: notes.join(" · "),
    timeLabel: null,
    pinned: false,
    accessibilityLabel: spoken([
      hit.name,
      ...notes,
      hit.isSelf ? "Opens your notes" : "Opens a direct message",
    ]),
  };
};

/**
 * Where a doc found lives, as the desktop app says it: "Private", the
 * channels it is shared with ("#launch, #design"), or "Shared" for one
 * shared with people only.
 */
const docPlaceLabel = (hit: SearchDocHit): string => {
  if (!hit.isShared) {
    return "Private";
  }
  return hit.sharedChannelNames.length === 0
    ? "Shared"
    : hit.sharedChannelNames.map((name) => `#${name}`).join(", ");
};

/**
 * A doc found (Paper M24): its title with the words marked, where it lives,
 * whose it is (another's by name) and when its text last changed ("Edited
 * 2m ago", as the open doc says), then the matched part of its text.
 */
const docRowOf = (hit: SearchDocHit, context: SearchRowContext): SearchRowView => {
  const title = docTitleOf(hit.title);
  const excerpt =
    hit.excerpt === ""
      ? ""
      : `${hit.excerptCutBefore ? "…" : ""}${hit.excerpt}${hit.excerptCut ? "…" : ""}`;
  const notes = [
    docPlaceLabel(hit),
    hit.isOwner ? null : hit.ownerName,
    docEditedLabel(hit.editedAt, context.now),
  ].filter((part): part is string => part !== null && part !== "");
  return {
    key: searchHitKey(hit),
    title,
    segments: highlightSegments(title, context.parts),
    excerptSegments: excerpt === "" ? null : highlightSegments(excerpt, context.parts),
    detail: notes.join(" · "),
    timeLabel: null,
    pinned: false,
    accessibilityLabel: spoken([`Doc ${title}`, ...notes, excerpt]),
  };
};

/** One hit's row. */
export const searchRowOf = (hit: SearchHit, context: SearchRowContext): SearchRowView => {
  switch (hit["_tag"]) {
    case "SearchMessageHit":
      return messageRowOf(hit, context);
    case "SearchDocHit":
      return docRowOf(hit, context);
    case "SearchFileHit":
      return fileRowOf(hit, context);
    case "SearchChannelHit":
      return channelRowOf(hit, context);
    default:
      return personRowOf(hit, context);
  }
};
